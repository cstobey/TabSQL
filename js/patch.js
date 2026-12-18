// Incremental tree updates from the background's change feed (see onDbChanges in
// bg-db.js). Each push names node ids whose rendered state changed (incl. parents
// whose child_count moved and rows whose is_dup flipped) and ids that were deleted.
// The patch re-reads only those rows, then per affected parent diffs the rendered
// child list: removals and insertions touch just their own DOM ranges, rows whose
// content changed are replaced in place, and a parent whose surviving children
// changed relative order is re-rendered as one block.
import { state } from './state.js';
import { db } from './db-api.js';
import { setNodes } from './helpers.js';
import { rowHtml, nodeNoteHtml, nodeHtml, buildTree, scheduleRefresh, setStatsStatus } from './render.js';
import { applyFocusHighlights } from './focus.js';

const treeEl = document.getElementById('tree');

// Pushes apply strictly in order; ones arriving mid-patch coalesce into the next run
let chain = Promise.resolve(), pending = null;
export function applyChanges(msg) {
  const first = !pending;
  pending = mergeMsgs(pending, msg);
  if (!first) return;
  chain = chain
    .then(() => { const m = pending; pending = null; return patch(m); })
    .catch(e => { console.error('patch:', e); scheduleRefresh(); });
}

// Ids are never reused (AUTOINCREMENT), so removal is final
function mergeMsgs(a, b) {
  if (!a) return b;
  if (a.reload || b.reload) return { reload: true, stats: b.stats ?? a.stats };
  const removed = new Set([...a.removed, ...b.removed]);
  return {
    changed: [...new Set([...a.changed, ...b.changed])].filter(id => !removed.has(id)),
    removed: [...removed],
    stats: b.stats,
  };
}

// ── Cache views ──────────────────────────────────────────────────────────────
// The cache may also hold rows that aren't rendered (search hits under collapsed
// parents, orphans whose parent was never loaded); "visible" means every ancestor
// is cached and expanded.

function makeView(map, index) {
  const memo = new Map();
  const visible = id => {
    if (id == null) return true;
    if (memo.has(id)) return memo.get(id);
    const n = map[id];
    const p = n?.parent_id;
    const v = !!n && (p == null || (!!map[p] && !map[p].is_collapsed && visible(p)));
    memo.set(id, v);
    return v;
  };
  const expanded = id => id == null || (visible(id) && !map[id].is_collapsed);
  const kids = id => expanded(id) ? (index.get(id) ?? []).map(n => n.id) : [];
  return { visible, expanded, kids };
}

// Only children still pointing at `id`: a spliced-out child was re-read with its new
// parent, and its own subtree must stay cached.
function dropDescendants(map, index, id) {
  for (const k of index.get(id) ?? []) {
    if (map[k.id]?.parent_id !== id) continue;
    dropDescendants(map, index, k.id);
    delete map[k.id];
  }
}

// Everything that affects a row's own markup
const signature = n => JSON.stringify([
  n.node_type, n.title, n.url, n.favicon_url, n.note_text, n.relicons, n.updated_at, n.is_open,
  n.is_saved, n.is_pinned, n.is_dup, n.in_marked_boot, n.is_collapsed, n.child_count, n.tags,
]);

// ── DOM ranges (the tree is flat: rows, note rows, descendants in document order) ──

const rowEl = id => treeEl.querySelector(`.node[data-id="${id}"]`);

function subtreeEnd(el) {
  const depth = +el.dataset.depth;
  let last = el;
  for (let nx = el.nextElementSibling;
       nx && (nx.classList.contains('note-row') || +nx.dataset.depth > depth);
       nx = nx.nextElementSibling) last = nx;
  return last;
}

function removeThrough(first, last) {
  for (let el = first, nx; el; el = nx) {
    nx = el === last ? null : el.nextElementSibling;
    el.remove();
  }
}

const noteOf = el => {
  const nx = el.nextElementSibling;
  return nx?.classList.contains('note-row') && nx.dataset.noteFor === el.dataset.id ? nx : null;
};

// ── Patch ────────────────────────────────────────────────────────────────────

