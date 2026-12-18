import { parseSearchTerms } from './common.js';
import SQLiteESMFactory from '../lib/wa-sqlite/dist/wa-sqlite-async.mjs';
import * as SQLite from '../lib/wa-sqlite/src/sqlite-api.js';
import { IDBMirrorVFS } from '../lib/wa-sqlite/src/examples/IDBMirrorVFS.js';
import { MemoryVFS } from '../lib/wa-sqlite/src/examples/MemoryVFS.js';
import {
  SCHEMA_SQL, ACTION_DELAY_MIGRATION_SQL, SESSION_MIGRATION_SQL, FK_MIGRATION_SQL, INDEX_SQL, NODE_TOUCH_SQL, DIRTY_SQL,
  RULES_TEMP_SQL, RULE_TRIGGERS_SQL, SETTLE_ORDER_SQL, CLOSE_PRUNE_SQL, PURGE_SQL, seg,
} from './rules-sql.js';

export const DEFAULT_QUICK_QUERIES = [
  { label: 'Node counts',    sql: `SELECT node_type, COUNT(*) c FROM node GROUP BY node_type ORDER BY c DESC` },
  { label: 'Open tabs',      sql: `SELECT * FROM node WHERE is_open=1 AND node_type='tab' ORDER BY position` },
  { label: 'Saved tabs',     sql: `SELECT * FROM node WHERE node_type='tab' AND is_saved=1 ORDER BY updated_at DESC LIMIT 100` },
  { label: 'Window summary', sql: `SELECT * FROM window_summary ORDER BY tab_count DESC` },
  { label: 'Tab flat view',  sql: `SELECT * FROM tab_flat LIMIT 100` },
  { label: 'Node tree',      sql: `SELECT id, node_type, title, level, win_node_id, group_node_id FROM node_tree WHERE is_open=1 ORDER BY win_node_id NULLS FIRST, level, order_by LIMIT 200` },
  { label: 'Duplicate URLs', sql: `SELECT url, COUNT(*) c FROM node WHERE url IS NOT NULL GROUP BY url HAVING c>1 ORDER BY c DESC` },
  { label: 'Recently added', sql: `SELECT * FROM node ORDER BY created_at DESC LIMIT 50` },
  { label: 'All notes',      sql: `SELECT * FROM node WHERE note_text IS NOT NULL ORDER BY updated_at DESC` },
];

// Shared mutable state accessed by both bg-db.js internals and bg-sync.js / background.js
export const bgState = {
  adoptedTabIds:  new Set(),  // tabs a handler already bound to existing nodes; onTabCreated skips them
  movingTabIds:   new Map(),  // chromeTabId → timestamp of our own chrome.tabs.move (MOVE_SENTINEL_TTL_MS)
  browserStarted: false,      // runtime.onStartup fired: this worker start is a real browser start, not an extension reload
};

// Echo events queue behind the (possibly long) handler that moved the tabs, so the
// sentinel must outlive the whole handler, not just the move call.
export const MOVE_SENTINEL_TTL_MS = 30000;

let sqlite3 = null;
let db      = null;
let dbReady = null;

// ── Storage: wa-sqlite over IDBMirrorVFS ─────────────────────────────────────
// The whole DB lives in memory; each committed transaction writes only its changed
// pages to IndexedDB (`tabsql-mirror`). synchronous=normal doesn't wait for that write.

async function _initDb() {
  const module = await SQLiteESMFactory();
  sqlite3 = SQLite.Factory(module);
  sqlite3.vfs_register(await IDBMirrorVFS.create('tabsql-mirror', module), true);
  db = await sqlite3.open_v2('tabsql.db');
  // foreign_keys is a no-op inside a transaction, so it must precede every BEGIN
  await sqlExec(`PRAGMA locking_mode=exclusive; PRAGMA synchronous=normal; PRAGMA temp_store=memory;
                 PRAGMA foreign_keys=ON;`);
  const fresh = !(await sqlQuery(`SELECT 1 FROM sqlite_master WHERE name='node'`)).length;
  await sqlExec('BEGIN');
  try {
    // legacy rows arrive in rowid order (children may precede parents); applySchema
    // repairs any dangling references before COMMIT checks them
    await sqlExec('PRAGMA defer_foreign_keys=ON');
    if (fresh) await importLegacy(module);
    await applySchema();
  } finally { await sqlExec('COMMIT'); }
  await installRuleTriggers();
}

