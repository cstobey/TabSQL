import { state } from './state.js';
import { db } from './db-api.js';
import { escHtml, setStatus, nodeLabel, childrenOf, allDescendantIds, subtreeMarkdown, parseTs } from './helpers.js';
import { syncFocusState, applyFocusHighlights } from './focus.js';
import { load, render, noteRowHtml, actionsHtml } from './render.js';
import { openTagPicker } from './tags.js';
import { loadCfgTags } from './tags.js';
import { loadCfgActions } from './actions-cfg.js';
import { loadBootPicker } from './config.js';

const treeEl = document.getElementById('tree');

// error doesn't bubble, and inline onerror is blocked by the extension CSP
treeEl.addEventListener('error', e => {
  if (e.target.classList?.contains('favicon')) e.target.style.display = 'none';
}, true);

// ── Click handler (select + collapse + double-click) ─────────────────────────

treeEl.addEventListener('click', e => {
  if (e.target.classList.contains('act')) return;

  const node = e.target.closest('.node');
  if (!node) return;
  const id = +node.dataset.id;
  const n  = state.nodeMap[id];

  if (e.target.classList.contains('toggle')) {
    toggleCollapsed(n).catch(console.error);
    return;
  }

  state.selected = id;
  document.querySelectorAll('.node.selected').forEach(el => el.classList.remove('selected'));
  node.classList.add('selected');

  if (e.detail === 2) {
    if (n?.node_type === 'win' && n.is_open && n?.chrome_id) {
      chrome.windows.update(n.chrome_id, { focused: true });
    } else if (n?.node_type === 'win' && !n.is_open) {
      db.send('open_saved_window', { winNodeId: n.id }).catch(console.error);
    } else if (n?.is_open && n?.chrome_id) {
      chrome.tabs.get(n.chrome_id).then(tab => {
        chrome.tabs.update(n.chrome_id, { active: true });
        chrome.windows.update(tab.windowId, { focused: true });
      }).catch(() => {
        if (n.node_type === 'tab' && n.url) db.openSavedTab(n.id).catch(console.error);
      });
    } else if (n?.node_type === 'tab' && !n.is_open && n?.url) {
      db.openSavedTab(n.id).catch(console.error);
    }
  }
});

// Collapse state lives in node.is_collapsed; the change push (patch.js) re-renders the
// row and loads the subtree when expanding. The cached row isn't touched here: the
// patch diffs against it.
async function toggleCollapsed(n) {
  await db.upsertNode({ id: n.id, is_collapsed: n.is_collapsed ? 0 : 1 });
}

// ── Action buttons ────────────────────────────────────────────────────────────

treeEl.addEventListener('click', async e => {
  const btn = e.target.closest('.act');
  if (!btn) return;
  e.stopPropagation();

  const id = +btn.dataset.id;
  const n  = state.nodeMap[id];
  if (!n) return;

  if (btn.classList.contains('act-edit')) {
    const nodeEl = btn.closest('.node');
    let noteRow = treeEl.querySelector(`.note-row[data-note-for="${id}"]`);
    if (noteRow?.classList.contains('editing')) return;
    // Note rows exist only for nodes with a note; an empty one is created for editing
    if (!noteRow) {
      nodeEl.insertAdjacentHTML('afterend', noteRowHtml(id, +nodeEl.dataset.depth || 0, ''));
      noteRow = nodeEl.nextElementSibling;
    }
    const current = state.nodeMap[id]?.note_text || '';
    const finish = text => {
      if (!text) { noteRow.remove(); return; }
      noteRow.classList.remove('editing');
      noteRow.innerHTML = `<span class="note-bar">│</span><span class="note-text">${escHtml(text)}</span>`;
    };
    noteRow.classList.add('editing');
    noteRow.innerHTML = `<span class="note-bar">│</span>
      <input class="note-input" value="${escHtml(current)}" placeholder="Add a note…">
      <button class="act note-save" title="Save">✓</button>
      <button class="act note-cancel" title="Cancel">✕</button>`;
    const inp = noteRow.querySelector('.note-input');
    inp.focus();
    inp.addEventListener('keydown', e => {
      if (e.key === 'Enter')  noteRow.querySelector('.note-save').click();
      if (e.key === 'Escape') noteRow.querySelector('.note-cancel').click();
    });
    noteRow.querySelector('.note-save').addEventListener('click', async () => {
      const val = inp.value.trim();
      await db.upsertNode({ id, note_text: val || null });
      if (state.nodeMap[id]) state.nodeMap[id].note_text = val || null;
      finish(val);
    });
    noteRow.querySelector('.note-cancel').addEventListener('click', () => finish(current));
    return;
  }

  if (btn.classList.contains('act-save')) {
    // Mark saved first so onTabRemoved keeps the node in place
    await db.upsertNode({ id, is_saved: 1 });
    if (n.is_open && n.chrome_id) {
      try { await chrome.tabs.remove(n.chrome_id); } catch {}
    }
    return;
  }

  if (btn.classList.contains('act-save-win')) {
    await db.send('save_window', { winNodeId: id });
    return;
  }

  if (btn.classList.contains('act-new-win')) {
    const r = await db.send('move_to_new_window', { id });
    setStatus(`Moved to new window (${r?.moved ?? 0} open tab${r?.moved === 1 ? '' : 's'})`);
    return;
  }

  if (btn.classList.contains('act-pin')) {
    await db.send('set_tab_pinned', { nodeId: id, pinned: !n.is_pinned });
    return;
  }

  // Deletes the subtree; the background closes its open tabs/windows before committing
  if (btn.classList.contains('act-del')) {
    await db.deleteNode(n.id);
  }
});

