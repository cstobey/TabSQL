// All schema DDL, TEMP trigger DDL and settle SQL, as plain template-string constants.
// test/harness.py parses this file and runs the same SQL under Python's sqlite3, so keep
// every SQL constant in the form `export const NAME = \`...\`;` with no backslashes and
// no `${...}` except references to constants defined earlier in this file.

// ── Persistent schema ────────────────────────────────────────────────────────

export const TAG_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS node_tag (
    node_id INTEGER NOT NULL REFERENCES node(id) ON DELETE CASCADE,
    tag_id  INTEGER NOT NULL REFERENCES tag(id)  ON DELETE CASCADE,
    PRIMARY KEY (node_id, tag_id)
  );
  CREATE TABLE IF NOT EXISTS win_auto_tag (
    win_node_id INTEGER NOT NULL REFERENCES node(id) ON DELETE CASCADE,
    tag_id      INTEGER NOT NULL REFERENCES tag(id)  ON DELETE CASCADE,
    PRIMARY KEY (win_node_id, tag_id)
  );`;

export const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS node (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    parent_id      INTEGER REFERENCES node(id),
    node_type      TEXT    NOT NULL,
    position       INTEGER NOT NULL DEFAULT 0,
    is_collapsed   INTEGER NOT NULL DEFAULT 0,
    is_open        INTEGER NOT NULL DEFAULT 0,
    is_saved       INTEGER NOT NULL DEFAULT 0,
    is_pinned      INTEGER NOT NULL DEFAULT 0,
    order_by       INTEGER NOT NULL DEFAULT 0,
    chrome_id      INTEGER DEFAULT NULL,
    title          TEXT,
    url            TEXT,
    domain         TEXT,
    favicon_url    TEXT,
    note_text      TEXT,
    color_active   TEXT,
    color_saved    TEXT,
    relicons       TEXT,
    win_rect       TEXT,
    created_at     TEXT    NOT NULL DEFAULT (datetime('now')),
    updated_at     TEXT    NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_type   ON node (node_type);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_chrome_type_uniq ON node (node_type, chrome_id) WHERE chrome_id IS NOT NULL;
  DROP VIEW IF EXISTS tab_flat;
  DROP VIEW IF EXISTS window_summary;
  DROP VIEW IF EXISTS node_tree;
  CREATE VIEW node_tree AS
    WITH RECURSIVE tree(id, node_type, level, win_node_id, group_node_id) AS (
      SELECT id, node_type, 1, NULL, NULL
      FROM node WHERE parent_id IS NULL
      UNION ALL
      SELECT n.id, n.node_type,
             t.level + 1,
             CASE WHEN t.node_type = 'win' THEN t.id ELSE t.win_node_id END,
             CASE WHEN t.node_type = 'group' THEN t.id ELSE t.group_node_id END
      FROM node n JOIN tree t ON n.parent_id = t.id
    )
    SELECT n.*, t.level, t.win_node_id, t.group_node_id
    FROM node n JOIN tree t ON n.id = t.id;
  CREATE VIEW tab_flat AS
    SELECT n.id, n.node_type, n.title, n.url, n.favicon_url,
           n.is_open, n.is_saved, n.is_collapsed, n.position,
           n.color_active, n.color_saved,
           p.id AS parent_id, p.title AS parent_title, p.node_type AS parent_type,
           n.created_at, n.updated_at
    FROM node n LEFT JOIN node p ON n.parent_id = p.id
    WHERE n.node_type = 'tab';
  CREATE VIEW window_summary AS
    SELECT w.id, w.node_type,
           COALESCE(w.title, 'Untitled') AS title,
           w.is_open, w.is_saved, w.is_collapsed, w.win_rect,
           COUNT(t.id) AS tab_count, COALESCE(SUM(t.is_open), 0) AS open_tab_count
    FROM node w
    LEFT JOIN node_tree t ON t.win_node_id = w.id AND t.node_type = 'tab'
    WHERE w.node_type = 'win'
    GROUP BY w.id;
  CREATE TABLE IF NOT EXISTS quick_query (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    label      TEXT    NOT NULL,
    sql        TEXT    NOT NULL,
    position   INTEGER NOT NULL DEFAULT 0,
    is_default INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_qquery_pos ON quick_query (position);
  CREATE TABLE IF NOT EXISTS tag (
    id    INTEGER PRIMARY KEY AUTOINCREMENT,
    name  TEXT NOT NULL UNIQUE,
    color TEXT NOT NULL DEFAULT '#7c9ef8'
  );
  ${TAG_TABLES_SQL}
  CREATE TABLE IF NOT EXISTS action_rule (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    name           TEXT NOT NULL,
    action_type    TEXT NOT NULL,
    condition_type TEXT NOT NULL,
    condition      TEXT NOT NULL,
    config         TEXT,
    is_auto        INTEGER NOT NULL DEFAULT 0,
    position       INTEGER NOT NULL DEFAULT 0,
    created_at     TEXT NOT NULL DEFAULT (datetime('now')),
    delay_value    INTEGER NOT NULL DEFAULT 0,
    delay_unit     TEXT NOT NULL DEFAULT 'Days' CHECK (delay_unit IN ('Seconds','Minutes','Hours','Days')),
    delay_secs     INTEGER GENERATED ALWAYS AS (delay_value * CASE delay_unit
                     WHEN 'Seconds' THEN 1 WHEN 'Minutes' THEN 60 WHEN 'Hours' THEN 3600 ELSE 86400 END) VIRTUAL
  );
  CREATE TABLE IF NOT EXISTS config (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS boot (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    started_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS boot_node (
    boot_id INTEGER NOT NULL REFERENCES boot(id) ON DELETE CASCADE,
    node_id INTEGER NOT NULL REFERENCES node(id) ON DELETE CASCADE,
    PRIMARY KEY (boot_id, node_id)
  ) WITHOUT ROWID;
  CREATE TRIGGER IF NOT EXISTS boot_node_gc AFTER DELETE ON boot_node
  BEGIN
    DELETE FROM boot WHERE id = OLD.boot_id AND NOT EXISTS (SELECT 1 FROM boot_node WHERE boot_id = OLD.boot_id);
  END;`;

