import {
  ensureDb, withDb, withFlag, onSettle, ensureRuleTriggers, sqlQuery, sqlRun, sqlInsert, sqlExec, inTransaction,
  buildSearchWhere, DEFAULT_QUICK_QUERIES, bgState,
  getRecursiveOpenChildren, renumberOrderBy, rowsModified, NEXT_ROOT_ORDER,
  winSubtree, TREE_STATS_SQL, onDbChanges, winRect, winBounds,
} from './js/bg-db.js';
import { seg, BOOT_PRUNE_SQL, STRANDS_TABS_SQL } from './js/rules-sql.js';
import { executeActionRule, applyAutoRules, chromeMoveIntoWin, syncStripToTree, invalidateAutoRules } from './js/bg-rules.js';
import { initialize, resync, dedupeWindows, graftTabs, updateBadge, reconcileTreeToStrip, chromeReparentTab } from './js/bg-sync.js';
import './js/bg-popup.js';
import { refreshRuleTimers, refreshIfDelayed } from './js/bg-timers.js';

onSettle({
  rules: async id => { const n = await applyAutoRules(id); await refreshIfDelayed(); return n; },
  badge: updateBadge,
});

const LEAF_TABS = `node_type='tab' AND url != '' AND id NOT IN (SELECT DISTINCT parent_id FROM node WHERE parent_id IS NOT NULL)`;

// Sidebar row shape. The sidebar only holds expanded subtrees, so child_count drives
// toggles/badges for unloaded kids and is_dup is computed over the whole table.
const TREE_COLS = `n.id, n.parent_id, n.node_type, n.is_collapsed, n.is_open, n.is_saved, n.is_pinned,
  n.order_by, n.chrome_id, n.title, n.url, n.favicon_url, n.note_text, n.relicons, n.updated_at,
  (SELECT COUNT(*) FROM node c WHERE c.parent_id = n.id) AS child_count,
  EXISTS (SELECT 1 FROM node d WHERE d.url = n.url AND d.id != n.id) AS is_dup,
  EXISTS (SELECT 1 FROM boot_node b WHERE b.node_id = n.id AND b.boot_id =
    COALESCE((SELECT CASE WHEN value GLOB '[0-9]*' THEN CAST(value AS INTEGER) END FROM config WHERE key='marked_boot'),
      (SELECT MAX(id) FROM boot))) AS in_marked_boot,
  (SELECT json_group_array(json_object('id', t.id, 'name', t.name, 'color', t.color))
     FROM node_tag nt JOIN tag t ON t.id = nt.tag_id WHERE nt.node_id = n.id) AS tags`;

// Tab index a node would occupy in the window's strip: right after the open tab that
// precedes it in DFS tree order that is really in this window, else first — but never
// inside the pinned zone (Chrome would clamp it there anyway).
async function tabIndexFor(winId, winChromeId, nodeId) {
  const preds = (await sqlQuery(`
    WITH RECURSIVE d(id, node_type, is_open, chrome_id, path) AS (
      SELECT id, node_type, is_open, chrome_id, ${seg('order_by')} FROM node WHERE parent_id=:win
      UNION ALL
      SELECT n.id, n.node_type, n.is_open, n.chrome_id, d.path || '/' || ${seg('n.order_by')}
      FROM node n JOIN d ON n.parent_id = d.id
    )
    SELECT chrome_id FROM d
    WHERE node_type='tab' AND is_open=1 AND chrome_id IS NOT NULL AND path < (SELECT path FROM d WHERE id=:id)
    ORDER BY path DESC`,
    { ':win': winId, ':id': nodeId })).map(r => r.chrome_id);
  const strip = await chrome.tabs.query({ windowId: winChromeId });
  const ids = strip.map(t => t.id);
  const pred = preds.find(c => ids.includes(c));
  return Math.max(pred == null ? 0 : ids.indexOf(pred) + 1, strip.filter(t => t.pinned).length);
}

// Tabs must live inside a window (STRANDS_TABS_SQL)
async function wouldStrandTabs(id, parentId) {
  return !!(await sqlQuery(STRANDS_TABS_SQL, { ':pid': parentId, ':id': id }))[0].strand;
}

