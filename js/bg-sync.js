import {
  ensureDb, withDb, withFlag, sqlQuery, sqlRun, sqlInsert, sqlExec,
  bgState, getWinChromeId, treeTabOrder, treePlacement,
  renumberOrderBy, rowsModified, cfgNum, NEXT_ROOT_ORDER, winSubtree, MOVE_SENTINEL_TTL_MS, winRect,
} from './bg-db.js';
import { SPLICE_OUT_DOOMED_SQL, BOOT_SNAPSHOT_SQL, NODE_TOUCH_SQL } from './rules-sql.js';

async function nodeDbId(chromeId, type) {
  return (await sqlQuery(
    `SELECT id FROM node WHERE chrome_id=? AND node_type=? LIMIT 1`,
    [chromeId, type]
  ))[0]?.id ?? null;
}

// ── Shared SQL helpers ────────────────────────────────────────────────────────

// Deletes and drops TEMP TABLE tmp_doomed(id) for Chrome-driven cleanup: the Chrome
// objects are gone or rebound (no_close), and survivors splice up to their nearest kept
// ancestor in place — doomed windows included (splice_win), unlike a plain window
// delete, which takes its subtree.
async function spliceOutDoomed() {
  await withFlag('no_close', () => withFlag('splice_win', () => sqlExec(SPLICE_OUT_DOOMED_SQL)));
}

// Binds Chrome tabs to existing nodes: pairs = [[nodeId, chromeTabId, tabIndex]].
// Callers add the tab ids to adoptedTabIds so the queued onTabCreated skips them.
// Defensive: any other node already holding one of these chrome ids (e.g. bound by a
// handler that threw midway) is spliced out if unsaved, closed if saved.
export async function graftTabs(pairs) {
  if (!pairs.length) return;
  await sqlExec(`DROP TABLE IF EXISTS tmp_open; CREATE TEMP TABLE tmp_open (node_id INTEGER PRIMARY KEY, chrome_id INTEGER, pos INTEGER);`);
  await sqlRun(`INSERT INTO tmp_open VALUES ${pairs.map(() => '(?,?,?)').join(',')}`, pairs.flat());
  await sqlExec(`
    DROP TABLE IF EXISTS tmp_doomed;
    CREATE TEMP TABLE tmp_doomed AS
      SELECT id FROM node
      WHERE node_type='tab' AND is_saved=0 AND chrome_id IN (SELECT chrome_id FROM tmp_open)
        AND id NOT IN (SELECT node_id FROM tmp_open);
  `);
  await spliceOutDoomed();
  // chrome_id is cleared before reassignment: (node_type, chrome_id) is unique
  await sqlExec(`
    UPDATE node SET chrome_id=NULL, is_open=0
      WHERE node_type='tab' AND (chrome_id IN (SELECT chrome_id FROM tmp_open) OR id IN (SELECT node_id FROM tmp_open));
    UPDATE node SET
        chrome_id = (SELECT chrome_id FROM tmp_open o WHERE o.node_id = node.id),
        position  = (SELECT pos       FROM tmp_open o WHERE o.node_id = node.id),
        is_open=1
      WHERE id IN (SELECT node_id FROM tmp_open);
    DROP TABLE tmp_open;
  `);
}

async function syncWindowPositions(winChromeId) {
  const tabs = await chrome.tabs.query({ windowId: winChromeId }).catch(() => []);
  if (!tabs.length) return;
  await sqlExec(`DROP TABLE IF EXISTS tmp_pos; CREATE TEMP TABLE tmp_pos (chrome_id INTEGER PRIMARY KEY, idx INTEGER);`);
  await sqlRun(`INSERT INTO tmp_pos VALUES ${tabs.map(() => '(?,?)').join(',')}`, tabs.flatMap(t => [t.id, t.index]));
  await sqlExec(`
    UPDATE node SET position = (SELECT idx FROM tmp_pos WHERE tmp_pos.chrome_id = node.chrome_id)
    WHERE node_type='tab' AND is_open=1 AND chrome_id IN (SELECT chrome_id FROM tmp_pos);
    DROP TABLE tmp_pos;
  `);
}

// Fire-and-forget position refresh: an event burst (bulk close, multi-tab move)
// collapses to one tabs.query per window instead of one per event.
const posPending = new Set();
let posTimer = null;
function queueWindowPositions(winChromeId) {
  if (winChromeId == null) return;
  posPending.add(winChromeId);
  posTimer ??= setTimeout(() => {
    posTimer = null;
    const ids = [...posPending];
    posPending.clear();
    withDb(async () => {
      for (const w of ids) await syncWindowPositions(w);
    }).catch(e => console.error('syncWindowPositions:', e));
  }, 50);
}

// Keeps win_rect current so reopening a saved window restores its last geometry.
// Coalesced: a resize/drag can emit a burst of events.
const boundsPending = new Map();
let boundsTimer = null;
chrome.windows.onBoundsChanged.addListener(win => {
  const rect = winRect(win);
  if (!rect) return;
  boundsPending.set(win.id, rect);
  boundsTimer ??= setTimeout(() => {
    boundsTimer = null;
    const rows = [...boundsPending];
    boundsPending.clear();
    withDb(async () => {
      for (const [cid, r] of rows)
        await sqlRun(`UPDATE node SET win_rect=? WHERE node_type='win' AND chrome_id=?`, [r, cid]);
    }).catch(e => console.error('saveWindowBounds:', e));
  }, 300);
});

// True when the tree already implies Chrome's placement of the tab: same window, same live
// group, same preceding open tab in tree DFS order. Echoes of our own moves/groupings then
// change nothing in whatever order Chrome fires them, and so do strip drags the tree
// already reflects.
// A pinned tab never parents tabs, so a pinned ancestor or a pinned node with children is a
// disagreement too.
async function treeAgrees(nodeId, tab) {
  const p = await treePlacement(nodeId);
  if (!p?.win_id || p.win_chrome_id !== tab.windowId || p.group_chrome_id !== tab.groupId || p.pin_anc) return false;
  if (tab.pinned && (await sqlQuery(`SELECT 1 FROM node WHERE parent_id=? LIMIT 1`, [nodeId])).length) return false;
  const order = await treeTabOrder(p.win_id);
  const inTree = new Set(order);
  const strip = (await chrome.tabs.query({ windowId: tab.windowId }).catch(() => []))
    .map(t => t.id).filter(id => inTree.has(id));
  const prevOf = list => { const i = list.indexOf(tab.id); return i < 0 ? undefined : list[i - 1] ?? null; };
  const prev = prevOf(order);
  return prev !== undefined && prev === prevOf(strip);
}

