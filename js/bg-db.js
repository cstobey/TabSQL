import { parseSearchTerms } from './common.js';
import SQLiteESMFactory from '../lib/wa-sqlite/dist/wa-sqlite-async.mjs';
import * as SQLite from '../lib/wa-sqlite/src/sqlite-api.js';
import { IDBMirrorVFS } from '../lib/wa-sqlite/src/examples/IDBMirrorVFS.js';
import { MemoryVFS } from '../lib/wa-sqlite/src/examples/MemoryVFS.js';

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
  await sqlExec(`PRAGMA locking_mode=exclusive; PRAGMA synchronous=normal; PRAGMA temp_store=memory;`);
  const fresh = !(await sqlQuery(`SELECT 1 FROM sqlite_master WHERE name='node'`)).length;
  await sqlExec('BEGIN');
  try {
    if (fresh) await importLegacy(module);
    await applySchema();
  } finally { await sqlExec('COMMIT'); }
  await installDirtyTracking();
}

// ── Change feed for the sidebar ──────────────────────────────────────────────
// Connection-local TEMP triggers record which node rows the sidebar must re-read:
// rows whose rendered columns changed, parents whose child_count changed, and rows
// whose is_dup flipped (a url's count crossing 1↔2). Tag renames/recolors set a flag
// instead (every chip of that tag changes). withDb drains this before COMMIT.
const RENDERED_COLS = ['parent_id', 'order_by', 'node_type', 'is_collapsed', 'is_open', 'is_saved',
  'is_pinned', 'chrome_id', 'title', 'url', 'favicon_url', 'note_text', 'relicons', 'updated_at'];
const MAX_PUSH_IDS = 500;

