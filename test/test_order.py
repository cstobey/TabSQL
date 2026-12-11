import unittest

from harness import (DbCase, new_db, tree, mk, child_ids, children, dump, rows, scalar, pending,
                     run_handler, renumber, reset_queues, seg)


class OrderTest(DbCase):
    def test_fractional_move_slot(self):
        db = self.db
        t = tree(db, [('P', 'win', {}, [('a', 'tab'), ('b', 'tab'), ('c', 'tab'), ('d', 'tab')])])
        # move_node: "just before the sibling holding order_by 1"
        run_handler(db, lambda d: d.execute('UPDATE node SET order_by = 1 - 0.5 WHERE id=?', (t['d'],)))
        self.assertEqual(children(db, t['P']), [(t['a'], 0), (t['d'], 1), (t['b'], 2), (t['c'], 3)])
        self.assertTrue(all(isinstance(ob, int) for _, ob in children(db, t['P'])))

    def test_fractional_reparent_slot(self):
        db = self.db
        t = tree(db, [('P', 'win', {}, [('a', 'tab'), ('b', 'tab')]), ('Q', 'win', {}, [('x', 'tab'), ('y', 'tab')])])
        run_handler(db, lambda d: d.execute(
            'UPDATE node SET parent_id=?, order_by = -1 + 0.5 WHERE id=?', (t['Q'], t['b'])))
        self.assertEqual(children(db, t['Q']), [(t['b'], 0), (t['x'], 1), (t['y'], 2)])
        self.assertEqual(children(db, t['P']), [(t['a'], 0)])

    def test_negative_order_by(self):
        db = self.db
        t = tree(db, [('P', 'win', {}, [('a', 'tab'), ('b', 'tab')])])
        run_handler(db, lambda d: mk(d, 'tab', t['P'], -7))
        self.assertEqual(child_ids(db, t['P'])[1:], [t['a'], t['b']])
        self.assertEqual([ob for _, ob in children(db, t['P'])], [0, 1, 2])

    def test_seg_orders_numerically(self):
        vals = [-5, -0.5, 0, 0.5, 2, 9, 10, 100, 1e6]
        keys = [self.db.execute(f'SELECT {seg("?")}', (v,)).fetchone()[0] for v in vals]
        self.assertEqual(keys, sorted(keys))

    def test_null_parent_partition(self):
        db = self.db
        t = tree(db, [('w1', 'win'), ('w2', 'win', {}, [('a', 'tab', {'order_by': 0})])])
        run_handler(db, lambda d: mk(d, 'win', None, 0))
        roots = child_ids(db, None)
        self.assertEqual(roots[0], t['w1'])
        self.assertEqual([ob for _, ob in children(db, None)], [0, 1, 2])
        self.assertEqual(children(db, t['w2']), [(t['a'], 0)])

    def test_append_insert_marks_nothing(self):
        db = self.db
        t = tree(db, [('P', 'win', {}, [('a', 'tab'), ('b', 'tab')])])
        db.execute("INSERT INTO ctl VALUES ('no_rules')")
        mk(db, 'tab', t['P'], 2)
        mk(db, 'win', None, 1)
        mk(db, 'tab', mk(db, 'win', None, 2), 0)
        self.assertEqual(scalar(db, 'SELECT COUNT(*) FROM q_ord'), 0)
        mk(db, 'tab', t['P'], 1)
        self.assertEqual(rows(db, 'SELECT pid FROM q_ord'), [(t['P'],)])

    def test_delete_last_sibling_marks_nothing(self):
        db = self.db
        t = tree(db, [('P', 'win', {}, [('a', 'tab'), ('b', 'tab'), ('c', 'tab')])])
        db.execute('DELETE FROM node WHERE id=?', (t['c'],))
        self.assertEqual(scalar(db, 'SELECT COUNT(*) FROM q_ord'), 0)
        db.execute('DELETE FROM node WHERE id=?', (t['a'],))
        self.assertEqual(rows(db, 'SELECT pid FROM q_ord'), [(t['P'],)])

    def test_q_ord_dedupes_null(self):
        db = self.db
        db.executescript('INSERT OR IGNORE INTO q_ord VALUES (NULL), (NULL), (3), (3);')
        self.assertEqual(scalar(db, 'SELECT COUNT(*) FROM q_ord'), 2)

    def test_settle_writes_are_not_remarked(self):
        db = self.db
        t = tree(db, [('P', 'win', {}, [('a', 'tab', {'order_by': 5}), ('b', 'tab', {'order_by': 9})])])
        db.execute('INSERT INTO q_ord VALUES (?)', (t['P'],))
        renumber(db, [])
        self.assertEqual(children(db, t['P']), [(t['a'], 0), (t['b'], 1)])
        self.assertEqual(pending(db), set())

    def test_explicit_renumber_honours_splice_keys(self):
        # handlers renumber mid-flight (renumberOrderBy) to read packed DFS paths
        db = self.db
        t = tree(db, [('P', 'win', {}, [('a', 'tab'), ('B', 'tab', {}, [('b1', 'tab', {'order_by': 7})]), ('c', 'tab')])])
        db.execute('BEGIN')
        db.execute('DELETE FROM node WHERE id=?', (t['B'],))
        renumber(db, [t['P']])
        self.assertEqual(children(db, t['P']), [(t['a'], 0), (t['b1'], 1), (t['c'], 2)])
        self.assertEqual(scalar(db, 'SELECT COUNT(*) FROM splice_key'), 0)
        db.execute('COMMIT')
        reset_queues(db)

    def test_renumber_all(self):
        db = self.db
        t = tree(db, [('P', 'win', {}, [('a', 'tab', {'order_by': 4}), ('b', 'tab', {'order_by': 4})]),
                      ('Q', 'win', {'order_by': 8})])
        renumber(db)
        self.assertEqual(children(db, None), [(t['P'], 0), (t['Q'], 1)])
        self.assertEqual(children(db, t['P']), [(t['a'], 0), (t['b'], 1)])

    def test_order_writes_do_not_touch_updated_at(self):
        db = self.db
        t = tree(db, [('P', 'win', {}, [('a', 'tab', {'order_by': 3, 'updated_at': '2000-01-01 00:00:00'})])])
        run_handler(db, lambda d: d.execute('INSERT INTO q_ord VALUES (?)', (t['P'],)))
        self.assertEqual(rows(db, 'SELECT order_by, updated_at FROM node WHERE id=?', (t['a'],)),
                         [(0, '2000-01-01 00:00:00')])


if __name__ == '__main__':
    unittest.main()