// Chrome-initiated relocation of one tab (drag in the tab strip, cross-window drag,
// group membership change, pin/unpin). Per the sync contract the node's children do NOT
// follow: reconcileWindow splices them onto its former slot, then places the node (forced
// as the misplaced one, so a neighbour swap can't blame the wrong tab) under the
// group/window Chrome reports, right after its strip predecessor. updated_at is explicit:
// a user drag counts as a change even when only order_by moved.
export async function chromeReparentTab(tabChromeId) {
  const node = (await sqlQuery(
    `SELECT id FROM node WHERE node_type='tab' AND chrome_id=? LIMIT 1`,
    [tabChromeId]
  ))[0];
  if (!node) return;
  let tab;
  try { tab = await chrome.tabs.get(tabChromeId); } catch { return; }
  if (await treeAgrees(node.id, tab)) { await syncWindowPositions(tab.windowId); return; }
  const winNodeId = await ensureWinNode(tab.windowId);
  if (winNodeId == null) return;
  await syncWindowPositions(tab.windowId);
  await reconcileWin(winNodeId, tab.windowId, tabChromeId);
  await sqlRun(`UPDATE node SET updated_at=datetime('now') WHERE id=?`, [node.id]);
}

// The win node for a Chrome window, created when its onCreated hasn't run yet (events from
// one drag can arrive in any order) — onWindowCreated later finds and keeps it.
async function ensureWinNode(chromeWinId) {
  const have = await nodeDbId(chromeWinId, 'win');
  if (have != null) return have;
  const win = await chrome.windows.get(chromeWinId).catch(() => null);
  if (!win) return null;
  return await sqlInsert(
    `INSERT INTO node (node_type, is_open, is_saved, chrome_id, win_rect, relicons, parent_id, order_by)
     VALUES ('win',1,0,?,?,?,NULL,${NEXT_ROOT_ORDER})`,
    [win.id, winRect(win), win.type ?? 'normal']
  );
}

// ── resync ────────────────────────────────────────────────────────────────────

// Reconciles the DB with live Chrome state:
//   1. snapshot Chrome into tmp_node and match rows by (chrome_id, node_type)
//   2. update matched nodes in place — parent_id, order_by and is_saved are never
//      touched, so tree placement and the sticky saved flag survive
//   3. insert unmatched Chrome objects as new nodes (windows at the root level)
//   4. adoptWindows() merges just-inserted duplicate windows into nodes that were
//      open recently (restart / session-restore recovery), then tmp ids re-match
//   5. open nodes no longer present in Chrome: saved ones (and windows holding
//      anything saved or a textnote) close in place; the rest are deleted with
//      survivors spliced up to the nearest kept ancestor
//   6. reconcileTreeToStrip(): tabs whose tree DFS order / group disagrees with the
//      strip move in the tree (Chrome wins); everything already in order stays put
// Restored/unknown tabs don't run auto rules (no_rules), as before.
export function resync() {
  return withFlag('no_rules', resyncNow);
}

async function resyncNow() {
  await ensureDb();
  const [wins, groups] = await Promise.all([
    chrome.windows.getAll({ populate: true }),
    chrome.tabGroups.query({}),
  ]);

  await sqlExec(`
    DROP TABLE IF EXISTS tmp_node;
    CREATE TEMP TABLE tmp_node (
      id               INTEGER,
      chrome_id        INTEGER NOT NULL,
      node_type        TEXT    NOT NULL,
      parent_chrome_id INTEGER,
      parent_node_type TEXT,
      position         INTEGER NOT NULL DEFAULT 0,
      is_pinned        INTEGER NOT NULL DEFAULT 0,
      is_collapsed     INTEGER NOT NULL DEFAULT 0,
      title            TEXT,
      url              TEXT,
      favicon_url      TEXT,
      color_active     TEXT,
      relicons         TEXT,
      win_rect         TEXT
    );
  `);

  const winRows = wins.map(w => [w.id, w.type ?? 'normal', winRect(w)]);
  if (winRows.length) await sqlRun(
    `INSERT INTO tmp_node (chrome_id, node_type, relicons, win_rect)
     VALUES ${winRows.map(() => `(?,'win',?,?)`).join(',')}`,
    winRows.flat()
  );
  const groupRows = groups.map(g => [g.id, g.windowId, g.title ?? '', g.color ?? null, g.collapsed ? 1 : 0]);
  if (groupRows.length) await sqlRun(
    `INSERT INTO tmp_node (chrome_id, node_type, parent_chrome_id, parent_node_type, title, color_active, is_collapsed)
     VALUES ${groupRows.map(() => `(?,'group',?,'win',?,?,?)`).join(',')}`,
    groupRows.flat()
  );
  const tabRows = wins.flatMap(w => (w.tabs ?? []).map(t => {
    const url = t.pendingUrl || t.url || '';
    return [t.id,
            t.groupId !== -1 ? t.groupId : w.id, t.groupId !== -1 ? 'group' : 'win',
            t.index ?? 0, t.pinned ? 1 : 0,
            t.title ?? '', url, t.favIconUrl ?? ''];
  }));
  if (tabRows.length) await sqlRun(
    `INSERT INTO tmp_node (chrome_id, node_type, parent_chrome_id, parent_node_type, position, is_pinned, title, url, favicon_url)
     VALUES ${tabRows.map(() => `(?,'tab',?,?,?,?,?,?,?)`).join(',')}`,
    tabRows.flat()
  );

  const rematch = `
    UPDATE tmp_node SET id = (
      SELECT n.id FROM node n WHERE n.chrome_id = tmp_node.chrome_id AND n.node_type = tmp_node.node_type
    )`;

  await sqlExec(`
    ${rematch};

    UPDATE node SET
      position     = (SELECT t.position     FROM tmp_node t WHERE t.id = node.id),
      is_open      = 1,
      is_pinned    = (SELECT t.is_pinned    FROM tmp_node t WHERE t.id = node.id),
      is_collapsed = (SELECT t.is_collapsed FROM tmp_node t WHERE t.id = node.id),
      title        = COALESCE((SELECT t.title        FROM tmp_node t WHERE t.id = node.id), node.title),
      url          = COALESCE((SELECT t.url          FROM tmp_node t WHERE t.id = node.id), node.url),
      favicon_url  = COALESCE((SELECT t.favicon_url  FROM tmp_node t WHERE t.id = node.id), node.favicon_url),
      color_active = COALESCE((SELECT t.color_active FROM tmp_node t WHERE t.id = node.id), node.color_active),
      relicons     = COALESCE((SELECT t.relicons     FROM tmp_node t WHERE t.id = node.id), node.relicons),
      win_rect     = COALESCE((SELECT t.win_rect     FROM tmp_node t WHERE t.id = node.id), node.win_rect)
    WHERE id IN (SELECT id FROM tmp_node WHERE id IS NOT NULL);

    INSERT INTO node (chrome_id, node_type, is_open, is_saved, relicons, win_rect, parent_id, order_by, updated_at)
    SELECT t.chrome_id, 'win', 1, 0, t.relicons, t.win_rect, NULL,
           ${NEXT_ROOT_ORDER} + ROW_NUMBER() OVER (ORDER BY t.chrome_id) - 1,
           datetime('now')
    FROM tmp_node t WHERE t.id IS NULL AND t.node_type = 'win';
    ${rematch} WHERE id IS NULL;

    INSERT INTO node (chrome_id, node_type, is_open, is_saved, title, color_active, is_collapsed, parent_id, order_by, updated_at)
    SELECT t.chrome_id, 'group', 1, 0, t.title, t.color_active, t.is_collapsed,
           (SELECT n.id FROM node n WHERE n.chrome_id = t.parent_chrome_id AND n.node_type = 'win'),
           COALESCE((SELECT MAX(n2.order_by)+1 FROM node n2
             WHERE n2.parent_id = (SELECT n.id FROM node n WHERE n.chrome_id = t.parent_chrome_id AND n.node_type = 'win')), 0),
           datetime('now')
    FROM tmp_node t WHERE t.id IS NULL AND t.node_type = 'group';
    ${rematch} WHERE id IS NULL;

    INSERT INTO node
      (chrome_id, node_type, is_open, is_saved, position, is_pinned, title, url, favicon_url, parent_id, order_by, updated_at)
    SELECT t.chrome_id, 'tab', 1, 0, t.position, t.is_pinned,
           t.title, t.url, t.favicon_url,
           (SELECT n.id FROM node n WHERE n.chrome_id = t.parent_chrome_id AND n.node_type = t.parent_node_type),
           t.position,
           datetime('now')
    FROM tmp_node t WHERE t.id IS NULL AND t.node_type = 'tab';
    ${rematch} WHERE id IS NULL;
  `);

  await adoptWindows();
  await sqlExec(`${rematch}`);

  await sqlExec(`
    DROP TABLE IF EXISTS tmp_stale;
    CREATE TEMP TABLE tmp_stale AS
      SELECT n.id, n.node_type, n.is_saved FROM node n
      WHERE n.is_open=1 AND n.node_type IN ('tab','group','win')
        AND n.id NOT IN (SELECT id FROM tmp_node WHERE id IS NOT NULL);

    DROP TABLE IF EXISTS tmp_doomed;
    CREATE TEMP TABLE tmp_doomed AS
      SELECT id FROM tmp_stale WHERE node_type='tab' AND is_saved=0
      UNION
      SELECT id FROM tmp_stale WHERE node_type='group'
      UNION
      SELECT s.id FROM tmp_stale s
      WHERE s.node_type='win' AND s.is_saved=0
        AND NOT EXISTS (SELECT 1 FROM node_tree t WHERE t.win_node_id = s.id
                        AND (t.is_saved=1 OR t.node_type='textnote'));
  `);
  await spliceOutDoomed();
  await sqlExec(`
    UPDATE node SET is_open=0, chrome_id=NULL
      WHERE is_open=1 AND id IN (SELECT id FROM tmp_stale);
    UPDATE node SET is_saved=1
      WHERE is_saved=0 AND id IN (SELECT id FROM tmp_stale WHERE node_type='win');
    DROP TABLE tmp_stale;
    DROP TABLE tmp_node;
  `);

  await renumberOrderBy();
  await reconcileTreeToStrip();
}