// One-time, for action_rule tables created before delays had their own columns:
// delay_days moves out of the config JSON. applySchema runs it only when delay_secs is
// missing (pragma_table_xinfo, since generated columns are hidden from table_info).
export const ACTION_DELAY_MIGRATION_SQL = `
  ALTER TABLE action_rule ADD COLUMN delay_value INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE action_rule ADD COLUMN delay_unit TEXT NOT NULL DEFAULT 'Days'
    CHECK (delay_unit IN ('Seconds','Minutes','Hours','Days'));
  ALTER TABLE action_rule ADD COLUMN delay_secs INTEGER GENERATED ALWAYS AS (delay_value * CASE delay_unit
    WHEN 'Seconds' THEN 1 WHEN 'Minutes' THEN 60 WHEN 'Hours' THEN 3600 ELSE 86400 END) VIRTUAL;
  UPDATE action_rule SET delay_value = MAX(0, CAST(COALESCE(json_extract(config, '$.delay_days'), 0) AS INTEGER)),
                         config = json_remove(config, '$.delay_days')
    WHERE json_valid(config);`;

// The former single 'session' root is gone; its children become roots
export const SESSION_MIGRATION_SQL = `
  UPDATE node SET parent_id=NULL WHERE parent_id IN (SELECT id FROM node WHERE node_type='session');
  DELETE FROM node_tag WHERE node_id IN (SELECT id FROM node WHERE node_type='session');
  DELETE FROM node WHERE node_type='session';`;

// One-time: tag tables gain ON DELETE CASCADE foreign keys. PRAGMA foreign_keys=ON
// doesn't validate existing rows, so legacy orphans are repaired here first.
export const FK_MIGRATION_SQL = `
  UPDATE node SET parent_id = NULL
    WHERE parent_id IS NOT NULL AND parent_id NOT IN (SELECT id FROM node);
  ALTER TABLE node_tag     RENAME TO node_tag_old;
  ALTER TABLE win_auto_tag RENAME TO win_auto_tag_old;
  ${TAG_TABLES_SQL}
  INSERT OR IGNORE INTO node_tag SELECT node_id, tag_id FROM node_tag_old
    WHERE node_id IN (SELECT id FROM node) AND tag_id IN (SELECT id FROM tag);
  INSERT OR IGNORE INTO win_auto_tag SELECT win_node_id, tag_id FROM win_auto_tag_old
    WHERE win_node_id IN (SELECT id FROM node) AND tag_id IN (SELECT id FROM tag);
  DROP TABLE node_tag_old;
  DROP TABLE win_auto_tag_old;`;

