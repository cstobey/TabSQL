"""action_rule delay columns (generated delay_secs + legacy migration) and the boot snapshot."""
import sqlite3
import unittest

from harness import DbCase, SQL, new_db, mk, scalar


class DelaySecs(DbCase):
    def rule(self, value, unit=None):
        cols = 'name, action_type, condition_type, condition, delay_value' + (', delay_unit' if unit else '')
        marks = '?,?,?,?,?' + (',?' if unit else '')
        args = ['r', 'delete', 'search', 'x', value] + ([unit] if unit else [])
        rid = self.db.execute(f'INSERT INTO action_rule ({cols}) VALUES ({marks})', args).lastrowid
        return scalar(self.db, 'SELECT delay_secs FROM action_rule WHERE id=?', [rid])

    def test_units(self):
        self.assertEqual(self.rule(90, 'Seconds'), 90)
        self.assertEqual(self.rule(2, 'Minutes'), 120)
        self.assertEqual(self.rule(3, 'Hours'), 10800)
        self.assertEqual(self.rule(2, 'Days'), 172800)

    def test_default_unit_is_days(self):
        self.assertEqual(self.rule(1), 86400)

    def test_bad_unit_rejected(self):
        with self.assertRaises(sqlite3.IntegrityError):
            self.rule(1, 'Months')


class DelayMigration(DbCase):
    def test_legacy_delay_days_moves_to_columns(self):
        db = new_db(schema=False)
        db.executescript("""
            CREATE TABLE action_rule (
              id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, action_type TEXT NOT NULL,
              condition_type TEXT NOT NULL, condition TEXT NOT NULL, config TEXT,
              is_auto INTEGER NOT NULL DEFAULT 0, position INTEGER NOT NULL DEFAULT 0,
              created_at TEXT NOT NULL DEFAULT (datetime('now')));
            INSERT INTO action_rule (name, action_type, condition_type, condition, config)
              VALUES ('a','delete','search','x','{"delay_days":3,"tag_id":7}'),
                     ('b','add_tag','search','x','{"tag_id":7}'),
                     ('c','move','search','x',NULL);""")
        db.executescript(SQL['ACTION_DELAY_MIGRATION_SQL'])
        rows = {r['name']: r for r in db.execute('SELECT * FROM action_rule')}
        self.assertEqual((rows['a']['delay_value'], rows['a']['delay_unit'], rows['a']['delay_secs']), (3, 'Days', 259200))
        self.assertEqual(rows['a']['config'], '{"tag_id":7}')
        self.assertEqual(rows['b']['delay_secs'], 0)
        self.assertIsNone(rows['c']['config'])


class BootSnapshot(DbCase):
    def snapshot(self):
        self.db.executescript(SQL['BOOT_SNAPSHOT_SQL'])

    def last(self):
        return {r[0] for r in self.db.execute(
            'SELECT node_id FROM boot_node WHERE boot_id=(SELECT MAX(id) FROM boot)')}

    def test_records_open_nodes_only(self):
        w = mk(self.db, 'win', chrome_id=1, is_open=1)
        t = mk(self.db, 'tab', w, chrome_id=5, is_open=1, url='https://a.com')
        mk(self.db, 'tab', w, 1, is_open=0, is_saved=1, url='https://b.com')
        self.snapshot()
        self.assertEqual(self.last(), {w, t})

    def test_saves_open_tabs_without_touching_updated_at(self):
        w = mk(self.db, 'win', chrome_id=1, is_open=1)
        t = mk(self.db, 'tab', w, chrome_id=5, is_open=1, url='https://a.com')
        u = mk(self.db, 'tab', w, 1, is_open=0, is_saved=0, url='https://b.com')
        named = mk(self.db, 'win', order_by=1, chrome_id=2, is_open=1, title='Work')
        blank = mk(self.db, 'win', order_by=2, chrome_id=3, is_open=1, title='')
        self.db.execute("UPDATE node SET updated_at='2020-01-01 00:00:00'")
        self.snapshot()
        row = self.db.execute('SELECT is_saved, updated_at FROM node WHERE id=?', [t]).fetchone()
        self.assertEqual((row[0], row[1]), (1, '2020-01-01 00:00:00'))
        self.assertEqual(scalar(self.db, 'SELECT is_saved FROM node WHERE id=?', [u]), 0)
        self.assertEqual(scalar(self.db, 'SELECT is_saved FROM node WHERE id=?', [w]), 0)
        self.assertEqual(scalar(self.db, 'SELECT is_saved FROM node WHERE id=?', [blank]), 0)
        self.assertEqual(scalar(self.db, 'SELECT is_saved FROM node WHERE id=?', [named]), 1)
        # node_touch is back: a later real change still bumps updated_at
        self.db.execute('UPDATE node SET title=? WHERE id=?', ['x', t])
        self.assertNotEqual(scalar(self.db, 'SELECT updated_at FROM node WHERE id=?', [t]), '2020-01-01 00:00:00')

    def test_empty_browser_keeps_previous_boot(self):
        w = mk(self.db, 'win', chrome_id=1, is_open=1)
        self.snapshot()
        self.db.execute('UPDATE node SET is_open=0 WHERE id=?', [w])
        self.snapshot()
        self.assertEqual(scalar(self.db, 'SELECT COUNT(*) FROM boot'), 1)
        self.assertEqual(self.last(), {w})

    def test_last_node_delete_drops_empty_boot(self):
        a = mk(self.db, 'tab', chrome_id=1, is_open=1)
        b = mk(self.db, 'tab', chrome_id=2, is_open=1)
        self.snapshot()
        self.db.execute('DELETE FROM node WHERE id=?', [a])
        self.assertEqual(scalar(self.db, 'SELECT COUNT(*) FROM boot'), 1)
        self.db.execute('DELETE FROM node WHERE id=?', [b])
        self.assertEqual(scalar(self.db, 'SELECT COUNT(*) FROM boot'), 0)

    def test_prune_keeps_newest_n(self):
        mk(self.db, 'tab', chrome_id=1, is_open=1)
        self.db.execute("INSERT INTO config (key, value) VALUES ('boot_keep', '3')")
        for _ in range(5):
            self.snapshot()
        self.assertEqual([r[0] for r in self.db.execute('SELECT id FROM boot ORDER BY id')], [3, 4, 5])
        self.assertEqual(scalar(self.db, 'SELECT COUNT(DISTINCT boot_id) FROM boot_node'), 3)

    def test_default_keep_is_20(self):
        mk(self.db, 'tab', chrome_id=1, is_open=1)
        for _ in range(25):
            self.snapshot()
        self.assertEqual(scalar(self.db, 'SELECT COUNT(*) FROM boot'), 20)

    def test_node_delete_cascades(self):
        w = mk(self.db, 'win', chrome_id=1, is_open=1)
        self.snapshot()
        self.db.execute('DELETE FROM node WHERE id=?', [w])
        self.assertEqual(scalar(self.db, 'SELECT COUNT(*) FROM boot_node'), 0)


if __name__ == '__main__':
    unittest.main()
