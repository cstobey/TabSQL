import { state } from './state.js';
import { db } from './db-api.js';
import { escHtml, setStatus, nodeLabel, childrenOf, allDescendantIds, mergeNodes, subtreeMarkdown, parseTs } from './helpers.js';
import { syncFocusState, applyFocusHighlights } from './focus.js';
import { load, render, noteRowHtml, actionsHtml } from './render.js';
import { openTagPicker } from './tags.js';
import { loadCfgTags } from './tags.js';
import { loadCfgActions } from './actions-cfg.js';

const treeEl = document.getElementById('tree');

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
      db.send('open_saved_window', { winNodeId: n.id })
        .then(() => scheduleRefresh())
        .catch(console.error);
    } else if (n?.is_open && n?.chrome_id) {
      chrome.tabs.get(n.chrome_id).then(tab => {
        chrome.tabs.update(n.chrome_id, { active: true });
        chrome.windows.update(tab.windowId, { focused: true });
      }).catch(() => {
        if (n.node_type === 'tab' && n.url) db.openSavedTab(n.id).then(scheduleRefresh).catch(console.error);
      });
    } else if (n?.node_type === 'tab' && !n.is_open && n?.url) {
      db.openSavedTab(n.id).then(scheduleRefresh).catch(console.error);
    }
  }
});

// Collapse state lives in node.is_collapsed; expanding fetches the now-visible subtree.
async function toggleCollapsed(n) {
  const collapse = n.is_collapsed ? 0 : 1;
  await db.upsertNode({ id: n.id, is_collapsed: collapse });
  n.is_collapsed = collapse;
  if (!collapse) mergeNodes((await db.send('get_tree', { rootId: n.id }))?.rows ?? []);
  await render(state.allNodes, document.getElementById('search').value);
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
    scheduleRefresh();
    return;
  }

  if (btn.classList.contains('act-save-win')) {
    await db.send('save_window', { winNodeId: id });
    scheduleRefresh();
    return;
  }

  if (btn.classList.contains('act-new-win')) {
    const r = await db.send('move_to_new_window', { id });
    setStatus(`Moved to new window (${r?.moved ?? 0} open tab${r?.moved === 1 ? '' : 's'})`);
    scheduleRefresh();
    return;
  }

  if (btn.classList.contains('act-pin')) {
    await db.send('set_tab_pinned', { nodeId: id, pinned: !n.is_pinned });
    scheduleRefresh();
    return;
  }

  if (btn.classList.contains('act-del')) {
    await deleteSubtree(n);
  }
});

// Deleting always closes the Chrome side of the subtree too. Rows are deleted first
// so the resulting Chrome events find nothing; tabs close before the window so an
// emptied window closes itself and the windows.remove is just a fallback.
async function deleteSubtree(n) {
  const { closeTabs = [] } = await db.deleteNode(n.id) ?? {};
  if (closeTabs.length) { try { await chrome.tabs.remove(closeTabs); } catch {} }
  if (n.node_type === 'win' && n.is_open && n.chrome_id) {
    try { await chrome.windows.remove(n.chrome_id); } catch {}
  }
  await load();
}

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
    scheduleRefresh();
  } else if (action === 'delete') {
    await deleteSubtree(n);
  }
});

// ── Drag & drop ───────────────────────────────────────────────────────────────

let dropState = null;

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
});

treeEl.addEventListener('dragend', () => {
  treeEl.querySelectorAll('.dragging, .drag-over').forEach(el => {
    el.classList.remove('dragging', 'drag-over');
  });
  state.dragSrcId = null;
  dropState = null;
});

treeEl.addEventListener('dragover', e => {
  if (!state.dragSrcId) return;
  const node = e.target.closest('.node');
  if (!node) return;
  const targetId = +node.dataset.id;
  if (targetId === state.dragSrcId) return;

  const nodeLevel  = +node.dataset.depth || 0;
  const indentLeft = node.querySelector('.indent').getBoundingClientRect().left;
  const hoverLevel = Math.max(0, Math.floor((e.clientX - indentLeft) / 16));

  let parentId;
  if (hoverLevel >= nodeLevel) {
    parentId = targetId;
  } else {
    const stepsUp = nodeLevel - hoverLevel;
    let cur = state.nodeMap[targetId];
    for (let i = 0; i < stepsUp; i++) {
      cur = cur?.parent_id != null ? state.nodeMap[cur.parent_id] : null;
    }
    parentId = cur?.id ?? null;
  }

  if (parentId != null && allDescendantIds(state.dragSrcId).has(parentId)) return;

  e.preventDefault();
  e.dataTransfer.dropEffect = 'move';
  dropState = { parentId };

  treeEl.querySelectorAll('.drag-over').forEach(el => el.classList.remove('drag-over'));
  if (parentId != null) {
    treeEl.querySelector(`[data-id="${parentId}"]`)?.classList.add('drag-over');
  }
});

treeEl.addEventListener('dragleave', e => {
  if (!treeEl.contains(e.relatedTarget)) {
    treeEl.querySelectorAll('.drag-over').forEach(el => el.classList.remove('drag-over'));
    dropState = null;
  }
});

treeEl.addEventListener('drop', async e => {
  e.preventDefault();
  if (!state.dragSrcId || !dropState) return;
  treeEl.querySelectorAll('.drag-over').forEach(el => el.classList.remove('drag-over'));
  const { parentId } = dropState;
  dropState = null;
  // Append. A collapsed parent's children aren't loaded; child_count is past its last packed order_by.
  const parent   = parentId == null ? null : state.nodeMap[parentId];
  const siblings = childrenOf(parentId).filter(n => n.id !== state.dragSrcId);
  const orderBy  = parent?.is_collapsed ? parent.child_count
                 : siblings.length > 0 ? siblings[siblings.length - 1].order_by + 1 : 0;
  await db.moveNode(state.dragSrcId, parentId, orderBy);
  state.dragSrcId = null;
  load();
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
  if (r?.merged) setStatus(`Merged ${r.merged} duplicate window${r.merged !== 1 ? 's' : ''} · ${document.getElementById('status').textContent}`);
});

// ── Live updates ──────────────────────────────────────────────────────────────

let liveTimer = null;
export function scheduleRefresh() {
  clearTimeout(liveTimer);
  liveTimer = setTimeout(load, 600);
}

chrome.tabs.onCreated.addListener(scheduleRefresh);
chrome.tabs.onRemoved.addListener(scheduleRefresh);
// Loading-status churn (status, audible, discarded…) changes nothing the tree shows
chrome.tabs.onUpdated.addListener((_id, ch) => {
  if (ch.url || ch.title || ch.favIconUrl || ch.pinned !== undefined || ch.groupId !== undefined) scheduleRefresh();
});
chrome.windows.onCreated.addListener(scheduleRefresh);
chrome.windows.onRemoved.addListener(scheduleRefresh);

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
  scheduleRefresh();
});

document.getElementById('btn-save-search').addEventListener('click', async () => {
  const q = document.getElementById('search').value.trim();
  if (!q) return;
  const r = await db.send('save_close_search', { q });
  setStatus(`Saved and closed ${r?.count ?? 0} tabs`);
  scheduleRefresh();
});

document.getElementById('btn-close-search').addEventListener('click', async () => {
  const q = document.getElementById('search').value.trim();
  if (!q) return;
  const r = await db.send('close_search', { q });
  setStatus(`Closed ${r?.count ?? 0} tabs`);
  scheduleRefresh();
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
