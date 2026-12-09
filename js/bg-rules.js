import {
  sqlQuery, sqlRun, sqlExec, sqlInsert, rowsModified,
  buildSearchWhere, renumberOrderBy, bgState, NEXT_ROOT_ORDER,
} from './bg-db.js';

// Fills TEMP TABLE tmp_rule_match(id) with node ids matching the rule condition.
// SQL conditions must yield an `id` column; a failing condition matches nothing.
const bareSql = s => String(s ?? '').replace(/;+\s*$/, '');

// nodeId narrows the match to one node inside the condition query itself, so a per-tab
// auto run doesn't evaluate the condition over the whole table.
async function matchRule(rule, nodeId = null) {
  await sqlExec(`DROP TABLE IF EXISTS tmp_rule_match; CREATE TEMP TABLE tmp_rule_match (id INTEGER PRIMARY KEY);`);
  const only = nodeId == null ? '' : ` AND id = ${Math.trunc(+nodeId)}`;
  try {
    if (rule.condition_type === 'search') {
      const { where, params } = buildSearchWhere(rule.condition);
      await sqlRun(`INSERT OR IGNORE INTO tmp_rule_match SELECT id FROM node WHERE (${where})${only}`, params);
    } else {
      await sqlRun(`INSERT OR IGNORE INTO tmp_rule_match SELECT id FROM (${bareSql(rule.condition)}) WHERE 1${only}`);
    }
  } catch { return false; }
  return true;
}

let autoRules = null;
export function invalidateAutoRules() { autoRules = null; }
const getAutoRules = async () =>
  autoRules ??= await sqlQuery(`SELECT * FROM action_rule WHERE is_auto=1 ORDER BY position, id`);

// Finds the target window by title (config.window_name), creating it as a saved,
// closed root-level window when absent. Numeric target_win_id is the legacy fallback
// for rules saved before named targets existed.
async function resolveTargetWin(cfg) {
  if (!cfg.window_name) return cfg.target_win_id ?? null;
  const row = (await sqlQuery(
    `SELECT id FROM node WHERE node_type='win' AND title=? ORDER BY is_open DESC, updated_at DESC LIMIT 1`,
    [cfg.window_name]
  ))[0];
  if (row) return row.id;
  return await sqlInsert(
    `INSERT INTO node (node_type, title, is_open, is_saved, parent_id, order_by)
     VALUES ('win', ?, 0, 1, NULL, ${NEXT_ROOT_ORDER})`,
    [cfg.window_name]
  );
}

// Chrome-moves open tabs (chrome ids, in order) into the win node's window. A closed
// win node is reopened around the first tab via windows.create({tabId}) — its own
// saved children stay closed. The win node is bound before onWindowCreated runs
// (it queues behind this handler), so no duplicate win row appears.
export async function chromeMoveIntoWin(winId, tabChromeIds) {
  if (!tabChromeIds.length) return;
  let winChromeId = (await sqlQuery(`SELECT chrome_id FROM node WHERE id=? AND is_open=1`, [winId]))[0]?.chrome_id;
  let rest = tabChromeIds;
  if (!winChromeId) {
    const [first, ...others] = tabChromeIds;
    rest = others;
    bgState.movingTabIds.set(first, Date.now());
    const win = await chrome.windows.create({ tabId: first });
    winChromeId = win.id;
    await sqlRun(
      `UPDATE node SET is_open=1, chrome_id=?, relicons=?, win_rect=? WHERE id=?`,
      [win.id, win.type ?? 'normal', `${win.left}_${win.top}_${win.width}_${win.height}`, winId]
    );
  }
  for (const cid of rest) {
    bgState.movingTabIds.set(cid, Date.now());
    try { await chrome.tabs.move(cid, { windowId: winChromeId, index: -1 }); } catch {}
  }
}