// chrome_id lookups always filter node_type too, so idx_chrome_type_uniq covers them
export const INDEX_SQL = `
  DROP INDEX IF EXISTS idx_parent;
  DROP INDEX IF EXISTS idx_chrome;
  CREATE INDEX IF NOT EXISTS idx_parent_order ON node (parent_id, order_by);
  CREATE INDEX IF NOT EXISTS idx_url          ON node (url);
  CREATE INDEX IF NOT EXISTS idx_node_tag_tag ON node_tag (tag_id);`;

// updated_at tracks meaningful change only. Chrome-mirror churn (position, chrome_id,
// favicon, win_rect, collapse) and renumbering (order_by) don't count; user moves
// that only touch order_by set updated_at explicitly, which this trigger respects.
export const NODE_TOUCH_SQL = `
  DROP TRIGGER IF EXISTS node_touch;
  CREATE TRIGGER node_touch AFTER UPDATE ON node
  WHEN NEW.updated_at IS OLD.updated_at AND (
       NEW.parent_id    IS NOT OLD.parent_id    OR NEW.node_type   IS NOT OLD.node_type
    OR NEW.is_open      IS NOT OLD.is_open      OR NEW.is_saved    IS NOT OLD.is_saved
    OR NEW.is_pinned    IS NOT OLD.is_pinned    OR NEW.title       IS NOT OLD.title
    OR NEW.url          IS NOT OLD.url          OR NEW.note_text   IS NOT OLD.note_text
    OR NEW.color_active IS NOT OLD.color_active OR NEW.color_saved IS NOT OLD.color_saved)
  BEGIN
    UPDATE node SET updated_at = datetime('now') WHERE id = NEW.id;
  END;`;

// Keeps the newest config.boot_keep boots (default 20, minimum 1).
export const BOOT_PRUNE_SQL = `
  DELETE FROM boot WHERE id NOT IN (
    SELECT id FROM boot ORDER BY id DESC
    LIMIT MAX(1, COALESCE((SELECT CAST(value AS INTEGER) FROM config WHERE key='boot_keep'), 20)));`;

// Browser *restart* detected (initialize, before every chrome_id is nulled; never for an
// extension reload): records what was open at shutdown — "last session" is the newest
// boot's nodes; no boot row when nothing was open — and saves every open tab and every open *named* window (title set by the user or a move rule; unnamed windows stay disposable), so the
// stale-tab cleanup in resync can't delete a session's unsaved tabs before restore
// adoption re-attaches them. node_touch is dropped around the save so updated_at keeps
// the real last-change time (adoption anchors and delete-rule delays read it).
export const BOOT_SNAPSHOT_SQL = `
  INSERT INTO boot DEFAULT VALUES;
  INSERT INTO boot_node SELECT (SELECT MAX(id) FROM boot), id FROM node WHERE chrome_id IS NOT NULL;
  DELETE FROM boot WHERE id = (SELECT MAX(id) FROM boot) AND NOT EXISTS (SELECT 1 FROM boot_node WHERE boot_id = boot.id);
  ${BOOT_PRUNE_SQL}
  DROP TRIGGER IF EXISTS node_touch;
  UPDATE node SET is_saved=1 WHERE is_saved=0 AND chrome_id IS NOT NULL
    AND (node_type='tab' OR (node_type='win' AND COALESCE(title, '') != ''));
  ${NODE_TOUCH_SQL}`;

// Tabs must live inside a window: strand = 1 when moving :id under :pid (NULL = root level)
// would leave a tab — the node or a descendant not inside a nested win — with no win
// ancestor. move_node refuses such moves; the sidebar offers a new window instead.
export const STRANDS_TABS_SQL = `
  WITH RECURSIVE anc(id, node_type, parent_id) AS (
    SELECT id, node_type, parent_id FROM node WHERE id = :pid
    UNION ALL
    SELECT n.id, n.node_type, n.parent_id FROM node n JOIN anc a ON n.id = a.parent_id
  ), sub(id, node_type) AS (
    SELECT id, node_type FROM node WHERE id = :id
    UNION ALL
    SELECT n.id, n.node_type FROM node n JOIN sub s ON n.parent_id = s.id WHERE s.node_type != 'win'
  )
  SELECT NOT EXISTS (SELECT 1 FROM anc WHERE node_type='win')
     AND EXISTS (SELECT 1 FROM sub WHERE node_type='tab') AS strand`;