// ── Hover: shared action toolbar + lazy date tooltip ─────────────────────────

const actionsEl = document.createElement('span');
actionsEl.className = 'actions';

treeEl.addEventListener('mouseover', e => {
  const upd = e.target.closest('.upd');
  if (upd && !upd.title) {
    const d = parseTs(upd.dataset.ts);
    if (d) upd.title = `Updated ${d.toLocaleString()}`;
  }
  const row = e.target.closest('.node');
  if (!row || actionsEl.parentNode === row) return;
  const n = state.nodeMap[+row.dataset.id];
  if (!n) return;
  actionsEl.innerHTML = actionsHtml(n);
  row.appendChild(actionsEl);
});

// ── Context menu ──────────────────────────────────────────────────────────────

const ctx = document.getElementById('ctx');

treeEl.addEventListener('contextmenu', e => {
  e.preventDefault();
  const node = e.target.closest('.node');
  if (!node) return;
  state.selected = +node.dataset.id;
  ctx.style.left = e.clientX + 'px';
  ctx.style.top  = e.clientY + 'px';
  ctx._lastX = e.clientX;
  ctx._lastY = e.clientY;
  ctx.classList.remove('hidden');
  document.getElementById('tag-picker').classList.add('hidden');
});

document.addEventListener('click', e => {
  ctx.classList.add('hidden');
  if (!e.target.closest('#tag-picker')) {
    document.getElementById('tag-picker').classList.add('hidden');
    state.tagPickerNodeId = null;
  }
});

ctx.addEventListener('click', async e => {
  const action = e.target.dataset.action;
  if (!action || !state.selected) return;
  const n = state.nodeMap[state.selected];

  if (action === 'open' && n?.url) {
    chrome.tabs.create({ url: n.url });
  } else if (action === 'open-all') {
    const pid = state.selected;
    const r = await db.send('get_tree', { rootId: pid });
    const kids = (r?.rows ?? []).filter(k => k.parent_id === pid).sort((a, b) => a.order_by - b.order_by);
    for (const k of kids) if (k.url) chrome.tabs.create({ url: k.url });
  } else if (action === 'copy-url' && n?.url) {
    await navigator.clipboard.writeText(n.url);
  } else if (action === 'copy-title') {
    await navigator.clipboard.writeText(nodeLabel(n));
  } else if (action === 'tags') {
    ctx.classList.add('hidden');
    openTagPicker(state.selected, ctx._lastX, ctx._lastY);
  } else if (action === 'toggle-saved') {
    await db.upsertNode({ id: state.selected, is_saved: n.is_saved ? 0 : 1 });
  } else if (action === 'delete') {
    await db.deleteNode(n.id);
  }
});

// ── Drag & drop ───────────────────────────────────────────────────────────────