// ── TEMP objects: change feed + data rules (js/rules-sql.js) ─────────────────
const TEMP_SQL = DIRTY_SQL + RULES_TEMP_SQL + RULE_TRIGGERS_SQL;
const TEMP_NAMES = JSON.stringify(
  [...TEMP_SQL.matchAll(/CREATE TEMP (?:TABLE|VIEW|TRIGGER) IF NOT EXISTS (\w+)/g)].map(m => m[1]));
const MAX_PUSH_IDS = 500;

async function installRuleTriggers() {
  await sqlExec(TEMP_SQL);
  await sqlExec(PURGE_SQL);
}

// Raw SQL can drop TEMP objects (DROP TRIGGER, or DROP TABLE node taking its triggers
// along); every one is IF NOT EXISTS, so reinstalling restores just what's missing.
export async function ensureRuleTriggers() {
  const [{ n }] = await sqlQuery(
    `SELECT COUNT(*) n FROM sqlite_temp_master WHERE name IN (SELECT value FROM json_each(?))`, [TEMP_NAMES]);
  if (n !== JSON.parse(TEMP_NAMES).length) await installRuleTriggers();
}

export const TREE_STATS_SQL = `
  SELECT COUNT(*) AS nodes,
         COALESCE(SUM(node_type='tab' AND is_open=1), 0) AS open_tabs,
         COALESCE(SUM(node_type='win' AND is_open=1), 0) AS open_wins
  FROM node`;

let changeListener = null;
export function onDbChanges(fn) { changeListener = fn; }

async function takeChanges() {
  const rows = await sqlQuery(`SELECT id, removed FROM dirty`);
  const tags = (await sqlQuery(`SELECT 1 FROM dirty_tags`)).length > 0;
  if (!rows.length && !tags) return null;
  await sqlExec(`DELETE FROM dirty; DELETE FROM dirty_tags;`);
  const stats = (await sqlQuery(TREE_STATS_SQL))[0];
  if (tags || rows.length > MAX_PUSH_IDS) return { reload: true, stats };
  return {
    changed: rows.filter(r => !r.removed).map(r => r.id),
    removed: rows.filter(r => r.removed).map(r => r.id),
    stats,
  };
}

// db is assigned mid-init, so readiness is the promise, not the handle
export function ensureDb() {
  return dbReady ??= _initDb();
}

// One-time import of the sql.js-era whole-file image (IndexedDB `tabsql`, store `db`,
// key `main`), read through an in-memory VFS on a second connection. Copies table
// definitions and rows; applySchema then adds views, indexes and triggers. The old
// IndexedDB database is left in place as a backup.
async function importLegacy(module) {
  if (!(await indexedDB.databases()).some(d => d.name === 'tabsql')) return;
  const bytes = await new Promise((res, rej) => {
    const req = indexedDB.open('tabsql');
    req.onerror = () => rej(req.error);
    req.onsuccess = () => {
      const conn = req.result;
      if (!conn.objectStoreNames.contains('db')) { conn.close(); return res(null); }
      const get = conn.transaction('db').objectStore('db').get('main');
      get.onsuccess = () => { conn.close(); res(get.result ?? null); };
      get.onerror   = () => { conn.close(); rej(get.error); };
    };
  });
  if (!bytes?.byteLength) return;

  const mem = await MemoryVFS.create('legacy-mem', module);
  sqlite3.vfs_register(mem, false);
  mem.mapNameToFile.set('/legacy.db', {
    pathname: '/legacy.db', flags: 0, size: bytes.byteLength,
    data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  });
  const old = await sqlite3.open_v2('legacy.db', SQLite.SQLITE_OPEN_READONLY, 'legacy-mem');
  const readOld = async sql => {
    const rows = [];
    await sqlite3.exec(old, sql, (row, cols) => rows.push(Object.fromEntries(cols.map((c, i) => [c, row[i]]))));
    return rows;
  };
  try {
    const tables = await readOld(`SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'`);
    for (const t of tables) {
      await sqlExec(t.sql);
      for (const row of await readOld(`SELECT * FROM "${t.name}"`)) {
        const cols = Object.keys(row);
        await sqlRun(
          `INSERT INTO "${t.name}" (${cols.map(c => `"${c}"`).join(',')}) VALUES (${cols.map(() => '?').join(',')})`,
          Object.values(row));
      }
    }
    console.log(`TabSQL: imported ${tables.length} tables from the sql.js database`);
  } finally { await sqlite3.close(old); }
}