const ACTIONS = {
  async add_tag(cfg) {
    if (!cfg.tag_id) return 0;
    await sqlRun(`INSERT OR IGNORE INTO node_tag (node_id, tag_id) SELECT id, ? FROM tmp_rule_match`, [cfg.tag_id]);
    return await rowsModified();
  },

  // Deletes matched subtrees (like delete_node) after the optional age gate, closing
  // any open Chrome tabs/windows they contain. DB rows are removed first so the
  // resulting Chrome close events find nothing and no-op.
  async delete(cfg) {
    const days = +(cfg.delay_days ?? 0);
    if (days > 0) {
      await sqlRun(
        `DELETE FROM tmp_rule_match WHERE id NOT IN (SELECT id FROM node WHERE updated_at <= datetime('now', ?))`,
        [`-${days} days`]
      );
    }
    const count = (await sqlQuery(`SELECT COUNT(*) c FROM tmp_rule_match`))[0].c;
    if (!count) return 0;
    await sqlExec(`
      DROP TABLE IF EXISTS tmp_doomed;
      CREATE TEMP TABLE tmp_doomed AS
        WITH RECURSIVE d(id) AS (
          SELECT id FROM tmp_rule_match
          UNION
          SELECT n.id FROM node n JOIN d ON n.parent_id = d.id
        ) SELECT id FROM d;
    `);
    await sqlExec(`
      DELETE FROM node_tag     WHERE node_id     IN (SELECT id FROM tmp_doomed);
      DELETE FROM win_auto_tag WHERE win_node_id IN (SELECT id FROM tmp_doomed);
    `);
    const closers = (await sqlQuery(`
      DELETE FROM node WHERE id IN (SELECT id FROM tmp_doomed)
      RETURNING node_type, chrome_id, is_open`
    )).filter(r => r.is_open && r.chrome_id);
    await sqlExec(`DROP TABLE tmp_doomed`);
    for (const w of closers.filter(r => r.node_type === 'win')) {
      try { await chrome.windows.remove(w.chrome_id); } catch {}
    }
    const tabIds = closers.filter(r => r.node_type === 'tab').map(r => r.chrome_id);
    if (tabIds.length) { try { await chrome.tabs.remove(tabIds); } catch {} }
    return count;
  },

  // Moves matched tabs under the named window. Descendants of a moved tab are
  // spliced onto its former parent (looping one hop at a time handles chains of
  // matched ancestors). Moved tabs keep their relative order, appended after the
  // target's existing children. If any moved tab is open and the target window is
  // closed, the window is reopened around the first such tab — without opening the
  // window's own saved children — and the rest are chrome-moved into it.
  async move(cfg) {
    const winId = await resolveTargetWin(cfg);
    if (winId == null) return 0;
    await sqlRun(
      `DELETE FROM tmp_rule_match WHERE id NOT IN
         (SELECT id FROM node WHERE node_type='tab' AND parent_id IS NOT ? AND id != ?)`,
      [winId, winId]
    );
    const moved = await sqlQuery(`
      SELECT n.id, n.parent_id, n.chrome_id, n.is_open
      FROM node n JOIN tmp_rule_match m ON m.id = n.id ORDER BY n.order_by, n.id`);
    if (!moved.length) return 0;

    do {
      await sqlRun(`
        UPDATE node SET parent_id = (SELECT p.parent_id FROM node p WHERE p.id = node.parent_id)
        WHERE parent_id IN (SELECT id FROM tmp_rule_match)
          AND id NOT IN (SELECT id FROM tmp_rule_match)`);
    } while (await rowsModified());

    const base = (await sqlQuery(
      `SELECT COALESCE(MAX(order_by),-1)+1 b FROM node
       WHERE parent_id=? AND id NOT IN (SELECT id FROM tmp_rule_match)`, [winId]
    ))[0].b;
    await sqlExec(`
      DROP TABLE IF EXISTS tmp_rank;
      CREATE TEMP TABLE tmp_rank AS
        SELECT n.id, ROW_NUMBER() OVER (ORDER BY n.order_by, n.id) - 1 rk
        FROM node n JOIN tmp_rule_match m ON m.id = n.id;
      UPDATE node SET parent_id = ${Math.trunc(+winId)},
        order_by = ${Math.trunc(+base)} + (SELECT rk FROM tmp_rank r WHERE r.id = node.id)
      WHERE id IN (SELECT id FROM tmp_rank);
      DROP TABLE tmp_rank;
    `);
    await renumberOrderBy([...new Set([winId, ...moved.map(t => t.parent_id)])]);
    await chromeMoveIntoWin(winId, moved.filter(t => t.is_open && t.chrome_id).map(t => t.chrome_id));
    return moved.length;
  },

  async save_on_close() {
    await sqlRun(`
      UPDATE node SET is_saved=1
      WHERE id IN (SELECT id FROM tmp_rule_match) AND node_type='tab' AND is_saved=0`);
    return await rowsModified();
  },
};

export async function executeActionRule(rule) {
  if (!await matchRule(rule)) return 0;
  const cfg = rule.config ? JSON.parse(rule.config) : {};
  const count = ACTIONS[rule.action_type] ? await ACTIONS[rule.action_type](cfg) : 0;
  await sqlExec(`DROP TABLE IF EXISTS tmp_rule_match`);
  return count;
}

// Runs every is_auto rule against ONE node — called on tab create and on url/title
// refresh, so auto rules fire as tabs appear/change instead of only via "run all".
// The match set is narrowed to nodeId so each action's batch SQL touches nothing else;
// save_on_close therefore marks the tab while it is still open. Stops early if an
// action (delete/move) removed the node.
export async function applyAutoRules(nodeId) {
  let count = 0;
  for (const rule of await getAutoRules()) {
    if (!await matchRule(rule, nodeId)) continue;
    if (!(await sqlQuery(`SELECT 1 FROM tmp_rule_match LIMIT 1`)).length) continue;
    try {
      const cfg = rule.config ? JSON.parse(rule.config) : {};
      count += ACTIONS[rule.action_type] ? await ACTIONS[rule.action_type](cfg) : 0;
    } catch {}
    if (!(await sqlQuery(`SELECT 1 FROM node WHERE id=?`, [nodeId])).length) break;
  }
  await sqlExec(`DROP TABLE IF EXISTS tmp_rule_match`);
  return count;
}