// A drop lands in a gap between visible rows; the pointer's vertical half of a row picks the
// gap. Horizontal travel while held in one gap re-parents, one level per indent width: right
// nests under the sibling above (appending), left moves out to just after the parent (only
// from the end of the parent's children).
// Entering a different gap resets the horizontal anchor.
// drag: { srcId, sub (dragged subtree ids), gapKey, anchorX, place: { parentId, afterId } }
// afterId: sibling to land after; null = first child; 'end' = append to a collapsed parent.
const INDENT = 16;
let drag = null;

const dropLine = document.createElement('div');
dropLine.className = 'drop-line hidden';
treeEl.appendChild(dropLine);

const rowEl = id => treeEl.querySelector(`.node[data-id="${id}"]`);
const depthOf = el => +el.dataset.depth || 0;

function stepRow(el, dir) {
  do el = el[dir]; while (el && !el.classList.contains('node'));
  return el;
}
// Neighbouring rows, skipping the dragged subtree (its rows are contiguous)
function nextRow(el) {
  do el = stepRow(el, 'nextElementSibling'); while (el && drag.sub.has(+el.dataset.id));
  return el;
}
function prevRow(el) {
  do el = stepRow(el, 'previousElementSibling'); while (el && drag.sub.has(+el.dataset.id));
  return el;
}

const visibleKids = id => childrenOf(id).filter(k => k.id !== drag.srcId && (!state.searchVisible || state.searchVisible.has(k.id)));

function originPlace() {
  const src = state.nodeMap[drag.srcId];
  const pid = src?.parent_id ?? null;
  const prev = childrenOf(pid).filter(k => k.id !== drag.srcId && k.order_by < src.order_by).at(-1);
  return { parentId: pid, afterId: prev?.id ?? null };
}

function rowsAround(e) {
  const t = e.target.closest?.('.node, .note-row');
  if (!t) {
    const first = treeEl.querySelector('.node');
    if (first && e.clientY < first.getBoundingClientRect().top)
      return [null, drag.sub.has(+first.dataset.id) ? nextRow(first) : first];
    // empty space below the last row
    let last = treeEl.lastElementChild;
    if (last && !last.classList.contains('node')) last = stepRow(last, 'previousElementSibling');
    if (last && drag.sub.has(+last.dataset.id)) last = prevRow(last);
    return [last, null];
  }
  const row = t.classList.contains('node') ? t : rowEl(t.dataset.noteFor);
  if (!row) return null;
  if (drag.sub.has(+row.dataset.id)) return [prevRow(row), nextRow(row)];
  const r = row.getBoundingClientRect();
  return t === row && e.clientY < r.top + r.height / 2 ? [prevRow(row), row] : [row, nextRow(row)];
}

// [A, B, isOrigin]: rows above/below the gap under the pointer; isOrigin = the dragged
// node's own slot, which keeps its current placement until moved horizontally
function gapAt(e) {
  const ab = rowsAround(e);
  if (!ab) return null;
  const src = rowEl(drag.srcId);
  return [...ab, !!src && prevRow(src) === ab[0] && nextRow(src) === ab[1]];
}

function basePlace(A, B, isOrigin) {
  if (isOrigin) return originPlace();
  if (!A) return { parentId: B ? state.nodeMap[+B.dataset.id]?.parent_id ?? null : null, afterId: null };
  const aId = +A.dataset.id;
  if (B && depthOf(B) > depthOf(A)) return { parentId: aId, afterId: null };
  return { parentId: state.nodeMap[aId]?.parent_id ?? null, afterId: aId };
}

function shiftPlace(p, levels) {
  for (; levels > 0 && p.afterId != null && p.afterId !== 'end'; levels--) {
    const host = state.nodeMap[p.afterId];
    if (!host) break;
    p = host.child_count && host.is_collapsed && !state.searchVisible
      ? { parentId: host.id, afterId: 'end' }
      : { parentId: host.id, afterId: visibleKids(host.id).at(-1)?.id ?? null };
  }
  // Dedent only from the end of the parent's children, so the node never jumps below siblings
  const atEnd = q => q.afterId === 'end' || (visibleKids(q.parentId).at(-1)?.id ?? null) === q.afterId;
  for (; levels < 0 && p.parentId != null && atEnd(p); levels++) {
    p = { parentId: state.nodeMap[p.parentId]?.parent_id ?? null, afterId: p.parentId };
  }
  return p;
}

