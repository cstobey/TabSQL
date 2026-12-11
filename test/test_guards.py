import sqlite3
import unittest

from harness import DbCase, new_db, tree, mk, child_ids, scalar, run_handler

CYCLE = 'TabSQL: cannot put a node under itself or its own descendant (would create a cycle)'
TYPE = 'TabSQL: node_type must be one of win, tab, group, textnote, split'


class GuardTest(DbCase):
    def setUp(self):
        super().setUp()
        self.t = tree(self.db, [('W', 'win', {}, [('a', 'tab', {}, [('b', 'tab', {}, [('c', 'tab')])]), ('d', 'tab')])])

    def assertAborts(self, msg, sql, params=()):
        with self.assertRaises(sqlite3.IntegrityError) as cm:
            self.db.execute(sql, params)
        # SQLite's errmsg is the RAISE text verbatim; wa-sqlite puts it in Error.message
        self.assertEqual(str(cm.exception), msg)

    def test_self_parent(self):
        t = self.t
        self.assertAborts(CYCLE, 'UPDATE node SET parent_id=id WHERE id=?', (t['a'],))

    def test_descendant_parent(self):
        t = self.t
        self.assertAborts(CYCLE, 'UPDATE node SET parent_id=? WHERE id=?', (t['c'], t['a']))
        self.assertAborts(CYCLE, 'UPDATE node SET parent_id=? WHERE id=?', (t['b'], t['W']))

    def test_insert_with_explicit_id(self):
        t = self.t
        self.assertAborts(CYCLE, "INSERT INTO node (id, node_type, parent_id) VALUES (500, 'tab', 500)")
        self.db.execute('PRAGMA defer_foreign_keys=ON')  # no-op outside a txn; FK still immediate
        mk(self.db, 'tab', t['c'])

    def test_upsert_update_path_guarded(self):
        t = self.t
        self.assertAborts(CYCLE, '''INSERT INTO node (id, node_type, parent_id) VALUES (?, 'tab', ?)
                                    ON CONFLICT(id) DO UPDATE SET parent_id=excluded.parent_id''', (t['a'], t['c']))

    def test_legit_moves_pass(self):
        t, db = self.t, self.db
        db.execute('UPDATE node SET parent_id=? WHERE id=?', (t['d'], t['b']))
        db.execute('UPDATE node SET parent_id=? WHERE id=?', (t['a'], t['d']))
        db.execute('UPDATE node SET parent_id=NULL WHERE id=?', (t['a'],))
        db.execute('UPDATE node SET parent_id=? WHERE id=?', (t['W'], t['c']))
        self.assertEqual(child_ids(db, t['a']), [t['d']])

    def test_node_type(self):
        t = self.t
        self.assertAborts(TYPE, "INSERT INTO node (node_type) VALUES ('session')")
        self.assertAborts(TYPE, "UPDATE node SET node_type='savedtab' WHERE id=?", (t['a'],))
        for ty in ('win', 'tab', 'group', 'textnote', 'split'):
            mk(self.db, ty)

    def test_abort_keeps_earlier_statements(self):
        t, db = self.t, self.db

        def fn(d):
            d.execute("UPDATE node SET title='kept' WHERE id=?", (t['d'],))
            d.execute('UPDATE node SET parent_id=? WHERE id=?', (t['c'], t['a']))
        with self.assertRaisesRegex(sqlite3.IntegrityError, 'cycle'):
            run_handler(db, fn)
        self.assertEqual(scalar(db, 'SELECT title FROM node WHERE id=?', (t['d'],)), 'kept')
        self.assertEqual(scalar(db, 'SELECT parent_id FROM node WHERE id=?', (t['a'],)), t['W'])


if __name__ == '__main__':
    unittest.main()