// Every entry point (message handler, Chrome listener, timer) runs here: one at a time,
// inside one transaction, so a handler's statements and TEMP tables never interleave
// with another's across awaits, and its writes reach IndexedDB as one commit. Partial
// work still commits when the handler throws, as it always has. Before COMMIT,
// settle() drains what the data-rule triggers queued (order packing, Chrome closes,
// auto rules, badge).
let dbQueue = Promise.resolve();
export function withDb(fn) {
  const run = dbQueue.then(async () => {
    await ensureDb();
    await sqlExec('BEGIN');
    let changes = null;
    try { return await fn(); }
    finally {
      await settle();
      changes = await takeChanges().catch(e => { console.error('takeChanges:', e); return { reload: true }; });
      if (!sqlite3.get_autocommit(db)) {
        await sqlExec('COMMIT').catch(async e => {
          console.error('commit:', e);
          await sqlExec('ROLLBACK').catch(() => {});
          changes = { reload: true };
        });
      }
      if (changes) changeListener?.(changes);
    }
  });
  dbQueue = run.catch(() => {});
  return run;
}

// Sets a ctl flag (see js/rules-sql.js) for fn's duration; an outer caller's flag is
// left alone. Flags never outlive the transaction either way (settle purges ctl).
export async function withFlag(k, fn) {
  await sqlRun(`INSERT OR IGNORE INTO ctl VALUES (?)`, [k]);
  const fresh = rowsModified() > 0;
  try { return await fn(); }
  finally { if (fresh) await sqlRun(`DELETE FROM ctl WHERE k=?`, [k]).catch(() => {}); }
}

// ── Settle: drain the trigger queues before COMMIT ────────────────────────────
// One `pending` query per pass; settlers can queue more work (a rule deleting a tab
// queues a close), hence passes. Hitting the cap means a trigger/settler feedback loop.
// The purge always runs: queue rows must never survive the transaction.
const SETTLE_PASSES = 5;
const settleHooks = { rules: null, badge: null };
export function onSettle(hooks) { Object.assign(settleHooks, hooks); }

// The DB queue is held while Chrome calls run, so none may hang it
const chromeCall = p => Promise.race([p.catch(() => {}), new Promise(r => setTimeout(r, 3000))]);

async function settleOrder() {
  try { await sqlExec(SETTLE_ORDER_SQL); }
  catch (e) { await sqlExec(`DELETE FROM q_ord; DELETE FROM ctl WHERE k='renumbering';`); throw e; }
}

// Rows are already deleted, so the resulting Chrome events find no node and no-op.
// Tabs close before windows: an emptied window closes itself, windows.remove is the
// fallback. A batch tabs.remove fails whole on one bad id, hence the per-tab retry.
async function settleClose() {
  await sqlExec(CLOSE_PRUNE_SQL);
  const q = await sqlQuery(`SELECT node_type, chrome_id FROM q_close`);
  const ungroup = (await sqlQuery(`SELECT chrome_id FROM q_ungroup`)).map(r => r.chrome_id);
  await sqlExec(`DELETE FROM q_close; DELETE FROM q_ungroup;`);
  const tabs = q.filter(r => r.node_type === 'tab').map(r => r.chrome_id);
  if (tabs.length) await chromeCall(chrome.tabs.remove(tabs).catch(() =>
    Promise.all(tabs.map(id => chrome.tabs.remove(id).catch(() => {})))));
  for (const w of q.filter(r => r.node_type === 'win')) await chromeCall(chrome.windows.remove(w.chrome_id));
  if (ungroup.length) await chromeCall(chrome.tabs.ungroup(ungroup).catch(() =>
    Promise.all(ungroup.map(id => chrome.tabs.ungroup(id).catch(() => {})))));
}

async function settleRules() {
  const ids = (await sqlQuery(`SELECT id FROM q_rules WHERE id IN (SELECT id FROM node)`)).map(r => r.id);
  await sqlExec(`DELETE FROM q_rules`);
  if (!settleHooks.rules) return;
  await withFlag('rules_running', async () => {
    for (const id of ids) {
      if ((await sqlQuery(`SELECT 1 FROM node WHERE id=?`, [id])).length) await settleHooks.rules(id);
    }
  });
}

async function settleBadge() {
  await sqlExec(`DELETE FROM ctl WHERE k='badge'`);
  await settleHooks.badge?.();
}

const SETTLERS = [
  [['ord'], settleOrder],
  [['close', 'ungroup'], settleClose],
  [['rules'], settleRules],
  [['badge'], settleBadge],
];

