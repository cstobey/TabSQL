import sqlite3
import unittest

from harness import (DbCase, SQL, TEMP_NAMES, connect, apply_schema, install_rule_triggers, tree, mk,
                     child_ids, rows, scalar, run_handler, take_changes, with_flag, reset_queues)

LEGACY_TAG_TABLES = '''
  CREATE TABLE node_tag (node_id INTEGER NOT NULL, tag_id INTEGER NOT NULL, PRIMARY KEY (node_id, tag_id));
  CREATE TABLE win_auto_tag (win_node_id INTEGER NOT NULL, tag_id INTEGER NOT NULL, PRIMARY KEY (win_node_id, tag_id));
'''


class ForeignKeyTest(DbCase):
    def setUp(self):
        super().setUp()
        db = self.db
        self.t = tree(db, [('W', 'win', {}, [('a', 'tab'), ('b', 'tab')])])
        self.red = db.execute("INSERT INTO tag (name) VALUES ('red')").lastrowid
        self.blue = db.execute("INSERT INTO tag (name) VALUES ('blue')").lastrowid
        db.executemany('INSERT INTO node_tag VALUES (?,?)',
                       [(self.t['a'], self.red), (self.t['b'], self.red), (self.t['b'], self.blue)])
        db.execute('INSERT INTO win_auto_tag VALUES (?,?)', (self.t['W'], self.red))
        take_changes(db)

    def test_pragma_on(self):
        self.assertEqual(scalar(self.db, 'PRAGMA foreign_keys'), 1)

    def test_dangling_parent_rejected(self):
        with self.assertRaisesRegex(sqlite3.IntegrityError, 'FOREIGN KEY'):
            mk(self.db, 'tab', 9999)
        with self.assertRaisesRegex(sqlite3.IntegrityError, 'FOREIGN KEY'):
            self.db.execute('UPDATE node SET parent_id=9999 WHERE id=?', (self.t['a'],))

    def test_node_delete_cascades_tags(self):
        db, t = self.db, self.t
        _, _, (changed, removed, tags) = run_handler(db, lambda d: d.execute('DELETE FROM node WHERE id=?', (t['b'],)))
        self.assertEqual(rows(db, 'SELECT node_id, tag_id FROM node_tag'), [(t['a'], self.red)])
        self.assertIn(t['b'], removed)
        self.assertNotIn(t['b'], changed)
        run_handler(db, lambda d: d.execute('DELETE FROM node WHERE id=?', (t['W'],)))
        self.assertEqual(scalar(db, 'SELECT COUNT(*) FROM node_tag'), 0)
        self.assertEqual(scalar(db, 'SELECT COUNT(*) FROM win_auto_tag'), 0)

    def test_tag_delete_cascades_and_dirties_nodes(self):
        db, t = self.db, self.t
        _, _, (changed, removed, tags) = run_handler(db, lambda d: d.execute('DELETE FROM tag WHERE id=?', (self.red,)))
        self.assertEqual(rows(db, 'SELECT node_id, tag_id FROM node_tag'), [(t['b'], self.blue)])
        self.assertEqual(scalar(db, 'SELECT COUNT(*) FROM win_auto_tag'), 0)
        self.assertEqual(sorted(changed), sorted([t['a'], t['b']]))

    def test_tag_insert_needs_existing_rows(self):
        with self.assertRaisesRegex(sqlite3.IntegrityError, 'FOREIGN KEY'):
            self.db.execute('INSERT INTO node_tag VALUES (?, 999)', (self.t['a'],))
        with self.assertRaisesRegex(sqlite3.IntegrityError, 'FOREIGN KEY'):
            self.db.execute('INSERT OR IGNORE INTO node_tag VALUES (999, ?)', (self.red,))

    def test_import_child_before_parent_needs_deferral(self):
        db = self.db
        upsert = '''INSERT INTO node (id, parent_id, node_type, order_by) VALUES (?, ?, 'tab', 0)
                    ON CONFLICT(id) DO UPDATE SET parent_id=excluded.parent_id, node_type=excluded.node_type'''
        db.execute('BEGIN')
        with self.assertRaisesRegex(sqlite3.IntegrityError, 'FOREIGN KEY'):
            db.execute(upsert, (101, 100))
        db.execute('PRAGMA defer_foreign_keys=ON')
        db.execute(upsert, (101, 100))
        db.execute(upsert, (100, None))
        db.execute('COMMIT')
        self.assertEqual(child_ids(db, 100), [101])
        self.assertEqual(scalar(db, 'PRAGMA defer_foreign_keys'), 0)  # auto-reset at commit

    def test_deferred_violation_fails_commit(self):
        db = self.db
        db.execute('BEGIN')
        db.execute('PRAGMA defer_foreign_keys=ON')
        mk(db, 'tab', 4242)
        with self.assertRaisesRegex(sqlite3.IntegrityError, 'FOREIGN KEY'):
            db.execute('COMMIT')
        db.execute('ROLLBACK')


