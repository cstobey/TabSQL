import {
  sqlQuery, sqlRun, sqlExec, sqlInsert, rowsModified, withFlag,
  buildSearchWhere, renumberOrderBy, bgState, NEXT_ROOT_ORDER, winSubtree, winRect, winBounds,
  treeTabOrder, treePlacement,
} from './bg-db.js';
import { reconcileTabWindows } from './bg-sync.js';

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
  if (!cfg.window_name) {
    return (await sqlQuery(`SELECT id FROM node WHERE id=? AND node_type='win'`, [cfg.target_win_id ?? null]))[0]?.id ?? null;
  }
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

// Chrome-moves open tabs into the win node's window so the tab strip follows the
// tree: in DFS order, each lands right after the nearest preceding tree tab already
// in the window. A closed win node is reopened around the first tab via
// windows.create({tabId}) — its own saved children stay closed. The win node is bound
// before onWindowCreated runs (it queues behind this handler), so no duplicate win
// row appears. Exactly one move per tab: movingTabIds is single-use, so a second
// move's echo would be taken for a user drag and reparent the node.
export async function chromeMoveIntoWin(winId, tabChromeIds) {
  if (!tabChromeIds.length) return;
  const order = await treeTabOrder(winId);
  const rank = new Map(order.map((cid, i) => [cid, i]));
  const ids = [...tabChromeIds].sort((a, b) => (rank.get(a) ?? order.length) - (rank.get(b) ?? order.length));
  let winChromeId = (await sqlQuery(`SELECT chrome_id FROM node WHERE id=? AND is_open=1`, [winId]))[0]?.chrome_id;
  let rest = ids;
  if (!winChromeId) {
    const [first, ...others] = ids;
    rest = others;
    bgState.movingTabIds.set(first, Date.now());
    const win = await chrome.windows.create({ tabId: first, ...await winBounds(winId) })
      .catch(e => { bgState.movingTabIds.delete(first); throw e; });
    winChromeId = win.id;
    await sqlRun(
      `UPDATE node SET is_open=1, chrome_id=?, relicons=?, win_rect=COALESCE(?, win_rect) WHERE id=?`,
      [win.id, win.type ?? 'normal', winRect(win), winId]
    );
  }
  // cur mirrors the window's physical strip; Chrome's move is remove-then-insert, and
  // the returned index (pinned-tab clamping) is written back so later targets stay right.
  const cur = (await chrome.tabs.query({ windowId: winChromeId }).catch(() => [])).map(t => t.id);
  const pending = new Set(rest);
  const placed = id => cur.includes(id) && !pending.has(id);
  for (const cid of rest) {
    const at = cur.indexOf(cid);
    if (at >= 0) cur.splice(at, 1);
    const k = rank.get(cid);
    let pred = null;
    if (k != null) for (let i = k - 1; i >= 0 && pred == null; i--) if (placed(order[i])) pred = order[i];
    const index = k == null ? cur.length : pred == null ? 0 : cur.indexOf(pred) + 1;
    pending.delete(cid);
    if (at === index) { cur.splice(at, 0, cid); continue; }  // no move → no echo to absorb
    bgState.movingTabIds.set(cid, Date.now());
    try {
      const t = await chrome.tabs.move(cid, { windowId: winChromeId, index });
      cur.splice(t.index ?? index, 0, cid);
      // clamped back to where it was: no event will come to consume the sentinel, and a
      // stale one would swallow the user's next real drag of this tab
      if (at >= 0 && t.index === at) bgState.movingTabIds.delete(cid);
    } catch {
      bgState.movingTabIds.delete(cid);
      if (at >= 0) cur.splice(at, 0, cid);
    }
  }
  await syncTabGroups(winChromeId, ids);
  // Chrome may have clamped (pinned zone) or refused (popup window) a move: it wins, so the
  // tree follows wherever the tabs really are
  await reconcileTabWindows(ids, [winChromeId]);
}