// Line sits at the top of the first row that would follow the dropped node
function showDropLine(p) {
  if (!dropLine.isConnected) treeEl.appendChild(dropLine);  // render() replaces innerHTML
  const parentEl = p.parentId == null ? null : rowEl(p.parentId);
  let next;
  if (p.afterId != null) {
    const anchor = rowEl(p.afterId === 'end' ? p.parentId : p.afterId);
    if (!anchor) { dropLine.classList.add('hidden'); return; }
    next = nextRow(anchor);
    while (next && depthOf(next) > depthOf(anchor)) next = nextRow(next);
  } else {
    next = parentEl ? nextRow(parentEl) : treeEl.querySelector('.node');
    if (next && drag.sub.has(+next.dataset.id)) next = nextRow(next);
  }
  let top;
  if (next) top = next.offsetTop;
  else {
    const last = [...treeEl.children].filter(el => el !== dropLine && !el.classList.contains('hidden')).at(-1);
    top = last ? last.offsetTop + last.offsetHeight : 0;
  }
  const depth = parentEl ? depthOf(parentEl) + 1 : 0;
  dropLine.style.top  = `${top - 1}px`;
  dropLine.style.left = `calc(var(--date-w) + ${depth * INDENT}px)`;
  dropLine.classList.remove('hidden');
  treeEl.querySelectorAll('.drag-over').forEach(el => el.classList.remove('drag-over'));
  parentEl?.classList.add('drag-over');
}

function clearDropUi() {
  dropLine.classList.add('hidden');
  treeEl.querySelectorAll('.drag-over').forEach(el => el.classList.remove('drag-over'));
}

// dragstart must set its data synchronously, but a collapsed node's subtree isn't
// loaded — fetch it on mousedown, which precedes dragstart by at least a mouse move.
treeEl.addEventListener('mousedown', e => {
  state.dragSubtree = null;
  const id = +e.target.closest('.node')?.dataset.id;
  const n  = state.nodeMap[id];
  if (!n?.is_collapsed || !n.child_count || state.searchVisible) return;
  db.send('get_tree', { rootId: id, all: true })
    .then(r => { state.dragSubtree = { id, rows: r?.rows ?? [] }; })
    .catch(console.error);
});

treeEl.addEventListener('dragstart', e => {
  const node = e.target.closest('.node');
  if (!node) return;
  state.dragSrcId = +node.dataset.id;
  const extra = state.dragSubtree?.id === state.dragSrcId ? state.dragSubtree.rows : null;
  // In-tree drops read state.dragSrcId; text/plain is for drops into external editors
  e.dataTransfer.effectAllowed = 'copyMove';
  e.dataTransfer.setData('text/plain', subtreeMarkdown(state.dragSrcId, extra));
  setTimeout(() => node.classList.add('dragging'), 0);
  drag = { srcId: state.dragSrcId, sub: allDescendantIds(state.dragSrcId), gapKey: null, anchorX: 0, place: null };
});

treeEl.addEventListener('dragend', () => {
  clearDropUi();
  treeEl.querySelectorAll('.dragging').forEach(el => el.classList.remove('dragging'));
  state.dragSrcId = null;
  drag = null;
});

treeEl.addEventListener('dragover', e => {
  if (!drag) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'move';
  const gap = gapAt(e);
  if (!gap) return;
  const [A, B, isOrigin] = gap;
  const key = `${A?.dataset.id}|${B?.dataset.id}`;
  if (key !== drag.gapKey) { drag.gapKey = key; drag.anchorX = e.clientX; }
  const levels = Math.trunc((e.clientX - drag.anchorX) / INDENT);
  drag.place = shiftPlace(basePlace(A, B, isOrigin), levels);
  showDropLine(drag.place);
});

treeEl.addEventListener('dragleave', e => {
  if (drag && !treeEl.contains(e.relatedTarget)) {
    clearDropUi();
    drag.place = null;
    drag.gapKey = null;
  }
});

const samePlace = (a, b) => a.parentId === b.parentId && a.afterId === b.afterId;