// ── Reload reconciliation (Chrome wins) ──────────────────────────────────────
// Nobody "wrote last" across a reload, so the strip is taken as truth. Per open window, the
// longest run of tabs already in strip order (and in their Chrome group) stays put; every
// other tab moves like a Chrome drag: its children splice into its old slot, and it lands
// right after its strip predecessor at the shallowest tree level that keeps DFS order,
// inside its Chrome group's node (else the window). Tabs whose tree window isn't their
// Chrome window are first pulled into it (adoptStrayTabs). Not a user change: node_touch is
// dropped around it so updated_at keeps the real last-change time (as BOOT_SNAPSHOT_SQL).
export async function reconcileTreeToStrip() {
  const wins = await sqlQuery(`SELECT id, chrome_id FROM node WHERE node_type='win' AND is_open=1 AND chrome_id IS NOT NULL`);
  await sqlExec(`DROP TRIGGER IF EXISTS node_touch`);
  try {
    for (const w of wins) await reconcileWindow(w.id, w.chrome_id);
  } finally {
    await sqlExec(NODE_TOUCH_SQL);
  }
}

// Longest subsequence of items with strictly increasing key
function lis(items, key) {
  const tails = [], prev = [];
  items.forEach((it, i) => {
    let lo = 0, hi = tails.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (key(items[tails[m]]) < key(it)) lo = m + 1; else hi = m; }
    prev[i] = lo ? tails[lo - 1] : -1;
    tails[lo] = i;
  });
  const out = [];
  for (let i = tails.at(-1) ?? -1; i >= 0; i = prev[i]) out.unshift(items[i]);
  return out;
}

// A win node's subtree (not into nested wins) in DFS order; each node gets pre (DFS index),
// end (one past its subtree), grp (nearest live group ancestor node) and pin (a pinned tab
// is among its ancestors)
async function winTree(winId) {
  const rows = await sqlQuery(
    `SELECT id, parent_id, order_by, node_type, chrome_id, is_open, is_pinned FROM node WHERE id IN (${winSubtree(':w')})`,
    { ':w': winId });
  const byId = new Map(rows.map(r => [r.id, r])), kids = new Map();
  for (const r of rows) kids.set(r.parent_id, [...kids.get(r.parent_id) ?? [], r]);
  for (const k of kids.values()) k.sort((a, b) => a.order_by - b.order_by || a.id - b.id);
  const pre = [];
  const walk = (pid, grp, pin) => {
    for (const n of kids.get(pid) ?? []) {
      n.pre = pre.length; n.grp = grp; n.pin = pin; pre.push(n);
      if (n.node_type !== 'win') walk(n.id, n.node_type === 'group' && n.chrome_id != null ? n : grp, pin || (n.node_type === 'tab' && !!n.is_pinned));
      n.end = pre.length;
    }
  };
  walk(winId, null, false);
  return { byId, pre };
}

// Tabs open in this Chrome window whose tree window is another one (open or closed) or
// none move under this win node, appended; the ordering pass then places them. Their
// children splice into their old slot first — which also means a stray can't be an
// ancestor of winId by the time it moves, so the cycle guard can't fire.
async function adoptStrayTabs(winId, tabChromeIds) {
  const own = new Set((await sqlQuery(
    `SELECT chrome_id FROM node WHERE id IN (${winSubtree(':w')}) AND node_type='tab' AND is_open=1`,
    { ':w': winId })).map(r => r.chrome_id));
  for (const cid of tabChromeIds.filter(c => !own.has(c))) {
    const x = (await sqlQuery(`SELECT id, parent_id, order_by FROM node WHERE node_type='tab' AND chrome_id=?`, [cid]))[0];
    if (!x) continue;
    await sqlRun(`UPDATE node SET parent_id=:pid, order_by=:ob + (order_by + 1) * 1e-6 WHERE parent_id=:x`,
      { ':pid': x.parent_id, ':ob': x.order_by, ':x': x.id });
    await sqlRun(`UPDATE node SET parent_id=?, order_by=1e9 WHERE id=?`, [winId, x.id]);
    await renumberOrderBy([x.parent_id, winId]);
  }
}

