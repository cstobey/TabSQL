import { state } from './state.js';

export async function syncFocusState() {
  const wins = await chrome.windows.getAll({ populate: true }).catch(() => []);
  state.focusState.activeTabChromeIds = new Set();
  state.focusState.focusedWinChromeId = null;
  for (const w of wins) {
    if (w.focused) state.focusState.focusedWinChromeId = w.id;
    for (const t of (w.tabs ?? [])) {
      if (t.active) state.focusState.activeTabChromeIds.add(t.id);
    }
  }
}

export function applyFocusHighlights() {
  const treeEl = document.getElementById('tree');
  treeEl.querySelectorAll('.focus-active').forEach(el => el.classList.remove('focus-active'));
  const ids = [...state.focusState.activeTabChromeIds].map(c => state.tabByChrome.get(c)?.id);
  ids.push(state.winByChrome.get(state.focusState.focusedWinChromeId)?.id);
  for (const id of ids) {
    if (id != null) treeEl.querySelector(`.node[data-id="${id}"]`)?.classList.add('focus-active');
  }
}