async function settle() {
  try {
    for (let pass = 0; ; pass++) {
      const keys = new Set((await sqlQuery(`SELECT k FROM pending`)).map(r => r.k));
      if (!keys.size) break;
      if (pass === SETTLE_PASSES) {
        console.error('TabSQL settle: pass cap hit, still pending:', [...keys]);
        break;
      }
      for (const [ks, fn] of SETTLERS) {
        if (ks.some(k => keys.has(k))) await fn().catch(e => console.error(`${fn.name}:`, e));
      }
    }
  } catch (e) { console.error('settle:', e); }
  finally { await sqlExec(PURGE_SQL).catch(e => console.error('settle purge:', e)); }
}

// LRU of prepared statements
const STMT_CACHE_MAX = 64;
const stmtCache = new Map();

async function prepared(sql) {
  let stmt = stmtCache.get(sql);
  if (stmt) {
    stmtCache.delete(sql);
  } else {
    // unscoped: the statement outlives the iterator; only the first statement is used
    for await (const s of sqlite3.statements(db, sql, { unscoped: true })) { stmt = s; break; }
    if (!stmt) return null;
    if (stmtCache.size >= STMT_CACHE_MAX) {
      const [oldSql, old] = stmtCache.entries().next().value;
      stmtCache.delete(oldSql);
      await sqlite3.finalize(old);
    }
  }
  stmtCache.set(sql, stmt);
  return stmt;
}

// bind_collection skips undefined values, keeping the previous binding: clear after use
async function runStmt(sql, params, onRow) {
  const stmt = await prepared(sql);
  if (!stmt) return;
  try {
    sqlite3.bind_collection(stmt, params);
    const cols = onRow && sqlite3.column_names(stmt);
    for (;;) {
      let rc = sqlite3.step_asap(stmt);
      if (typeof rc !== 'number') rc = await rc;
      if (rc !== SQLite.SQLITE_ROW) break;
      if (onRow) {
        const row = sqlite3.row(stmt), o = {};
        for (let i = 0; i < cols.length; i++) o[cols[i]] = row[i];
        onRow(o);
      }
    }
  } finally {
    await sqlite3.reset(stmt).catch(() => {});
    sqlite3.clear_bindings(stmt);
  }
}

export async function sqlQuery(sql, params = []) {
  const rows = [];
  await runStmt(sql, params, r => rows.push(r));
  return rows;
}

export function sqlRun(sql, params = []) {
  return runStmt(sql, params, null);
}

export async function sqlInsert(sql, params = []) {
  await sqlRun(sql, params);
  return (await sqlQuery('SELECT last_insert_rowid() AS id'))[0].id;
}

export async function sqlExec(sql) {
  await sqlite3.exec(db, sql);
}

// Nested inside withDb's transaction, so a savepoint rather than BEGIN
export async function inTransaction(fn) {
  await sqlExec('SAVEPOINT tx');
  try { await fn(); await sqlExec('RELEASE tx'); }
  catch (e) { await sqlExec('ROLLBACK TO tx; RELEASE tx'); throw e; }
}

// win_rect ("left_top_width_height") for a Chrome window; null while minimized or
// fullscreen, whose reported bounds aren't geometry worth restoring.
export const winRect = w =>
  w.state === 'minimized' || w.state === 'fullscreen' ? null : `${w.left}_${w.top}_${w.width}_${w.height}`;

// windows.create bounds from a win node's saved win_rect; {} when absent or garbled.
export async function winBounds(winNodeId) {
  const rect = (await sqlQuery(`SELECT win_rect FROM node WHERE id=?`, [winNodeId]))[0]?.win_rect;
  const [left, top, width, height] = String(rect ?? '').split('_').map(Number);
  return [left, top, width, height].every(Number.isFinite) && width > 0 && height > 0
    ? { left, top, width, height } : {};
}