// One misplaced tab per pass, re-reading the tree each time: a splice or placement can
// change which tabs the next pass considers in order. A tab under a pinned tab never fits.
// `mover` (a chrome tab id) is the tab an event just relocated: it is treated as misplaced
// until it has been placed, instead of leaving the LIS to pick between equal-length runs.
async function reconcileWindow(winId, winChromeId, mover = null) {
  const tabs = await chrome.tabs.query({ windowId: winChromeId }).catch(() => []);
  const rank = new Map(tabs.map((t, i) => [t.id, i]));
  const chromeGroup = new Map(tabs.map(t => [t.id, t.groupId]));
  await adoptStrayTabs(winId, tabs.map(t => t.id));
  for (let pass = 0; pass <= tabs.length; pass++) {
    let { byId, pre } = await winTree(winId);
    const order = pre.filter(n => n.node_type === 'tab' && n.is_open && rank.has(n.chrome_id));
    // a Chrome group with no node in this window's tree can't be honoured: expect none
    const treeGroups = new Set(pre.filter(n => n.node_type === 'group' && n.chrome_id != null).map(n => n.chrome_id));
    const wantGroup = cid => treeGroups.has(chromeGroup.get(cid)) ? chromeGroup.get(cid) : -1;
    const fits  = order.filter(n => !n.pin && n.chrome_id !== mover && (n.grp?.chrome_id ?? -1) === wantGroup(n.chrome_id));
    const keptList = lis(fits, n => rank.get(n.chrome_id));
    if (keptList.length === order.length) return;
    const kept = new Set(keptList.map(n => n.id));
    const x = order.filter(n => !kept.has(n.id))
      .reduce((a, b) => rank.get(a.chrome_id) < rank.get(b.chrome_id) ? a : b);
    if (x.chrome_id === mover) mover = null;
    // every strip predecessor of the first misplaced tab is kept
    const keptByCid = new Map(keptList.map(n => [n.chrome_id, n.id]));
    let pId = null;
    for (let i = rank.get(x.chrome_id) - 1; i >= 0 && pId == null; i--) pId = keptByCid.get(tabs[i].id) ?? null;

    const oldParent = x.parent_id;
    if (pre[x.pre + 1]?.parent_id === x.id) {
      // order_by is packed (< 1e6 kids), so the offsets keep them inside x's slot
      await sqlRun(`UPDATE node SET parent_id=:pid, order_by=:ob + (order_by + 1) * 1e-6 WHERE parent_id=:x`,
        { ':pid': oldParent, ':ob': x.order_by, ':x': x.id });
      ({ byId, pre } = await winTree(winId));
    }

    const g = wantGroup(x.chrome_id);
    const B = g === -1 ? winId : pre.find(n => n.node_type === 'group' && n.chrome_id === g).id;
    const p = byId.get(pId);
    // Slot right after p in DFS, at the shallowest level below `under`; null when p isn't under it
    const placeAfter = under => {
      if (!p) return null;
      const up = [];
      for (let c = p; c; c = byId.get(c.parent_id)) {
        up.push(c);
        if (c.parent_id !== under) continue;
        // landing after c puts the node past c's whole subtree: only valid if no kept tab follows p there
        const spot = up.reverse().find(a => !pre.slice(p.pre + 1, a.end).some(n => kept.has(n.id)));
        return spot ? [spot.parent_id, spot.order_by + 0.5] : [p.id, -0.5];
      }
      return null;
    };
    const touched = [oldParent];
    let [parent, ob] = placeAfter(B) ?? [B, -0.5];
    if (B !== winId && !placeAfter(B)) {
      // x opens its Chrome group, so the group node itself goes right after p (its other
      // kept tabs follow x contiguously in the strip, so they stay in order)
      const [gp, gob] = placeAfter(winId) ?? [winId, -0.5];
      touched.push(byId.get(B).parent_id, gp);
      await sqlRun(`UPDATE node SET parent_id=?, order_by=? WHERE id=?`, [gp, gob, B]);
    }
    await sqlRun(`UPDATE node SET parent_id=?, order_by=? WHERE id=?`, [parent, ob, x.id]);
    await renumberOrderBy([...touched, parent]);
  }
  console.warn('reconcileWindow: pass limit hit for win', winId);
}

// reconcileWindow for one window outside the whole-tree pass; node_touch is dropped so
// Chrome-mirror placement doesn't bump updated_at (callers bump the node the user moved).
export async function reconcileWin(winNodeId, winChromeId, mover = null) {
  await sqlExec(`DROP TRIGGER IF EXISTS node_touch`);
  try {
    await reconcileWindow(winNodeId, winChromeId, mover);
  } finally {
    await sqlExec(NODE_TOUCH_SQL);
  }
}

// Brings the tree windows of these Chrome tabs in line with where Chrome has them — after
// a tree-initiated move, whatever Chrome refused or clamped (pinned zone, popup windows).
export async function reconcileTabWindows(tabChromeIds, extraWinChromeIds = []) {
  const wins = new Set(extraWinChromeIds);
  for (const cid of tabChromeIds) {
    const t = await chrome.tabs.get(cid).catch(() => null);
    if (t) wins.add(t.windowId);
  }
  for (const w of wins) {
    const id = await nodeDbId(w, 'win');
    if (id != null) await reconcileWin(id, w);
  }
}

export async function initialize() {
  await ensureDb();
  // chrome.storage.session dies with the browser session, so a missing marker means
  // every stored chrome_id belongs to a previous session (Chrome reuses small integer
  // ids after restart — stale ids would falsely match). Null them and let adoption
  // re-attach restored windows by URL instead.
  const { sessionAlive } = await chrome.storage.session.get('sessionAlive');
  if (!sessionAlive) {
    // storage.session is also cleared by an extension reload; only onStartup (set
    // synchronously at script load, long before ensureDb resolves) marks a real restart.
    if (bgState.browserStarted) await sqlExec(BOOT_SNAPSHOT_SQL);
    await sqlRun(`UPDATE node SET chrome_id=NULL WHERE chrome_id IS NOT NULL`);
    await chrome.storage.session.set({ sessionAlive: 1 });
  }
  await resync();
  await updateBadge();
  console.log('TabSQL initialized');
}

// ── Restore adoption ──────────────────────────────────────────────────────────

