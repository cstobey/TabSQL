import unittest

from harness import (DbCase, SETTLE_PASSES, SETTLERS, SettleCapHit, FakeChrome, tree, mk, rows, scalar,
                     pending, ctl, settle, run_handler, with_flag)


def queued(db):
    return [r[0] for r in db.execute('SELECT id FROM q_rules ORDER BY id')]


class RulesQueueTest(DbCase):
    def setUp(self):
        super().setUp()
        self.t = tree(self.db, [('W', 'win', {}, [('a', 'tab', {'url': 'https://a.com/', 'title': 'A'})])])

    def test_insert_tab_queues(self):
        db = self.db
        n = mk(db, 'tab', self.t['W'], 1)
        mk(db, 'textnote', self.t['W'], 2)
        mk(db, 'win')
        self.assertEqual(queued(db), [n])

    def test_url_title_change_queues(self):
        db, a = self.db, self.t['a']
        db.execute("UPDATE node SET favicon_url='f', position=3, is_pinned=1 WHERE id=?", (a,))
        db.execute("UPDATE node SET title='A', url='https://a.com/' WHERE id=?", (a,))
        self.assertEqual(queued(db), [])
        db.execute("UPDATE node SET title='B' WHERE id=?", (a,))
        self.assertEqual(queued(db), [a])
        db.execute('DELETE FROM q_rules')
        db.execute("UPDATE node SET url='https://b.com/' WHERE id=?", (a,))
        self.assertEqual(queued(db), [a])

    def test_non_tab_rename_does_not_queue(self):
        self.db.execute("UPDATE node SET title='renamed' WHERE id=?", (self.t['W'],))
        self.assertEqual(queued(self.db), [])

    def test_suppression_flags(self):
        db = self.db
        for flag in ('no_rules', 'rules_running'):
            with self.subTest(flag=flag):
                with with_flag(db, flag):
                    mk(db, 'tab', self.t['W'], 5)
                    db.execute("UPDATE node SET title=title || '!' WHERE id=?", (self.t['a'],))
                self.assertEqual(queued(db), [])

    def test_settle_runs_rules_once_per_id_and_skips_deleted(self):
        db = self.db
        seen = []

        def fn(d):
            x = mk(d, 'tab', self.t['W'], 1)
            y = mk(d, 'tab', self.t['W'], 2)
            d.execute("UPDATE node SET title='again' WHERE id=?", (x,))
            d.execute('DELETE FROM node WHERE id=?', (y,))
            return x
        x, chrome, _ = run_handler(db, fn, rules=lambda d, nid, c: seen.append((nid, ctl(d))))
        self.assertEqual(seen, [(x, {'rules_running'})])

    def test_rule_side_effects_settle_in_later_pass(self):
        db = self.db
        victim = mk(db, 'tab', self.t['W'], 1, is_open=1, chrome_id=44)
        db.execute('DELETE FROM q_rules')

        def rule(d, nid, chrome):
            # a delete action fired by the new tab: closes another tab, renames itself
            d.execute('DELETE FROM node WHERE id=?', (victim,))
            d.execute("UPDATE node SET title='tagged' WHERE id=?", (nid,))

        _, chrome, _ = run_handler(db, lambda d: mk(d, 'tab', self.t['W'], 2), rules=rule)
        self.assertEqual(chrome.closed_tabs, [44])
        self.assertEqual(scalar(db, 'SELECT COUNT(*) FROM q_rules'), 0)
        self.assertEqual([ob for (ob,) in rows(db, 'SELECT order_by FROM node WHERE parent_id=? ORDER BY order_by', (self.t['W'],))],
                         [0, 1])


class PendingViewTest(DbCase):
    def test_lists_exactly_nonempty_queues(self):
        db = self.db
        self.assertEqual(pending(db), set())
        for flag in ('cascade', 'cascade_inner', 'splice_win', 'renumbering', 'no_close', 'no_rules', 'rules_running'):
            db.execute('INSERT INTO ctl VALUES (?)', (flag,))
        self.assertEqual(pending(db), set())
        steps = [
            ("INSERT INTO q_ord VALUES (NULL)", 'ord'),
            ("INSERT INTO q_close VALUES ('tab', 1)", 'close'),
            ("INSERT INTO q_ungroup VALUES (1)", 'ungroup'),
            ("INSERT INTO q_rules VALUES (1)", 'rules'),
            ("INSERT INTO ctl VALUES ('badge')", 'badge'),
        ]
        expect = set()
        for sql, key in steps:
            db.execute(sql)
            expect.add(key)
            self.assertEqual(pending(db), expect)
        settle(db)
        self.assertEqual(pending(db), set())
        self.assertEqual(ctl(db), set())

    def test_clean_settle_leaves_nothing(self):
        db = self.db
        t = tree(db, [('W', 'win', {'is_open': 1, 'chrome_id': 1}, [('a', 'tab', {'is_open': 1, 'chrome_id': 2}, [('b', 'tab')])])])
        run_handler(db, lambda d: d.execute('DELETE FROM node WHERE id=?', (t['a'],)))
        self.assertEqual(pending(db), set())
        for tbl in ('q_ord', 'q_close', 'q_ungroup', 'q_rules', 'splice_key', 'tmp_ord', 'ctl'):
            self.assertEqual(scalar(db, f'SELECT COUNT(*) FROM {tbl}'), 0, tbl)

    def test_feedback_loop_trips_cap_and_purges(self):
        db = self.db
        calls = []

        def reenqueue(d, chrome):
            calls.append(1)
            d.execute('INSERT OR IGNORE INTO q_rules VALUES (1)')
            d.execute("INSERT OR IGNORE INTO q_close VALUES ('tab', 5)")
            d.execute('DELETE FROM q_rules WHERE 0')
        settlers = tuple((ks, reenqueue if ks == ('rules',) else fn) for ks, fn in SETTLERS)
        db.execute('INSERT INTO q_rules VALUES (1)')
        with self.assertRaises(SettleCapHit):
            settle(db, FakeChrome(), settlers=settlers)
        self.assertEqual(len(calls), SETTLE_PASSES)
        self.assertEqual(pending(db), set())

    def test_settler_error_does_not_block_purge(self):
        db = self.db

        def broken(d, chrome):
            raise RuntimeError('settler failed')
        settlers = tuple((ks, broken if ks == ('close', 'ungroup') else fn) for ks, fn in SETTLERS)
        db.execute("INSERT INTO q_close VALUES ('tab', 5)")
        chrome = FakeChrome()
        with self.assertRaises(SettleCapHit):  # the queue never drains → cap, then purge
            settle(db, chrome, settlers=settlers)
        self.assertEqual(len(chrome.errors), SETTLE_PASSES)
        self.assertEqual(pending(db), set())


if __name__ == '__main__':
    unittest.main()