// Chrome group membership follows the tree: each tab joins its nearest live group ancestor
// below the window, or leaves its group when it has none. A group node whose Chrome group
// is gone or in another window (the group itself was moved, or emptied by the moves above)
// gets a new Chrome group here, and the node is rebound before the old group's onRemoved
// runs, so that can't delete it. The resulting onUpdated/onMoved echoes find the tree
// already agreeing (chromeReparentTab) and change nothing.
async function syncTabGroups(winChromeId, tabChromeIds) {
  const live = new Map((await chrome.tabs.query({ windowId: winChromeId }).catch(() => [])).map(t => [t.id, t.groupId]));
  const want = new Map();  // group node id | null → tab chrome ids
  for (const cid of tabChromeIds) {
    if (!live.has(cid)) continue;
    const nodeId = (await sqlQuery(`SELECT id FROM node WHERE node_type='tab' AND chrome_id=?`, [cid]))[0]?.id;
    if (nodeId == null) continue;
    const gid = (await treePlacement(nodeId))?.group_id ?? null;
    want.set(gid, [...want.get(gid) ?? [], cid]);
  }
  for (const [gid, tabs] of want) {
    if (gid == null) {
      const grouped = tabs.filter(t => live.get(t) !== -1);
      if (grouped.length) await chrome.tabs.ungroup(grouped).catch(() => {});
      continue;
    }
    const g = (await sqlQuery(`SELECT chrome_id, title, color_active, is_collapsed FROM node WHERE id=?`, [gid]))[0];
    const cg = await chrome.tabGroups.get(g.chrome_id).catch(() => null);
    if (cg?.windowId === winChromeId) {
      const loose = tabs.filter(t => live.get(t) !== g.chrome_id);
      if (loose.length) await chrome.tabs.group({ groupId: g.chrome_id, tabIds: loose }).catch(() => {});
      continue;
    }
    const newId = await chrome.tabs.group({ tabIds: tabs, createProperties: { windowId: winChromeId } }).catch(() => null);
    if (newId == null) continue;
    await sqlRun(`UPDATE node SET chrome_id=? WHERE id=?`, [newId, gid]);
    await chrome.tabGroups.update(newId, {
      title: g.title ?? '', collapsed: !!g.is_collapsed, ...(g.color_active ? { color: g.color_active } : {}),
    }).catch(() => {});
  }
}

// TabSQL-side move (tree drag): the node's open tabs — itself and its descendants, not
// crossing nested wins — follow the tree into the strip of their tree window and its
// groups. A closed target window is reopened only when the moved subtree has open tabs, and
// only around them — its saved tabs stay closed; moving closed/saved nodes leaves it closed.
// A node left outside any window stays where it is in Chrome (divergence is legal).
export async function syncStripToTree(nodeId) {
  const p = await treePlacement(nodeId);
  if (!p?.win_id) return;
  const tabIds = (await sqlQuery(`
    WITH RECURSIVE s(id, node_type) AS (
      SELECT id, node_type FROM node WHERE id=? AND node_type != 'win'
      UNION ALL
      SELECT n.id, n.node_type FROM node n JOIN s ON n.parent_id = s.id WHERE s.node_type != 'win'
    ) SELECT n.chrome_id FROM s JOIN node n ON n.id = s.id
      WHERE n.node_type='tab' AND n.is_open=1 AND n.chrome_id IS NOT NULL`,
    [nodeId])).map(r => r.chrome_id);
  await chromeMoveIntoWin(p.win_id, tabIds);
}

// Drops matches that changed more recently than the rule's delay (delay_secs is the
// generated column built from the human-entered value + unit).
async function ageGate(rule) {
  if (!(rule.delay_secs > 0)) return;
  await sqlRun(
    `DELETE FROM tmp_rule_match WHERE id NOT IN (SELECT id FROM node WHERE updated_at <= datetime('now', ?))`,
    [`-${rule.delay_secs} seconds`]
  );
}

