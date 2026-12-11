import random
import unittest

from harness import (DbCase, new_db, tree, mk, child_ids, children, dfs, dump, rows, scalar,
                     run_handler, splice_out_doomed, with_flag)


def delete(db, *ids):
    for i in ids:
        db.execute('DELETE FROM node WHERE id=?', (i,))


def packed(db, parent):
    return [ob for _, ob in children(db, parent)] == list(range(len(children(db, parent))))


class SpliceTest(DbCase):
    def check(self, parent, expected):
        self.assertEqual(child_ids(self.db, parent), expected, dump(self.db))
        self.assertTrue(packed(self.db, parent), dump(self.db))

    def test_leaf(self):
        t = tree(self.db, [('P', 'win', {}, [('a', 'tab'), ('b', 'tab'), ('c', 'tab')])])
        run_handler(self.db, lambda db: delete(db, t['b']))
        self.check(t['P'], [t['a'], t['c']])
        self.assertEqual(scalar(self.db, 'SELECT COUNT(*) FROM splice_key'), 0)

    def test_single_child(self):
        t = tree(self.db, [('P', 'win', {}, [('a', 'tab'), ('b', 'tab', {}, [('b1', 'tab')]), ('c', 'tab')])])
        run_handler(self.db, lambda db: delete(db, t['b']))
        self.check(t['P'], [t['a'], t['b1'], t['c']])

    def test_multi_child(self):
        t = tree(self.db, [('P', 'win', {}, [
            ('a', 'tab'),
            ('b', 'tab', {}, [('b1', 'tab'), ('b2', 'tab', {}, [('b21', 'tab')]), ('b3', 'tab')]),
            ('c', 'tab')])])
        run_handler(self.db, lambda db: delete(db, t['b']))
        self.check(t['P'], [t['a'], t['b1'], t['b2'], t['b3'], t['c']])
        self.check(t['b2'], [t['b21']])

    def test_root_level_with_children(self):
        t = tree(self.db, [('w1', 'win'), ('f', 'group', {}, [('x', 'tab'), ('y', 'tab')]), ('w2', 'win')])
        run_handler(self.db, lambda db: delete(db, t['f']))
        self.check(None, [t['w1'], t['x'], t['y'], t['w2']])

    def _chain(self):
        # P → a, B → C → D → e, z ; plus siblings on each level
        return tree(self.db, [('P', 'win', {}, [
            ('a', 'tab'),
            ('B', 'tab', {}, [
                ('b0', 'tab'),
                ('C', 'tab', {}, [
                    ('c0', 'tab'),
                    ('D', 'tab', {}, [('d0', 'tab'), ('d1', 'tab')]),
                    ('c2', 'tab')]),
                ('b2', 'tab')]),
            ('z', 'tab')])])

    def _chain_expected(self, t):
        return [t[k] for k in ('a', 'b0', 'c0', 'd0', 'd1', 'c2', 'b2', 'z')]

    def test_chain_parent_first(self):
        t = self._chain()
        run_handler(self.db, lambda db: delete(db, t['B'], t['C'], t['D']))
        self.check(t['P'], self._chain_expected(t))

    def test_chain_child_first(self):
        t = self._chain()
        run_handler(self.db, lambda db: delete(db, t['D'], t['C'], t['B']))
        self.check(t['P'], self._chain_expected(t))

    def test_chain_interleaved(self):
        for order in (('C', 'B', 'D'), ('B', 'D', 'C'), ('D', 'B', 'C')):
            with self.subTest(order=order):
                self.fresh()
                t = self._chain()
                run_handler(self.db, lambda db: delete(db, *(t[k] for k in order)))
                self.check(t['P'], self._chain_expected(t))

    def test_chain_single_statement(self):
        t = self._chain()
        run_handler(self.db, lambda db: db.execute(
            'DELETE FROM node WHERE id IN (?,?,?)', (t['B'], t['C'], t['D'])))
        self.check(t['P'], self._chain_expected(t))

    def test_noted_regression_both_orders(self):
        # A → {B, B'}, B → {C order_by 5}: a fractional-order_by splice put C after B'
        for order in (('A', 'B'), ('B', 'A')):
            with self.subTest(order=order):
                self.fresh()
                t = tree(self.db, [('A', 'tab', {}, [('B', 'tab', {}, [('C', 'tab', {'order_by': 5})]),
                                                     ('B2', 'tab')]),
                                   ('X', 'tab')])
                run_handler(self.db, lambda db: delete(db, *(t[k] for k in order)))
                self.check(None, [t['C'], t['B2'], t['X']])

    def test_splices_across_handlers(self):
        t = self._chain()
        run_handler(self.db, lambda db: delete(db, t['C']))
        run_handler(self.db, lambda db: delete(db, t['B']))
        self.check(t['P'], [t[k] for k in ('a', 'b0', 'c0', 'D', 'c2', 'b2', 'z')])
        self.check(t['D'], [t['d0'], t['d1']])

    def test_later_move_overrides_splice_key(self):
        t = tree(self.db, [('P', 'win', {}, [('a', 'tab'), ('b', 'tab', {}, [('b1', 'tab')]), ('c', 'tab')])])

        def fn(db):
            delete(db, t['b'])
            # move b1 to the end (slot after c), as move_node does
            db.execute('UPDATE node SET order_by = 3 - 0.5 WHERE id=?', (t['b1'],))
        run_handler(self.db, fn)
        self.check(t['P'], [t['a'], t['c'], t['b1']])

    def test_spliced_then_moved_elsewhere(self):
        t = tree(self.db, [('P', 'win', {}, [('a', 'tab'), ('b', 'tab', {}, [('b1', 'tab')])]),
                           ('Q', 'win', {}, [('q', 'tab')])])

        def fn(db):
            delete(db, t['b'])
            db.execute('UPDATE node SET parent_id=?, order_by=1 WHERE id=?', (t['Q'], t['b1']))
        run_handler(self.db, fn)
        self.check(t['P'], [t['a']])
        self.check(t['Q'], [t['q'], t['b1']])
        self.assertEqual(scalar(self.db, 'SELECT COUNT(*) FROM splice_key'), 0)

    def test_win_children_do_not_splice(self):
        t = tree(self.db, [('W', 'win', {}, [('a', 'tab')]), ('z', 'tab')])
        run_handler(self.db, lambda db: delete(db, t['W']))
        self.check(None, [t['z']])

    def test_group_ungroups_open_tabs(self):
        t = tree(self.db, [('W', 'win', {'is_open': 1, 'chrome_id': 1}, [
            ('G', 'group', {'is_open': 1, 'chrome_id': 7}, [
                ('t1', 'tab', {'is_open': 1, 'chrome_id': 11}, [('t1a', 'tab', {'is_open': 1, 'chrome_id': 12})]),
                ('t2', 'tab', {'is_saved': 1}),
                ('G2', 'group', {'is_open': 1, 'chrome_id': 8}, [('t3', 'tab', {'is_open': 1, 'chrome_id': 13})])])])])
        _, chrome, _ = run_handler(self.db, lambda db: delete(db, t['G']))
        self.assertEqual(sorted(chrome.ungrouped), [11, 12])
        self.assertEqual(chrome.closed_tabs, [])
        self.check(t['W'], [t['t1'], t['t2'], t['G2']])

    def test_group_no_close_skips_ungroup(self):
        t = tree(self.db, [('W', 'win', {}, [
            ('G', 'group', {'is_open': 1, 'chrome_id': 7}, [('t1', 'tab', {'is_open': 1, 'chrome_id': 11})])])])

        def fn(db):
            with with_flag(db, 'no_close'):
                delete(db, t['G'])
        _, chrome, _ = run_handler(self.db, fn)
        self.assertEqual(chrome.ungrouped, [])
        self.check(t['W'], [t['t1']])

    def test_random_deletes_preserve_dfs_order(self):
        rnd = random.Random(1234)
        for trial in range(40):
            with self.subTest(trial=trial):
                db = self.fresh()
                ids = []
                for _ in range(rnd.randint(5, 40)):
                    parent = rnd.choice([None] + ids)
                    n = scalar(db, 'SELECT COUNT(*) FROM node WHERE parent_id IS ?', (parent,))
                    ob = rnd.choice([n, n, rnd.randint(-3, n + 3), n - 0.5])
                    ids.append(mk(db, rnd.choice(['tab', 'tab', 'group', 'textnote']), parent, ob))
                run_handler(db, lambda d: None)  # pack the random order_bys first
                before = dfs(db)
                doomed = rnd.sample(ids, rnd.randint(1, len(ids)))
                if rnd.random() < 0.5:
                    run_handler(db, lambda d: delete(d, *doomed))
                else:
                    split = rnd.randint(0, len(doomed))
                    run_handler(db, lambda d: delete(d, *doomed[:split]))
                    run_handler(db, lambda d: d.execute(
                        f"DELETE FROM node WHERE id IN ({','.join('?' * len(doomed[split:]))})",
                        doomed[split:]))
                expected = [i for i in before if i not in doomed]
                self.assertEqual(dfs(db), expected, dump(db))
                for p in [None] + expected:
                    self.assertTrue(packed(db, p), dump(db))