async function installDirtyTracking() {
  await sqlExec(`
    CREATE TEMP TABLE IF NOT EXISTS dirty (id INTEGER PRIMARY KEY, removed INTEGER NOT NULL);
    CREATE TEMP TABLE IF NOT EXISTS dirty_tags (k INTEGER PRIMARY KEY);

    CREATE TEMP TRIGGER IF NOT EXISTS dirty_node_ins AFTER INSERT ON main.node BEGIN
      INSERT OR REPLACE INTO dirty VALUES (NEW.id, 0);
      INSERT OR IGNORE INTO dirty SELECT NEW.parent_id, 0 WHERE NEW.parent_id IS NOT NULL;
      INSERT OR IGNORE INTO dirty SELECT id, 0 FROM main.node
        WHERE url = NEW.url AND (SELECT COUNT(*) FROM main.node WHERE url = NEW.url) = 2;
    END;

    CREATE TEMP TRIGGER IF NOT EXISTS dirty_node_del AFTER DELETE ON main.node BEGIN
      INSERT OR REPLACE INTO dirty VALUES (OLD.id, 1);
      INSERT OR IGNORE INTO dirty SELECT OLD.parent_id, 0 WHERE OLD.parent_id IS NOT NULL;
      INSERT OR IGNORE INTO dirty SELECT id, 0 FROM main.node
        WHERE url = OLD.url AND (SELECT COUNT(*) FROM main.node WHERE url = OLD.url) = 1;
    END;

    CREATE TEMP TRIGGER IF NOT EXISTS dirty_node_upd AFTER UPDATE ON main.node
    WHEN ${RENDERED_COLS.map(c => `NEW.${c} IS NOT OLD.${c}`).join(' OR ')}
    BEGIN
      INSERT OR IGNORE INTO dirty VALUES (NEW.id, 0);
      INSERT OR IGNORE INTO dirty SELECT p, 0 FROM (SELECT OLD.parent_id p UNION SELECT NEW.parent_id)
        WHERE p IS NOT NULL AND OLD.parent_id IS NOT NEW.parent_id;
      INSERT OR IGNORE INTO dirty SELECT id, 0 FROM main.node
        WHERE OLD.url IS NOT NEW.url AND url = OLD.url AND (SELECT COUNT(*) FROM main.node WHERE url = OLD.url) = 1;
      INSERT OR IGNORE INTO dirty SELECT id, 0 FROM main.node
        WHERE OLD.url IS NOT NEW.url AND url = NEW.url AND (SELECT COUNT(*) FROM main.node WHERE url = NEW.url) = 2;
    END;

    CREATE TEMP TRIGGER IF NOT EXISTS dirty_node_tag_ins AFTER INSERT ON main.node_tag BEGIN
      INSERT OR IGNORE INTO dirty VALUES (NEW.node_id, 0);
    END;
    CREATE TEMP TRIGGER IF NOT EXISTS dirty_node_tag_del AFTER DELETE ON main.node_tag BEGIN
      INSERT OR IGNORE INTO dirty VALUES (OLD.node_id, 0);
    END;
    CREATE TEMP TRIGGER IF NOT EXISTS dirty_tag_upd AFTER UPDATE ON main.tag BEGIN
      INSERT OR IGNORE INTO dirty_tags VALUES (1);
    END;
  `);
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
// work still commits when the handler throws, as it always has.
let dbQueue = Promise.resolve();
export function withDb(fn) {
  const run = dbQueue.then(async () => {
    await ensureDb();
    await sqlExec('BEGIN');
    let changes = null;
    try { return await fn(); }
    finally {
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

export function extractDomain(url) {
  if (!url) return null;
  try { return new URL(url).hostname || null; } catch { return null; }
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
  await sqlExec(`
    CREATE TABLE IF NOT EXISTS node (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      parent_id      INTEGER REFERENCES node(id),
      node_type      TEXT    NOT NULL,
      position       INTEGER NOT NULL DEFAULT 0,
      is_collapsed   INTEGER NOT NULL DEFAULT 0,
      is_open        INTEGER NOT NULL DEFAULT 0,
      is_saved       INTEGER NOT NULL DEFAULT 0,
      is_pinned      INTEGER NOT NULL DEFAULT 0,
      order_by       INTEGER NOT NULL DEFAULT 0,
      chrome_id      INTEGER DEFAULT NULL,
      title          TEXT,
      url            TEXT,
      domain         TEXT,
      favicon_url    TEXT,
      note_text      TEXT,
      color_active   TEXT,
      color_saved    TEXT,
      relicons       TEXT,
      win_rect       TEXT,
      created_at     TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at     TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_type   ON node (node_type);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_chrome_type_uniq ON node (node_type, chrome_id) WHERE chrome_id IS NOT NULL;
    DROP VIEW IF EXISTS tab_flat;
    DROP VIEW IF EXISTS window_summary;
    DROP VIEW IF EXISTS node_tree;
    CREATE VIEW node_tree AS
      WITH RECURSIVE tree(id, node_type, level, win_node_id, group_node_id) AS (
        SELECT id, node_type, 1, NULL, NULL
        FROM node WHERE parent_id IS NULL
        UNION ALL
        SELECT n.id, n.node_type,
               t.level + 1,
               CASE WHEN t.node_type = 'win' THEN t.id ELSE t.win_node_id END,
               CASE WHEN t.node_type = 'group' THEN t.id ELSE t.group_node_id END
        FROM node n JOIN tree t ON n.parent_id = t.id
      )
      SELECT n.*, t.level, t.win_node_id, t.group_node_id
      FROM node n JOIN tree t ON n.id = t.id;
    CREATE VIEW tab_flat AS
      SELECT n.id, n.node_type, n.title, n.url, n.favicon_url,
             n.is_open, n.is_saved, n.is_collapsed, n.position,
             n.color_active, n.color_saved,
             p.id AS parent_id, p.title AS parent_title, p.node_type AS parent_type,
             n.created_at, n.updated_at
      FROM node n LEFT JOIN node p ON n.parent_id = p.id
      WHERE n.node_type = 'tab';
    CREATE VIEW window_summary AS
      SELECT w.id, w.node_type,
             COALESCE(w.title, 'Untitled') AS title,
             w.is_open, w.is_saved, w.is_collapsed, w.win_rect,
             COUNT(t.id) AS tab_count, COALESCE(SUM(t.is_open), 0) AS open_tab_count
      FROM node w
      LEFT JOIN node_tree t ON t.win_node_id = w.id AND t.node_type = 'tab'
      WHERE w.node_type = 'win'
      GROUP BY w.id;
    CREATE TABLE IF NOT EXISTS quick_query (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      label      TEXT    NOT NULL,
      sql        TEXT    NOT NULL,
      position   INTEGER NOT NULL DEFAULT 0,
      is_default INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_qquery_pos ON quick_query (position);
    CREATE TABLE IF NOT EXISTS tag (
      id    INTEGER PRIMARY KEY AUTOINCREMENT,
      name  TEXT NOT NULL UNIQUE,
      color TEXT NOT NULL DEFAULT '#7c9ef8'
    );
    CREATE TABLE IF NOT EXISTS node_tag (
      node_id INTEGER NOT NULL,
      tag_id  INTEGER NOT NULL,
      PRIMARY KEY (node_id, tag_id)
    );
    CREATE TABLE IF NOT EXISTS win_auto_tag (
      win_node_id INTEGER NOT NULL,
      tag_id      INTEGER NOT NULL,
      PRIMARY KEY (win_node_id, tag_id)
    );
    CREATE TABLE IF NOT EXISTS action_rule (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      name           TEXT NOT NULL,
      action_type    TEXT NOT NULL,
      condition_type TEXT NOT NULL,
      condition      TEXT NOT NULL,
      config         TEXT,
      is_auto        INTEGER NOT NULL DEFAULT 0,
      position       INTEGER NOT NULL DEFAULT 0,
      created_at     TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS config (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
  // Migration: add order_by; seeds from position on first run only (try fails if column exists)
  try {
    await sqlExec(`ALTER TABLE node ADD COLUMN order_by INTEGER NOT NULL DEFAULT 0`);
    await sqlExec(`UPDATE node SET order_by = position`);
  } catch {}

  // chrome_id lookups always filter node_type too, so idx_chrome_type_uniq covers them
  await sqlExec(`
    DROP INDEX IF EXISTS idx_parent;
    DROP INDEX IF EXISTS idx_chrome;
    CREATE INDEX IF NOT EXISTS idx_parent_order ON node (parent_id, order_by);
    CREATE INDEX IF NOT EXISTS idx_url          ON node (url);
    CREATE INDEX IF NOT EXISTS idx_node_tag_tag ON node_tag (tag_id);
  `);

  // Migration: the former single 'session' root is gone; its children become roots
  await sqlExec(`
    UPDATE node SET parent_id=NULL WHERE parent_id IN (SELECT id FROM node WHERE node_type='session');
    DELETE FROM node_tag WHERE node_id IN (SELECT id FROM node WHERE node_type='session');
    DELETE FROM node WHERE node_type='session';
  `);

  // updated_at tracks meaningful change only. Chrome-mirror churn (position, chrome_id,
  // favicon, win_rect, collapse) and renumbering (order_by) don't count; user moves
  // that only touch order_by set updated_at explicitly, which this trigger respects.
  await sqlExec(`
    DROP TRIGGER IF EXISTS node_touch;
    CREATE TRIGGER node_touch AFTER UPDATE ON node
    WHEN NEW.updated_at IS OLD.updated_at AND (
         NEW.parent_id    IS NOT OLD.parent_id    OR NEW.node_type   IS NOT OLD.node_type
      OR NEW.is_open      IS NOT OLD.is_open      OR NEW.is_saved    IS NOT OLD.is_saved
      OR NEW.is_pinned    IS NOT OLD.is_pinned    OR NEW.title       IS NOT OLD.title
      OR NEW.url          IS NOT OLD.url          OR NEW.note_text   IS NOT OLD.note_text
      OR NEW.color_active IS NOT OLD.color_active OR NEW.color_saved IS NOT OLD.color_saved)
    BEGIN
      UPDATE node SET updated_at = datetime('now') WHERE id = NEW.id;
    END;
  `);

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

// Re-pack order_by to 0..n-1 per parent (ties broken by id); pass parent ids to limit
// scope (null = the root level). Ranks are materialized first because an UPDATE's
// correlated subqueries see rows the same statement already modified.
export async function renumberOrderBy(parentIds = null) {
  let filter = '';
  if (parentIds) {
    const ids = parentIds.filter(p => p != null).map(p => Math.trunc(+p)).filter(Number.isFinite);
    const conds = [
      ...(ids.length ? [`parent_id IN (${ids.join(',')})`] : []),
      ...(parentIds.some(p => p == null) ? ['parent_id IS NULL'] : []),
    ];
    filter = `WHERE ${conds.join(' OR ') || '0'}`;
  }
  await sqlExec(`
    DROP TABLE IF EXISTS tmp_ord;
    CREATE TEMP TABLE tmp_ord AS
      SELECT id, order_by ob, ROW_NUMBER() OVER (PARTITION BY parent_id ORDER BY order_by, id) - 1 rk
      FROM node ${filter};
    UPDATE node SET order_by = (SELECT rk FROM tmp_ord WHERE tmp_ord.id = node.id)
      WHERE id IN (SELECT id FROM tmp_ord WHERE ob IS NOT rk);
    DROP TABLE tmp_ord;
  `);
}

// Ids of everything under a win node, not descending into nested wins — the set
// node_tree gives for win_node_id = idExpr, without recursing the whole tree.
export const winSubtree = idExpr => `
  WITH RECURSIVE ws(id, node_type) AS (
    SELECT id, node_type FROM node WHERE parent_id = ${idExpr}
    UNION ALL
    SELECT n.id, n.node_type FROM node n JOIN ws ON n.parent_id = ws.id WHERE ws.node_type != 'win'
  ) SELECT id FROM ws`;

// Returns [{id, chrome_id}] for all open, chrome-tracked descendants in DFS tree order
export async function getRecursiveOpenChildren(nodeId) {
  return await sqlQuery(`
    WITH RECURSIVE d(id, chrome_id, is_open, node_type, path) AS (
      SELECT id, chrome_id, is_open, node_type, printf('%08d', order_by) FROM node WHERE parent_id=?
      UNION ALL
      SELECT n.id, n.chrome_id, n.is_open, n.node_type, d.path || '/' || printf('%08d', n.order_by)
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
