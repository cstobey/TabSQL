import { state } from './state.js';
import { db } from './db-api.js';
import { escHtml, setStatus, nodeIcon, nodeLabel, highlightText, childrenOf, fmtDate, setNodes, mergeNodes } from './helpers.js';
import { applyFocusHighlights } from './focus.js';

export function setStatsStatus({ nodes = 0, open_tabs: openTabs = 0, open_wins: openWins = 0 } = {}) {
  setStatus(`${nodes} nodes · ${openTabs} open tab${openTabs !== 1 ? 's' : ''} · ${openWins} window${openWins !== 1 ? 's' : ''}`);
}

// Focus state is kept live by onActivated/onFocusChanged (synced at boot and on ↺);
// tags ride along on each row, so a refresh is one round trip.
export async function load() {
  setStatus('Loading…');
  state.loading = true;
  try {
    const tree = await db.send('get_tree');
    setNodes(tree?.rows ?? []);
    const q = document.getElementById('search').value.trim();
    await render(state.allNodes, q);
    if (!q) setStatsStatus(tree?.stats);  // a search sets its own result count
  } catch(e) {
    setStatus('Error: ' + e.message);
    console.error(e);
  } finally { state.loading = false; }
}

let refreshTimer = null;
export function scheduleRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(load, 600);
}

export async function loadTags() {
  const r = await db.send('get_tags');
  state.allTags = r?.rows ?? [];
}

export function tagChipsHtml(tags) {
  return tags?.length
    ? `<span class="tag-chips">${tags.map(t =>
        `<span class="tag-chip" style="background:${escHtml(t.color)}">${escHtml(t.name)}</span>`
      ).join('')}</span>`
    : '';
}

export function noteRowHtml(id, depth, innerHtml) {
  return `<div class="note-row" data-note-for="${id}" style="--d:${depth};padding-left:calc(var(--date-w) + ${depth * 16 + 20}px)"><span class="note-bar">│</span>${innerHtml}</div>`;
}

// One shared hover toolbar instead of five buttons per row; events.js moves it into
// the hovered row and fills it from this.
export function actionsHtml(n) {
  const isOpen = !!n.is_open;
  const btn = (cls, title, glyph) => `<button class="act ${cls}" data-id="${n.id}" title="${title}">${glyph}</button>`;
  return [
    btn('act-edit', 'Edit note', '✎'),
    n.node_type === 'tab' && isOpen ? btn('act-pin', n.is_pinned ? 'Unpin' : 'Pin', '📌') : '',
    n.node_type !== 'win' ? btn('act-new-win', 'Move to new window', '⬡') : '',
    n.node_type === 'tab' && isOpen ? btn('act-save', 'Save &amp; close', '💾')
      : n.node_type === 'win' && isOpen ? btn('act-save-win', 'Save &amp; close window', '💾') : '',
    btn('act-del', 'Delete', '✕'),
  ].join('');
}

const kidCountOf = (n, searchOpts) => searchOpts
  ? childrenOf(n.id).filter(k => searchOpts.visibleIds.has(k.id)).length
  : n.child_count;

// Children render only while expanded; search results always show their kids
export const showsKids = (n, searchOpts = null) => kidCountOf(n, searchOpts) > 0 && (searchOpts || !n.is_collapsed);