let adoptTimer = null;
export function scheduleAdoption() {
  clearTimeout(adoptTimer);
  adoptTimer = setTimeout(() => withDb(async () => {
    if (await adoptWindows()) { await renumberOrderBy(); await reconcileTreeToStrip(); }
  }).catch(e => console.error('adoptWindows:', e)), 1500);
}

// Snapshot of live Chrome ids (kind 'win' | 'tab' | 'grp') into TEMP TABLE tmp_live;
// callers drop it when done.
async function fillLiveTable() {
  const [liveWins, liveTabs, liveGroups] = await Promise.all([
    chrome.windows.getAll({}), chrome.tabs.query({}), chrome.tabGroups.query({}),
  ]);
  await sqlExec(`DROP TABLE IF EXISTS tmp_live; CREATE TEMP TABLE tmp_live (chrome_id INTEGER NOT NULL, kind TEXT NOT NULL);`);
  const liveRows = [
    ...liveWins.map(w => [w.id, 'win']),
    ...liveTabs.map(t => [t.id, 'tab']),
    ...liveGroups.map(g => [g.id, 'grp']),
  ];
  if (liveRows.length) await sqlRun(`INSERT INTO tmp_live VALUES ${liveRows.map(() => '(?,?)').join(',')}`, liveRows.flat());
}

// COALESCE because `NULL IN (...)` is NULL, which would poison a NOT
const isLive = kind => `(is_open=1 AND COALESCE(chrome_id IN (SELECT chrome_id FROM tmp_live WHERE kind='${kind}'), 0))`;

// Matches freshly-created live windows (node created < 3 min ago) against windows
// that were open recently — stale-open leftovers from before a restart, or saved
// closed windows changed within adopt_candidate_hours (config, default 24h) of the
// newest activity older than an hour. Anchoring there rather than at now means the
// restore's own row churn is ignored and a browser left closed for days still finds
// its windows. Score is the URL-multiset overlap between the fresh window's open tabs
// and the candidate's non-live tabs; a merge needs at least half the fresh tabs
// matched (low confidence errs toward duplication). Greedy best-score pairing,
// unique on both sides.
export async function adoptWindows() {
  const hours = await cfgNum('adopt_candidate_hours', 24);
  await fillLiveTable();
  const { cut } = (await sqlQuery(`
    SELECT COALESCE(datetime(MAX(updated_at), :h), datetime('now', :h)) cut
    FROM node WHERE updated_at < datetime('now', '-1 hour')`, { ':h': `-${hours} hours` }))[0];

  const pairs = await sqlQuery(`
    WITH fresh_tab AS (
      SELECT t.win_node_id wid, t.url, COUNT(*) cnt
      FROM node_tree t JOIN node w ON w.id = t.win_node_id
      WHERE t.node_type='tab' AND t.is_open=1 AND t.url != ''
        AND w.is_open=1 AND w.created_at >= datetime('now','-3 minutes')
        AND w.chrome_id IN (SELECT chrome_id FROM tmp_live WHERE kind='win')
      GROUP BY 1, 2
    ),
    cand_tab AS (
      SELECT t.win_node_id wid, t.url, COUNT(*) cnt
      FROM node_tree t JOIN node w ON w.id = t.win_node_id
      WHERE t.node_type='tab' AND t.url != ''
        AND (t.is_open=0 OR t.chrome_id IS NULL OR t.chrome_id NOT IN (SELECT chrome_id FROM tmp_live WHERE kind='tab'))
        AND w.created_at < datetime('now','-3 minutes')
        AND ((w.is_open=1 AND (w.chrome_id IS NULL OR w.chrome_id NOT IN (SELECT chrome_id FROM tmp_live WHERE kind='win')))
          OR (w.is_open=0 AND w.is_saved=1 AND w.updated_at >= :cut))
      GROUP BY 1, 2
    ),
    fresh_size AS (SELECT wid, SUM(cnt) total FROM fresh_tab GROUP BY wid)
    SELECT f.wid AS fresh_id, c.wid AS cand_id, SUM(MIN(f.cnt, c.cnt)) AS matches, fs.total AS total
    FROM fresh_tab f JOIN cand_tab c ON c.url = f.url JOIN fresh_size fs ON fs.wid = f.wid
    GROUP BY 1, 2
    HAVING SUM(MIN(f.cnt, c.cnt)) * 2 >= fs.total
    ORDER BY matches DESC, fresh_id, cand_id
  `, { ':cut': cut });

  const usedF = new Set(), usedC = new Set();
  let merged = 0;
  for (const p of pairs) {
    if (usedF.has(p.fresh_id) || usedC.has(p.cand_id)) continue;
    usedF.add(p.fresh_id); usedC.add(p.cand_id);
    await mergeWindow(p.fresh_id, p.cand_id, true);
    merged++;
  }
  await sqlExec(`DROP TABLE IF EXISTS tmp_live`);
  return merged;
}

// Manual-resync cleanup. A window whose every distinct tab URL also appears in ONE
// other window is redundant and merges into it. Blank/new-tab URLs are ignored so an
// empty new window can't claim (and reopen) some saved window. When two windows cover each other,
// the one with the deeper nesting survives (then more tabs, then the older id). Two
// live windows are never merged — that would mean closing a Chrome window. One merge
// per pass with the weakest redundant window first, recomputed after each merge
// because a merge changes the URL sets.
export async function dedupeWindows() {
  await fillLiveTable();
  let merged = 0;
  for (;;) {
    const p = (await sqlQuery(`
      WITH wt AS (SELECT DISTINCT win_node_id wid, url FROM node_tree
                  WHERE node_type='tab' AND url NOT IN ('', 'chrome://newtab/', 'about:blank')
                    AND win_node_id IS NOT NULL),
      ws AS (SELECT wid, COUNT(*) n FROM wt GROUP BY wid),
      wd AS (SELECT t.win_node_id wid, MAX(t.level) - w.level depth
             FROM node_tree t JOIN node_tree w ON w.id = t.win_node_id GROUP BY t.win_node_id),
      wl AS (SELECT id wid, ${isLive('win')} live FROM node WHERE node_type='win')
      SELECT a.wid AS drop_id, b.wid AS keep_id, la.live AS drop_live
      FROM wt a JOIN wt b ON b.url = a.url AND b.wid != a.wid
      JOIN ws sa ON sa.wid = a.wid JOIN ws sb ON sb.wid = b.wid
      JOIN wd da ON da.wid = a.wid JOIN wd db ON db.wid = b.wid
      JOIN wl la ON la.wid = a.wid JOIN wl lb ON lb.wid = b.wid
      WHERE NOT (la.live AND lb.live)
      GROUP BY a.wid, b.wid
      HAVING COUNT(*) = sa.n
         AND (sb.n > sa.n OR (sb.n = sa.n AND (db.depth, -b.wid) > (da.depth, -a.wid)))
      ORDER BY sa.n, da.depth, a.wid DESC, db.depth DESC, sb.n DESC, b.wid
      LIMIT 1`))[0];
    if (!p) break;
    await mergeWindow(p.drop_id, p.keep_id, !!p.drop_live);
    merged++;
  }
  await sqlExec(`DROP TABLE IF EXISTS tmp_live`);
  return merged;
}

