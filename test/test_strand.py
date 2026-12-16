import unittest

from harness import DbCase, tree, SQL


class StrandTest(DbCase):
    def strands(self, node, parent):
        return bool(self.db.execute(SQL['STRANDS_TABS_SQL'], {'id': node, 'pid': parent}).fetchone()[0])

    def setUp(self):
        super().setUp()
        self.t = tree(self.db, [
            ('W', 'win', {}, [('F', 'group', {}, [('a', 'tab')])]),
            ('R', 'group', {}, [('note', 'textnote')]),
            ('T', 'tab', {}, [('N', 'win', {}, [('n1', 'tab')])]),
            ('folder', 'group', {}, [('b', 'tab')]),
            ('V', 'win')])

    def test_tab_to_root_strands(self):
        self.assertTrue(self.strands(self.t['a'], None))

    def test_tab_under_folder_outside_window_strands(self):
        self.assertTrue(self.strands(self.t['a'], self.t['R']))

    def test_folder_holding_tab_strands(self):
        self.assertTrue(self.strands(self.t['F'], None))

    def test_inside_any_window_ok(self):
        self.assertFalse(self.strands(self.t['a'], self.t['V']))
        self.assertFalse(self.strands(self.t['F'], self.t['N']))  # nested win counts

    def test_no_tabs_ok(self):
        self.assertFalse(self.strands(self.t['R'], None))
        self.assertFalse(self.strands(self.t['note'], None))

    def test_tabs_only_inside_nested_win_ok(self):
        # moving N (a win) or a folder whose only tabs sit inside a nested win
        self.assertFalse(self.strands(self.t['N'], None))


if __name__ == '__main__':
    unittest.main()