export function rowHtml(n, depth, searchOpts = null) {
  const kidCount = kidCountOf(n, searchOpts);
  const isColl   = searchOpts ? false : !!n.is_collapsed;
  const isTab    = n.node_type === 'tab';
  const label    = nodeLabel(n);
  const hl       = s => searchOpts ? highlightText(s, searchOpts.q) : escHtml(s);

  const winType = n.node_type === 'win' && n.relicons && n.relicons !== 'normal'
    ? `<span class="badge" style="color:var(--accent);opacity:.7">${escHtml(n.relicons)}</span>` : '';
  const badge   = kidCount > 0 ? `<span class="badge">${kidCount}</span>` : '';
  const toggle  = `<span class="toggle">${kidCount > 0 ? (isColl ? '▶' : '▼') : ''}</span>`;
  const icon    = n.favicon_url?.startsWith('http')
    ? `<img class="favicon" src="${escHtml(n.favicon_url)}">`
    : `<span class="icon">${nodeIcon(n)}</span>`;
  const saved   = n.is_saved && (isTab || n.node_type === 'win') ? `<span class="saved-dot" title="Saved"></span>` : '';
  const dup     = n.is_dup    ? `<span class="dup-dot" title="Duplicate URL"></span>` : '';
  const pin     = n.is_pinned ? `<span class="pin-indicator" title="Pinned">📌</span>` : '';
  const cls     = `node${n.is_open && isTab ? ' open-tab' : ''}${n.id === state.selected ? ' selected' : ''}`;

  return `<div class="${cls}" data-id="${n.id}" data-type="${n.node_type}" data-depth="${depth}" draggable="true" title="${escHtml(n.url || '')}">`
    + `<span class="upd${n.in_marked_boot ? ' prev-boot' : ''}" data-ts="${escHtml(n.updated_at ?? '')}">${escHtml(fmtDate(n.updated_at))}</span>`
    + `<span class="indent" style="width:${depth * 16}px"></span>`
    + toggle + saved + dup + pin + icon
    + `<span class="label-group"><span class="label${label ? '' : ' muted'}">${hl(label)}</span>${tagChipsHtml(n.tags)}</span>`
    + winType + badge
    + `</div>`;
}

export function nodeNoteHtml(n, depth, searchOpts = null) {
  if (!n.note_text) return '';
  const text = searchOpts ? highlightText(n.note_text, searchOpts.q) : escHtml(n.note_text);
  return noteRowHtml(n.id, depth, `<span class="note-text">${text}</span>`);
}

// A node's row, note row and (if expanded) its loaded subtree, in document order
export function nodeHtml(n, depth, searchOpts = null) {
  return rowHtml(n, depth, searchOpts) + nodeNoteHtml(n, depth, searchOpts)
    + (showsKids(n, searchOpts) ? buildTree(n.id, depth + 1, searchOpts) : '');
}

export function buildTree(parentId = null, depth = 0, searchOpts = null) {
  const kids = childrenOf(parentId);
  return (searchOpts ? kids.filter(n => searchOpts.visibleIds.has(n.id)) : kids)
    .map(n => nodeHtml(n, depth, searchOpts)).join('');
}

export async function render(nodes, filter = '') {
  const treeEl = document.getElementById('tree');
  const searchWinBtn   = document.getElementById('btn-search-window');
  const tagSearchBtn   = document.getElementById('btn-tag-search');
  const saveSearchBtn  = document.getElementById('btn-save-search');
  const closeSearchBtn = document.getElementById('btn-close-search');
  if (filter) {
    const r = await db.send('search', { q: filter });
    mergeNodes(r?.rows ?? []);
    const matchedCount = r?.matchedCount ?? 0;
    const visibleIds = new Set(r?.visibleIds ?? []);
    state.searchVisible = visibleIds;

    treeEl.innerHTML = buildTree(null, 0, { visibleIds, q: filter });
    setStatus(`${matchedCount} result${matchedCount !== 1 ? 's' : ''}`);
    searchWinBtn.style.display   = matchedCount ? '' : 'none';
    tagSearchBtn.style.display   = matchedCount ? '' : 'none';
    saveSearchBtn.style.display  = matchedCount ? '' : 'none';
    closeSearchBtn.style.display = matchedCount ? '' : 'none';
    applyFocusHighlights();
    return;
  }
  state.searchVisible = null;
  searchWinBtn.style.display   = 'none';
  tagSearchBtn.style.display   = 'none';
  saveSearchBtn.style.display  = 'none';
  closeSearchBtn.style.display = 'none';
  treeEl.innerHTML = buildTree(null, 0);
  applyFocusHighlights();
}
