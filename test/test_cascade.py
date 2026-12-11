import unittest

from harness import (DbCase, new_db, tree, child_ids, children, dump, rows, scalar, ctl,
                     run_handler, with_flag, take_changes)


def nested(db):
    return tree(db, [
        ('W', 'win', {'is_open': 1, 'chrome_id': 1}, [
            ('G', 'group', {'is_open': 1, 'chrome_id': 50}, [
                ('t1', 'tab', {'is_open': 1, 'chrome_id': 11}, [('t1a', 'tab', {'is_open': 1, 'chrome_id': 12})]),
                ('t2', 'tab', {'is_saved': 1})]),
            ('N', 'win', {'is_open': 1, 'chrome_id': 2}, [
                ('n1', 'tab', {'is_open': 1, 'chrome_id': 21}),
                ('note', 'textnote')]),
            ('t3', 'tab', {'is_open': 1, 'chrome_id': 13})]),
        ('other', 'win', {}, [('o1', 'tab')])])


class WinCascadeTest(DbCase):
    def test_recursive_triggers_off(self):
        self.assertEqual(scalar(self.db, 'PRAGMA recursive_triggers'), 0)

    def test_win_delete_cascades(self):
        db = self.db
        t = nested(db)
        seen = {}

        def fn(d):
            d.execute('DELETE FROM node WHERE id=?', (t['W'],))
            seen['splice'] = scalar(d, 'SELECT COUNT(*) FROM splice_key')
            seen['ungroup'] = scalar(d, 'SELECT COUNT(*) FROM q_ungroup')
            seen['ctl'] = ctl(d)
        _, chrome, (changed, removed, _) = run_handler(db, fn)
        self.assertEqual(child_ids(db, None), [t['other']], dump(db))
        self.assertEqual(scalar(db, 'SELECT COUNT(*) FROM node'), 2)
        self.assertEqual(seen['splice'], 0)
        self.assertEqual(seen['ungroup'], 0)
        self.assertNotIn('cascade_inner', seen['ctl'])
        self.assertEqual(sorted(chrome.closed_tabs), [11, 12, 13, 21])
        self.assertEqual(sorted(chrome.closed_wins), [1, 2])
        # the change feed sees every descendant removed
        self.assertEqual(sorted(removed), sorted(v for k, v in t.items() if k not in ('other', 'o1')))
        self.assertEqual(children(db, None), [(t['other'], 0)])

    def test_closed_saved_win_cascades(self):
        db = self.db
        t = tree(db, [('W', 'win', {'is_saved': 1}, [('s1', 'tab', {'is_saved': 1}), ('s2', 'tab', {'is_saved': 1})])])
        _, chrome, _ = run_handler(db, lambda d: d.execute('DELETE FROM node WHERE id=?', (t['W'],)))
        self.assertEqual(scalar(db, 'SELECT COUNT(*) FROM node'), 0)
        self.assertEqual((chrome.closed_tabs, chrome.closed_wins), ([], []))

    def test_nested_win_delete_inside_tab(self):
        # a window nested under a tab: deleting the tab splices the window up intact
        db = self.db
        t = tree(db, [('T', 'tab', {}, [('N', 'win', {}, [('n1', 'tab')])]), ('z', 'tab')])
        run_handler(db, lambda d: d.execute('DELETE FROM node WHERE id=?', (t['T'],)))
        self.assertEqual(child_ids(db, None), [t['N'], t['z']])
        self.assertEqual(child_ids(db, t['N']), [t['n1']])