// ── Change feed for the sidebar (TEMP) ───────────────────────────────────────
// Records which node rows the sidebar must re-read: rows whose rendered columns
// changed, parents whose child_count changed, and rows whose is_dup flipped (a url's
// count crossing 1↔2). Tag renames/recolors set a flag instead (every chip of that tag
// changes). withDb drains this before COMMIT. The WHEN list of tabsql_dirty_upd is the
// set of rendered columns: anything the sidebar shows must be listed there.
export const DIRTY_SQL = `
  CREATE TEMP TABLE IF NOT EXISTS dirty (id INTEGER PRIMARY KEY, removed INTEGER NOT NULL);
  CREATE TEMP TABLE IF NOT EXISTS dirty_tags (k INTEGER PRIMARY KEY);

  CREATE TEMP TRIGGER IF NOT EXISTS tabsql_dirty_ins AFTER INSERT ON main.node BEGIN
    INSERT OR REPLACE INTO dirty VALUES (NEW.id, 0);
    INSERT OR IGNORE INTO dirty SELECT NEW.parent_id, 0 WHERE NEW.parent_id IS NOT NULL;
    INSERT OR IGNORE INTO dirty SELECT id, 0 FROM main.node
      WHERE url = NEW.url AND (SELECT COUNT(*) FROM main.node WHERE url = NEW.url) = 2;
  END;

  CREATE TEMP TRIGGER IF NOT EXISTS tabsql_dirty_del AFTER DELETE ON main.node BEGIN
    INSERT OR REPLACE INTO dirty VALUES (OLD.id, 1);
    INSERT OR IGNORE INTO dirty SELECT OLD.parent_id, 0 WHERE OLD.parent_id IS NOT NULL;
    INSERT OR IGNORE INTO dirty SELECT id, 0 FROM main.node
      WHERE url = OLD.url AND (SELECT COUNT(*) FROM main.node WHERE url = OLD.url) = 1;
  END;

  CREATE TEMP TRIGGER IF NOT EXISTS tabsql_dirty_upd AFTER UPDATE ON main.node
  WHEN NEW.parent_id IS NOT OLD.parent_id OR NEW.order_by IS NOT OLD.order_by
    OR NEW.node_type IS NOT OLD.node_type OR NEW.is_collapsed IS NOT OLD.is_collapsed
    OR NEW.is_open IS NOT OLD.is_open OR NEW.is_saved IS NOT OLD.is_saved
    OR NEW.is_pinned IS NOT OLD.is_pinned OR NEW.chrome_id IS NOT OLD.chrome_id
    OR NEW.title IS NOT OLD.title OR NEW.url IS NOT OLD.url
    OR NEW.favicon_url IS NOT OLD.favicon_url OR NEW.note_text IS NOT OLD.note_text
    OR NEW.relicons IS NOT OLD.relicons OR NEW.updated_at IS NOT OLD.updated_at
  BEGIN
    INSERT OR IGNORE INTO dirty VALUES (NEW.id, 0);
    INSERT OR IGNORE INTO dirty SELECT p, 0 FROM (SELECT OLD.parent_id p UNION SELECT NEW.parent_id)
      WHERE p IS NOT NULL AND OLD.parent_id IS NOT NEW.parent_id;
    INSERT OR IGNORE INTO dirty SELECT id, 0 FROM main.node
      WHERE OLD.url IS NOT NEW.url AND url = OLD.url AND (SELECT COUNT(*) FROM main.node WHERE url = OLD.url) = 1;
    INSERT OR IGNORE INTO dirty SELECT id, 0 FROM main.node
      WHERE OLD.url IS NOT NEW.url AND url = NEW.url AND (SELECT COUNT(*) FROM main.node WHERE url = NEW.url) = 2;
  END;

  CREATE TEMP TRIGGER IF NOT EXISTS tabsql_dirty_node_tag_ins AFTER INSERT ON main.node_tag BEGIN
    INSERT OR IGNORE INTO dirty VALUES (NEW.node_id, 0);
  END;
  CREATE TEMP TRIGGER IF NOT EXISTS tabsql_dirty_node_tag_del AFTER DELETE ON main.node_tag BEGIN
    INSERT OR IGNORE INTO dirty VALUES (OLD.node_id, 0);
  END;
  CREATE TEMP TRIGGER IF NOT EXISTS tabsql_dirty_tag_upd AFTER UPDATE ON main.tag BEGIN
    INSERT OR IGNORE INTO dirty_tags VALUES (1);
  END;`;

