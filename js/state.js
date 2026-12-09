// Shared mutable state — imported by all tree.js modules
export const state = {
  allNodes:       [],            // loaded rows only: expanded subtrees + search hits (get_tree / search)
  nodeMap:        {},
  tabByChrome:    new Map(),     // chrome_id → loaded open tab node
  winByChrome:    new Map(),     // chrome_id → loaded open win node
  childIndex:     new Map(),     // parent_id (null = root) → loaded children sorted by order_by
  selected:       null,
  dragSrcId:      null,
  dragSubtree:    null,          // { id, rows } prefetched on mousedown for collapsed drag sources
  allTags:        [],
  tagPickerNodeId: null,
  loading:        false,         // a full load() is in flight; pushes defer to a follow-up load
  searchVisible:  null,          // Set of visible node ids while a search filter is active
  dateFormat:     'MM-DD h:mm A',
  focusState:     { activeTabChromeIds: new Set(), focusedWinChromeId: null },
};