// Merges window `fromId` into `intoId` so the into-node's tree placement survives.
// Tabs pair by (url, rank), groups by (title, rank). Paired from-nodes die: tags,
// saved flags and notes carry over, and when the from-window is live its Chrome
// identity grafts onto the into-nodes (only non-live into-nodes are eligible then; a
// closed from-window offers only its non-live nodes, so divergent live tabs stay
// tracked). Unpaired from-children reparent under intoId, the from win node
// disappears, and a live from-window's chrome_id moves onto intoId — so nothing
// closes in Chrome (no_close) and the carried-over titles don't run rules (no_rules).
// Requires TEMP TABLE tmp_live.
function mergeWindow(fromId, intoId, fromLive) {
  return withFlag('no_close', () => withFlag('no_rules', () => mergeWindowNow(fromId, intoId, fromLive)));
}

async function mergeWindowNow(fromId, intoId, fromLive) {
  const f = Math.trunc(+fromId), c = Math.trunc(+intoId);
  const fromSide = kind => fromLive ? isLive(kind) : `NOT ${isLive(kind)}`;
  const intoSide = kind => fromLive ? `NOT ${isLive(kind)}` : '1';
  await sqlExec(`
    DROP TABLE IF EXISTS tmp_pairs;
    CREATE TEMP TABLE tmp_pairs AS
    SELECT fr.id fresh_id, ca.id cand_id, fr.chrome_id, fr.position, fr.is_pinned, fr.title, fr.favicon_url,
           fr.is_saved, fr.note_text
    FROM (SELECT id, url, chrome_id, position, is_pinned, title, favicon_url, is_saved, note_text,
                 ROW_NUMBER() OVER (PARTITION BY url ORDER BY position, order_by, id) rn
          FROM node_tree WHERE win_node_id=${f} AND node_type='tab' AND url != '' AND ${fromSide('tab')}) fr
    JOIN (SELECT id, url, ROW_NUMBER() OVER (PARTITION BY url ORDER BY order_by, id) rn
          FROM node_tree WHERE win_node_id=${c} AND node_type='tab' AND url != '' AND ${intoSide('tab')}
         ) ca ON ca.url = fr.url AND ca.rn = fr.rn;

    DROP TABLE IF EXISTS tmp_gpairs;
    CREATE TEMP TABLE tmp_gpairs AS
    SELECT fr.id fresh_id, ca.id cand_id, fr.chrome_id, fr.color_active, fr.is_collapsed
    FROM (SELECT id, title, chrome_id, color_active, is_collapsed,
                 ROW_NUMBER() OVER (PARTITION BY title ORDER BY order_by, id) rn
          FROM node_tree WHERE win_node_id=${f} AND node_type='group' AND ${fromSide('grp')}) fr
    JOIN (SELECT id, title, ROW_NUMBER() OVER (PARTITION BY title ORDER BY order_by, id) rn
          FROM node_tree WHERE win_node_id=${c} AND node_type='group' AND ${intoSide('grp')}
         ) ca ON ca.title IS fr.title AND ca.rn = fr.rn;

    INSERT OR IGNORE INTO node_tag (node_id, tag_id)
      SELECT p.cand_id, nt.tag_id FROM node_tag nt JOIN tmp_pairs p ON p.fresh_id = nt.node_id;

    DROP TABLE IF EXISTS tmp_doomed;
    CREATE TEMP TABLE tmp_doomed AS
      SELECT fresh_id id FROM tmp_pairs UNION SELECT fresh_id FROM tmp_gpairs;
  `);
  // From-nodes die before any graft: (node_type, chrome_id) is unique
  await spliceOutDoomed();
  const base = (await sqlQuery(`SELECT COALESCE(MAX(order_by),-1)+1 b FROM node WHERE parent_id=?`, [c]))[0].b;
  const fw = (await sqlQuery(`SELECT chrome_id, win_rect, relicons FROM node WHERE id=${f}`))[0] ?? {};
  await sqlExec(`
    UPDATE node SET
      is_saved  = MAX(is_saved, (SELECT is_saved FROM tmp_pairs p WHERE p.cand_id = node.id)),
      note_text = COALESCE(note_text, (SELECT note_text FROM tmp_pairs p WHERE p.cand_id = node.id))
    WHERE id IN (SELECT cand_id FROM tmp_pairs);
  `);
  if (fromLive) await sqlExec(`
    UPDATE node SET
      chrome_id   = (SELECT chrome_id FROM tmp_pairs p WHERE p.cand_id = node.id),
      is_open     = 1,
      position    = (SELECT position  FROM tmp_pairs p WHERE p.cand_id = node.id),
      is_pinned   = (SELECT is_pinned FROM tmp_pairs p WHERE p.cand_id = node.id),
      title       = COALESCE((SELECT title       FROM tmp_pairs p WHERE p.cand_id = node.id), title),
      favicon_url = COALESCE((SELECT favicon_url FROM tmp_pairs p WHERE p.cand_id = node.id), favicon_url)
    WHERE id IN (SELECT cand_id FROM tmp_pairs);

    UPDATE node SET
      chrome_id    = (SELECT chrome_id    FROM tmp_gpairs p WHERE p.cand_id = node.id),
      is_open      = 1,
      color_active = COALESCE((SELECT color_active FROM tmp_gpairs p WHERE p.cand_id = node.id), color_active),
      is_collapsed = COALESCE((SELECT is_collapsed FROM tmp_gpairs p WHERE p.cand_id = node.id), is_collapsed)
    WHERE id IN (SELECT cand_id FROM tmp_gpairs);
  `);
  await sqlExec(`
    UPDATE node SET parent_id=${c}, order_by = order_by + ${Math.trunc(+base)} WHERE parent_id=${f};

    INSERT OR IGNORE INTO win_auto_tag (win_node_id, tag_id)
      SELECT ${c}, tag_id FROM win_auto_tag WHERE win_node_id=${f};
    DELETE FROM node WHERE id=${f};
    DROP TABLE tmp_pairs;
    DROP TABLE tmp_gpairs;
  `);
  if (fromLive) await sqlRun(
    `UPDATE node SET is_open=1, chrome_id=?, win_rect=COALESCE(?, win_rect), relicons=COALESCE(?, relicons)
     WHERE id=?`,
    [fw.chrome_id ?? null, fw.win_rect ?? null, fw.relicons ?? null, c]
  );
}

// ── Window-close helper (used by onWindowRemoved and resync) ─────────────────