// ---------------------------------------------------------------------------
// Message handler
// ---------------------------------------------------------------------------

async function handleMessage(cmd, payload) {
  await ensureDb();
  switch (cmd) {
    case 'upsert_node': {
      const node = { ...payload.node };
      let id;
      if ('id' in node) {
        const cols = Object.keys(node).filter(k => k !== 'id');
        await sqlRun(
          `UPDATE node SET ${cols.map(c => `${c}=?`).join(', ')} WHERE id=?`,
          [...cols.map(c => node[c] ?? null), node.id]
        );
        id = node.id;
      } else {
        const cols = Object.keys(node);
        id = await sqlInsert(
          `INSERT INTO node (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
          cols.map(c => node[c] ?? null)
        );
      }
      return { ok: true, id };
    }

    // Tree-side delete takes the whole subtree; settle closes its open tabs/windows
    case 'delete_node': {
      const id = Math.trunc(+payload.id);
      await withFlag('cascade', () => sqlExec(`
        DROP TABLE IF EXISTS tmp_doomed;
        CREATE TEMP TABLE tmp_doomed AS
          WITH RECURSIVE d(id) AS (
            SELECT ${id} UNION ALL SELECT n.id FROM node n JOIN d ON n.parent_id = d.id
          ) SELECT id FROM d;
        DELETE FROM node WHERE id IN (SELECT id FROM tmp_doomed);
        DROP TABLE tmp_doomed;
      `));
      return { ok: true };
    }

    // Visible rows: descends into a node's children only while it's expanded, unless
    // `all` (whole subtree — drag-out markdown, open-all). No rootId = whole tree + stats.
    case 'get_tree': {
      const root = payload?.rootId ?? null;
      const rows = await sqlQuery(
        `WITH RECURSIVE t(id, is_collapsed) AS (
           SELECT id, is_collapsed FROM node WHERE parent_id IS ?
           UNION ALL
           SELECT n.id, n.is_collapsed FROM node n JOIN t ON n.parent_id = t.id WHERE ? OR t.is_collapsed = 0
         )
         SELECT ${TREE_COLS} FROM t JOIN node n ON n.id = t.id`,
        [root, payload?.all ? 1 : 0]
      );
      if (root != null) return { ok: true, rows };
      return { ok: true, rows, stats: (await sqlQuery(TREE_STATS_SQL))[0] };
    }

    // Fresh sidebar rows for ids from a change push; deleted ids are simply absent
    case 'get_rows':
      return {
        ok: true,
        rows: await sqlQuery(
          `SELECT ${TREE_COLS} FROM node n WHERE n.id IN (SELECT value FROM json_each(?))`,
          [JSON.stringify((payload.ids ?? []).map(Number))]),
      };

    // TabSQL-initiated move: the node's open tabs and open descendants follow in Chrome
    // (strip order = tree DFS order, group membership from the tree). The node
    // slots in just before the sibling holding the requested order_by; renumber packs
    // the fractional slot back to integers on both affected parents. updated_at is set
    // explicitly because node_touch ignores same-parent order_by-only changes.
    case 'move_node': {
      const { id: mnId, order_by: mnOb } = payload;
      const mnPid = payload.parent_id ?? null;
      // the sidebar asks whether to wrap it in a new window (move_to_new_window) instead
      if (await wouldStrandTabs(mnId, mnPid)) return { ok: true, needsWindow: true };
      // pinned tabs never parent tabs: Chrome keeps pins in their own zone
      if (mnPid != null && (await sqlQuery(`SELECT 1 FROM node WHERE id=? AND node_type='tab' AND is_pinned=1`, [mnPid])).length)
        return { ok: true, pinnedParent: true };
      const oldPid = (await sqlQuery(`SELECT parent_id FROM node WHERE id=?`, [mnId]))[0]?.parent_id;
      await sqlRun(
        `UPDATE node SET parent_id=?, order_by=? - 0.5, updated_at=datetime('now') WHERE id=?`,
        [mnPid, mnOb, mnId]
      );
      await renumberOrderBy([mnPid, oldPid]);
      await syncStripToTree(mnId);
      return { ok: true };
    }

    // Raw SQL obeys the data rules through the TEMP triggers (js/rules-sql.js)
    case 'bulk_exec': {
      const sql = payload.sql;
      const rows = await sqlQuery(sql);
      if (!/^\s*SELECT/i.test(sql)) {
        invalidateAutoRules();
        refreshRuleTimers();
        await ensureRuleTriggers();
      }
      return { ok: true, rows };
    }

    case 'search': {
      const { where, params } = buildSearchWhere(payload.q);
      const rows = await sqlQuery(
        `WITH RECURSIVE visible(id, is_matched) AS (
           SELECT id, 1 FROM node WHERE ${where}
           UNION
           SELECT n.parent_id, 0 FROM node n JOIN visible v ON n.id = v.id WHERE n.parent_id IS NOT NULL
         )
         SELECT ${TREE_COLS}, v.is_matched
         FROM (SELECT id, MAX(is_matched) AS is_matched FROM visible GROUP BY id) v
         JOIN node n ON n.id = v.id`,
        params
      );
      const matchedCount = rows.filter(r => r.is_matched).length;
      return { ok: true, matchedCount, visibleIds: rows.map(r => r.id), rows };
    }

    // Reopens a closed tab node where the tree has it: inside its window at the index
    // its tree position implies, reopening that (closed) window around it if needed —
    // the window's other saved tabs stay closed. The new Chrome tab binds to the
    // existing node, so no duplicate appears in whatever window had focus.
    case 'open_saved_tab': {
      const id = Math.trunc(+payload.nodeId);
      const node = (await sqlQuery(`SELECT url FROM node WHERE id=? AND node_type='tab'`, [id]))[0];
      if (!node?.url) return { ok: true };
      const win = (await sqlQuery(`
        WITH RECURSIVE anc(id, parent_id, node_type, is_open, chrome_id) AS (
          SELECT id, parent_id, node_type, is_open, chrome_id FROM node WHERE id = (SELECT parent_id FROM node WHERE id=?)
          UNION ALL
          SELECT n.id, n.parent_id, n.node_type, n.is_open, n.chrome_id FROM node n JOIN anc ON n.id = anc.parent_id
          WHERE anc.node_type != 'win'
        ) SELECT id, is_open, chrome_id FROM anc WHERE node_type='win'`, [id]))[0];
      let tab;
      if (win?.is_open && win.chrome_id) {
        tab = await chrome.tabs.create({ windowId: win.chrome_id, url: node.url, index: await tabIndexFor(win.id, win.chrome_id, id) });
        chrome.windows.update(win.chrome_id, { focused: true }).catch(() => {});
      } else if (win) {
        const w = await chrome.windows.create({ url: node.url, focused: true, ...await winBounds(win.id) });
        tab = w.tabs?.[0];
        await sqlRun(
          `UPDATE node SET is_open=1, chrome_id=?, relicons=?, win_rect=COALESCE(?, win_rect) WHERE id=?`,
          [w.id, w.type ?? 'normal', winRect(w), win.id]
        );
      } else {
        tab = await chrome.tabs.create({ url: node.url });
      }
      if (tab) {
        bgState.adoptedTabIds.add(tab.id);
        await graftTabs([[id, tab.id, tab.index ?? 0]]);
      }
      return { ok: true };
    }

    // Reopens every saved descendant tab (DFS tree order) in a new window and grafts
    // the new chrome ids onto the existing nodes. The resulting Chrome events queue
    // behind this handler (withDb), so they find the window bound and the tabs in
    // adoptedTabIds. is_saved stays 1 throughout (sticky).
    case 'open_saved_window': {
      const wid = Math.trunc(+payload.winNodeId);
      const savedTabs = await sqlQuery(`
        WITH RECURSIVE d(id, url, is_open, is_saved, node_type, path) AS (
          SELECT id, url, is_open, is_saved, node_type, ${seg('order_by')} FROM node WHERE parent_id=?
          UNION ALL
          SELECT n.id, n.url, n.is_open, n.is_saved, n.node_type, d.path || '/' || ${seg('n.order_by')}
          FROM node n JOIN d ON n.parent_id = d.id
        )
        SELECT id, url FROM d WHERE node_type='tab' AND is_saved=1 AND is_open=0 AND url != '' ORDER BY path
      `, [wid]);
      if (!savedTabs.length) return { ok: true };
      const newWin = await chrome.windows.create({ url: savedTabs.map(t => t.url), ...await winBounds(wid) });
      const chromeTabs = newWin.tabs ?? [];
      chromeTabs.forEach(t => bgState.adoptedTabIds.add(t.id));
      await graftTabs(savedTabs.slice(0, chromeTabs.length).map((t, i) => [t.id, chromeTabs[i].id, i]));
      await sqlRun(`UPDATE node SET is_open=1, chrome_id=? WHERE id=?`, [newWin.id, wid]);
      return { ok: true };
    }

    case 'save_window': {
      const wid = Math.trunc(+payload.winNodeId);
      await sqlExec(`
        UPDATE node SET is_saved=1
        WHERE is_saved=0
          AND (id=${wid} OR (node_type='tab' AND id IN (${winSubtree(wid)})));
      `);
      const winRow = (await sqlQuery(`SELECT chrome_id FROM node WHERE id=? AND is_open=1`, [wid]))[0];
      if (winRow?.chrome_id) { try { await chrome.windows.remove(winRow.chrome_id); } catch {} }
      return { ok: true };
    }

    case 'set_tab_pinned': {
      const { nodeId, pinned } = payload;
      const row = (await sqlQuery(`SELECT chrome_id FROM node WHERE id=?`, [nodeId]))[0];
      if (row?.chrome_id) {
        await chrome.tabs.update(row.chrome_id, { pinned });
      }
      await sqlRun(`UPDATE node SET is_pinned=? WHERE id=?`, [pinned ? 1 : 0, nodeId]);
      // Chrome moves the tab into/out of the pinned zone: the node follows and a pinned
      // node gives up its children (the echo events then find the tree agreeing)
      if (row?.chrome_id) await chromeReparentTab(row.chrome_id);
      return { ok: true };
    }

    case 'get_quick_queries':
      return { ok: true, rows: await sqlQuery(`SELECT * FROM quick_query ORDER BY position, label`) };

    case 'save_quick_query': {
      const { id, label, sql } = payload;
      if (id) {
        await sqlRun(`UPDATE quick_query SET label=?, sql=? WHERE id=?`, [label, sql, id]);
      } else {
        await sqlRun(
          `INSERT INTO quick_query (label, sql, position, is_default)
           VALUES (?,?,(SELECT COALESCE(MAX(position),-1)+1 FROM quick_query),0)`,
          [label, sql]
        );
      }
      return { ok: true };
    }

    case 'delete_quick_query':
      await sqlRun(`DELETE FROM quick_query WHERE id=?`, [payload.id]);
      return { ok: true };

    // SQL import: exports are ORDER BY id, so children may precede parents (FK checks
    // deferred to the end of the import); imported rows don't splice, close or run rules.
    case 'exec_raw': {
      await sqlExec('PRAGMA defer_foreign_keys=ON');
      try {
        await withFlag('cascade', () => withFlag('no_rules', () => inTransaction(async () => {
          await sqlExec(payload.sql);
          const bad = await sqlQuery('PRAGMA foreign_key_check');
          if (bad.length) {
            throw new Error(`Import rolled back: ${bad.length} row(s) reference missing rows ` +
              `(first: ${bad[0].table} rowid ${bad[0].rowid} → ${bad[0].parent})`);
          }
        })));
      } finally {
        invalidateAutoRules();
        refreshRuleTimers();
        await ensureRuleTriggers();
      }
      return { ok: true };
    }

    // Bulk import: one transaction and one persist. Per-node upsert_node messages
    // re-export the whole DB each time, which is quadratic in archive size.
    // nodes: parent-before-child, `parent` = index of the parent in nodes (null = root).
    case 'import_nodes': {
      const ids = [];
      const rootBase = +(await sqlQuery(`SELECT ${NEXT_ROOT_ORDER} AS b`))[0].b;
      await withFlag('no_rules', () => inTransaction(async () => {
        for (const { parent, ...node } of payload.nodes) {
          node.parent_id = parent == null ? null : ids[parent];
          if (parent == null) node.order_by += rootBase;
          const cols = Object.keys(node);
          ids.push(await sqlInsert(
            `INSERT INTO node (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
            cols.map(c => node[c])
          ));
        }
      }));
      return { ok: true, count: ids.length };
    }

    case 'seed_default_queries': {
      await sqlRun(
        `INSERT INTO quick_query (label, sql, position, is_default)
         SELECT column1, column2, column3, 1 FROM (VALUES ${DEFAULT_QUICK_QUERIES.map(() => '(?,?,?)').join(',')})
         WHERE column1 NOT IN (SELECT label FROM quick_query)`,
        DEFAULT_QUICK_QUERIES.flatMap((q, i) => [q.label, q.sql, i])
      );
      const added = await rowsModified();
      return { ok: true, added };
    }

    // ── Tags ──────────────────────────────────────────────────────────────────
    case 'get_tags':
      return { ok: true, rows: await sqlQuery(`SELECT * FROM tag ORDER BY name`) };

    case 'save_tag': {
      const { id: tid, name: tname, color: tcolor } = payload;
      const newId = tid
        ? (await sqlRun(`UPDATE tag SET name=?, color=? WHERE id=?`, [tname, tcolor, tid]), tid)
        : await sqlInsert(`INSERT INTO tag (name, color) VALUES (?,?)`, [tname, tcolor]);
      return { ok: true, id: newId };
    }

    // node_tag / win_auto_tag rows go with it (ON DELETE CASCADE)
    case 'delete_tag':
      await sqlRun(`DELETE FROM tag WHERE id=?`, [payload.id]);
      return { ok: true };

    case 'get_node_tags':
      return {
        ok: true,
        rows: await sqlQuery(`SELECT t.* FROM tag t JOIN node_tag nt ON t.id=nt.tag_id WHERE nt.node_id=?`, [payload.nodeId]),
      };

    case 'get_all_node_tags':
      return {
        ok: true,
        rows: await sqlQuery(`SELECT nt.node_id, t.id, t.name, t.color FROM node_tag nt JOIN tag t ON t.id=nt.tag_id`),
      };

    case 'set_node_tags': {
      await sqlRun(`DELETE FROM node_tag WHERE node_id=?`, [payload.nodeId]);
      const tids = (payload.tagIds ?? []).map(Number).filter(Number.isFinite);
      if (tids.length) {
        await sqlRun(
          `INSERT OR IGNORE INTO node_tag (node_id, tag_id) VALUES ${tids.map(() => '(?,?)').join(',')}`,
          tids.flatMap(t => [payload.nodeId, t])
        );
      }
      return { ok: true };
    }

    case 'get_win_auto_tags':
      return {
        ok: true,
        rows: await sqlQuery(`SELECT t.* FROM tag t JOIN win_auto_tag wat ON t.id=wat.tag_id WHERE wat.win_node_id=?`, [payload.winNodeId]),
      };

    case 'set_win_auto_tag': {
      if (payload.enabled) {
        await sqlRun(`INSERT OR IGNORE INTO win_auto_tag (win_node_id, tag_id) VALUES (?,?)`, [payload.winNodeId, payload.tagId]);
      } else {
        await sqlRun(`DELETE FROM win_auto_tag WHERE win_node_id=? AND tag_id=?`, [payload.winNodeId, payload.tagId]);
      }
      return { ok: true };
    }

    case 'tag_search_results': {
      const { where, params } = buildSearchWhere(payload.q);
      const tagId = Math.trunc(+payload.tagId);
      await sqlExec(`DROP TABLE IF EXISTS tmp_m; CREATE TEMP TABLE tmp_m (id INTEGER PRIMARY KEY, node_type TEXT);`);
      await sqlRun(`INSERT INTO tmp_m SELECT id, node_type FROM node WHERE ${where} LIMIT 1000`, params);
      await sqlExec(`
        INSERT OR IGNORE INTO node_tag (node_id, tag_id) SELECT id, ${tagId} FROM tmp_m;
        INSERT OR IGNORE INTO win_auto_tag (win_node_id, tag_id) SELECT id, ${tagId} FROM tmp_m WHERE node_type='win';
        INSERT OR IGNORE INTO node_tag (node_id, tag_id)
          SELECT n.id, ${tagId} FROM node n WHERE n.parent_id IN (SELECT id FROM tmp_m WHERE node_type='win');
      `);
      const count = (await sqlQuery(`SELECT COUNT(*) c FROM tmp_m`))[0].c;
      await sqlExec(`DROP TABLE tmp_m`);
      return { ok: true, count };
    }

    // ── Action rules ─────────────────────────────────────────────────────────
    case 'get_action_rules':
      return { ok: true, rows: await sqlQuery(`SELECT * FROM action_rule ORDER BY position, id`) };

    case 'save_action_rule': {
      const { id: aid, name: aname, action_type, condition_type, condition, config, is_auto, position: apos } = payload;
      const dValue = Math.max(0, Math.trunc(+payload.delay_value) || 0);
      const dUnit  = ['Seconds', 'Minutes', 'Hours', 'Days'].includes(payload.delay_unit) ? payload.delay_unit : 'Days';
      invalidateAutoRules();
      refreshRuleTimers();
      if (aid) {
        await sqlRun(
          `UPDATE action_rule SET name=?, action_type=?, condition_type=?, condition=?, config=?, is_auto=?,
             delay_value=?, delay_unit=? WHERE id=?`,
          [aname, action_type, condition_type, condition, config ?? null, is_auto ? 1 : 0, dValue, dUnit, aid]
        );
        return { ok: true, id: aid };
      }
      const newId = await sqlInsert(
        `INSERT INTO action_rule (name, action_type, condition_type, condition, config, is_auto, delay_value, delay_unit, position)
         VALUES (?,?,?,?,?,?,?,?,COALESCE(?,(SELECT COALESCE(MAX(position),-1)+1 FROM action_rule)))`,
        [aname, action_type, condition_type, condition, config ?? null, is_auto ? 1 : 0, dValue, dUnit, apos ?? null]
      );
      return { ok: true, id: newId };
    }

    // ids in their new display order; auto rules run in this order too
    case 'reorder_action_rules': {
      const json = JSON.stringify((payload.ids ?? []).map(Number).filter(Number.isInteger));
      invalidateAutoRules();
      await sqlRun(
        `UPDATE action_rule SET position = (SELECT CAST(j.key AS INTEGER) FROM json_each(?) j WHERE j.value = action_rule.id)
         WHERE id IN (SELECT value FROM json_each(?))`, [json, json]);
      return { ok: true };
    }

    case 'delete_action_rule':
      invalidateAutoRules();
      refreshRuleTimers();
      await sqlRun(`DELETE FROM action_rule WHERE id=?`, [payload.id]);
      return { ok: true };

    case 'run_action_rule': {
      const rule = (await sqlQuery(`SELECT * FROM action_rule WHERE id=?`, [payload.id]))[0];
      if (!rule) return { ok: false, error: 'Rule not found' };
      return { ok: true, affected: await executeActionRule(rule) };
    }

    case 'run_auto_actions': {
      let total = 0;
      for (const rule of await sqlQuery(`SELECT * FROM action_rule WHERE is_auto=1 ORDER BY position, id`)) {
        total += await executeActionRule(rule);
      }
      return { ok: true, total };
    }

    // Moves matching leaf tabs into a new window: open tabs chrome-move (sentinels keep
    // our own events from re-reparenting), saved tabs reopen fresh reusing their nodes.
    case 'open_search_in_window': {
      const { where, params } = buildSearchWhere(payload.q);
      const tabs = await sqlQuery(
        `SELECT id, url, is_open, chrome_id FROM node WHERE (${where}) AND ${LEAF_TABS} LIMIT 50`,
        params
      );
      if (!tabs.length) return { ok: true, moved: 0 };
      const open  = tabs.filter(t => t.is_open && t.chrome_id);
      const saved = tabs.filter(t => !t.is_open || !t.chrome_id);

      let newWin;
      if (open.length) {
        bgState.movingTabIds.set(open[0].chrome_id, Date.now());
        newWin = await chrome.windows.create({ tabId: open[0].chrome_id });
        for (const t of open.slice(1)) {
          bgState.movingTabIds.set(t.chrome_id, Date.now());
          try { await chrome.tabs.move(t.chrome_id, { windowId: newWin.id, index: -1 }); } catch {}
        }
      } else {
        newWin = await chrome.windows.create({ url: saved[0].url });
        bgState.adoptedTabIds.add(newWin.tabs[0].id);
      }

      let winNodeId = (await sqlQuery(`SELECT id FROM node WHERE chrome_id=? AND node_type='win' LIMIT 1`, [newWin.id]))[0]?.id;
      if (!winNodeId) {
        winNodeId = await sqlInsert(
          `INSERT INTO node (node_type, is_open, is_saved, chrome_id, win_rect, relicons, parent_id, order_by)
           VALUES ('win',1,0,?,?,?,NULL,${NEXT_ROOT_ORDER})`,
          [newWin.id, winRect(newWin), newWin.type ?? 'normal']
        );
      }

      const pairs = open.map(t => [t.id, t.chrome_id]);
      let rest = saved;
      if (!open.length && saved.length) {
        pairs.push([saved[0].id, newWin.tabs[0].id]);
        rest = saved.slice(1);
      }
      for (const t of rest) {
        const nt = await chrome.tabs.create({ windowId: newWin.id, url: t.url, active: false });
        bgState.adoptedTabIds.add(nt.id);
        pairs.push([t.id, nt.id]);
      }

      await graftTabs(pairs.map((p, i) => [p[0], p[1], i]));
      await sqlRun(
        `UPDATE node SET parent_id=?, order_by=position WHERE id IN (${pairs.map(() => '?').join(',')})`,
        [Math.trunc(+winNodeId), ...pairs.map(p => p[0])]
      );
      return { ok: true, moved: tabs.length };
    }

    // Moves a node's subtree under a fresh win node — root level at the end, or at
    // { parent_id, order_by } (a tree drop, same slot semantics as move_node). Its open
    // tabs (DFS order) follow in Chrome into a new window built around the first; closed
    // ones stay closed, and with none open the window is a saved closed one. Live Chrome
    // groups in the subtree drop their chrome identity first (becoming plain folders) so
    // the emptied group's onRemoved can't delete them.
    case 'move_to_new_window': {
      const id = Math.trunc(+payload.id);
      const src = (await sqlQuery(`SELECT parent_id, node_type, is_open, chrome_id FROM node WHERE id=?`, [id]))[0];
      if (!src || src.node_type === 'win') throw new Error('Only non-window nodes can move to a new window');
      const tabIds = [
        ...(src.node_type === 'tab' && src.is_open && src.chrome_id ? [src.chrome_id] : []),
        ...(await getRecursiveOpenChildren(id)).map(t => t.chrome_id),
      ];
      const placed = 'parent_id' in payload;
      const winPid = placed ? payload.parent_id ?? null : null;
      const winId = await sqlInsert(
        placed
          ? `INSERT INTO node (node_type, is_open, is_saved, parent_id, order_by) VALUES ('win',0,?,?,? - 0.5)`
          : `INSERT INTO node (node_type, is_open, is_saved, parent_id, order_by) VALUES ('win',0,?,NULL,${NEXT_ROOT_ORDER})`,
        placed ? [tabIds.length ? 0 : 1, winPid, payload.order_by] : [tabIds.length ? 0 : 1]
      );
      await sqlRun(`UPDATE node SET parent_id=?, order_by=0 WHERE id=?`, [winId, id]);
      await sqlRun(`
        UPDATE node SET chrome_id=NULL, is_open=0
        WHERE node_type='group' AND chrome_id IS NOT NULL AND id IN (
          WITH RECURSIVE d(id) AS (SELECT ? UNION ALL SELECT n.id FROM node n JOIN d ON n.parent_id = d.id)
          SELECT id FROM d)`, [id]);
      await renumberOrderBy([src.parent_id, winPid]);
      await chromeMoveIntoWin(winId, tabIds);
      return { ok: true, moved: tabIds.length };
    }

    case 'save_close_search': {
      const { where, params } = buildSearchWhere(payload.q);
      const rows = await sqlQuery(
        `SELECT id, chrome_id, is_open FROM node WHERE (${where}) AND ${LEAF_TABS} LIMIT 200`,
        params
      );
      if (!rows.length) return { ok: true, count: 0 };
      await sqlRun(
        `UPDATE node SET is_saved=1, is_open=0, chrome_id=NULL
         WHERE id IN (${rows.map(r => Math.trunc(+r.id)).join(',')})`
      );
      const closeIds = rows.filter(r => r.is_open && r.chrome_id).map(r => r.chrome_id);
      if (closeIds.length) { try { await chrome.tabs.remove(closeIds); } catch {} }
      return { ok: true, count: rows.length };
    }

    case 'close_search': {
      const { where, params } = buildSearchWhere(payload.q);
      const rows = await sqlQuery(
        `SELECT chrome_id FROM node WHERE (${where}) AND ${LEAF_TABS} AND is_open=1 AND chrome_id IS NOT NULL LIMIT 200`,
        params
      );
      if (rows.length) { try { await chrome.tabs.remove(rows.map(r => r.chrome_id)); } catch {} }
      return { ok: true, count: rows.length };
    }

    // Restart sessions, newest first, for the Search section's picker
    case 'get_boots':
      return { ok: true, rows: await sqlQuery(`
        SELECT b.id, b.started_at, SUM(n.node_type='win') AS wins, SUM(n.node_type='tab') AS tabs
        FROM boot b JOIN boot_node bn ON bn.boot_id = b.id JOIN node n ON n.id = bn.node_id
        GROUP BY b.id ORDER BY b.id DESC`) };

    // ── Config k/v ───────────────────────────────────────────────────────────
    case 'get_config': {
      if (payload.key) {
        return { ok: true, value: (await sqlQuery(`SELECT value FROM config WHERE key=?`, [payload.key]))[0]?.value ?? null };
      }
      return { ok: true, values: Object.fromEntries((await sqlQuery(`SELECT key, value FROM config`)).map(r => [r.key, r.value])) };
    }

    case 'set_config': {
      const entries = payload.key !== undefined ? { [payload.key]: payload.value } : (payload.entries ?? {});
      const kv = Object.entries(entries);
      if (kv.length) {
        await sqlRun(`INSERT OR REPLACE INTO config (key, value) VALUES ${kv.map(() => '(?,?)').join(',')}`, kv.flat());
        if (kv.some(([k]) => k === 'boot_keep')) await sqlExec(BOOT_PRUNE_SQL);
      }
      return { ok: true };
    }

    // ── Schema info ──────────────────────────────────────────────────────────
    case 'get_schema': {
      const result = {};
      for (const t of await sqlQuery(`SELECT name FROM sqlite_master WHERE type IN ('table','view') ORDER BY type, name`)) {
        try { result[t.name] = await sqlQuery(`PRAGMA table_info(${t.name})`); } catch {}
      }
      return { ok: true, schema: result };
    }

    case 'resync': {
      await resync();
      if (!payload?.dedupe) return { ok: true };
      const merged = await dedupeWindows();
      if (merged) { await renumberOrderBy(); await reconcileTreeToStrip(); }
      return { ok: true, merged };
    }

    default:
      throw new Error(`Unknown command: ${cmd}`);
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.to !== 'background') return;
  withDb(() => handleMessage(msg.cmd, msg.payload))
    .then(r  => sendResponse({ ok: true,  data: r }))
    .catch(e => sendResponse({ ok: false, error: e.message }));
  return true;
});

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

// Sidebar port: its pings reset the idle timer, so an open sidebar never pays a
// service-worker cold start (WASM load + DB read from IndexedDB); committed changes
// are pushed back over it for incremental rendering.
const sidebarPorts = new Set();
chrome.runtime.onConnect.addListener(port => {
  if (port.name !== 'sidebar') return;
  sidebarPorts.add(port);
  port.onMessage.addListener(() => {});
  port.onDisconnect.addListener(() => sidebarPorts.delete(port));
});
onDbChanges(changes => {
  for (const p of sidebarPorts) { try { p.postMessage(changes); } catch {} }
});

withDb(initialize).then(() => refreshRuleTimers(0)).catch(e => console.error('TabSQL boot error:', e));