// ── Data rules (TEMP) ────────────────────────────────────────────────────────
// Triggers do cheap per-row work and queue the rest; withDb's settle() drains the
// queues after the handler and before COMMIT, Chrome side effects included. TEMP so
// they can use the TEMP queues and add no IndexedDB page writes.
//
// ctl(k): behaviour flags  cascade        node deletes don't splice children (caller deletes whole subtrees)
//                          cascade_inner  set only inside tabsql_win_cascade
//                          splice_win     windows splice like other nodes (spliceOutDoomed only)
//                          renumbering    settle's own order_by writes don't re-mark q_ord
//                          no_close       deleted open rows don't close Chrome tabs/windows/groups
//                          no_rules       new/renamed tabs don't queue auto rules (imports, resync)
//                          rules_running  rule actions don't re-queue auto rules
//         one-shot signal  badge          the open-tab count may have changed
// Order sort keys: seg(x) = printf('%018.6f', x + 1e9) — fixed width, so string order is
// numeric order for fractional (move slots: order_by - 0.5) and negative order_by.
export const RULES_TEMP_SQL = `
  CREATE TEMP TABLE IF NOT EXISTS ctl (k TEXT PRIMARY KEY);
  CREATE TEMP TABLE IF NOT EXISTS q_ord (pid INTEGER);
  CREATE UNIQUE INDEX IF NOT EXISTS temp.q_ord_pid ON q_ord (IFNULL(pid, -1));
  CREATE TEMP TABLE IF NOT EXISTS splice_key (id INTEGER PRIMARY KEY, to_parent INTEGER, k TEXT NOT NULL);
  CREATE TEMP TABLE IF NOT EXISTS q_close (node_type TEXT NOT NULL, chrome_id INTEGER NOT NULL,
                                           PRIMARY KEY (node_type, chrome_id));
  CREATE TEMP TABLE IF NOT EXISTS q_ungroup (chrome_id INTEGER PRIMARY KEY);
  CREATE TEMP TABLE IF NOT EXISTS q_rules (id INTEGER PRIMARY KEY);
  CREATE TEMP TABLE IF NOT EXISTS tmp_ord (id INTEGER PRIMARY KEY, ob, rk INTEGER);
  CREATE TEMP VIEW IF NOT EXISTS pending AS
              SELECT 'ord'     AS k WHERE EXISTS (SELECT 1 FROM q_ord)
    UNION ALL SELECT 'close'        WHERE EXISTS (SELECT 1 FROM q_close)
    UNION ALL SELECT 'ungroup'      WHERE EXISTS (SELECT 1 FROM q_ungroup)
    UNION ALL SELECT 'rules'        WHERE EXISTS (SELECT 1 FROM q_rules)
    UNION ALL SELECT 'badge'        WHERE EXISTS (SELECT 1 FROM ctl WHERE k = 'badge');`;

// Hostname of the column `url`, approximating JS new URL(url).hostname || null:
// scheme://[userinfo@]host[:port] cut at / ? # or backslash, lowercased; NULL without an
// authority (about:, data:, blob:, view-source:, file:///). See test/test_domain.py
// for the known differences (IDN/punycode, percent-decoding, IPv4/IPv6 normalisation).
export const DOMAIN_EXPR = `(
  SELECT NULLIF(lower(CASE
           WHEN substr(h, 1, 1) = '[' THEN substr(h, 1, instr(h, ']'))
           WHEN instr(h, ':') > 0 THEN substr(h, 1, instr(h, ':') - 1)
           ELSE h END), '')
  FROM (SELECT substr(a, length(rtrim(a, replace(a, '@', ''))) + 1) AS h
        FROM (SELECT substr(r, 1, min(instr(r || '/', '/'), instr(r || '?', '?'),
                                      instr(r || '#', '#'), instr(r || char(92), char(92))) - 1) AS a
              FROM (SELECT substr(url, instr(url, '://') + 3) AS r
                    WHERE instr(url, '://') > 1 AND instr(url, ':') = instr(url, '://')
                      AND substr(url, 1, 1) GLOB '[A-Za-z]'
                      AND substr(url, 1, instr(url, ':') - 1) NOT GLOB '*[^A-Za-z0-9+.-]*'))))`;

