"""Cost sanity: per-row trigger work stays on indexes; big cascades stay linear."""
import re
import time
import unittest

from harness import DbCase, SQL, mk, scalar, run_handler, with_flag, reset_queues


def plan(db, sql, params=()):
    return ' | '.join(r[3] for r in db.execute('EXPLAIN QUERY PLAN ' + sql, params))


class CostTest(DbCase):
    def test_trigger_probes_use_parent_index(self):
        db = self.db
        # tabsql_splice WHEN (child probe) and the q_ord last-sibling / append checks
        for sql in ('SELECT 1 FROM node WHERE parent_id = ?',
                    'SELECT 1 FROM node WHERE parent_id IS ? AND order_by > ?',
                    'SELECT order_by FROM node WHERE parent_id IS ? AND id != ? ORDER BY order_by DESC LIMIT 1'):
            with self.subTest(sql=sql):
                p = plan(db, sql, (1, 1) if sql.count('?') == 2 else (1,) * sql.count('?'))
                self.assertIn('idx_parent_order', p)
                self.assertNotIn('SCAN node', p)

    def test_settle_order_uses_parent_index(self):
        insert = re.search(r'INSERT INTO tmp_ord.*?;', SQL['SETTLE_ORDER_SQL'], re.S).group(0).rstrip(';')
        p = plan(self.db, insert)
        self.assertEqual(p.count('idx_parent_order'), 2, p)
        self.assertNotIn('SCAN node', p)

    def test_leaf_delete_is_cheap(self):
        db = self.db
        w = mk(db, 'win')
        db.execute("INSERT INTO ctl VALUES ('no_rules')")
        db.executemany("INSERT INTO node (node_type, parent_id, order_by) VALUES ('tab', ?, ?)", [(w, i) for i in range(5000)])
        last = scalar(db, 'SELECT MAX(id) FROM node')
        reset_queues(db)
        # the last sibling: no splice, no renumber; only the row and its parent's child_count
        _, _, (changed, removed, _) = run_handler(db, lambda d: d.execute('DELETE FROM node WHERE id=?', (last,)))
        self.assertEqual((changed, removed), ([w], [last]))
        _, _, (changed, removed, _) = run_handler(db, lambda d: d.execute('DELETE FROM node WHERE id=?', (last - 1000,)))
        self.assertEqual(len(changed), 1 + 999)  # parent + the siblings after it shift up

    def test_10k_cascade(self):
        db = self.db
        db.execute("INSERT INTO ctl VALUES ('no_rules')")
        w = mk(db, 'win', is_open=1, chrome_id=1)
        ids = [w]
        for i in range(10000):
            ids.append(mk(db, 'tab', ids[i // 4], i % 4, is_open=1, chrome_id=1000 + i))
        db.execute('DELETE FROM ctl')
        t0 = time.perf_counter()
        _, chrome, _ = run_handler(db, lambda d: d.execute('DELETE FROM node WHERE id=?', (w,)))
        elapsed = time.perf_counter() - t0
        self.assertEqual(scalar(db, 'SELECT COUNT(*) FROM node'), 0)
        self.assertEqual(len(chrome.closed_tabs), 10000)
        self.assertLess(elapsed, 5, f'{elapsed:.2f}s')

    def test_10k_cascade_flag(self):
        db = self.db
        db.execute("INSERT INTO ctl VALUES ('no_rules')")
        root = mk(db, 'tab')
        ids = [root]
        for i in range(10000):
            ids.append(mk(db, 'tab', ids[i // 4], i % 4))
        db.execute('DELETE FROM ctl')
        t0 = time.perf_counter()

        def fn(d):
            with with_flag(d, 'cascade'):
                d.executescript(f'''
                  CREATE TEMP TABLE tmp_doomed AS WITH RECURSIVE d(id) AS (
                    SELECT {root} UNION ALL SELECT n.id FROM node n JOIN d ON n.parent_id = d.id) SELECT id FROM d;
                  DELETE FROM node WHERE id IN (SELECT id FROM tmp_doomed);
                  DROP TABLE tmp_doomed;''')
        run_handler(db, fn)
        self.assertEqual(scalar(db, 'SELECT COUNT(*) FROM node'), 0)
        self.assertLess(time.perf_counter() - t0, 5)


if __name__ == '__main__':
    unittest.main()