async function patch({ changed = [], removed = [], reload, stats }) {
  if (state.searchVisible || reload || state.loading) {
    // Search results depend on matching; a reload covers tag renames and big batches;
    // an in-flight load() may hold a snapshot older than this change
    scheduleRefresh();
    return;
  }
  if (stats) setStatsStatus(stats);

  const rows = changed.length ? (await db.send('get_rows', { ids: changed }))?.rows ?? [] : [];
  for (const r of rows) if (typeof r.tags === 'string') r.tags = JSON.parse(r.tags);

  const oldMap = state.nodeMap, oldIndex = state.childIndex;
  const before = makeView(oldMap, oldIndex);

  // Parents whose rendered child list may differ: old and new parents of every
  // touched row, and the rows themselves (their own expansion may have changed)
  const parents = new Set();
  for (const id of [...changed, ...removed]) {
    parents.add(id);
    if (oldMap[id]) parents.add(oldMap[id].parent_id ?? null);
  }
  for (const r of rows) parents.add(r.parent_id ?? null);
  const oldKids = new Map([...parents].map(p => [p, before.kids(p)]));

  const map = { ...oldMap };
  for (const r of rows) map[r.id] = r;
  for (const id of removed) { dropDescendants(map, oldIndex, id); delete map[id]; }
  setNodes(Object.values(map));

  // Rows that just became expanded-and-visible need their subtree from the DB; any
  // cached descendants are stale (or partial search hits) and are replaced. A brand-new
  // node has no stale descendants: if all its children arrived in this push, skip it.
  let after = makeView(state.nodeMap, state.childIndex);
  const toFetch = rows.filter(r => r.child_count > 0 && after.expanded(r.id) && !before.expanded(r.id)
    && (oldMap[r.id] || (state.childIndex.get(r.id)?.length ?? 0) < r.child_count));
  if (toFetch.length) {
    const m = state.nodeMap;
    for (const r of toFetch) {
      dropDescendants(m, state.childIndex, r.id);
      for (const k of (await db.send('get_tree', { rootId: r.id }))?.rows ?? []) {
        if (typeof k.tags === 'string') k.tags = JSON.parse(k.tags);
        m[k.id] = k;
      }
    }
    setNodes(Object.values(m));
    after = makeView(state.nodeMap, state.childIndex);
  }

  const depthOf = p => p == null ? 0 : (rowEl(p) ? +rowEl(p).dataset.depth + 1 : null);
  const inserted = new Set(), fullBlocks = [];
  const plans = [];
  for (const p of parents) {
    if (p != null && !rowEl(p)) continue;            // parent not rendered: nothing shows
    const was = oldKids.get(p), now = after.kids(p);
    const nowSet = new Set(now), wasSet = new Set(was);
    const keptWas = was.filter(id => nowSet.has(id)), keptNow = now.filter(id => wasSet.has(id));
    if (keptWas.some((id, i) => id !== keptNow[i])) { fullBlocks.push(p); continue; }
    plans.push({ p, gone: was.filter(id => !nowSet.has(id)), now, wasSet });
  }

  // Removals first so a row moving between parents leaves before it re-enters
  for (const { gone } of plans) {
    for (const id of gone) {
      const el = rowEl(id);
      if (el) removeThrough(el, subtreeEnd(el));
    }
  }

  for (const { p, now, wasSet } of plans) {
    const depth = depthOf(p);
    if (depth == null) continue;
    now.forEach((id, i) => {
      if (wasSet.has(id) && rowEl(id)) return;
      const html = nodeHtml(state.nodeMap[id], depth);
      const nextKept = now.slice(i + 1).map(rowEl).find(Boolean);
      if (nextKept) nextKept.insertAdjacentHTML('beforebegin', html);
      else if (p == null) treeEl.insertAdjacentHTML('beforeend', html);
      else subtreeEnd(rowEl(p)).insertAdjacentHTML('afterend', html);
      inserted.add(id);
    });
  }

  // In-place content updates; the subtree below a row is untouched. Rows new to the
  // cache were rendered fresh by whichever insertion produced them.
  for (const r of rows) {
    if (inserted.has(r.id) || !oldMap[r.id]) continue;
    const el = rowEl(r.id);
    if (!el || signature(oldMap[r.id]) === signature(r)) continue;
    const depth = +el.dataset.depth;
    const note = noteOf(el);
    el.outerHTML = rowHtml(r, depth);
    if (note?.classList.contains('editing')) continue;
    note?.remove();
    rowEl(r.id).insertAdjacentHTML('afterend', nodeNoteHtml(r, depth));
  }

  for (const p of fullBlocks) {
    if (p == null) { treeEl.innerHTML = buildTree(null, 0); break; }
    const el = rowEl(p);
    if (!el) continue;
    const anchor = noteOf(el) ?? el, end = subtreeEnd(el);
    if (end !== anchor) removeThrough(anchor.nextElementSibling, end);
    anchor.insertAdjacentHTML('afterend', buildTree(p, +el.dataset.depth + 1));
  }

  applyFocusHighlights();
}