export const RULE_TRIGGERS_SQL = `
  -- Default delete: children splice onto the deleted node's CURRENT parent (re-read,
  -- not OLD.parent_id, so chains of doomed ancestors converge in any deletion order).
  -- Each spliced child records a path key (deleted node's key / child's key) so the
  -- settle renumber puts it exactly where the deleted node was, even across nested
  -- deletes in one transaction. A key counts only while to_parent = current parent_id.
  -- A deleted live group ungroups its tabs in Chrome so the strip matches the tree.
  CREATE TEMP TRIGGER IF NOT EXISTS tabsql_splice BEFORE DELETE ON main.node
  WHEN (OLD.node_type != 'win' OR EXISTS (SELECT 1 FROM ctl WHERE k = 'splice_win'))
   AND NOT EXISTS (SELECT 1 FROM ctl WHERE k IN ('cascade', 'cascade_inner'))
   AND EXISTS (SELECT 1 FROM main.node WHERE parent_id = OLD.id)
  BEGIN
    INSERT OR IGNORE INTO q_ungroup
      SELECT chrome_id FROM main.node
      WHERE OLD.node_type = 'group' AND OLD.is_open = 1 AND OLD.chrome_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM ctl WHERE k = 'no_close')
        AND node_type = 'tab' AND is_open = 1 AND chrome_id IS NOT NULL
        AND id IN (WITH RECURSIVE d(id, node_type) AS (
                     SELECT id, node_type FROM main.node WHERE parent_id = OLD.id
                     UNION ALL
                     SELECT n.id, n.node_type FROM main.node n JOIN d ON n.parent_id = d.id
                     WHERE d.node_type NOT IN ('group', 'win'))
                   SELECT id FROM d);
    INSERT OR REPLACE INTO splice_key
      SELECT c.id, (SELECT parent_id FROM main.node WHERE id = OLD.id),
             COALESCE((SELECT k FROM splice_key WHERE id = OLD.id
                         AND to_parent IS (SELECT parent_id FROM main.node WHERE id = OLD.id)),
                      printf('%018.6f', OLD.order_by + 1e9))
             || '/' ||
             COALESCE((SELECT k FROM splice_key WHERE id = c.id AND to_parent IS c.parent_id),
                      printf('%018.6f', c.order_by + 1e9))
      FROM main.node c WHERE c.parent_id = OLD.id;
    UPDATE node SET parent_id = (SELECT parent_id FROM main.node WHERE id = OLD.id)
      WHERE parent_id = OLD.id;
  END;

  -- Deleting a window always takes its whole subtree (saved tabs live and die with
  -- their window). With recursive_triggers OFF the nested DELETE doesn't re-enter this
  -- trigger but fires every other one; cascade_inner keeps tabsql_splice out of it.
  CREATE TEMP TRIGGER IF NOT EXISTS tabsql_win_cascade BEFORE DELETE ON main.node
  WHEN OLD.node_type = 'win'
   AND NOT EXISTS (SELECT 1 FROM ctl WHERE k IN ('cascade', 'cascade_inner', 'splice_win'))
  BEGIN
    INSERT OR IGNORE INTO ctl VALUES ('cascade_inner');
    DELETE FROM node WHERE id IN (
      WITH RECURSIVE d(id) AS (
        SELECT id FROM main.node WHERE parent_id = OLD.id
        UNION ALL
        SELECT n.id FROM main.node n JOIN d ON n.parent_id = d.id)
      SELECT id FROM d);
    DELETE FROM ctl WHERE k = 'cascade_inner';
  END;

  CREATE TEMP TRIGGER IF NOT EXISTS tabsql_node_del AFTER DELETE ON main.node BEGIN
    INSERT OR IGNORE INTO q_close SELECT OLD.node_type, OLD.chrome_id
      WHERE OLD.is_open = 1 AND OLD.chrome_id IS NOT NULL AND OLD.node_type IN ('tab', 'win')
        AND NOT EXISTS (SELECT 1 FROM ctl WHERE k = 'no_close');
    INSERT OR IGNORE INTO q_ord SELECT OLD.parent_id
      WHERE NOT EXISTS (SELECT 1 FROM ctl WHERE k = 'renumbering')
        AND EXISTS (SELECT 1 FROM main.node WHERE parent_id IS OLD.parent_id AND order_by > OLD.order_by);
    INSERT OR IGNORE INTO ctl SELECT 'badge' WHERE OLD.is_open = 1 AND OLD.node_type = 'tab';
  END;

  -- Appends that keep the parent packed (every Chrome tab create) mark nothing
  CREATE TEMP TRIGGER IF NOT EXISTS tabsql_node_ins AFTER INSERT ON main.node BEGIN
    INSERT OR IGNORE INTO q_ord SELECT NEW.parent_id
      WHERE NOT EXISTS (SELECT 1 FROM ctl WHERE k = 'renumbering')
        AND NEW.order_by IS NOT COALESCE((SELECT order_by FROM main.node
              WHERE parent_id IS NEW.parent_id AND id != NEW.id ORDER BY order_by DESC LIMIT 1), -1) + 1;
    INSERT OR IGNORE INTO q_rules SELECT NEW.id
      WHERE NEW.node_type = 'tab'
        AND NOT EXISTS (SELECT 1 FROM ctl WHERE k IN ('no_rules', 'rules_running'));
    INSERT OR IGNORE INTO ctl SELECT 'badge' WHERE NEW.is_open = 1 AND NEW.node_type = 'tab';
  END;

  -- A later move of a spliced row overrides its splice key
  CREATE TEMP TRIGGER IF NOT EXISTS tabsql_node_move AFTER UPDATE OF parent_id, order_by ON main.node
  WHEN (NEW.parent_id IS NOT OLD.parent_id OR NEW.order_by IS NOT OLD.order_by)
   AND NOT EXISTS (SELECT 1 FROM ctl WHERE k = 'renumbering')
  BEGIN
    INSERT OR IGNORE INTO q_ord VALUES (OLD.parent_id), (NEW.parent_id);
    DELETE FROM splice_key
      WHERE id = NEW.id AND (to_parent IS NOT NEW.parent_id OR NEW.order_by IS NOT OLD.order_by);
  END;

  CREATE TEMP TRIGGER IF NOT EXISTS tabsql_badge_upd AFTER UPDATE OF is_open, node_type ON main.node
  WHEN (OLD.is_open = 1 AND OLD.node_type = 'tab') IS NOT (NEW.is_open = 1 AND NEW.node_type = 'tab')
  BEGIN
    INSERT OR IGNORE INTO ctl VALUES ('badge');
  END;

  -- A closed node holds no Chrome identity (Chrome reuses ids)
  CREATE TEMP TRIGGER IF NOT EXISTS tabsql_closed_no_chrome_id AFTER UPDATE OF is_open ON main.node
  WHEN NEW.is_open = 0 AND NEW.chrome_id IS NOT NULL
  BEGIN
    UPDATE node SET chrome_id = NULL WHERE id = NEW.id;
  END;

  CREATE TEMP TRIGGER IF NOT EXISTS tabsql_rules_upd AFTER UPDATE OF url, title ON main.node
  WHEN NEW.node_type = 'tab' AND (NEW.url IS NOT OLD.url OR NEW.title IS NOT OLD.title)
   AND NOT EXISTS (SELECT 1 FROM ctl WHERE k IN ('no_rules', 'rules_running'))
  BEGIN
    INSERT OR IGNORE INTO q_rules VALUES (NEW.id);
  END;

  -- An explicitly written domain wins: on insert when non-NULL, on update when the
  -- same statement changed it
  CREATE TEMP TRIGGER IF NOT EXISTS tabsql_domain_ins AFTER INSERT ON main.node
  WHEN NEW.url IS NOT NULL AND NEW.domain IS NULL
  BEGIN
    UPDATE node SET domain = ${DOMAIN_EXPR} WHERE id = NEW.id;
  END;
  CREATE TEMP TRIGGER IF NOT EXISTS tabsql_domain_upd AFTER UPDATE OF url ON main.node
  WHEN NEW.url IS NOT OLD.url AND NEW.domain IS OLD.domain
  BEGIN
    UPDATE node SET domain = ${DOMAIN_EXPR} WHERE id = NEW.id;
  END;

  -- RAISE takes only a literal message in SQLite < 3.48, which the test harness runs on
  CREATE TEMP TRIGGER IF NOT EXISTS tabsql_guard_type_ins BEFORE INSERT ON main.node
  WHEN NEW.node_type NOT IN ('win', 'tab', 'group', 'textnote', 'split')
  BEGIN
    SELECT RAISE(ABORT, 'TabSQL: node_type must be one of win, tab, group, textnote, split');
  END;
  CREATE TEMP TRIGGER IF NOT EXISTS tabsql_guard_type_upd BEFORE UPDATE OF node_type ON main.node
  WHEN NEW.node_type NOT IN ('win', 'tab', 'group', 'textnote', 'split')
  BEGIN
    SELECT RAISE(ABORT, 'TabSQL: node_type must be one of win, tab, group, textnote, split');
  END;

  -- Walks up from the new parent (depth-bounded) rather than down the moved subtree
  CREATE TEMP TRIGGER IF NOT EXISTS tabsql_guard_cycle_ins BEFORE INSERT ON main.node
  WHEN NEW.parent_id IS NOT NULL AND NEW.id IS NOT NULL AND NEW.id IN (
    WITH RECURSIVE a(id) AS (
      SELECT NEW.parent_id
      UNION SELECT n.parent_id FROM main.node n JOIN a ON n.id = a.id WHERE n.parent_id IS NOT NULL)
    SELECT id FROM a)
  BEGIN
    SELECT RAISE(ABORT, 'TabSQL: cannot put a node under itself or its own descendant (would create a cycle)');
  END;
  CREATE TEMP TRIGGER IF NOT EXISTS tabsql_guard_cycle_upd BEFORE UPDATE OF parent_id ON main.node
  WHEN NEW.parent_id IS NOT NULL AND NEW.parent_id IS NOT OLD.parent_id AND NEW.id IN (
    WITH RECURSIVE a(id) AS (
      SELECT NEW.parent_id
      UNION SELECT n.parent_id FROM main.node n JOIN a ON n.id = a.id WHERE n.parent_id IS NOT NULL)
    SELECT id FROM a)
  BEGIN
    SELECT RAISE(ABORT, 'TabSQL: cannot put a node under itself or its own descendant (would create a cycle)');
  END;`;

