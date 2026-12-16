# TabSQL SQL test harness

Tests the schema, TEMP triggers and settle loop with Python's stdlib `sqlite3` — no
browser, no installs.

```sh
python3 -m unittest discover -s test          # from the repo root
python3 -m unittest test_splice -v            # one module, from test/
```

Needs Python ≥ 3.12 (`sqlite3.connect(autocommit=True)`) and SQLite ≥ 3.35. The
extension bundles a newer SQLite (wa-sqlite); keep the SQL within what the Python build
supports (e.g. `RAISE()` takes only a literal message before 3.48).

## What runs

`harness.py` parses every `export const NAME = \`...\`;` in `js/rules-sql.js` and executes
that exact SQL, so tests and extension can't drift. Constants may reference earlier
constants with `${NAME}`; anything else (backslashes, JS expressions) is rejected.

The JS glue around those constants is ported, a few lines each — keep these in step with
`js/bg-db.js` / `js/bg-sync.js` when you change them:

| harness | JS |
|---|---|
| `apply_schema` | `applySchema` |
| `install_rule_triggers` | `installRuleTriggers` |
| `settle`, `settle_*`, `SETTLERS` | `settle` and its settlers in `withDb` |
| `with_flag` | `withFlag` |
| `run_handler` | `withDb` (BEGIN → fn → settle → drain dirty → COMMIT; re-raises fn's error after COMMIT) |
| `renumber` | `renumberOrderBy` |
| `splice_out_doomed` | `spliceOutDoomed` |
| `reconcile_tree_to_strip`, `reconcile_window`, `adopt_stray_tabs`, `win_tree`, `lis` | `reconcileTreeToStrip` and helpers in `bg-sync.js` (Chrome strip passed in as `{win chrome id: [(tab id, groupId)]}`) |

Chrome is `FakeChrome`: settle's side effects land in `closed_tabs`, `closed_wins`,
`ungrouped`, `badge_calls`, `rule_runs` (the default rules hook just records ids; pass
`rules=fn(db, node_id, chrome)` to `run_handler`/`settle` to act like a rule).

## Adding a case

```python
from harness import DbCase, tree, child_ids, run_handler

class MyTest(DbCase):                      # self.db: fresh in-memory DB per test
    def test_something(self):
        t = tree(self.db, [                # (name, node_type, cols, children); order_by = index
            ('W', 'win', {'is_open': 1, 'chrome_id': 1}, [
                ('a', 'tab', {'url': 'https://a.com/'}),
                ('b', 'tab')])])
        _, chrome, (changed, removed, tags) = run_handler(
            self.db, lambda db: db.execute('DELETE FROM node WHERE id=?', (t['a'],)))
        self.assertEqual(child_ids(self.db, t['W']), [t['b']])
```

- `tree()` clears the queues and change feed it filled; `mk()` doesn't (call
  `reset_queues(db)` if setup shouldn't count).
- Statements outside `run_handler` run in autocommit mode with no settle: queues fill
  but nothing drains — handy for asserting on `q_*`, `splice_key`, `ctl`, `pending(db)`.
- Inside a subTest loop, `self.fresh()` swaps in a new DB.
- `dump(db)` renders the tree for assertion messages.

## Checking `domain` against the real JS parser

`test_domain.py` compares the SQL with hand-written `new URL(url).hostname` results. To
compare against Chrome itself, open the sidebar's DevTools console and run:

```js
const { DOMAIN_EXPR } = await import('/js/rules-sql.js');
chrome.runtime.sendMessage({ to: 'background', cmd: 'bulk_exec', payload: {
  sql: `SELECT url, ${DOMAIN_EXPR} AS d FROM node WHERE url IS NOT NULL` } }, r =>
  console.table(r.data.rows.filter(x => {
    let h = null; try { h = new URL(x.url).hostname || null; } catch {}
    return h !== x.d;
  })));
```
