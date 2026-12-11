import unittest

from harness import DbCase, tree, mk, rows, scalar, ctl, run_handler, with_flag, splice_out_doomed


class CloseTest(DbCase):
    def setUp(self):
        super().setUp()
        self.t = tree(self.db, [
            ('W', 'win', {'is_open': 1, 'chrome_id': 1}, [
                ('a', 'tab', {'is_open': 1, 'chrome_id': 10}),
                ('s', 'tab', {'is_open': 1, 'chrome_id': 11, 'is_saved': 1}),
                ('c', 'tab', {'is_saved': 1}),
                ('G', 'group', {'is_open': 1, 'chrome_id': 70}, [('g1', 'tab', {'is_open': 1, 'chrome_id': 12})])]),
            ('V', 'win', {'is_saved': 1}, [('v', 'tab', {'is_saved': 1})])])

    def delete(self, *names):
        return run_handler(self.db, lambda d: [d.execute('DELETE FROM node WHERE id=?', (self.t[n],)) for n in names])[1]

    def test_open_tab_closes_saved_or_not(self):
        chrome = self.delete('a', 's')
        self.assertEqual(chrome.closed_tabs, [10, 11])
        self.assertEqual(chrome.badge_calls, 1)

    def test_closed_tab_closes_nothing(self):
        chrome = self.delete('c')
        self.assertEqual((chrome.closed_tabs, chrome.closed_wins, chrome.badge_calls), ([], [], 0))

    def test_open_window(self):
        chrome = self.delete('W')
        self.assertEqual(sorted(chrome.closed_tabs), [10, 11, 12])
        self.assertEqual(chrome.closed_wins, [1])
        self.assertEqual(chrome.ungrouped, [])

    def test_ungroup_pruned_for_closing_tabs(self):
        chrome = self.delete('g1', 'G')
        self.assertEqual(chrome.closed_tabs, [12])
        self.assertEqual(chrome.ungrouped, [])

    def test_no_close(self):
        def fn(d):
            with with_flag(d, 'no_close'):
                d.execute('DELETE FROM node WHERE id=?', (self.t['W'],))
        _, chrome, _ = run_handler(self.db, fn)
        self.assertEqual((chrome.closed_tabs, chrome.closed_wins), ([], []))
        self.assertEqual(chrome.badge_calls, 1)

    def test_rebound_chrome_id_survives(self):
        # graftTabs/mergeWindow: the doomed row's Chrome tab now belongs to a survivor
        t = self.t

        def fn(d):
            d.execute('DELETE FROM node WHERE id=?', (t['a'],))
            d.execute('UPDATE node SET is_open=1, chrome_id=10 WHERE id=?', (t['c'],))
        _, chrome, _ = run_handler(self.db, fn)
        self.assertEqual(chrome.closed_tabs, [])
        # tabs and windows are separate id spaces
        def fn2(d):
            d.execute('DELETE FROM node WHERE id=?', (t['g1'],))
            mk(d, 'win', None, 9, is_open=1, chrome_id=12)
        _, chrome, _ = run_handler(self.db, fn2)
        self.assertEqual(chrome.closed_tabs, [12])

    def test_updates_never_close(self):
        def fn(d):
            d.execute('UPDATE node SET chrome_id=NULL WHERE chrome_id IS NOT NULL')  # initialize() on restart
            d.execute('UPDATE node SET is_open=0')
        _, chrome, _ = run_handler(self.db, fn)
        self.assertEqual((chrome.closed_tabs, chrome.closed_wins, chrome.ungrouped), ([], [], []))

    def test_closed_rows_drop_chrome_id(self):
        db, t = self.db, self.t
        db.execute('UPDATE node SET is_open=0 WHERE id=?', (t['a'],))
        self.assertIsNone(scalar(db, 'SELECT chrome_id FROM node WHERE id=?', (t['a'],)))
        db.execute('UPDATE node SET chrome_id=NULL WHERE id=?', (t['s'],))  # stale-open stays open
        self.assertEqual(scalar(db, 'SELECT is_open FROM node WHERE id=?', (t['s'],)), 1)

    def test_splice_out_doomed_never_closes(self):
        t = self.t
        _, chrome, _ = run_handler(self.db, lambda d: splice_out_doomed(d, [t['W'], t['a'], t['G']]))
        self.assertEqual((chrome.closed_tabs, chrome.closed_wins, chrome.ungrouped), ([], [], []))

    def test_badge_signal(self):
        db, t = self.db, self.t
        mk(db, 'textnote', t['W'], 9)
        mk(db, 'tab', t['W'], 9)
        db.execute("UPDATE node SET title='x' WHERE id=?", (t['a'],))
        self.assertNotIn('badge', ctl(db))
        mk(db, 'tab', t['W'], 9, is_open=1, chrome_id=99)
        self.assertIn('badge', ctl(db))
        db.execute("DELETE FROM ctl")
        db.execute("UPDATE node SET node_type='textnote' WHERE id=?", (t['a'],))
        self.assertIn('badge', ctl(db))
        db.execute("DELETE FROM ctl")
        db.execute("UPDATE node SET is_open=1 WHERE id=?", (t['W'],))  # already open: no change
        self.assertNotIn('badge', ctl(db))


if __name__ == '__main__':
    unittest.main()