const ACTIONS = {
  // A deleted tag leaves rules pointing at nothing; the FK would reject the insert
  async add_tag(cfg) {
    if (!cfg.tag_id) return 0;
    await sqlRun(
      `INSERT OR IGNORE INTO node_tag (node_id, tag_id)
       SELECT id, :t FROM tmp_rule_match WHERE EXISTS (SELECT 1 FROM tag WHERE id = :t)`,
      { ':t': cfg.tag_id });
    return await rowsModified();
  },

  // Deletes matched subtrees (like delete_node) after the optional age gate; settle
  // closes any open Chrome tabs/windows they contained.
  async delete(cfg, rule) {
    await ageGate(rule);
    const count = (await sqlQuery(`SELECT COUNT(*) c FROM tmp_rule_match`))[0].c;
    if (!count) return 0;
    await withFlag('cascade', () => sqlExec(`
      DROP TABLE IF EXISTS tmp_doomed;
      CREATE TEMP TABLE tmp_doomed AS
        WITH RECURSIVE d(id) AS (
          SELECT id FROM tmp_rule_match
          UNION
          SELECT n.id FROM node n JOIN d ON n.parent_id = d.id
        ) SELECT id FROM d;
      DELETE FROM node WHERE id IN (SELECT id FROM tmp_doomed);
      DROP TABLE tmp_doomed;
    `));
    return count;
  },

  // Moves matched tabs under the named window. Descendants of a moved tab are
  // spliced onto its former parent (looping one hop at a time handles chains of
  // matched ancestors). Moved tabs keep their relative order, appended after the
  // target's existing children. If any moved tab is open and the target window is
  // closed, the window is reopened around the first such tab — without opening the
  // window's own saved children — and the rest are chrome-moved into it.
  // A matched tab whose url already has a saved, closed node in the target window folds
  // into that node instead of becoming a duplicate: the existing node keeps its place,
  // id and created_at, and takes over the Chrome tab, tags and (if it has none) the note.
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

    // (url, rank) pairing so each node on either side is used at most once
    await sqlExec(`
      DROP TABLE IF EXISTS tmp_merge;
      CREATE TEMP TABLE tmp_merge AS
        WITH m AS (
          SELECT n.*, ROW_NUMBER() OVER (PARTITION BY n.url ORDER BY n.order_by, n.id) rk
          FROM node n JOIN tmp_rule_match r ON r.id = n.id WHERE n.url != ''
        ), s AS (
          SELECT id, url, ROW_NUMBER() OVER (PARTITION BY url ORDER BY updated_at DESC, id) rk
          FROM node
          WHERE id IN (${winSubtree(Math.trunc(+winId))}) AND node_type='tab' AND is_open=0 AND is_saved=1
            AND id NOT IN (SELECT id FROM tmp_rule_match)
        )
        SELECT m.id from_id, s.id into_id, m.chrome_id, m.is_open, m.position, m.is_pinned,
               NULLIF(m.title, '') title, NULLIF(m.favicon_url, '') favicon_url, m.note_text
        FROM m JOIN s ON s.url = m.url AND s.rk = m.rk;
    `);

    do {
      await sqlRun(`
        UPDATE node SET parent_id = (SELECT p.parent_id FROM node p WHERE p.id = node.parent_id)
        WHERE parent_id IN (SELECT id FROM tmp_rule_match)
          AND id NOT IN (SELECT id FROM tmp_rule_match)`);
    } while (await rowsModified());

    // From-nodes release chrome_id before the graft: (node_type, chrome_id) is unique
    await sqlExec(`
      INSERT OR IGNORE INTO node_tag (node_id, tag_id)
        SELECT g.into_id, nt.tag_id FROM node_tag nt JOIN tmp_merge g ON g.from_id = nt.node_id;
      UPDATE node SET chrome_id=NULL, is_open=0 WHERE id IN (SELECT from_id FROM tmp_merge);
      UPDATE node SET
          chrome_id   = g.chrome_id,
          is_open     = g.is_open,
          position    = g.position,
          is_pinned   = g.is_pinned,
          title       = COALESCE(g.title, node.title),
          favicon_url = COALESCE(g.favicon_url, node.favicon_url),
          note_text   = COALESCE(node.note_text, g.note_text)
        FROM tmp_merge g WHERE node.id = g.into_id;
      DELETE FROM node           WHERE id      IN (SELECT from_id FROM tmp_merge);
      DELETE FROM tmp_rule_match WHERE id      IN (SELECT from_id FROM tmp_merge);
      DROP TABLE tmp_merge;
    `);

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

  // Saves matched tabs and closes the open ones. The row is marked closed before the
  // Chrome close (chrome_id cleared), so the resulting onTabRemoved finds nothing and no-ops.
  async save_close(cfg, rule) {
    await ageGate(rule);
    const open = await sqlQuery(
      `SELECT chrome_id FROM node
       WHERE id IN (SELECT id FROM tmp_rule_match) AND node_type='tab' AND is_open=1 AND chrome_id IS NOT NULL`);
    await sqlRun(`
      UPDATE node SET is_saved=1, is_open=0
      WHERE id IN (SELECT id FROM tmp_rule_match) AND node_type='tab' AND is_open=1`);
    const count = await rowsModified();
    if (open.length) { try { await chrome.tabs.remove(open.map(r => r.chrome_id)); } catch {} }
    return count;
  },

  async save_on_close() {
    await sqlRun(`
      UPDATE node SET is_saved=1
      WHERE id IN (SELECT id FROM tmp_rule_match) AND node_type='tab' AND is_saved=0`);
    return await rowsModified();
  },
};