// Re-packs order_by to 0..n-1 for every parent in q_ord (NULL = root level), honouring
// splice keys, ties by id. Ranks are materialised first: an UPDATE's correlated
// subqueries see rows the same statement already modified. The UNION ALL keeps both
// halves on idx_parent_order.
export const SETTLE_ORDER_SQL = `
  INSERT OR IGNORE INTO ctl VALUES ('renumbering');
  DELETE FROM tmp_ord;
  INSERT INTO tmp_ord (id, ob, rk)
    SELECT n.id, n.order_by,
           ROW_NUMBER() OVER (PARTITION BY n.parent_id
             ORDER BY COALESCE(k.k, printf('%018.6f', n.order_by + 1e9)), n.id) - 1
    FROM (SELECT id, parent_id, order_by FROM main.node
            WHERE parent_id IN (SELECT pid FROM q_ord WHERE pid IS NOT NULL)
          UNION ALL
          SELECT id, parent_id, order_by FROM main.node
            WHERE parent_id IS NULL AND EXISTS (SELECT 1 FROM q_ord WHERE pid IS NULL)) n
    LEFT JOIN splice_key k ON k.id = n.id AND k.to_parent IS n.parent_id;
  UPDATE node SET order_by = (SELECT rk FROM tmp_ord WHERE tmp_ord.id = node.id)
    WHERE id IN (SELECT id FROM tmp_ord WHERE ob IS NOT rk);
  DELETE FROM tmp_ord;
  DELETE FROM splice_key;
  DELETE FROM q_ord;
  DELETE FROM ctl WHERE k = 'renumbering';`;

