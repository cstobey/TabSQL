import random
import unittest

from harness import (DbCase, tree, mk, child_ids, dump, scalar, rows, run_handler,
                     reconcile_tree_to_strip, win_tree, renumber)

def tab(cid, **cols):
    return {'is_open': 1, 'chrome_id': cid, **cols}


def strip_order(db, win_id):
    """Open tabs' chrome ids in tree DFS order (not into nested wins) — what must equal the strip."""
    _, pre = win_tree(db, win_id)
    return [n['chrome_id'] for n in pre if n['node_type'] == 'tab' and n['is_open']]


def tree_group(db, win_id, cid):
    _, pre = win_tree(db, win_id)
    n = next(n for n in pre if n['node_type'] == 'tab' and n['chrome_id'] == cid)
    return n['grp']['chrome_id'] if n['grp'] else -1


class ReconcileTest(DbCase):
    def reconcile(self, strips, mover=None):
        ok, _, _ = run_handler(self.db, lambda d: reconcile_tree_to_strip(d, strips, mover))
        self.assertTrue(ok, dump(self.db))

    def test_in_order_keeps_nesting(self):
        db = self.db
        t = tree(db, [('W', 'win', tab(1), [('a', 'tab', tab(10), [('a1', 'tab', tab(11))]), ('b', 'tab', tab(12))])])
        self.reconcile({1: [(10, -1), (11, -1), (12, -1)]})
        self.assertEqual(child_ids(db, t['W']), [t['a'], t['b']])
        self.assertEqual(child_ids(db, t['a']), [t['a1']])

    def test_moved_tab_children_splice_into_its_slot(self):
        db = self.db
        t = tree(db, [('W', 'win', tab(1), [
            ('a', 'tab', tab(10)), ('c', 'tab', tab(11)),
            ('x', 'tab', tab(20), [('x1', 'tab', tab(21))]),
            ('b', 'tab', tab(30))])])
        # only x is out of order (keeping a, c, x1, b beats keeping x, x1, b)
        self.reconcile({1: [(20, -1), (10, -1), (11, -1), (21, -1), (30, -1)]})
        self.assertEqual(child_ids(db, t['W']), [t['x'], t['a'], t['c'], t['x1'], t['b']], dump(db))

    def test_lands_after_predecessor_inside_its_subtree(self):
        db = self.db
        # strip a, a1, x, a2, a3: only x is out of order and must land between a's children
        t = tree(db, [('W', 'win', tab(1), [
            ('a', 'tab', tab(10), [('a1', 'tab', tab(11)), ('a2', 'tab', tab(12)), ('a3', 'tab', tab(13))]),
            ('x', 'tab', tab(20))])])
        self.reconcile({1: [(10, -1), (11, -1), (20, -1), (12, -1), (13, -1)]})
        self.assertEqual(child_ids(db, t['a']), [t['a1'], t['x'], t['a2'], t['a3']], dump(db))

    def test_prefers_shallowest_level(self):
        db = self.db
        # strip a, a1, b, x: x goes after a's subtree at window level, not under a
        t = tree(db, [('W', 'win', tab(1), [
            ('x', 'tab', tab(20)), ('a', 'tab', tab(10), [('a1', 'tab', tab(11))]), ('b', 'tab', tab(12))])])
        self.reconcile({1: [(10, -1), (11, -1), (12, -1), (20, -1)]})
        self.assertEqual(child_ids(db, t['W']), [t['a'], t['b'], t['x']], dump(db))

    def test_updated_at_untouched(self):
        db = self.db
        t = tree(db, [('W', 'win', tab(1), [
            ('a', 'tab', tab(10)), ('x', 'tab', tab(20), [('x1', 'tab', tab(21))])])])
        db.execute("UPDATE node SET updated_at='2000-01-01 00:00:00'")
        self.reconcile({1: [(20, -1), (10, -1), (21, -1)]})
        self.assertEqual(scalar(db, "SELECT COUNT(*) FROM node WHERE updated_at != '2000-01-01 00:00:00'"), 0)
        self.assertEqual(scalar(db, "SELECT COUNT(*) FROM sqlite_master WHERE name='node_touch'"), 1)

    def test_closed_tabs_stay_put(self):
        db = self.db
        t = tree(db, [('W', 'win', tab(1), [
            ('a', 'tab', tab(10)), ('s', 'tab', {'is_saved': 1}), ('b', 'tab', tab(12))])])
        self.reconcile({1: [(12, -1), (10, -1)]})
        self.assertEqual(strip_order(db, t['W']), [12, 10])
        self.assertIn(t['s'], child_ids(db, t['W']))

    def test_tab_joins_its_chrome_group(self):
        db = self.db
        t = tree(db, [('W', 'win', tab(1), [
            ('G', 'group', {'is_open': 1, 'chrome_id': 100}, [('g1', 'tab', tab(10))]),
            ('x', 'tab', tab(20))])])
        self.reconcile({1: [(10, 100), (20, 100)]})
        self.assertEqual(child_ids(db, t['G']), [t['g1'], t['x']])

    def test_group_node_moves_with_its_first_tab(self):
        db = self.db
        t = tree(db, [('W', 'win', tab(1), [
            ('a', 'tab', tab(10)), ('b', 'tab', tab(11)),
            ('G', 'group', {'is_open': 1, 'chrome_id': 100}, [('g1', 'tab', tab(20))])])])
        self.reconcile({1: [(20, 100), (10, -1), (11, -1)]})
        self.assertEqual(child_ids(db, t['W']), [t['G'], t['a'], t['b']], dump(db))

    def test_unknown_chrome_group_treated_as_ungrouped(self):
        db = self.db
        t = tree(db, [('W', 'win', tab(1), [('a', 'tab', tab(10)), ('b', 'tab', tab(11))])])
        self.reconcile({1: [(11, 555), (10, 555)]})
        self.assertEqual(child_ids(db, t['W']), [t['b'], t['a']])

    def test_tab_in_other_open_window_moves_there(self):
        db = self.db
        t = tree(db, [
            ('W', 'win', tab(1), [('a', 'tab', tab(10)), ('z', 'tab', tab(30), [('z1', 'tab', tab(31))]), ('b', 'tab', tab(11))]),
            ('V', 'win', tab(2), [('c', 'tab', tab(20))])])
        # z is in Chrome window 2 but its tree window is W; z1 stays in W, in z's old slot
        self.reconcile({1: [(10, -1), (31, -1), (11, -1)], 2: [(30, -1), (20, -1)]})
        self.assertEqual(child_ids(db, t['W']), [t['a'], t['z1'], t['b']], dump(db))
        self.assertEqual(child_ids(db, t['V']), [t['z'], t['c']], dump(db))

    def test_tab_under_closed_window_moves_to_its_chrome_window(self):
        db = self.db
        t = tree(db, [
            ('C', 'win', {'is_saved': 1}, [('s', 'tab', {'is_saved': 1}), ('z', 'tab', tab(30))]),
            ('W', 'win', tab(1), [('a', 'tab', tab(10))])])
        self.reconcile({1: [(10, -1), (30, -1)]})
        self.assertEqual(child_ids(db, t['W']), [t['a'], t['z']])
        self.assertEqual(child_ids(db, t['C']), [t['s']])

    def test_root_level_tab_moves_into_its_window(self):
        db = self.db
        t = tree(db, [('z', 'tab', tab(30)), ('W', 'win', tab(1), [('a', 'tab', tab(10))])])
        self.reconcile({1: [(30, -1), (10, -1)]})
        self.assertEqual(child_ids(db, t['W']), [t['z'], t['a']])

    def test_stray_that_is_an_ancestor_of_the_window(self):
        db = self.db
        # z holds W further down; its children splice out first, so no cycle
        t = tree(db, [('z', 'tab', tab(30), [('y', 'tab', {}, [('W', 'win', tab(1), [('a', 'tab', tab(10))])])])])
        self.reconcile({1: [(10, -1), (30, -1)]})
        self.assertEqual(child_ids(db, t['W']), [t['a'], t['z']], dump(db))
        self.assertEqual(child_ids(db, None), [t['y']], dump(db))

    def test_nested_window_not_entered(self):
        db = self.db
        t = tree(db, [('W', 'win', tab(1), [
            ('a', 'tab', tab(10)), ('N', 'win', {}, [('n1', 'tab', tab(40))]), ('b', 'tab', tab(11))])])
        self.reconcile({1: [(11, -1), (10, -1)]})
        self.assertEqual(child_ids(db, t['N']), [t['n1']])
        self.assertEqual(strip_order(db, t['W']), [11, 10])

    def test_tab_under_pinned_tab_moves_to_window_level(self):
        db = self.db
        t = tree(db, [('W', 'win', tab(1), [('p1', 'tab', tab(10, is_pinned=1), [('c', 'tab', tab(12))]),
                                           ('p2', 'tab', tab(11, is_pinned=1))])])
        self.reconcile({1: [(10, -1), (11, -1), (12, -1)]})
        self.assertEqual(child_ids(db, t['W']), [t['p1'], t['p2'], t['c']])
        self.assertEqual(strip_order(db, t['W']), [10, 11, 12])

    def test_pinned_mover_gives_up_its_children(self):
        db = self.db
        t = tree(db, [('W', 'win', tab(1), [('a', 'tab', tab(10), [('b', 'tab', tab(11)), ('s', 'tab', {'is_open': 0, 'is_saved': 1})]),
                                           ('z', 'tab', tab(12))])])
        db.execute('UPDATE node SET is_pinned=1 WHERE id=?', (t['a'],))
        self.reconcile({1: [(10, -1), (11, -1), (12, -1)]}, mover=10)
        self.assertEqual(child_ids(db, t['a']), [])
        self.assertEqual(strip_order(db, t['W']), [10, 11, 12])

    def test_mover_blamed_over_equal_length_run(self):
        db = self.db
        t = tree(db, [('W', 'win', tab(1), [('a', 'tab', tab(10), [('a1', 'tab', tab(13))]), ('b', 'tab', tab(11), [('b1', 'tab', tab(14))])])])
        # strip swapped a and b: b was dragged left; its child b1 must splice, a's must stay
        self.reconcile({1: [(11, -1), (10, -1), (13, -1), (14, -1)]}, mover=11)
        self.assertEqual(child_ids(db, t['a']), [t['a1']])
        self.assertEqual(strip_order(db, t['W']), [11, 10, 13, 14])

    def test_fuzz(self):
        rnd = random.Random(7)
        for trial in range(400):
            with self.subTest(trial=trial):
                db = self.fresh()
                W = mk(db, 'win', None, 0, is_open=1, chrome_id=1)
                ids, groups = [W], []
                for g in range(rnd.randint(0, 2)):
                    groups.append(mk(db, 'group', W, rnd.random() * 10, is_open=1, chrome_id=100 + g))
                ids += groups
                tabs = []
                for k in range(rnd.randint(1, 12)):
                    cid = 1000 + k
                    is_open = rnd.random() < 0.85
                    nid = mk(db, 'tab', rnd.choice(ids), rnd.random() * 10,
                             is_open=int(is_open), chrome_id=cid if is_open else None, is_saved=int(not is_open))
                    ids.append(nid)
                    if is_open:
                        tabs.append(cid)
                for g in groups:  # some groups nest under a tab outside their own subtree
                    if tabs and rnd.random() < 0.4:
                        t = rnd.choice(ids[1 + len(groups):])
                        anc = [a[0] for a in rows(db, '''WITH RECURSIVE a(id) AS (SELECT ? UNION ALL
                               SELECT parent_id FROM node JOIN a ON node.id = a.id WHERE parent_id IS NOT NULL) SELECT id FROM a''', (t,))]
                        if g not in anc:
                            db.execute('UPDATE node SET parent_id=? WHERE id=?', (t, g))
                renumber(db)
                rnd.shuffle(tabs)
                gcids = [100 + i for i in range(len(groups))] + [999]
                strip = sorted(((c, rnd.choice([-1, -1] + gcids)) for c in tabs), key=lambda s: (s[1] == -1, s[1]))
                self.reconcile({1: strip})
                self.assertEqual(strip_order(db, W), [c for c, _ in strip], dump(db))
                known = set(gcids) - {999}
                for c, g in strip:
                    self.assertEqual(tree_group(db, W, c), g if g in known else -1, dump(db))


    def test_fuzz_across_windows(self):
        rnd = random.Random(11)
        for trial in range(300):
            with self.subTest(trial=trial):
                db = self.fresh()
                wins = {1: mk(db, 'win', None, 0, is_open=1, chrome_id=1),
                        2: mk(db, 'win', None, 1, is_open=1, chrome_id=2)}
                closed = mk(db, 'win', None, 2, is_saved=1)
                ids = list(wins.values()) + [closed]
                tabs = []
                for k in range(rnd.randint(1, 12)):
                    nid = mk(db, 'tab', rnd.choice(ids + [None]), rnd.random() * 10, is_open=1, chrome_id=1000 + k)
                    ids.append(nid)
                    tabs.append(1000 + k)
                renumber(db)
                rnd.shuffle(tabs)
                strips = {1: [], 2: []}
                for c in tabs:
                    strips[rnd.choice((1, 2))].append((c, -1))
                self.reconcile(strips)
                for wc, w in wins.items():
                    self.assertEqual(strip_order(db, w), [c for c, _ in strips[wc]], dump(db))


if __name__ == '__main__':
    unittest.main()
