# TabSQL — AI Context

## What this is

Chrome extension (Manifest V3) that manages browser tabs in a persistent tree view backed by an in-browser SQLite database (wa-sqlite / WASM over IndexedDB). No native host, no server — everything runs inside the extension.

## File map

| File | Role |
|---|---|
| `background.js` | MV3 service worker entry point (ES module). Imports `js/bg-*.js` and `js/common.js`, defines `handleMessage` and the `chrome.runtime.onMessage` listener. |
| `tree.js` | Sidebar ES module entry point. Imports all `js/*.js` modules and runs the boot sequence (loadDateFormat + syncFocusState + loadTags → load, loadQuickQueries, loadTheme). |
| `index.html` | Sidebar shell — all CSS lives here. Loads `tree.js` as `type="module"`. |
| `manifest.json` | Extension manifest. Background type `"module"`. Permissions: `tabs`, `tabGroups`, `windows`, `storage`, `alarms`, `unlimitedStorage`, `clipboardWrite`. |
| `lib/wa-sqlite/` | Vendored wa-sqlite v1.2.0 (upstream layout kept so relative imports resolve): `dist/wa-sqlite-async.{mjs,wasm}` (Asyncify build), `src/sqlite-api.js`, `src/examples/IDBMirrorVFS.js` (storage), `src/examples/MemoryVFS.js` (legacy import only). npm is unreachable from this environment; files were fetched from the GitHub release tag. |
| `lib/codemirror.js` | Vendored CodeMirror 6 bundle (committed). Built by `npm install && npm run build:cm` from `scripts/codemirror.entry.js` (a re-export list — add an export there when `js/sql-editor.js` needs a new CM symbol, then rebuild). Upstream CM moved off GitHub to code.haverbeke.berlin; npm packages are still current. |
| `js/sql-editor.js` | `createSqlEditor(parent, { onRun, placeholderText })` — CodeMirror SQL editor (SQLite dialect, theme via CSS vars, Tab = accept/open completion, Mod-Enter = run). Returns a textarea-like `{ value, focus, setSchema }`. |
| `js/rules-sql.js` | Every piece of schema SQL as plain `export const NAME = \`...\`` constants: persistent DDL (`SCHEMA_SQL`, `TAG_TABLES_SQL`, `INDEX_SQL`, `NODE_TOUCH_SQL`, migrations), the TEMP change feed (`DIRTY_SQL`), the TEMP data rules (`RULES_TEMP_SQL` queues/flags/`pending` view, `RULE_TRIGGERS_SQL`, `DOMAIN_EXPR`), and settle SQL (`SETTLE_ORDER_SQL`, `CLOSE_PRUNE_SQL`, `PURGE_SQL`, `SPLICE_OUT_DOOMED_SQL`); plus `seg(x)`, the fixed-width order_by sort key for DFS path strings. `test/harness.py` parses and runs these constants, so keep them in that form: no backslashes, `${...}` only for earlier constants. |
| `test/` | Stdlib-Python test harness for the schema/triggers/settle loop (`python3 -m unittest discover -s test`). `harness.py`: `new_db()` (real schema + TEMP objects, FKs on), `DbCase`, `tree()`/`mk()` builders, `children`/`dfs`/`dump`, ports of `withDb`'s settle (`settle`, `run_handler`), `with_flag`, `renumber`, `splice_out_doomed`, and a recording `FakeChrome`. Test modules by topic; see `test/README.md` for adding cases. Port changes to `applySchema`/settle/`withFlag` there too. |
| `js/common.js` | Shared pure logic used by both the service worker and the sidebar: `parseSearchTerms`. No DOM, Chrome API, or SQL dependencies. |
| `js/bg-db.js` | DB init (`PRAGMA foreign_keys=ON`, `installRuleTriggers`), schema (`applySchema`, running the `rules-sql.js` constants), `withDb` (entry-point mutex + transaction + `settle` before COMMIT), `withFlag` (scoped `ctl` flag), `onSettle` (rules/badge hooks, wired in background.js), `ensureRuleTriggers` (reinstalls TEMP objects raw SQL dropped), SQL helpers — all async — (`sqlQuery`, `sqlRun` — via an LRU prepared-statement cache — `sqlInsert`, `sqlExec`, `inTransaction` (savepoint), `rowsModified`), `buildSearchWhere`, `renumberOrderBy`, `winRect`/`winBounds` (win_rect ↔ Chrome bounds), `NEXT_ROOT_ORDER`, `cfgNum`, `winSubtree` (SQL for a win's descendant ids, stopping at nested wins — use instead of `node_tree` for one window), the change feed (`takeChanges`, `onDbChanges`, `TREE_STATS_SQL`), `treeTabOrder` (a win's open tabs in DFS order — the strip-order invariant), `treePlacement` (nearest win + live group ancestor of a node), `getRecursiveOpenChildren`, `getWinChromeId`, `bgState`, `MOVE_SENTINEL_TTL_MS`. |
| `js/bg-timers.js` | Wakes delayed auto rules: `refreshRuleTimers` (debounced) → `tick` runs `runDelayedRules` under `withDb` and arms the next due time — `setTimeout` when < 30s, `chrome.alarms` (30s minimum, always armed as fallback) otherwise. Re-derived from the DB at every worker start, on rule save/delete, non-SELECT raw SQL, and whenever settle's rules hook ran with a delayed auto rule present. |
| `js/bg-rules.js` | Rule engine: `executeActionRule` (batch SQL per action via `tmp_rule_match`), `applyAutoRules` (all `is_auto` rules against one node; settle runs it for each tab the triggers queued on insert or url/title change; the node id is pushed into the condition query, and the rule list is cached until `invalidateAutoRules` — called on rule save/delete and non-SELECT `bulk_exec`/`exec_raw`), `chromeMoveIntoWin` (chrome-move open tabs into a win node at the strip index implied by DFS tree order — one move per tab, since the `movingTabIds` sentinel is single-use — reopening it around the first tab if closed, then `syncTabGroups` sets Chrome group membership from each tab's nearest live group ancestor — recreating and rebinding a group whose Chrome group is gone or in another window), `syncStripToTree` (`move_node`'s Chrome side: the node's open tabs + descendants via `chromeMoveIntoWin` into their tree window). |
| `js/bg-sync.js` | Chrome event handlers (`onTab*`, `onWindow*`, `onTabGroup*`), `resync`, `initialize`, `adoptWindows`/`mergeWindow`/`scheduleAdoption` (restore adoption), `dedupeWindows`, `chromeReparentTab` (no-op when `treeAgrees`: tree already implies the tab's window, group and DFS predecessor), `graftTabs` (bind new Chrome tabs to existing nodes, removing raced strays), `spliceOutDoomed` (Chrome-driven bulk delete of `tmp_doomed` under `no_close` + `splice_win`), `queueWindowPositions` (50ms-coalesced position refresh), `updateBadge` (skips unchanged counts; called by settle's badge signal and at boot), `upsertTabGroup`. |
| `js/bg-popup.js` | `openOrFocusPopup`, `onBoundsChanged` (saves popup geometry to config), toolbar/command listeners. |
| `js/state.js` | Exports a single `state` object holding all shared mutable UI state. |
| `js/db-api.js` | Exports `db` — the sidebar-side message wrapper (`db.send`, `db.query`, etc.) — and `onPush(onChange, onReconnect)`, which opens the `sidebar` port: it receives change pushes, a 20s ping keeps the service worker warm, and it reconnects (then reloads) after the worker restarts. |
| `js/helpers.js` | Pure helpers: `escHtml`, `nodeIcon`, `nodeLabel`, `fmtDate`, `subtreeMarkdown`, `highlightText`, `setNodes`/`mergeNodes` (node cache + `childIndex`), `childrenOf`, `allDescendantIds` (loaded only), `setStatus`. |
| `js/focus.js` | `syncFocusState`, `applyFocusHighlights`. |
| `js/render.js` | `buildTree` (from `nodeHtml`/`rowHtml`), `render`, `load` (sets `state.loading`), `scheduleRefresh`, `setStatsStatus`, `loadTags`. |
| `js/patch.js` | `applyChanges(msg)` — applies change pushes to the rendered tree in place (see Incremental DOM). |
| `js/events.js` | All DOM event listeners: tree clicks, action buttons, context menu, drag/drop, search, toolbar, focus events, config section expand/collapse. |
| `js/sql-panel.js` | SQL panel: `sqlEditor` instance, `loadSqlSchema` (feeds completion from `get_schema`; reloaded after non-SELECT statements), `loadQuickQueries`, `runSQL`, ⧩ Filter, save/delete/restore query buttons, resize handle, schema popup. |
| `js/config.js` | `loadTheme`, `buildColorGrid`, color reset, `loadDateFormat`/date-format input, import/export (TabOutliner + SQL). |
| `js/tags.js` | Tag picker overlay, `loadCfgTags`, config tags panel, `btn-tag-search` handler. |
| `js/actions-cfg.js` | `loadCfgActions`, `showActionEditor`, config actions panel. |

## DB schema

### `node` table — everything is a node

```
id            INTEGER PK AUTOINCREMENT
parent_id     INTEGER → node(id)
node_type     TEXT  -- 'win' | 'tab' | 'group' | 'textnote' | 'split'
position      INTEGER  -- Chrome tab index (mirror of live Chrome state)
is_collapsed  INTEGER (0/1)  -- tree collapse state (sidebar lazy-loads only expanded subtrees); live groups mirror Chrome's group collapse
is_open       INTEGER (0/1)  -- live in Chrome right now (chrome_id set)
is_saved      INTEGER (0/1)  -- sticky "keep this node" flag, ORTHOGONAL to is_open
is_pinned     INTEGER (0/1)
order_by      INTEGER  -- sibling order in the tree; kept packed 0..n-1 per parent_id
chrome_id     INTEGER  -- Chrome window/tab/tabGroup ID; NULL when is_open=0; unique per (node_type, chrome_id)
title         TEXT
url           TEXT
domain        TEXT  -- hostname extracted from url by the tabsql_domain_* triggers
favicon_url   TEXT
note_text     TEXT
color_active  TEXT  -- for group nodes: Chrome tab group color name (e.g. 'blue', 'red')
color_saved   TEXT
relicons      TEXT  -- window type: 'normal' | 'popup' | 'devtools'
win_rect      TEXT  -- "left_top_width_height"; kept current by onBoundsChanged (skips minimized/fullscreen), applied by every reopen path via winBounds()
created_at    TEXT  -- datetime('now')
updated_at    TEXT  -- datetime('now')
```

`domain` is trigger-managed (`DOMAIN_EXPR` in rules-sql.js, an SQL approximation of `new URL(url).hostname || null`; known differences — IDN/punycode, percent-decoding, IPv4/IPv6 normalisation — are listed in `test/test_domain.py`). It is derived on INSERT when NULL and on UPDATE when `url` changes and the same statement didn't also set `domain`, so an explicitly written domain wins.

**`updated_at` is trigger-managed** (`node_touch`, created in `applySchema`): it bumps only when a meaningful column changes (`parent_id`, `node_type`, `is_open`, `is_saved`, `is_pinned`, `title`, `url`, `note_text`, `color_*`). Chrome-mirror churn (`position`, `chrome_id`, `favicon_url`, `win_rect`, `is_collapsed`) and `order_by` renumbering don't count. Don't write `updated_at=datetime('now')` in UPDATEs — except user-initiated moves (`move_node`, `chromeReparentTab`), which set it explicitly because a same-parent reorder only changes `order_by`; the trigger skips rows whose statement already changed `updated_at`. Delete rules' `delay_days` and restore-adoption windows therefore measure time since the last real change.

**`is_saved` is orthogonal to `is_open`** — a tab can be open AND saved at once (shown with a green `.saved-dot`). `is_saved` means "keep this node": closing a saved tab/window keeps the row in place (`is_open=0, chrome_id=NULL`, parent/order untouched); closing an unsaved tab deletes the row and splices its children onto its parent. Only a delete (tree-side, rule, or raw SQL) removes a saved node; deleting a window removes its whole subtree, saved or not. Auto `save_on_close` rules set `is_saved` when a tab is created or its url/title changes — never at close time. Reopening a saved node keeps `is_saved=1`.

There is no root node: windows (and anything dragged to the top) have `parent_id IS NULL`. `applySchema()` migrates away the former `session` root by promoting its children. New root nodes take `order_by = NEXT_ROOT_ORDER`. `order_by` is renumbered automatically: triggers queue every parent whose children were inserted out of append order, moved, reordered or deleted (`q_ord`), and settle re-packs them before COMMIT (`SETTLE_ORDER_SQL`, ranks materialised in `tmp_ord` first). Fractional slots (`order_by - 0.5`) and splice keys sort correctly. Handlers that read packed order or DFS paths before returning call `renumberOrderBy(parentIds)` (bg-db.js; `null` in the list = root level, no argument = every parent), which runs the same SQL early. DFS path strings use `seg(order_by)` (fixed-width `printf('%018.6f', x + 1e9)`), never `printf('%08d')`, so unrenumbered fractional/negative values still sort.

### Views
- `tab_flat` — all tab nodes joined with their parent info
- `window_summary` — all win nodes with tab counts

### `quick_query` table
```
id          INTEGER PK
label       TEXT
sql         TEXT
position    INTEGER
is_default  INTEGER (0/1)
```

### `tag` table
```
id    INTEGER PK AUTOINCREMENT
name  TEXT UNIQUE
color TEXT  -- CSS color string, e.g. '#7c9ef8'
```

### `node_tag` table (many-to-many)
```
node_id  INTEGER NOT NULL → node(id) ON DELETE CASCADE
tag_id   INTEGER NOT NULL → tag(id)  ON DELETE CASCADE
PRIMARY KEY (node_id, tag_id)
```
Foreign keys are ON (`PRAGMA foreign_keys=ON` before any BEGIN), so deleting a node or tag removes its tag rows — never delete them by hand. `node.parent_id → node(id)` is NO ACTION: a dangling parent fails with SQLite's generic `FOREIGN KEY constraint failed`. Existing DBs were migrated once (`FK_MIGRATION_SQL`, detected by `node_tag` lacking `REFERENCES`), dropping orphan tag rows and NULLing dangling parents.

### `boot` / `boot_node` tables (permanent)
`initialize()` snapshots `node WHERE chrome_id IS NOT NULL` into `boot_node` under a new `boot` row (`BOOT_SNAPSHOT_SQL`) right before nulling every chrome_id on a browser restart — i.e. exactly what was open at shutdown. No row when nothing was open. The same snapshot also sets `is_saved=1` on every open tab and every open *named* window — non-empty `title`, i.e. user-named or created by a move rule; unnamed windows stay disposable (with `node_touch` dropped around the UPDATE so `updated_at` is preserved), so resync's stale-tab cleanup can't delete a session's unsaved tabs before restore adoption re-attaches them — extension reloads don't do this. A restart is `bgState.browserStarted`, set synchronously by `chrome.runtime.onStartup`; `storage.session` alone isn't enough because an extension reload clears it too (that still nulls chrome_ids, but records no boot). "Last session" = nodes of `MAX(boot.id)`. `get_tree`/`get_rows` expose `in_marked_boot` — membership in the boot chosen by `config.marked_boot` (`''`/absent = newest, `'0'` = none, else a boot id) — and the sidebar tints the row's date gutter (`.upd.prev-boot`, `--prev-boot`). Both FKs cascade, so deleted nodes drop out, and `boot_node_gc` drops a boot once its last node is gone. Snapshots prune to the newest `config.boot_keep` boots (default 20; `BOOT_PRUNE_SQL`, also run when `boot_keep` is set). `get_boots` feeds the Search config section's session picker; `boot:last|prev|any|<id>` searches by session.

Settings panel order: Search (open: session picker, ⧩ filter, `boot_keep`, term cheat-sheet), Tags, Actions, Display (date format + a Colors sub-heading; Reset defaults resets both), Import / Export; all but Search start collapsed.

### `config` table
Key/value store for persistent settings. Written by `set_config`, read by `get_config`.
```
key   TEXT PRIMARY KEY
value TEXT
```

Used keys:
- `color_--<css-prop>` — one entry per CSS custom property (e.g. `color_--bg`, `color_--accent`). Written on any color change; read at load to restore the theme.
- `popup_width`, `popup_height`, `popup_left`, `popup_top` — popup window geometry, updated by `chrome.windows.onBoundsChanged`, applied when opening a new popup.
- `date_format` (default `MM-DD h:mm A`) — template for the tree's updated_at column; tokens `YYYY YY MM DD HH H hh h mm ss A a` (`formatDate` in helpers.js); `''` hides the column. `applyDateFormat` in config.js sizes `--date-w` from it.
- `sql_editor_height` — px height of the SQL editor container (`#sql-input`, native CSS `resize: vertical` grip), saved by a ResizeObserver in sql-panel.js.
- `adopt_candidate_hours` (default 24) — how far back from the newest `updated_at` older than one hour a saved closed window must have changed to qualify as a restore-adoption candidate; also the plain now-relative window for single-tab silent re-attach.

### `win_auto_tag` table
When a tag is registered here for a window node, `onTabCreated` automatically inserts into `node_tag` for every new tab opened in that window.
```
win_node_id  INTEGER NOT NULL → node(id) ON DELETE CASCADE
tag_id       INTEGER NOT NULL → tag(id)  ON DELETE CASCADE
PRIMARY KEY (win_node_id, tag_id)
```
Removing a win_auto_tag entry stops future auto-tagging but does NOT remove the tag from existing node_tag rows.

### `action_rule` table
```
id             INTEGER PK AUTOINCREMENT
name           TEXT
action_type    TEXT  -- 'add_tag' | 'delete' | 'move' | 'save_on_close' | 'save_close'
condition_type TEXT  -- 'search' | 'sql'
condition      TEXT  -- search string or SQL SELECT returning node ids
config         TEXT  -- JSON: {tag_id?, window_name?, target_win_id? (legacy)}
is_auto        INTEGER (0/1)
position       INTEGER
created_at     TEXT
delay_value    INTEGER  -- human-entered age gate (delete / save_close)
delay_unit     TEXT  -- 'Seconds' | 'Minutes' | 'Hours' | 'Days' (no Months: it has no honest length)
delay_secs     INTEGER  -- GENERATED VIRTUAL from the two above; the only one SQL compares
```

The engine (`bg-rules.js`) fills TEMP TABLE `tmp_rule_match(id)` from the condition, then each action is a batch statement:
- `save_on_close`: marks matching open tabs `is_saved=1` — no closing. `onTabRemoved` just honors the flag.

Auto rules with a delay (`delay_secs > 0`) are re-evaluated by the timers in `bg-timers.js`, since no tab event wakes them once their age gate has not yet passed (`runDelayedRules`; only rows the action would still change count as pending, else an already-saved closed tab would be perpetually due).

Every `is_auto` rule (any action type) also runs per-node via `applyAutoRules(nodeId)` on tab create and url/title change: the match set is narrowed to that one node, so each action's batch SQL touches only it. The loop stops early if an action (delete/move) removed the node. `run_auto_actions` still runs the same rules across the whole tree on demand.
- `delete`: after the `delay_secs` age gate, deletes the matched subtrees (recursive CTE, like `delete_node`) and closes any open Chrome tabs/windows they contained. Rows are deleted before the Chrome close so the resulting events no-op.
- `move`: resolves `config.window_name` to a win node by title, creating it as a saved closed root-level window when absent. Matched tabs reparent under it (relative order kept, appended); each moved tab's descendants splice onto its former parent. If a moved tab is open and the target window is closed, the window is reopened around that tab via `chrome.windows.create({tabId})` (its own saved children stay closed) and remaining open tabs are chrome-moved in. A matched tab whose url has a saved closed node in the target window (paired by url + rank) merges into that node instead — the existing node keeps its id/place/created_at and takes the chrome_id, tags, and note if it had none.
- `save_close`: after the same `delay_secs` gate as delete (matches whose `updated_at` is newer than now − `delay_secs` are dropped), marks matching *open* tabs `is_saved=1, is_open=0` and closes the open ones via `chrome.tabs.remove` (the row is already closed, so `onTabRemoved` no-ops).
- `add_tag`: single `INSERT OR IGNORE ... SELECT`.

## Data rules: TEMP triggers + settle

Raw SQL in the SQL panel (`bulk_exec`) obeys the same rules as the extension's handlers because the rules live in connection-local TEMP triggers (`RULE_TRIGGERS_SQL`, all named `tabsql_*`, installed by `installRuleTriggers` in `_initDb`; `ensureRuleTriggers` reinstalls after non-SELECT `bulk_exec`/`exec_raw`, since e.g. `DROP TABLE node` drops them). Triggers do cheap per-row work and queue the rest into TEMP tables; `withDb` runs `settle()` after the handler (also when it threw) and before `takeChanges`/COMMIT.

| Rule | Trigger | Notes |
|---|---|---|
| Delete splices | `tabsql_splice` (BEFORE DELETE, non-win, has children) | Children move to the deleted node's *current* parent and get a path key in `splice_key` (`seg(deleted's key)/seg(child's key)`), so settle's renumber puts them exactly in the deleted node's slot even across nested deletes in one transaction. A key is valid only while `to_parent` = the row's parent and is dropped when the row is moved/reordered. A deleted live group also queues `q_ungroup` for its open tabs. |
| Window delete cascades | `tabsql_win_cascade` (BEFORE DELETE, win) | Deletes the whole subtree (open or closed window), under the internal `cascade_inner` flag. `recursive_triggers` stays OFF: the nested DELETE fires every other trigger, not this one. |
| Delete side effects | `tabsql_node_del` | Open tab/win rows → `q_close` (unless `no_close`); parent → `q_ord` unless it was the last sibling; open tab → `badge`. |
| Order packing | `tabsql_node_ins`, `tabsql_node_move` | Mark old/new parent in `q_ord` (packed appends mark nothing). |
| Auto rules | `tabsql_node_ins`, `tabsql_rules_upd` | New tab, or tab url/title change → `q_rules`, unless `no_rules`/`rules_running`. |
| Badge | `tabsql_node_ins`/`_del`, `tabsql_badge_upd` | Open-tab count may have changed → `ctl('badge')`. |
| `domain` | `tabsql_domain_ins`/`_upd` | See schema above. |
| Closed ⇒ no chrome_id | `tabsql_closed_no_chrome_id` | `is_open` set to 0 NULLs `chrome_id` (Chrome reuses ids). |
| Guards | `tabsql_guard_cycle_*`, `tabsql_guard_type_*` | `RAISE(ABORT, ...)` with a fixed message (no ids: `RAISE` takes only a literal before SQLite 3.48, and the test harness runs 3.46); the SQL panel shows it verbatim. |

`ctl(k)` holds behaviour flags — `cascade` (deletes don't splice; caller deletes whole subtrees: `delete_node`, delete rule, `exec_raw`), `splice_win` (windows splice too: `spliceOutDoomed` only), `no_close` (Chrome object already gone/rebound), `no_rules` (imports, resync, adoption/merge), `rules_running`, `renumbering`, `cascade_inner` — set with `withFlag(k, fn)`, plus the one-shot `badge` signal. The TEMP view `pending(k)` derives the outstanding work from the queues (`ord`, `close`, `ungroup`, `rules`, `badge`); settle reads it once per pass (max 5; hitting the cap logs a feedback loop) and runs `settleOrder` (`SETTLE_ORDER_SQL`: renumber every `q_ord` parent honouring splice keys), `settleClose` (drops `q_close` rows whose `(node_type, chrome_id)` a surviving node now holds — the safety net for graft/merge/adoption — then `tabs.remove`, `windows.remove`, `tabs.ungroup`, each with a 3s timeout), `settleRules` (`applyAutoRules` per queued id still present, under `rules_running`), `settleBadge`. Then `PURGE_SQL` empties every queue and `ctl` unconditionally: queue rows must never outlive the transaction (a stale `q_close` after a restart could close the wrong tab). ROLLBACK / savepoint rollback revert TEMP state like any other.

Deletes that close Chrome objects are therefore delete-triggered only — UPDATEs of `is_open`/`chrome_id` never close anything (`initialize()` NULLs every chrome_id on restart). Never `INSERT OR REPLACE` into `node`: REPLACE deletes without firing delete triggers; use `INSERT ... ON CONFLICT(id) DO UPDATE`.

Known limits of raw SQL: `UPDATE`s on open rows are DB-only — `parent_id`/`order_by` don't move tabs in the strip, `url` doesn't navigate, `is_pinned`/`is_collapsed`/`color_active` don't update live objects, `is_open`/`chrome_id` edits aren't reconciled. A raw `INSERT` without `order_by` gets 0 (sorts first; ties by id). Raw edits to `config`/`tag`/`quick_query` aren't pushed to the sidebar. Statements that can't run in a transaction fail (see Known constraints).

## Node types

| Type | Meaning |
|---|---|
| `win` | Chrome window — `is_open=1` + `chrome_id` while live; `is_open=0` when closed (kept only if saved or holding saved/textnote content) |
| `tab` | Chrome tab — `is_open=1` + `chrome_id` while live; `is_saved=1` marks it sticky regardless of open state |
| `group` | Chrome tab group — `chrome_id` = tabGroup.id, parent = win node, children = tab nodes. Also used as user-defined folders when `chrome_id` is NULL. |
| `textnote` | Freeform text note — counts as keep-worthy content when deciding whether a closing window survives |
| `split` | Visual divider (formerly `separatorline`). Chrome split-view tracking not implemented (no extension API). |

## Module structure

`background.js` is an ES module MV3 service worker (`"type": "module"` in manifest). It imports from `js/bg-*.js` and `js/common.js`. Each `bg-*.js` file exports the functions it provides; event listeners in `bg-sync.js` and `bg-popup.js` register as side effects of import. `handleMessage` (the big switch) and the `onMessage` listener live in `background.js` itself.

Shared mutable service-worker state (`adoptedTabIds`, `movingTabIds`) lives in `bgState` exported from `js/bg-db.js` and imported by `bg-rules.js`, `bg-sync.js` and `background.js`.

### The two-tree sync contract

Chrome's live tabs/windows/groups and the TabSQL tree are reconciled with an asymmetric rule:
- **TabSQL-initiated moves** (`move_node`, drag in the tree) move the node AND its open descendants in Chrome (`syncStripToTree` → `chromeMoveIntoWin`): the window's strip order becomes its open tabs in tree DFS order (minimal moves), and group membership follows the nearest live group ancestor. A closed target window is reopened only if the moved subtree has open tabs, and only around those (its saved tabs stay closed); moving closed/saved nodes leaves it closed. A node moved outside any window stays put in Chrome.
- **Chrome-initiated moves** (tab-strip drag → `onMoved`, cross-window drag → `onDetached`/`onAttached`, group membership or pin change → `onUpdated`, group drag → `tabGroups.onMoved`) reparent ONLY the moved node (`chromeReparentTab` → `reconcileWin` with the tab as forced `mover`): its children splice onto its former slot, and the node lands under the group/window Chrome reports right after its strip predecessor. New tabs (`onTabCreated`) start under their opener / group / window and go through the same placement when that disagrees with the strip.
- **Pinned tabs never parent tabs.** A new tab ignores a pinned opener; `reconcileWindow` treats any tab under a pinned tab as misplaced; pinning (Chrome or `set_tab_pinned`) reparents the tab per the strip and splices its children out; `move_node` onto a pinned tab answers `{ pinnedParent: true }` without moving.
- **Tree-initiated moves end in a Chrome-wins pass**: `chromeMoveIntoWin` finishes with `reconcileTabWindows`, so whatever Chrome clamped (pinned zone) or refused (popup window) is mirrored back into the tree instead of diverging silently. A `movingTabIds` sentinel is dropped when the move turned out to be a no-op (no echo would consume it).
- `movingTabIds` (30s TTL — echo events queue behind the whole handler under `withDb`) marks our own programmatic `chrome.tabs.move` calls so their echo events only refresh `position` instead of re-reparenting. Echoes that slip past it (group/ungroup, Chrome's own repositioning) still no-op because `chromeReparentTab` first checks `treeAgrees`. `onDetached` must never consume the sentinel — the following `onAttached` needs it.
- **Reloads** (worker/extension reload, browser restart incl. later restore adoption, ↺ incl. dedupe merges): Chrome wins — what Chrome shows is what the tree shows; the tree only adds nesting and saved/closed nodes. `reconcileTreeToStrip` (bg-sync.js) first pulls every tab open in a Chrome window but placed elsewhere in the tree (another window, a closed window, root level) under that window's node (`adoptStrayTabs`: children splice into its old slot, appended), then keeps per window the longest run of tabs already in strip order and in their Chrome group (LIS); each other tab, smallest strip index first, splices its children into its old slot and lands right after its strip predecessor at the shallowest level that keeps DFS order, inside its Chrome group's node (moving the group node too when the tab opens the group). DB-only, no Chrome calls; `node_touch` is dropped around it so `updated_at` is preserved. Ported in `test/harness.py` (`reconcile_tree_to_strip`), covered by `test/test_reconcile.py` incl. a fuzz test.
- Tabs belong inside windows: tree drags can't put one outside a window (see Drag & drop placement), and reconciliation pulls any open tab into its Chrome window's node. Closed tabs already outside a window (old data, imports, `upsert_node` inserts without `parent_id`) aren't moved. Close paths still skip nodes whose `chrome_id` is live in another window.

`tree.js` is an ES module entry point. It imports all sidebar sub-modules (which register their own event listeners as side effects on import) then runs the boot sequence. Shared mutable state lives in `js/state.js` as a single exported `state` object; all modules import and mutate it directly.

### Search term parsing

`js/common.js` holds `parseSearchTerms(q)`, which is used by both sides. `buildSearchWhere` in `bg-db.js` calls `parseSearchTerms` directly and converts the result to parameterized SQL LIKE clauses. `highlightText` in `helpers.js` calls `parseSearchTerms` to highlight bare terms in rendered labels. Add new field prefixes to both `buildSearchWhere` (SQL side) and `highlightText` logic when extending search.

## background.js patterns

### DB init (race-safe singleton)
```js
let dbReady = null;
async function ensureDb() {
  if (db) return;
  if (!dbReady) dbReady = _initDb();
  await dbReady;
}
```

### upsertNode — partial UPDATE when id present
```js
function upsertNode(node) {
  const cols = Object.keys(node).filter(k => k !== 'id');
  if ('id' in node) {
    // UPDATE only provided columns; node_touch handles updated_at
    sqlRun(`UPDATE node SET ${cols.map(c => `${c}=?`).join(', ')} WHERE id=?`,
           [...cols.map(c => node[c] ?? null), node.id]);
    return node.id;
  }
  // INSERT
}
```
Safe to call with `{ id, note_text: val }` — won't clobber other fields.

### Reopening existing nodes — graftTabs + adoptedTabIds
Handlers that open Chrome tabs/windows for existing nodes (`open_saved_tab`, `open_saved_window`, `open_search_in_window`, move-rule `chromeMoveIntoWin`) bind them before returning: windows via a direct `UPDATE ... chrome_id`, tabs via `graftTabs` plus `adoptedTabIds`. Because `withDb` serializes entry points, the resulting `onWindowCreated`/`onTabCreated` run only after the handler commits, so they find the window already bound and skip adopted tab ids — no duplicate nodes, no TTL races. `graftTabs` additionally splices out any unsaved stray node holding one of the chrome ids. `open_saved_tab` opens the tab inside its tree window at the index implied by DFS order, reopening a closed window around just that tab (its other saved tabs stay closed).

### Restore adoption (restart / session-restore recovery)
Chrome reuses small integer ids across restarts, so `initialize()` detects a new browser session via a `chrome.storage.session` marker (cleared on restart) and NULLs every stored `chrome_id` first. `resync()` then inserts the restored windows as fresh nodes and `adoptWindows()` merges them back: fresh windows (node created < 3 min ago) are scored against candidates (stale-open, or closed-saved with `updated_at` ≥ `MAX(updated_at older than 1h) - adopt_candidate_hours` — anchored at last pre-restore activity so the restore's own churn is ignored and long browser downtime doesn't age candidates out) by URL-multiset overlap of their tabs; a merge needs ≥ half the fresh tabs matched (err toward duplication) and pairing is greedy best-score, unique both sides. `mergeWindow(from, into, fromLive)` grafts chrome ids onto the old nodes — tabs pair by (url, rank), groups by (title, rank) — so tree placement survives; paired from-nodes carry tags/is_saved/notes over; unpaired children reparent under the adopted window. Both it and `dedupeWindows` need `tmp_live` (`fillLiveTable`).

### Duplicate-window merge (manual refresh only)
The ↺ button sends `resync { dedupe: true }`; after resync, `dedupeWindows` repeatedly merges the weakest redundant window: one whose every distinct tab URL exists in a single other window. When two windows cover each other the deeper nesting (max descendant level below the win) survives, then more tabs, then older id. Two live windows are never merged. A live redundant window grafts its Chrome identity onto the kept closed one; a closed one just folds in. The same adoption runs debounced (`scheduleAdoption`, 1.5s) after tab/window creation bursts for post-boot restores, and `onTabCreated` silently re-attaches a single restored tab to a recently saved same-URL node under the same window (Ctrl+Shift+T).

### resync stale cleanup
Open nodes no longer present in Chrome: saved tabs close in place; unsaved stale tabs and stale groups are deleted with survivors spliced up to the nearest kept ancestor (`spliceOutDoomed`: one DELETE under `splice_win`, so even a doomed window's surviving descendants splice out in place instead of cascading); stale windows survive (promoted to `is_saved=1`) only when holding saved or textnote content. `resync` never touches `is_saved` of matched nodes, and changes `parent_id`/`order_by` only in its final step, `reconcileTreeToStrip`.

### auto action rules
All `is_auto=1` rules are evaluated against the affected node when a tab is CREATED or its url/title changes (the triggers queue it; settle runs `applyAutoRules` after the handler, so e.g. `onTabCreated`'s window auto-tags are already in place) — `save_on_close` sets `is_saved=1` while the tab is still open, `add_tag`/`move`/`delete` act immediately. `onTabRemoved` does no rule matching — it just keeps saved nodes and deletes unsaved ones.

## Message protocol (background.js ↔ tree.js)

All messages: `{ to: 'background', cmd, payload }` → response `{ ok, data }` or `{ ok: false, error }`.

| cmd | payload | returns |
|---|---|---|
| `bulk_exec` | `{ sql }` | `{ rows }` |
| `upsert_node` | `{ node }` | `{ id }` — inserts without `parent_id` land at the root level |
| `import_nodes` | `{ nodes[] }` | `{ count }` — bulk insert in one savepoint; each node's `parent` is an index into `nodes` (parents first, null = root) |
| `exec_raw` | `{ sql }` | multi-statement `db.exec` in one savepoint (SQL import) under `cascade` + `no_rules` with `defer_foreign_keys` (exports are `ORDER BY id`); rolls back with an error if `foreign_key_check` finds dangling references |
| `delete_node` | `{ id }` | — deletes the node and all descendants (recursive CTE under `cascade`); settle closes their open tabs/windows before COMMIT |
| `get_rows` | `{ ids[] }` | `{ rows }` — get_tree-shaped rows for those ids (patch fetch) |
| `get_tree` | `{ rootId?, all? }` | `{ rows, stats? }` — sidebar rows (the columns the sidebar renders + `child_count`, `is_dup`, `tags` JSON array): children of `rootId` (null = root level), descending only into expanded nodes unless `all`; `stats` (`nodes`, `open_tabs`, `open_wins`) when no `rootId` |
| `move_node` | `{ id, parent_id, order_by }` | TabSQL-side move (lands at `order_by - 0.5`); open tabs in the subtree follow in Chrome (`syncStripToTree`). Returns `{ needsWindow: true }` without moving when a tab would end up with no win ancestor (`STRANDS_TABS_SQL`) |
| `search` | `{ q }` | `{ matchedCount, visibleIds, rows }` — supports field-prefix syntax; `rows` (get_tree shape) cover matches + ancestors so collapsed hits can render |
| `open_saved_tab` | `{ nodeId }` | reopens a closed tab node in its tree window (see Reopening existing nodes) |
| `open_saved_window` | `{ winNodeId }` | reopens all saved descendant tabs (DFS order) into a new window; nodes keep is_saved=1 |
| `save_window` | `{ winNodeId }` | marks win + all descendant tabs saved, then closes the Chrome window |
| `move_to_new_window` | `{ id, parent_id?, order_by? }` | `{ moved }` — reparents the subtree under a new root win node; open tabs (DFS order) chrome-move into a new window via `chromeMoveIntoWin`; live groups in the subtree become folders (chrome_id NULL). The new win goes at the root end, or at `parent_id`/`order_by` (move_node slot semantics) when given; with no open tabs it's a saved closed window |
| `open_search_in_window` | `{ q }` | moves matching leaf tab nodes to a new window (moves open tabs via chrome.tabs.move, opens fresh for saved tabs reusing existing nodes) |
| `save_close_search` | `{ q }` | saves and closes all matching leaf tab nodes |
| `close_search` | `{ q }` | closes (discards) all matching open leaf tab nodes |
| `get_quick_queries` | — | `{ rows }` |
| `save_quick_query` | `{ id?, label, sql }` | upsert by id |
| `delete_quick_query` | `{ id }` | — |
| `seed_default_queries` | — | `{ added }` |
| `get_tags` | — | `{ rows }` |
| `save_tag` | `{ id?, name, color }` | `{ id }` |
| `delete_tag` | `{ id }` | removes from node_tag and win_auto_tag too |
| `get_node_tags` | `{ nodeId }` | `{ rows }` — tag rows for one node |
| `set_node_tags` | `{ nodeId, tagIds[] }` | replaces all tags for node |
| `get_win_auto_tags` | `{ winNodeId }` | `{ rows }` |
| `set_win_auto_tag` | `{ winNodeId, tagId, enabled }` | insert or delete win_auto_tag row |
| `tag_search_results` | `{ q, tagId }` | tags all matching nodes; adds win_auto_tag for window nodes |
| `get_action_rules` | — | `{ rows }` |
| `save_action_rule` | `{ id?, name, action_type, condition_type, condition, config, is_auto }` | `{ id }` |
| `delete_action_rule` | `{ id }` | — |
| `run_action_rule` | `{ id }` | `{ affected }` |
| `run_auto_actions` | — | `{ total }` — runs all is_auto=1 rules |
| `resync` | `{ dedupe? }` | `{ merged? }` — reconcile with Chrome; `dedupe` also runs `dedupeWindows` |
| `get_schema` | — | `{ schema }` — object keyed by table/view name, values are PRAGMA table_info rows |
| `get_config` | `{ key? }` | `{ value }` if key given; `{ values: {key→val} }` for all entries |
| `set_config` | `{ key, value }` or `{ entries: {key→val} }` | — |

## Search term parser

`parseSearchTerms(q)` in `js/common.js` splits a query into `[{field, value}]` (`field:"quoted value"` and bare `"quoted phrase"` allowed; an unbalanced quote runs to the end of the string). Field is null for bare terms. `buildSearchWhere(q)` in `bg-db.js` calls it and returns `{ where, params }` for a parameterized SQL WHERE clause. Supported field prefixes: `title`, `url`, `domain`, `note`, `label`, `tag`, `boot` (`last`/`prev`/`any`/id — nodes open at that browser restart), `win` (only win nodes are title-matched; yields each such window plus its entire subtree, nested windows included; other terms then narrow it), `id` (`id:1,2,3` — exact id list; the SQL panel's ⧩ Filter button writes one from the last result's `id`/`node_id` column).

### updateBadge
Called by settle whenever a trigger raised the `badge` signal (open tab inserted/deleted/opened/closed), and on boot. Queries the open tab count and sets `chrome.action.setBadgeText`.

### Popup geometry persistence
`chrome.windows.onBoundsChanged` fires whenever the popup is moved or resized. If the changed window matches `popupWinId` in session storage, the new `width/height/left/top` values are written to the `config` table. `openOrFocusPopup` reads those four keys before calling `chrome.windows.create`.

## tree.js key patterns

### db helper (8s timeout)
```js
const db = {
  send(cmd, payload) { /* Promise with 8s timeout */ },
  query(sql), deleteNode(id), moveNode(id, parent_id, pos), upsertNode(node), openSavedTab(nodeId)
};
```

### Focus highlighting
`focusState` tracks `activeTabChromeIds` (one per open window) and `focusedWinChromeId`. `syncFocusState()` polls `chrome.windows.getAll` at boot and on manual refresh only (not every `load()`). `chrome.tabs.onActivated` and `chrome.windows.onFocusChanged` update state surgically. `applyFocusHighlights()` adds/removes `.focus-active` class. Configurable via `--focus-bg` CSS variable.

### Lazy-loaded tree
The sidebar caches only visible rows: `load()` calls `get_tree` (expanded subtrees only), `render` merges `search` rows, and expanding a node (`toggleCollapsed` → `is_collapsed=0`; patch.js then fetches `get_tree {rootId}`) merges its subtree. `state.allNodes`/`nodeMap`/`childIndex` are that cache — never assume a node's descendants are loaded. Toggles/badges use `child_count`; deletes close their tabs in the background (settle); drag-out markdown of a collapsed node uses a subtree prefetched on `mousedown` (`state.dragSubtree`); drop onto a collapsed parent appends at `child_count`.

### Duplicate URL indicator
`is_dup` comes from SQL per row (indexed `EXISTS` on another node with the same url). Duplicate nodes show a colored circle (`.dup-dot`) prepended before the icon, colored `--dup-url`.

### Saved indicator
Saved tabs/windows show a green circle (`.saved-dot`, colored `--saved-tab`) before the icon, whether open or closed. Icons key off `is_open` (`⬤`/`·`, `🪟`/`📁`). The context menu has "Toggle saved"; the 💾 button marks saved then closes (the sticky flag keeps the node).

### Row layout
Each `.node` row starts with a fixed-width `.upd` column (`--date-w`, local `updated_at` in `state.dateFormat`, full timestamp in its tooltip), then a `.indent` spacer of `depth * 16px`, then toggle/indicators/icon. Depth is also in `data-depth`.

### Drag & drop placement (events.js)
A drop lands in a *gap* between visible rows (dragged subtree excluded): top half of a row = gap above it, bottom half / its note row = gap below. Base placement for gap (A above, B below): B deeper than A → first child of A; otherwise right after A as its sibling; the dragged node's own gap keeps its current placement. Horizontal travel while the gap stays the same re-parents, one level per `INDENT` (16px) from where the pointer entered the gap: right = append under the sibling just above (`'end'` via `child_count` when it's collapsed), left = just after the current parent, allowed only from the end of the parent's (visible) children so the node never jumps below siblings. Entering another gap resets the anchor. `.drop-line` (absolute in `#tree`) shows where it lands at the target depth; the target parent gets `.drag-over`. The drop sends `move_node` with `order_by` = after-sibling's `order_by + 1`, `0` for first, or `child_count`. Tabs must stay inside windows: when `move_node` answers `needsWindow`, `#win-dialog` offers "New window here" (`move_to_new_window` at the drop slot) or Cancel (Esc / backdrop).

### Drag out as markdown
`dragstart` sets `text/plain` to `subtreeMarkdown(id)` — a nested `- [title](url) — note` list of the node and its descendants (only those in `state.searchVisible` while a search is active) — so dropping into an external editor pastes it. In-tree drops ignore dataTransfer and use `state.dragSrcId`.

### Note rows
Only nodes with `note_text` emit a sibling `.note-row[data-note-for=id]` div (`noteRowHtml`). Edit button (`✎`) creates one if missing and replaces its content with an inline input; saves via `upsertNode({ id, note_text })`; an empty result removes the row.

### Inline edit saves without full re-render
The `act-edit` handler surgically updates the note row DOM and `nodeMap[id].note_text` in place. `load()` is not called — avoids collapsing the tree.

### Incremental DOM (change push)
The sidebar never reloads after its own mutations or on Chrome events. TEMP triggers (`DIRTY_SQL` in rules-sql.js) record into `dirty(id, removed)` every node whose rendered columns (the WHEN list of `tabsql_dirty_upd`) change, plus old/new parents (child_count) and same-url rows whose `is_dup` flips; node_tag changes dirty the node; tag edits set `dirty_tags`. `withDb` drains them via `takeChanges()` right before COMMIT and, after commit, `onDbChanges` posts `{ changed, removed, stats }` to every `sidebar` port — or `{ reload }` when tags changed, >500 ids, or the commit failed. `applyChanges` (patch.js) serializes and merges pushes, fetches changed rows (`get_rows`), loads subtrees that just became expanded, then per affected rendered parent: removes rows, inserts new ones before the next kept sibling, replaces rows whose rendered signature changed (keeping an open note editor), and re-renders a whole child block when surviving siblings reorder. Search mode, `reload`, or an in-flight `load()` fall back to `scheduleRefresh`. So `toggleCollapsed` is just an `is_collapsed` update. Anything that changes rendered output must come from a `node` column in `tabsql_dirty_upd`'s WHEN list or be covered by a trigger — otherwise the sidebar goes stale.

### scheduleRefresh
Debounced `load()` (600ms, render.js) — the fallback path for patch.js and manual refresh.

## CSS conventions (index.html)

- CSS custom properties in `:root`: `--bg`, `--surface`, `--border`, `--accent`, `--text`, `--muted`, `--hover`, `--win-icon`, `--tab-icon`, `--focus-bg`, `--dup-url`, `--saved-tab`, `--indent` (16px), `--row-h` (28px)
- `.action-editor` is a two-column grid (`max-content 1fr`); `.action-editor-row` uses `display: contents` so rows can still be hidden with inline `display: none`
- `.node` rows indent via an inline-width `.indent` spacer after the `.upd` date column — not nested divs
- One shared `.actions` toolbar (`actionsHtml(n)` in render.js) is moved into the hovered row by a `mouseover` listener in events.js — rows don't carry their own buttons. The `.upd` tooltip is likewise filled on first hover from `data-ts`
- `.node` uses `content-visibility: auto` so off-screen rows skip layout/paint
- `.node.open-tab .label` → tab-icon color for open tabs
- `.node.focus-active` → focus-bg highlight for active tab in each window and the focused window node
- `#sql-resize` is a 5px drag handle between tree and SQL panel; `mousemove` on `document` adjusts `#sql-panel` height

## Coding conventions

- No comments unless the WHY is non-obvious
- No confirmation dialogs on delete
- No feature flags or backwards-compat shims
- Data rules (splice, cascade, closes, order packing, domain, auto-rule queueing, tag cleanup) belong in triggers/FKs, not call sites — see Data rules; change SQL in `js/rules-sql.js` and cover it in `test/`
- Prefer targeted DOM mutations over full re-renders when only one node changes
- `escHtml()` is defined in tree.js
- **Prefer SQL over JS logic** — when an operation can be expressed as a SQL query (SELECT, UPDATE, DELETE with subqueries, CTEs, recursive CTEs), do it in SQL rather than looping in JS. Use `node_tree` view for recursive ancestor/descendant queries instead of JS recursion.

## Views

| View | Purpose |
|---|---|
| `tab_flat` | All tab nodes joined with their direct parent |
| `window_summary` | Win nodes with open/total tab counts |
| `node_tree` | All nodes with `level` (depth, 1=root level, i.e. windows), `win_node_id` (ancestor win id), `group_node_id` (ancestor group id) — use for recursive descendant queries instead of JS recursion |

## Known constraints

- Bash sandbox is broken in this environment (bwrap fails: `Can't mount tmpfs on .../.aws`) — use Read/Edit/Write tools directly; ask the user to run shell commands
- wa-sqlite WASM requires `'wasm-unsafe-eval'` in the extension's CSP (already in manifest.json)
- The code assumes the bundled SQLite supports window functions (≥3.25) and `RETURNING` (≥3.35)
- SQLite gotcha: correlated subqueries in an UPDATE see rows the same statement already modified — snapshot ranks into a temp table first (see `SETTLE_ORDER_SQL`)
- SQLite trigger bodies: DML targets can't be schema-qualified (`DELETE FROM node`, not `main.node`; SELECTs may qualify); `WITH RECURSIVE` works inside subqueries but not as a top-level WITH on DML; `RAISE()` message must be a literal in the SQLite the tests run (3.46)
- `PRAGMA foreign_keys` only takes effect outside a transaction (set in `_initDb` before BEGIN; `bulk_exec` can't turn it off). `PRAGMA defer_foreign_keys=ON` works inside one and resets at COMMIT
- `sqlQuery`/`sqlRun` params are EITHER a positional array or an all-named object keyed with the prefix (`{':name': v}`) — never mix `?` with named params in one statement. Only the first statement of the SQL runs; use `sqlExec` for multi-statement scripts (not cached, no params)
- Service workers are terminated by Chrome when idle and restart on next event — `initialize()` must be idempotent; a `chrome.storage.session` marker distinguishes SW restarts (chrome_ids valid) from browser restarts (all chrome_ids invalid, nulled before resync)
- Storage is wa-sqlite + `IDBMirrorVFS` (IndexedDB database `tabsql-mirror`): the DB lives in memory and each commit writes only changed pages; `PRAGMA synchronous=normal` doesn't wait for that write, `locking_mode=exclusive`, `temp_store=memory`. Every SQL helper is async. ALL DB access must run inside `withDb(fn)` — message handler, `guard`ed Chrome listeners, `initialize`, `scheduleAdoption`, `queueWindowPositions`, bg-popup. It serializes entry points (cached statements and TEMP tables are shared, and awaits would otherwise interleave them) and wraps each in BEGIN/COMMIT, so one handler = one IndexedDB write; partial work commits even when the handler throws. Never call `withDb` from inside an entry point (deadlock) — nested atomicity uses `inTransaction` (SAVEPOINT). Consequences: statements that can't run in a transaction (`VACUUM`, user `BEGIN`/`COMMIT`) fail in `bulk_exec`; Chrome events arriving while a handler awaits Chrome queue behind it. On first boot with an empty mirror DB, `importLegacy` copies the sql.js-era image (IndexedDB `tabsql`/`db`/`main`) once; that old database is left in place as a backup.