// A surviving node that holds the Chrome id (rebound by graftTabs, mergeWindow,
// adoption, move-merge) means the Chrome object must stay; tabs about to close can't
// be ungrouped.
export const CLOSE_PRUNE_SQL = `
  DELETE FROM q_close WHERE EXISTS (SELECT 1 FROM main.node n
    WHERE n.node_type = q_close.node_type AND n.chrome_id = q_close.chrome_id);
  DELETE FROM q_ungroup WHERE chrome_id IN (SELECT chrome_id FROM q_close WHERE node_type = 'tab');`;

// Queue rows must never outlive a transaction: Chrome reuses ids, so a stale q_close
// could close the wrong tab later.
export const PURGE_SQL = `
  DELETE FROM q_ord;
  DELETE FROM splice_key;
  DELETE FROM q_close;
  DELETE FROM q_ungroup;
  DELETE FROM q_rules;
  DELETE FROM tmp_ord;
  DELETE FROM ctl;`;

// Deletes TEMP TABLE tmp_doomed(id) and drops it. Run under no_close + splice_win
// (spliceOutDoomed): the Chrome objects are already gone or rebound, and survivors
// (live tabs diverged elsewhere, saved nested windows, folders) must end up under
// their nearest non-doomed ancestor in their old slot, even inside a doomed window.
export const SPLICE_OUT_DOOMED_SQL = `
  DELETE FROM node WHERE id IN (SELECT id FROM tmp_doomed);
  DROP TABLE tmp_doomed;`;

// Fixed-width sort key for order_by in DFS path strings (see RULES_TEMP_SQL)
export const seg = x => `printf('%018.6f', ${x} + 1e9)`;