// Whole-tree run (run_action_rule / run_auto_actions): rows the action renames or
// creates don't re-queue auto rules.
export function executeActionRule(rule) {
  return withFlag('rules_running', async () => {
    if (!await matchRule(rule)) return 0;
    const cfg = rule.config ? JSON.parse(rule.config) : {};
    const count = ACTIONS[rule.action_type] ? await ACTIONS[rule.action_type](cfg, rule) : 0;
    await sqlExec(`DROP TABLE IF EXISTS tmp_rule_match`);
    return count;
  });
}

// Runs every is_auto rule against ONE node — settle calls it (under rules_running) for
// each tab the triggers queued on insert or url/title change, so auto rules fire as
// tabs appear/change instead of only via "run all".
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
      count += ACTIONS[rule.action_type] ? await ACTIONS[rule.action_type](cfg, rule) : 0;
    } catch {}
    if (!(await sqlQuery(`SELECT 1 FROM node WHERE id=?`, [nodeId])).length) break;
  }
  await sqlExec(`DROP TABLE IF EXISTS tmp_rule_match`);
  return count;
}

export async function hasDelayedAutoRules() {
  return (await getAutoRules()).some(r => r.delay_secs > 0);
}

// Timer pass for auto rules with a delay: nothing else wakes them once the triggering
// tab event is past, so a timer must. Runs each rule (the age gate acts on what is due),
// then returns seconds until the next still-pending match comes due, or null.
// Only rows the action would still change count as pending (save_close ignores closed
// tabs); otherwise an already-acted row would be "due" again forever.
const PENDING = { save_close: `AND node_type='tab' AND is_open=1` };

export async function runDelayedRules() {
  let next = null;
  const rules = await sqlQuery(`SELECT * FROM action_rule WHERE is_auto=1 AND delay_secs>0 ORDER BY position, id`);
  for (const rule of rules) {
    await executeActionRule(rule);
    if (!await matchRule(rule)) continue;
    const due = (await sqlQuery(
      `SELECT MIN(CAST(strftime('%s', updated_at) AS INTEGER)) + ? - CAST(strftime('%s','now') AS INTEGER) AS s
       FROM node WHERE id IN (SELECT id FROM tmp_rule_match) ${PENDING[rule.action_type] ?? ''}`,
      [rule.delay_secs]))[0]?.s;
    if (due != null) next = Math.min(next ?? Infinity, Math.max(1, due));
  }
  await sqlExec(`DROP TABLE IF EXISTS tmp_rule_match`);
  return next;
}