class SpliceOutDoomedTest(DbCase):
    """spliceOutDoomed: Chrome-driven bulk deletes (resync, window close, graft strays)."""

    def test_survivors_lift_out_of_doomed_windows(self):
        db = self.db
        t = tree(db, [
            ('W', 'win', {'is_open': 1, 'chrome_id': 1}, [
                ('G', 'group', {'is_open': 1, 'chrome_id': 3}, [
                    ('live', 'tab', {'is_open': 1, 'chrome_id': 30}),
                    ('dead', 'tab', {'is_open': 1, 'chrome_id': 31})]),
                ('N', 'win', {}, [('saved', 'tab', {'is_saved': 1})]),
                ('folder', 'group')]),
            ('z', 'tab')])
        run_handler(db, lambda d: splice_out_doomed(d, [t['W'], t['G'], t['dead']]))
        self.assertEqual(child_ids(db, None), [t['live'], t['N'], t['folder'], t['z']], dump(db))
        self.assertEqual(child_ids(db, t['N']), [t['saved']])
        self.assertEqual(rows(db, 'SELECT * FROM q_close'), [])

    def test_nested_doomed_windows(self):
        db = self.db
        t = tree(db, [('W', 'win', {}, [('N', 'win', {}, [('keep', 'textnote')])]), ('z', 'tab')])
        _, chrome, _ = run_handler(db, lambda d: splice_out_doomed(d, [t['W'], t['N']]))
        self.assertEqual(child_ids(db, None), [t['keep'], t['z']], dump(db))
        self.assertEqual(chrome.closed_wins, [])

    def test_no_close(self):
        db = self.db
        t = tree(db, [('W', 'win', {'is_open': 1, 'chrome_id': 1}, [('a', 'tab', {'is_open': 1, 'chrome_id': 5})])])
        _, chrome, _ = run_handler(db, lambda d: splice_out_doomed(d, [t['W'], t['a']]))
        self.assertEqual((chrome.closed_tabs, chrome.closed_wins), ([], []))
        self.assertEqual(scalar(db, 'SELECT COUNT(*) FROM node'), 0)


if __name__ == '__main__':
    unittest.main()