EXPORT_COLS = ['id', 'parent_id', 'node_type', 'position', 'is_collapsed', 'is_open', 'is_saved',
               'is_pinned', 'order_by', 'chrome_id', 'title', 'url', 'domain', 'favicon_url',
               'note_text', 'color_active', 'color_saved', 'relicons', 'win_rect',
               'created_at', 'updated_at']


def export_sql(db):
    """Port of js/config.js exportSQL statement shape."""
    live = {'is_open', 'chrome_id'}
    update = ', '.join(f'{c}=excluded.{c}' for c in EXPORT_COLS if c != 'id' and c not in live)

    def val(c, v):
        if c in live:
            return '0' if c == 'is_open' else 'NULL'
        if v is None:
            return 'NULL'
        return str(v) if isinstance(v, (int, float)) else "'" + str(v).replace("'", "''") + "'"
    return '\n'.join(
        f"INSERT INTO node ({', '.join(EXPORT_COLS)}) VALUES ({', '.join(val(c, r[c]) for c in EXPORT_COLS)})"
        f" ON CONFLICT(id) DO UPDATE SET {update};"
        for r in db.execute('SELECT * FROM node ORDER BY id'))


def import_sql(db, sql):
    """Port of background.js exec_raw (inside withDb)."""
    def fn(d):
        d.execute('PRAGMA defer_foreign_keys=ON')
        with with_flag(d, 'cascade'), with_flag(d, 'no_rules'):
            d.execute('SAVEPOINT tx')
            try:
                d.executescript(sql)
                bad = rows(d, 'PRAGMA foreign_key_check')
                if bad:
                    raise RuntimeError(f'Import rolled back: {len(bad)} row(s) reference missing rows')
                d.execute('RELEASE tx')
            except Exception:
                d.executescript('ROLLBACK TO tx; RELEASE tx;')
                raise
    return run_handler(db, fn)


class ExportImportTest(DbCase):
    def build(self, db):
        t = tree(db, [('W', 'win', {'is_open': 1, 'chrome_id': 3}, [
            ('a', 'tab', {'url': 'https://a.com/', 'is_open': 1, 'chrome_id': 30}),
            ('b', 'tab', {'url': 'https://b.com/', 'is_saved': 1}, [('b1', 'textnote', {'note_text': "it's"})])])])
        # make a child's id smaller than its parent's: exports are ORDER BY id
        run_handler(db, lambda d: d.execute('UPDATE node SET parent_id=? WHERE id=?', (t['b1'], t['a'])))
        return t

    def test_round_trip_into_empty_db(self):
        src = self.db
        self.build(src)
        dst = self.fresh()
        _, chrome, _ = import_sql(dst, export_sql(src))
        cols = 'id, parent_id, node_type, order_by, title, url, domain, note_text, is_saved'
        self.assertEqual(rows(dst, f'SELECT {cols} FROM node ORDER BY id'), rows(src, f'SELECT {cols} FROM node ORDER BY id'))
        self.assertEqual(rows(dst, 'SELECT COUNT(*) FROM node WHERE is_open=1 OR chrome_id IS NOT NULL'), [(0,)])
        self.assertEqual(chrome.rule_runs, [])

    def test_reimport_into_same_db_keeps_live_state(self):
        db = self.db
        t = self.build(db)
        dump_sql = export_sql(db)
        run_handler(db, lambda d: d.execute("UPDATE node SET title='changed' WHERE id=?", (t['b'],)))
        _, chrome, _ = import_sql(db, dump_sql)
        self.assertIsNone(scalar(db, 'SELECT title FROM node WHERE id=?', (t['b'],)))
        self.assertEqual(rows(db, 'SELECT chrome_id FROM node WHERE id=?', (t['a'],)), [(30,)])
        self.assertEqual((chrome.closed_tabs, chrome.closed_wins), ([], []))

    def test_dangling_import_rolls_back(self):
        db = self.db
        with self.assertRaisesRegex(RuntimeError, 'reference missing rows'):
            import_sql(db, "INSERT INTO node (id, parent_id, node_type) VALUES (900, 901, 'tab');")
        self.assertEqual(scalar(db, 'SELECT COUNT(*) FROM node'), 0)
        self.assertEqual(scalar(db, 'PRAGMA defer_foreign_keys'), 0)