// Resolves true for "New window here", false for Cancel / Esc / backdrop click
const winDialog = document.getElementById('win-dialog');
function askNewWindow() {
  return new Promise(resolve => {
    const done = ok => {
      winDialog.classList.add('hidden');
      winDialog.removeEventListener('click', onClick);
      document.removeEventListener('keydown', onKey, true);
      resolve(ok);
    };
    const onClick = e => {
      if (e.target.id === 'win-dialog-new') done(true);
      else if (e.target.id === 'win-dialog-cancel' || e.target === winDialog) done(false);
    };
    const onKey = e => {
      if (e.key === 'Escape') { e.stopPropagation(); done(false); }
    };
    winDialog.addEventListener('click', onClick);
    document.addEventListener('keydown', onKey, true);
    winDialog.classList.remove('hidden');
    document.getElementById('win-dialog-new').focus();  // Enter = new window
  });
}

treeEl.addEventListener('drop', async e => {
  e.preventDefault();
  const d = drag;
  clearDropUi();
  if (!d?.place || samePlace(d.place, originPlace())) return;
  const { parentId, afterId } = d.place;
  // move_node lands at order_by - 0.5. Collapsed parents' kids aren't loaded: child_count is
  // past the last packed order_by.
  const orderBy = afterId === 'end' ? state.nodeMap[parentId]?.child_count ?? 0
                : afterId == null ? 0
                : state.nodeMap[afterId].order_by + 1;
  const r = await db.moveNode(d.srcId, parentId, orderBy);
  // Tabs must stay inside a window: the background refused a drop outside one
  if (r?.pinnedParent) setStatus('Pinned tabs cannot have children');
  if (r?.needsWindow && await askNewWindow())
    await db.send('move_to_new_window', { id: d.srcId, parent_id: parentId, order_by: orderBy });
});

// ── Search ────────────────────────────────────────────────────────────────────

let searchTimer = null;
document.getElementById('search').addEventListener('input', e => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => render(state.allNodes, e.target.value.trim()).catch(console.error), 200);
});

// ── Toolbar buttons ───────────────────────────────────────────────────────────

document.getElementById('btn-refresh').addEventListener('click', async () => {
  const r = await db.resync(true);
  await syncFocusState();
  await load();
  loadBootPicker().catch(console.error);
  if (r?.merged) setStatus(`Merged ${r.merged} duplicate window${r.merged !== 1 ? 's' : ''} · ${document.getElementById('status').textContent}`);
});

// ── Live updates ──────────────────────────────────────────────────────────────

chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  for (const chromeId of [...state.focusState.activeTabChromeIds]) {
    const node = state.tabByChrome.get(chromeId);
    if (!node) continue;
    let cur = state.nodeMap[node.parent_id];
    while (cur && cur.node_type !== 'win') cur = state.nodeMap[cur.parent_id];
    if (cur?.chrome_id === windowId) state.focusState.activeTabChromeIds.delete(chromeId);
  }
  state.focusState.activeTabChromeIds.add(tabId);
  applyFocusHighlights();
});

chrome.windows.onFocusChanged.addListener((windowId) => {
  state.focusState.focusedWinChromeId = windowId > 0 ? windowId : null;
  applyFocusHighlights();
});

// ── Search toolbar action buttons ─────────────────────────────────────────────

document.getElementById('btn-search-window').addEventListener('click', async () => {
  const q = document.getElementById('search').value.trim();
  if (!q) return;
  const r = await db.send('open_search_in_window', { q });
  setStatus(`Moved ${r?.moved ?? 0} tabs to new window`);
});

document.getElementById('btn-save-search').addEventListener('click', async () => {
  const q = document.getElementById('search').value.trim();
  if (!q) return;
  const r = await db.send('save_close_search', { q });
  setStatus(`Saved and closed ${r?.count ?? 0} tabs`);
});

document.getElementById('btn-close-search').addEventListener('click', async () => {
  const q = document.getElementById('search').value.trim();
  if (!q) return;
  const r = await db.send('close_search', { q });
  setStatus(`Closed ${r?.count ?? 0} tabs`);
});

// ── Config section expand/collapse ────────────────────────────────────────────

document.querySelectorAll('.cfg-hdr').forEach(hdr => {
  hdr.addEventListener('click', () => {
    const body = document.getElementById(hdr.dataset.target);
    const wasHidden = body.classList.contains('hidden');
    hdr.classList.toggle('collapsed', body.classList.toggle('hidden'));
    if (wasHidden) {
      if (hdr.dataset.target === 'cfg-tags-body')    loadCfgTags();
      if (hdr.dataset.target === 'cfg-actions-body') loadCfgActions();
    }
  });
});