// A window survives closing when it, a descendant tab, or a textnote is saved;
// survivors close in place (chrome ids cleared) and the win is promoted to saved —
// otherwise the whole subtree is dropped. Tabs whose Chrome tab is still alive in
// another window (legal tree/Chrome divergence) are never touched here: their own
// per-tab events own them, and they splice up to the nearest kept ancestor.
async function closeWindowNode(winNodeId) {
  const id = Math.trunc(+winNodeId);
  const live = (await chrome.tabs.query({}).catch(() => []))
    .map(t => Math.trunc(+t.id)).filter(Number.isFinite).join(',') || '-1';
  const notLive = `(node_type != 'tab' OR chrome_id IS NULL OR chrome_id NOT IN (${live}))`;
  await sqlExec(`DROP TABLE IF EXISTS tmp_sub; CREATE TEMP TABLE tmp_sub AS ${winSubtree(id)};`);
  const keep = (await sqlQuery(
    `SELECT 1 FROM node WHERE (id IN (SELECT id FROM tmp_sub) OR id=?) AND (is_saved=1 OR node_type='textnote') LIMIT 1`,
    [id]
  )).length > 0;
  await sqlExec(`
    DROP TABLE IF EXISTS tmp_doomed;
    CREATE TEMP TABLE tmp_doomed AS
      SELECT id FROM node WHERE id IN (SELECT id FROM tmp_sub) AND ${notLive}
        ${keep ? `AND is_saved=0 AND node_type IN ('tab','group')` : `UNION SELECT ${id}`};
  `);
  await spliceOutDoomed();
  if (keep) {
    await sqlExec(`
      UPDATE node SET is_open=0, chrome_id=NULL
        WHERE is_open=1 AND ${notLive}
          AND (id=${id} OR id IN (SELECT id FROM tmp_sub));
      UPDATE node SET is_saved=1 WHERE id=${id};
    `);
  }
  await sqlExec(`DROP TABLE tmp_sub`);
}

// ── Badge ─────────────────────────────────────────────────────────────────────

chrome.action.setBadgeBackgroundColor({ color: '#7c9ef8' });
let badgeCount = null;

export async function updateBadge() {
  await ensureDb();
  const count = (await sqlQuery(`SELECT COUNT(*) c FROM node WHERE node_type='tab' AND is_open=1`))[0]?.c ?? 0;
  if (count === badgeCount) return;
  badgeCount = count;
  chrome.action.setBadgeText({ text: count > 0 ? String(count) : '' });
}

// ── Window events ─────────────────────────────────────────────────────────────

async function onWindowCreated(win) {
  await ensureDb();
  const rect     = winRect(win);
  const relicons = win.type ?? 'normal';
  const existingId = await nodeDbId(win.id, 'win');
  if (existingId != null) {
    await sqlRun(
      `UPDATE node SET is_open=1, chrome_id=?, win_rect=COALESCE(?, win_rect), relicons=? WHERE id=?`,
      [win.id, rect, relicons, existingId]
    );
  } else {
    await sqlInsert(
      `INSERT INTO node (node_type, is_open, is_saved, chrome_id, win_rect, relicons, parent_id, order_by)
       VALUES ('win',1,0,?,?,?,NULL,${NEXT_ROOT_ORDER})`,
      [win.id, rect, relicons]
    );
    scheduleAdoption();
  }
}

async function onWindowRemoved(winId) {
  await ensureDb();
  const { popupWinId } = await chrome.storage.session.get('popupWinId');
  if (winId === popupWinId) {
    await chrome.storage.session.remove('popupWinId');
    return;
  }
  const winNodeId = await nodeDbId(winId, 'win');
  if (!winNodeId) return;
  await closeWindowNode(winNodeId);
}

// ── Tab events ────────────────────────────────────────────────────────────────

// Two adoption paths run before a plain insert:
//   adoptedTabIds  — a reopen handler already bound the node (graftTabs), nothing to do
//   silent adopt   — a recently saved, closed tab with the same URL under this same
//                    window: Ctrl+Shift+T style restores re-attach instead of duplicating
// New nodes start under their opener tab (never a pinned one), else their group, else the
// window; if that doesn't match where Chrome put the tab (window, group, strip order),
// reconcileWindow places it by the strip. Window auto-tags apply here, then all is_auto
// rules at settle (queued by the insert trigger, so they see the tags).
async function onTabCreated(tab) {
  await ensureDb();

  if (bgState.adoptedTabIds.has(tab.id)) {
    bgState.adoptedTabIds.delete(tab.id);
    queueWindowPositions(tab.windowId);
    return;
  }

  const url = tab.pendingUrl || tab.url || '';
  const winNodeId = await ensureWinNode(tab.windowId);

  if (url && winNodeId) {
    const hours = await cfgNum('adopt_candidate_hours', 24);
    await sqlRun(
      `UPDATE node SET chrome_id=:cid, is_open=1, position=:pos
       WHERE id =(SELECT id FROM node
                   WHERE id IN (${winSubtree(':win')}) AND node_type='tab' AND is_open=0 AND is_saved=1 AND url=:url
                     AND updated_at >= datetime('now', :cut)
                   ORDER BY updated_at DESC LIMIT 1)`,
      { ':cid': tab.id, ':pos': tab.index ?? 0, ':win': winNodeId, ':url': url, ':cut': `-${hours} hours` }
    );
    if (await rowsModified()) return;
  }

  let pid = null;
  if (tab.openerTabId) {
    pid = (await sqlQuery(
      `SELECT id FROM node WHERE node_type='tab' AND chrome_id=? AND is_pinned=0 LIMIT 1`,
      [tab.openerTabId]
    ))[0]?.id ?? null;
  }
  if (pid == null && tab.groupId !== -1) pid = await nodeDbId(tab.groupId, 'group');
  if (pid == null) pid = winNodeId;

  const existingId = await nodeDbId(tab.id, 'tab');
  let newTabId;
  if (existingId) {
    await sqlRun(
      `UPDATE node SET is_open=1, is_pinned=?, title=?, url=?, favicon_url=?, position=? WHERE id=?`,
      [tab.pinned ? 1 : 0, tab.title ?? '', url, tab.favIconUrl ?? '', tab.index ?? 0, existingId]
    );
    // a created tab always gets the auto rules, even when url/title didn't change here
    await sqlRun(`INSERT OR IGNORE INTO q_rules VALUES (?)`, [existingId]);
    newTabId = existingId;
  } else {
    newTabId = await sqlInsert(
      `INSERT INTO node (node_type, is_open, is_saved, is_pinned, chrome_id, title, url, favicon_url, position, order_by, parent_id)
       VALUES ('tab',1,0,?,?,?,?,?,?,(SELECT COALESCE(MAX(order_by),-1)+1 FROM node WHERE parent_id IS ?),?)`,
      [tab.pinned ? 1 : 0, tab.id, tab.title ?? '', url,
       tab.favIconUrl ?? '', tab.index ?? 0, pid ?? null, pid ?? null]
    );
  }

  if (winNodeId != null) {
    if (!await treeAgrees(newTabId, tab)) await reconcileWin(winNodeId, tab.windowId, tab.id);
    await sqlRun(
      `INSERT OR IGNORE INTO node_tag (node_id, tag_id) SELECT ?, tag_id FROM win_auto_tag WHERE win_node_id=?`,
      [newTabId, winNodeId]
    );
    if ((await sqlQuery(`SELECT 1 FROM node WHERE id=? AND created_at >= datetime('now','-3 minutes')`, [winNodeId])).length) {
      scheduleAdoption();
    }
  }
  queueWindowPositions(tab.windowId);
}