class MigrationTest(unittest.TestCase):
    def legacy_db(self):
        db = connect()
        self.addCleanup(db.close)
        db.execute('PRAGMA foreign_keys=OFF')
        node_ddl = SQL['SCHEMA_SQL'].split('CREATE INDEX')[0]  # just CREATE TABLE node
        db.executescript(node_ddl + LEGACY_TAG_TABLES + '''
          CREATE TABLE tag (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, color TEXT NOT NULL DEFAULT '#7c9ef8');
          INSERT INTO node (id, node_type, parent_id) VALUES (1, 'session', NULL), (2, 'win', 1), (3, 'tab', 2),
                                                             (4, 'tab', 77), (5, 'textnote', 1);
          INSERT INTO tag (id, name) VALUES (1, 'x');
          INSERT INTO node_tag VALUES (3, 1), (1, 1), (3, 9), (88, 1);
          INSERT INTO win_auto_tag VALUES (2, 1), (2, 9), (66, 1);
        ''')
        db.execute('PRAGMA foreign_keys=ON')
        return db

    def test_migrates_tag_fks_and_repairs_orphans(self):
        db = self.legacy_db()
        db.execute('BEGIN')
        apply_schema(db)
        db.execute('COMMIT')
        self.assertEqual(rows(db, 'SELECT id, parent_id FROM node ORDER BY id'), [(2, None), (3, 2), (4, None), (5, None)])
        self.assertEqual(rows(db, 'SELECT * FROM node_tag'), [(3, 1)])
        self.assertEqual(rows(db, 'SELECT * FROM win_auto_tag'), [(2, 1)])
        self.assertEqual(rows(db, 'PRAGMA foreign_key_check'), [])
        fks = {(r[2], r[6]) for r in rows(db, 'PRAGMA foreign_key_list(node_tag)')}
        self.assertEqual(fks, {('node', 'CASCADE'), ('tag', 'CASCADE')})
        self.assertEqual(scalar(db, "SELECT COUNT(*) FROM sqlite_master WHERE name='idx_node_tag_tag'"), 1)
        self.assertEqual(scalar(db, "SELECT COUNT(*) FROM sqlite_master WHERE name LIKE '%_old'"), 0)

    def test_apply_schema_idempotent(self):
        db = connect()
        self.addCleanup(db.close)
        for _ in range(2):
            db.execute('BEGIN')
            apply_schema(db)
            db.execute('COMMIT')
            install_rule_triggers(db)
        names = {r[0] for r in db.execute('SELECT name FROM sqlite_temp_master')}
        self.assertTrue(set(TEMP_NAMES) <= names, set(TEMP_NAMES) - names)

    def test_temp_objects_survive_drop_detection(self):
        # exec_raw/bulk_exec reinstall when a DDL statement dropped TEMP objects
        db = connect()
        self.addCleanup(db.close)
        apply_schema(db)
        install_rule_triggers(db)
        count = lambda: scalar(db, f"SELECT COUNT(*) FROM sqlite_temp_master WHERE name IN ({','.join('?' * len(TEMP_NAMES))})", TEMP_NAMES)
        self.assertEqual(count(), len(TEMP_NAMES))
        db.execute('DROP TRIGGER tabsql_splice')
        self.assertLess(count(), len(TEMP_NAMES))
        install_rule_triggers(db)
        self.assertEqual(count(), len(TEMP_NAMES))


if __name__ == '__main__':
    unittest.main()