class CascadeFlagTest(DbCase):
    def delete_subtree(self, d, root):
        """background.js delete_node."""
        with with_flag(d, 'cascade'):
            d.executescript(f'''
              DROP TABLE IF EXISTS tmp_doomed;
              CREATE TEMP TABLE tmp_doomed AS
                WITH RECURSIVE d(id) AS (SELECT {root} UNION ALL SELECT n.id FROM node n JOIN d ON n.parent_id = d.id)
                SELECT id FROM d;
              DELETE FROM node WHERE id IN (SELECT id FROM tmp_doomed);
              DROP TABLE tmp_doomed;''')

    def test_cascade_no_splice_no_churn(self):
        db = self.db
        t = tree(db, [('W', 'win', {}, [
            ('a', 'tab'),
            ('B', 'tab', {'is_open': 1, 'chrome_id': 5}, [('b1', 'tab'), ('b2', 'group', {}, [('b21', 'tab')])]),
            ('c', 'tab'), ('d', 'tab')])])
        seen = {}

        def fn(d):
            self.delete_subtree(d, t['B'])
            seen['splice'] = scalar(d, 'SELECT COUNT(*) FROM splice_key')
            seen['ord'] = sorted(r[0] for r in d.execute('SELECT pid FROM q_ord'))
        _, chrome, (changed, removed, _) = run_handler(db, fn)
        self.assertEqual(seen['splice'], 0)
        # only the subtree root's parent needs renumbering; deleted parents are noise
        self.assertIn(t['W'], seen['ord'])
        self.assertEqual(child_ids(db, t['W']), [t['a'], t['c'], t['d']])
        self.assertEqual(chrome.closed_tabs, [5])
        self.assertEqual(sorted(changed), sorted([t['W'], t['c'], t['d']]))
        self.assertEqual(ctl(db), set())

    def test_cascade_on_partial_subtree_is_fk_error(self):
        db = self.db
        t = tree(db, [('a', 'tab', {}, [('b', 'tab')])])

        def fn(d):
            with with_flag(d, 'cascade'):
                d.execute('DELETE FROM node WHERE id=?', (t['a'],))
        with self.assertRaisesRegex(Exception, 'FOREIGN KEY'):
            run_handler(db, fn)
        self.assertEqual(scalar(db, 'SELECT COUNT(*) FROM node'), 2)

    def test_flag_cleared_when_handler_throws(self):
        db = self.db
        t = tree(db, [('a', 'tab', {}, [('b', 'tab')])])
        flags = {}

        def fn(d):
            with with_flag(d, 'cascade'):
                flags['inside'] = ctl(d)
                raise RuntimeError('boom')
        with self.assertRaises(RuntimeError):
            run_handler(db, fn)
        self.assertEqual(flags['inside'], {'cascade'})
        self.assertEqual(ctl(db), set())
        # the next delete splices again
        run_handler(db, lambda d: d.execute('DELETE FROM node WHERE id=?', (t['a'],)))
        self.assertEqual(child_ids(db, None), [t['b']])

    def test_outer_flag_survives_inner_with_flag(self):
        db = self.db
        db.execute('BEGIN')
        with with_flag(db, 'cascade'):
            with with_flag(db, 'cascade'):
                pass
            self.assertEqual(ctl(db), {'cascade'})
        self.assertEqual(ctl(db), set())
        db.execute('COMMIT')

    def test_rollback_reverts_temp_state(self):
        db = self.db
        t = tree(db, [('W', 'win', {}, [('a', 'tab', {'is_open': 1, 'chrome_id': 9}, [('a1', 'tab')]), ('b', 'tab')])])
        db.execute('BEGIN')
        db.execute("INSERT INTO ctl VALUES ('no_rules')")
        db.execute('DELETE FROM node WHERE id=?', (t['a'],))
        self.assertTrue(scalar(db, 'SELECT COUNT(*) FROM q_close'))
        self.assertTrue(scalar(db, 'SELECT COUNT(*) FROM splice_key'))
        db.execute('ROLLBACK')
        for tbl in ('q_close', 'q_ord', 'splice_key', 'ctl', 'dirty'):
            self.assertEqual(scalar(db, f'SELECT COUNT(*) FROM {tbl}'), 0, tbl)
        self.assertEqual(child_ids(db, t['a']), [t['a1']])

    def test_savepoint_rollback_reverts_temp_state(self):
        db = self.db
        t = tree(db, [('W', 'win', {}, [('a', 'tab', {'is_open': 1, 'chrome_id': 9}, [('a1', 'tab')]),
                                         ('b', 'tab', {'is_open': 1, 'chrome_id': 10})])])
        db.execute('BEGIN')
        db.execute('DELETE FROM node WHERE id=?', (t['b'],))
        db.execute('SAVEPOINT tx')
        with with_flag(db, 'cascade'):
            db.execute('DELETE FROM node WHERE id IN (?,?)', (t['a'], t['a1']))
            self.assertEqual(scalar(db, 'SELECT COUNT(*) FROM q_close'), 2)
            db.execute('ROLLBACK TO tx')
        db.execute('RELEASE tx')
        self.assertEqual(rows(db, 'SELECT node_type, chrome_id FROM q_close'), [('tab', 10)])
        self.assertEqual(ctl(db), {'badge'})
        db.execute('COMMIT')


if __name__ == '__main__':
    unittest.main()