// Saved tabs close in place (is_saved is sticky — rules already ran at add/refresh
// time); unsaved tabs are removed with their children spliced onto their parent
// (tabsql_splice). The Chrome tab is already gone: no_close.
async function onTabRemoved(tabId, info) {
  await ensureDb();
  const row = (await sqlQuery(
    `SELECT id, parent_id, is_saved FROM node WHERE node_type='tab' AND chrome_id=? LIMIT 1`,
    [tabId]
  ))[0];
  if (!row) return;

  if (row.is_saved) {
    await sqlRun(`UPDATE node SET is_open=0, chrome_id=NULL WHERE id=?`, [row.id]);
  } else {
    await withFlag('no_close', () => sqlRun(`DELETE FROM node WHERE id=?`, [row.id]));
  }

  if (!info?.isWindowClosing) {
    const winChromeId = await getWinChromeId(row.parent_id);
    queueWindowPositions(winChromeId);
  }
}

async function onTabMoved(tabId, moveInfo) {
  await ensureDb();
  const now = Date.now();
  for (const [id, ts] of bgState.movingTabIds) {
    if (now - ts > MOVE_SENTINEL_TTL_MS) bgState.movingTabIds.delete(id);
  }
  if (bgState.movingTabIds.has(tabId)) {
    bgState.movingTabIds.delete(tabId);
    queueWindowPositions(moveInfo.windowId);
  } else {
    await chromeReparentTab(tabId);
  }
}

// Cross-window drags fire onDetached/onAttached (never onMoved). Detach only refreshes
// the old window's positions and must NOT consume the movingTabIds sentinel — the
// attach that follows needs it to tell our own cascades from user-initiated drags.
async function onTabDetached(_tabId, info) {
  queueWindowPositions(info.oldWindowId);
}

async function onTabAttached(tabId, info) {
  await ensureDb();
  if (bgState.movingTabIds.has(tabId)) {
    bgState.movingTabIds.delete(tabId);
    queueWindowPositions(info.newWindowId);
  } else {
    await chromeReparentTab(tabId);
  }
}

async function onTabUpdated(tabId, changeInfo, tab) {
  await ensureDb();
  const id = await nodeDbId(tabId, 'tab');
  if (id == null) return;

  // is_pinned first: treeAgrees must see the new state (a pinned tab leaves its parent)
  if (changeInfo.pinned !== undefined) {
    await sqlRun(`UPDATE node SET is_pinned=? WHERE id=?`, [changeInfo.pinned ? 1 : 0, id]);
  }
  if (changeInfo.pinned !== undefined || (changeInfo.groupId !== undefined && !bgState.movingTabIds.has(tabId))) {
    await chromeReparentTab(tabId);
  }
  if (changeInfo.url || changeInfo.title || changeInfo.favIconUrl) {
    const url = tab.url ?? '';
    // a url/title change queues the auto rules (tabsql_rules_upd)
    await sqlRun(
      `UPDATE node SET title=?, url=?, favicon_url=? WHERE id=?`,
      [tab.title ?? '', url, tab.favIconUrl ?? '', id]
    );
  }
}

// ── Tab group events ──────────────────────────────────────────────────────────

export async function upsertTabGroup(group) {
  await ensureDb();
  const winNodeId = await nodeDbId(group.windowId, 'win');
  if (!winNodeId) return;
  const existingId = await nodeDbId(group.id, 'group');
  const title = group.title ?? '', color = group.color ?? null, collapsed = group.collapsed ? 1 : 0;
  if (existingId) {
    // Only a group that changed windows moves; one nested deeper in its own window stays put
    const sameWin = (await treePlacement(existingId))?.win_chrome_id === group.windowId;
    await sqlRun(
      `UPDATE node SET parent_id=?, title=?, color_active=?, is_collapsed=?, is_open=1 WHERE id=?`,
      [sameWin ? (await sqlQuery(`SELECT parent_id FROM node WHERE id=?`, [existingId]))[0].parent_id : winNodeId,
       title, color, collapsed, existingId]
    );
  } else {
    await sqlInsert(
      `INSERT INTO node (node_type, chrome_id, parent_id, title, color_active, is_collapsed, is_open, is_saved, order_by)
       VALUES ('group',?,?,?,?,?,1,0,(SELECT COALESCE(MAX(order_by),-1)+1 FROM node WHERE parent_id=?))`,
      [group.id, winNodeId, title, color, collapsed, winNodeId]
    );
  }
}

// A new or moved group: its tabs sit where Chrome has them, so the tree (group node and
// members) follows the strip. Not for onUpdated — title/color/collapse never move anything.
async function onTabGroupPlaced(group) {
  await upsertTabGroup(group);
  const winNodeId = await nodeDbId(group.windowId, 'win');
  if (winNodeId != null) await reconcileWin(winNodeId, group.windowId);
}

// Children splice onto the group's parent; Chrome already ungrouped them (no_close)
async function onTabGroupRemoved(group) {
  await ensureDb();
  await withFlag('no_close', () =>
    sqlRun(`DELETE FROM node WHERE node_type='group' AND chrome_id=?`, [group.id]));
}

// ── Listeners ─────────────────────────────────────────────────────────────────

function guard(fn) {
  return (...args) => withDb(() => fn(...args)).catch(e => console.error(fn.name + ':', e));
}

chrome.windows.onCreated.addListener(guard(onWindowCreated));
chrome.windows.onRemoved.addListener(guard(onWindowRemoved));
chrome.tabs.onCreated.addListener(guard(onTabCreated));
chrome.runtime.onStartup.addListener(() => { bgState.browserStarted = true; });
chrome.tabs.onRemoved.addListener(guard(onTabRemoved));
chrome.tabs.onUpdated.addListener(guard(onTabUpdated));
chrome.tabs.onMoved.addListener(guard(onTabMoved));
chrome.tabs.onDetached.addListener(guard(onTabDetached));
chrome.tabs.onAttached.addListener(guard(onTabAttached));
chrome.tabGroups.onCreated.addListener(guard(onTabGroupPlaced));
chrome.tabGroups.onMoved.addListener(guard(onTabGroupPlaced));
chrome.tabGroups.onUpdated.addListener(guard(upsertTabGroup));
chrome.tabGroups.onRemoved.addListener(guard(onTabGroupRemoved));