export function buildSearchWhere(q) {
  const terms = parseSearchTerms(q);
  const clauses = [], params = [];
  for (const t of terms) {
    const like = `%${t.value}%`;
    switch (t.field) {
      case 'title':
      case 'url':
      case 'domain':
        clauses.push(t.field + ' LIKE ?'); params.push(like); break;
      case 'note':
      case 'note_text':
        clauses.push('note_text LIKE ?'); params.push(like); break;
      case 'label':
      case 'tag':
        clauses.push('id IN (SELECT nt.node_id FROM node_tag nt JOIN tag t2 ON t2.id=nt.tag_id WHERE t2.name LIKE ?)');
        params.push(like); break;
      // Only win nodes are matched by title; the term then yields each such window and its
      // whole subtree (nested windows included). Other terms AND-narrow that set.
      case 'win':
        clauses.push(`id IN (WITH RECURSIVE w(id) AS (
                               SELECT id FROM node WHERE node_type='win' AND title LIKE ?
                               UNION SELECT n.id FROM node n JOIN w ON n.parent_id = w.id
                             ) SELECT id FROM w)`);
        params.push(like); break;
      // nodes open at a browser restart: last | prev | any (every retained one) | <boot id>
      case 'boot': {
        const v = t.value.toLowerCase();
        const which = v === 'last' ? '(SELECT MAX(id) FROM boot)'
                    : v === 'prev' ? '(SELECT id FROM boot ORDER BY id DESC LIMIT 1 OFFSET 1)'
                    : null;
        if (v === 'any') clauses.push('id IN (SELECT node_id FROM boot_node)');
        else if (which) clauses.push(`id IN (SELECT node_id FROM boot_node WHERE boot_id = ${which})`);
        else if (/^\d+$/.test(v)) { clauses.push('id IN (SELECT node_id FROM boot_node WHERE boot_id = ?)'); params.push(+v); }
        else clauses.push('0');
        break;
      }
      case 'id': {
        const ids = t.value.split(',').map(Number).filter(Number.isInteger);
        clauses.push(ids.length ? `id IN (${ids.map(() => '?').join(',')})` : '0');
        params.push(...ids); break;
      }
      default:
        clauses.push('(title LIKE ? OR url LIKE ? OR note_text LIKE ?)');
        params.push(like, like, like);
    }
  }
  return { where: clauses.length ? clauses.join(' AND ') : '1=1', params };
}


async function applySchema() {
  await sqlExec(SCHEMA_SQL);
  // Migration: add order_by; seeds from position on first run only (try fails if column exists)
  try {
    await sqlExec(`ALTER TABLE node ADD COLUMN order_by INTEGER NOT NULL DEFAULT 0`);
    await sqlExec(`UPDATE node SET order_by = position`);
  } catch {}
  await sqlExec(SESSION_MIGRATION_SQL);
  const tagSql = (await sqlQuery(`SELECT sql FROM sqlite_master WHERE name='node_tag'`))[0]?.sql ?? '';
  if (!/REFERENCES/i.test(tagSql)) await sqlExec(FK_MIGRATION_SQL);
  if (!(await sqlQuery(`SELECT 1 FROM pragma_table_xinfo('action_rule') WHERE name='delay_secs'`)).length) {
    await sqlExec(ACTION_DELAY_MIGRATION_SQL);
  }
  await sqlExec(INDEX_SQL);
  await sqlExec(NODE_TOUCH_SQL);

  const count = (await sqlQuery('SELECT COUNT(*) c FROM quick_query'))[0]?.c ?? 0;
  if (+count === 0) await seedDefaultQueries();
}

export const NEXT_ROOT_ORDER = `(SELECT COALESCE(MAX(order_by),-1)+1 FROM node WHERE parent_id IS NULL)`;

export function rowsModified() {
  return sqlite3.changes(db);
}

export async function cfgNum(key, def) {
  const v = (await sqlQuery(`SELECT value FROM config WHERE key=?`, [key]))[0]?.value;
  return v != null && v !== '' && !isNaN(+v) ? +v : def;
}

// Re-pack order_by to 0..n-1 now rather than at settle, for handlers that read packed
// order (DFS paths, neighbours) before returning: the given parents (null = the root
// level; no argument = every parent) plus whatever the triggers already queued.
// Honours splice keys, ties by id.
export async function renumberOrderBy(parentIds = null) {
  if (parentIds) {
    const pids = parentIds.map(p => { const n = Math.trunc(+p); return p == null || !Number.isFinite(n) ? null : n; });
    await sqlRun(`INSERT OR IGNORE INTO q_ord SELECT value FROM json_each(?)`, [JSON.stringify(pids)]);
  } else {
    await sqlExec(`INSERT OR IGNORE INTO q_ord SELECT DISTINCT parent_id FROM node`);
  }
  await settleOrder();
}

// Ids of everything under a win node, not descending into nested wins — the set
// node_tree gives for win_node_id = idExpr, without recursing the whole tree.
export const winSubtree = idExpr => `
  WITH RECURSIVE ws(id, node_type) AS (
    SELECT id, node_type FROM node WHERE parent_id = ${idExpr}
    UNION ALL
    SELECT n.id, n.node_type FROM node n JOIN ws ON n.parent_id = ws.id WHERE ws.node_type != 'win'
  ) SELECT id FROM ws`;

// Open tab chrome ids under a win node in DFS tree order, not descending into nested wins.
// The invariant TabSQL-side moves maintain: this equals the window's strip order.
export async function treeTabOrder(winId) {
  return (await sqlQuery(`
    WITH RECURSIVE d(id, node_type, is_open, chrome_id, path) AS (
      SELECT id, node_type, is_open, chrome_id, ${seg('order_by')} FROM node WHERE parent_id=?
      UNION ALL
      SELECT n.id, n.node_type, n.is_open, n.chrome_id, d.path || '/' || ${seg('n.order_by')}
      FROM node n JOIN d ON n.parent_id = d.id WHERE d.node_type != 'win'
    ) SELECT chrome_id FROM d WHERE node_type='tab' AND is_open=1 AND chrome_id IS NOT NULL ORDER BY path`,
    [winId])).map(r => r.chrome_id);
}

// Where the tree puts a node in Chrome: its nearest win ancestor (id, chrome_id) and nearest
// live group ancestor below that win (chrome_id, -1 = none, as tabs.Tab.groupId), and whether
// a pinned tab sits between it and the win (pin_anc: pinned tabs never parent tabs).
export async function treePlacement(nodeId) {
  return (await sqlQuery(`
    WITH RECURSIVE anc(id, node_type, chrome_id, parent_id, d, is_pinned) AS (
      SELECT id, node_type, chrome_id, parent_id, 0, is_pinned FROM node WHERE id=:id
      UNION ALL
      SELECT n.id, n.node_type, n.chrome_id, n.parent_id, a.d + 1, n.is_pinned FROM node n JOIN anc a ON n.id = a.parent_id
      WHERE a.node_type != 'win' OR a.d = 0
    )
    SELECT (SELECT id FROM anc WHERE node_type='win' AND d > 0) AS win_id,
           (SELECT chrome_id FROM anc WHERE node_type='win' AND d > 0) AS win_chrome_id,
           COALESCE((SELECT chrome_id FROM anc WHERE node_type='group' AND chrome_id IS NOT NULL AND d > 0
                     ORDER BY d LIMIT 1), -1) AS group_chrome_id,
           (SELECT id FROM anc WHERE node_type='group' AND chrome_id IS NOT NULL AND d > 0
                     ORDER BY d LIMIT 1) AS group_id,
           EXISTS (SELECT 1 FROM anc WHERE node_type='tab' AND is_pinned=1 AND d > 0) AS pin_anc`,
    { ':id': nodeId }))[0];
}

// Returns [{id, chrome_id}] for all open, chrome-tracked descendants in DFS tree order
export async function getRecursiveOpenChildren(nodeId) {
  return await sqlQuery(`
    WITH RECURSIVE d(id, chrome_id, is_open, node_type, path) AS (
      SELECT id, chrome_id, is_open, node_type, ${seg('order_by')} FROM node WHERE parent_id=?
      UNION ALL
      SELECT n.id, n.chrome_id, n.is_open, n.node_type, d.path || '/' || ${seg('n.order_by')}
      FROM node n JOIN d ON n.parent_id = d.id
    )
    SELECT id, chrome_id FROM d
    WHERE is_open=1 AND chrome_id IS NOT NULL AND node_type='tab'
    ORDER BY path
  `, [nodeId]);
}

// Walks the parent chain to find the containing win node's chrome_id
export async function getWinChromeId(nodeId) {
  const row = (await sqlQuery(`
    WITH RECURSIVE anc(id, node_type, chrome_id, parent_id) AS (
      SELECT id, node_type, chrome_id, parent_id FROM node WHERE id=?
      UNION ALL
      SELECT n.id, n.node_type, n.chrome_id, n.parent_id FROM node n JOIN anc ON n.id=anc.parent_id
    )
    SELECT chrome_id FROM anc WHERE node_type='win' AND chrome_id IS NOT NULL LIMIT 1
  `, [nodeId]))[0];
  return row?.chrome_id ?? null;
}

export async function seedDefaultQueries() {
  for (const [i, q] of DEFAULT_QUICK_QUERIES.entries()) {
    await sqlInsert(
      'INSERT INTO quick_query (label, sql, position, is_default) VALUES (?,?,?,1)',
      [q.label, q.sql, i]
    );
  }
}
