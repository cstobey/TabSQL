"""Test harness for TabSQL's schema, TEMP triggers and settle loop.

Runs the SQL that ships: every `export const NAME = `...`;` in js/rules-sql.js is
parsed out (load_sql) so tests and extension cannot drift. The JS-side sequencing that
glues those constants together (applySchema, installRuleTriggers, withDb's settle loop,
withFlag) is ported here in a few lines each; keep the ports in step with js/bg-db.js.

Chrome is a recording stub (FakeChrome): settle's close/ungroup/badge side effects land
in its lists instead of a browser.
"""
import contextlib
import pathlib
import re
import sqlite3
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
RULES_SQL = ROOT / 'js' / 'rules-sql.js'

_CONST_RE = re.compile(r'^export const (\w+) = `(.*?)`;', re.S | re.M)
_REF_RE = re.compile(r'\$\{(\w+)\}')


def load_sql(path=RULES_SQL):
    """{NAME: sql} for each `export const NAME = `...`;` in the module, in file order.

    Supported template syntax: literal text plus `${OTHER}` where OTHER is a constant
    defined earlier in the same file. Anything else (backslash escapes, expressions in
    `${}`) raises, so the module can't quietly grow JS the harness doesn't evaluate.
    """
    out = {}
    for name, body in _CONST_RE.findall(path.read_text(encoding='utf-8')):
        if '\\' in body:
            raise ValueError(f'{name}: backslashes are not supported in SQL constants')

        def sub(m, name=name):
            if m.group(1) not in out:
                raise ValueError(f'{name}: ${{{m.group(1)}}} is not an earlier constant')
            return out[m.group(1)]
        body = _REF_RE.sub(sub, body)
        if '${' in body:
            raise ValueError(f'{name}: unsupported template expression')
        out[name] = body
    return out


SQL = load_sql()

TEMP_SQL = SQL['DIRTY_SQL'] + SQL['RULES_TEMP_SQL'] + SQL['RULE_TRIGGERS_SQL']
TEMP_NAMES = re.findall(r'CREATE TEMP (?:TABLE|VIEW|TRIGGER) IF NOT EXISTS (\w+)', TEMP_SQL)
SETTLE_PASSES = 5


def seg(x):
    return f"printf('%018.6f', {x} + 1e9)"


# ── Connection setup (ports of applySchema / installRuleTriggers / _initDb) ──────

def apply_schema(db):
    db.executescript(SQL['SCHEMA_SQL'])
    db.executescript(SQL['SESSION_MIGRATION_SQL'])
    tag_sql = db.execute("SELECT sql FROM sqlite_master WHERE name='node_tag'").fetchone()[0]
    if 'REFERENCES' not in tag_sql.upper():
        db.executescript(SQL['FK_MIGRATION_SQL'])
    if not db.execute("SELECT 1 FROM pragma_table_xinfo('action_rule') WHERE name='delay_secs'").fetchone():
        db.executescript(SQL['ACTION_DELAY_MIGRATION_SQL'])
    db.executescript(SQL['INDEX_SQL'])
    db.executescript(SQL['NODE_TOUCH_SQL'])


def install_rule_triggers(db):
    db.executescript(TEMP_SQL)
    db.executescript(SQL['PURGE_SQL'])


def connect():
    # autocommit=True: executescript then issues no implicit COMMITs, so BEGIN/COMMIT
    # and SAVEPOINTs behave as they do under wa-sqlite's exec.
    db = sqlite3.connect(':memory:', autocommit=True)
    db.row_factory = sqlite3.Row
    db.execute('PRAGMA foreign_keys=ON')
    return db


def new_db(schema=True):
    """In-memory DB with the real schema, views, persistent + TEMP triggers and queues."""
    db = connect()
    if schema:
        db.execute('BEGIN')
        apply_schema(db)
        db.execute('COMMIT')
        install_rule_triggers(db)
    return db


class DbCase(unittest.TestCase):
    """TestCase with a fresh self.db per test; fresh() swaps in another (subTests)."""

    def setUp(self):
        self.fresh()

    def fresh(self):
        self.db = new_db()
        self.addCleanup(self.db.close)
        return self.db


# ── Tree builders / printers ─────────────────────────────────────────────────

def mk(db, node_type, parent=None, order_by=0, **cols):
    cols = {'node_type': node_type, 'parent_id': parent, 'order_by': order_by, **cols}
    names = ', '.join(cols)
    marks = ', '.join('?' * len(cols))
    return db.execute(f'INSERT INTO node ({names}) VALUES ({marks})', list(cols.values())).lastrowid


def tree(db, spec, parent=None, _top=True):
    """Builds nodes from nested specs; returns {name: id}.

    spec: list of (name, node_type, cols_dict, children_spec) — cols and children
    optional. order_by defaults to the list index. Setup isn't under test, so the
    queues and change feed it filled are cleared before returning.
    """
    ids = {}
    for i, item in enumerate(spec):
        name, node_type, *rest = item
        cols = dict(rest[0]) if rest else {}
        kids = rest[1] if len(rest) > 1 else []
        cols.setdefault('order_by', i)
        ids[name] = mk(db, node_type, parent, **cols)
        ids.update(tree(db, kids, ids[name], _top=False))
    if _top:
        reset_queues(db)
    return ids


def reset_queues(db):
    db.executescript(SQL['PURGE_SQL'] + 'DELETE FROM dirty; DELETE FROM dirty_tags;')


def children(db, parent):
    """[(id, order_by)] under parent (None = root level), in order_by, id order."""
    return [(r['id'], r['order_by']) for r in db.execute(
        'SELECT id, order_by FROM node WHERE parent_id IS ? ORDER BY order_by, id', (parent,))]


def child_ids(db, parent):
    return [i for i, _ in children(db, parent)]


def dfs(db, parent=None):
    """Ids in DFS tree order."""
    out = []
    for i in child_ids(db, parent):
        out.append(i)
        out.extend(dfs(db, i))
    return out


def dump(db, parent=None, depth=0):
    """Indented text rendering of the tree, for failure messages."""
    lines = []
    for r in db.execute('SELECT * FROM node WHERE parent_id IS ? ORDER BY order_by, id', (parent,)):
        flags = ''.join(f for f, on in (('o', r['is_open']), ('s', r['is_saved'])) if on)
        lines.append(f"{'  ' * depth}{r['id']} {r['node_type']} ob={r['order_by']} {flags} "
                     f"{r['title'] or ''} cid={r['chrome_id']}")
        lines.append(dump(db, r['id'], depth + 1))
    return '\n'.join(l for l in lines if l)


def scalar(db, sql, params=()):
    return db.execute(sql, params).fetchone()[0]


def rows(db, sql, params=()):
    return [tuple(r) for r in db.execute(sql, params)]


def pending(db):
    return {r[0] for r in db.execute('SELECT k FROM pending')}


def ctl(db):
    return {r[0] for r in db.execute('SELECT k FROM ctl')}


# ── Chrome stub and settle loop (port of withDb's settle in js/bg-db.js) ─────────

class FakeChrome:
    def __init__(self):
        self.closed_wins, self.closed_tabs, self.ungrouped = [], [], []
        self.badge_calls = 0
        self.rule_runs = []


def settle_order(db, chrome):
    try:
        db.executescript(SQL['SETTLE_ORDER_SQL'])
    except Exception:
        db.executescript("DELETE FROM q_ord; DELETE FROM ctl WHERE k = 'renumbering';")
        raise


def settle_close(db, chrome):
    db.executescript(SQL['CLOSE_PRUNE_SQL'])
    q = rows(db, 'SELECT node_type, chrome_id FROM q_close ORDER BY rowid')
    ungroup = [r[0] for r in db.execute('SELECT chrome_id FROM q_ungroup ORDER BY chrome_id')]
    db.executescript('DELETE FROM q_close; DELETE FROM q_ungroup;')
    # Tabs first: an emptied window closes itself, windows.remove is the fallback
    chrome.closed_tabs += [c for t, c in q if t == 'tab']
    chrome.closed_wins += [c for t, c in q if t == 'win']
    chrome.ungrouped += ungroup


def default_rules(db, node_id, chrome):
    chrome.rule_runs.append(node_id)


def settle_rules(db, chrome, rules=default_rules):
    ids = [r[0] for r in db.execute('SELECT id FROM q_rules WHERE id IN (SELECT id FROM node) ORDER BY id')]
    db.execute('DELETE FROM q_rules')
    with with_flag(db, 'rules_running'):
        for i in ids:
            if scalar(db, 'SELECT COUNT(*) FROM node WHERE id=?', (i,)):
                rules(db, i, chrome)


def settle_badge(db, chrome):
    db.execute("DELETE FROM ctl WHERE k='badge'")
    chrome.badge_calls += 1


SETTLERS = (
    (('ord',), settle_order),
    (('close', 'ungroup'), settle_close),
    (('rules',), settle_rules),
    (('badge',), settle_badge),
)


class SettleCapHit(Exception):
    pass


def settle(db, chrome=None, settlers=SETTLERS, rules=None):
    """Drains the queues (driven by the `pending` view) then purges unconditionally.

    Returns the number of passes that did work. Raises SettleCapHit (after purging)
    where the JS logs console.error. Settler exceptions are swallowed per settler as in JS
    (collected on chrome.errors).
    """
    chrome = chrome or FakeChrome()
    chrome.errors = getattr(chrome, 'errors', [])
    passes, cap_hit = 0, False
    try:
        for _ in range(SETTLE_PASSES):
            keys = pending(db)
            if not keys:
                break
            passes += 1
            for ks, fn in settlers:
                if keys.intersection(ks):
                    try:
                        if fn is settle_rules and rules:
                            fn(db, chrome, rules)
                        else:
                            fn(db, chrome)
                    except Exception as e:  # noqa: BLE001 — mirrors per-settler try/catch
                        chrome.errors.append(e)
        else:
            cap_hit = bool(pending(db))
    finally:
        db.executescript(SQL['PURGE_SQL'])
    if cap_hit:
        raise SettleCapHit(passes)
    return passes


def take_changes(db):
    """(changed_ids, removed_ids, tags_flag) from the dirty feed, then clears it."""
    rs = rows(db, 'SELECT id, removed FROM dirty ORDER BY id')
    tags = bool(scalar(db, 'SELECT COUNT(*) FROM dirty_tags'))
    db.executescript('DELETE FROM dirty; DELETE FROM dirty_tags;')
    return [i for i, r in rs if not r], [i for i, r in rs if r], tags


@contextlib.contextmanager
def with_flag(db, key):
    """Port of withFlag: sets ctl key for the block, clears it after (even on throw)
    unless it was already set by an outer caller."""
    fresh = db.execute('INSERT OR IGNORE INTO ctl VALUES (?)', (key,)).rowcount == 1
    try:
        yield
    finally:
        if fresh:
            db.execute('DELETE FROM ctl WHERE k=?', (key,))


def run_handler(db, fn, chrome=None, rules=None):
    """Port of withDb: BEGIN, fn(db), settle (also on throw), drain dirty, COMMIT.

    Returns (fn_result, chrome, changes). Re-raises fn's exception after COMMIT, like
    withDb (partial work commits).
    """
    chrome = chrome or FakeChrome()
    db.execute('BEGIN')
    result, err = None, None
    try:
        result = fn(db)
    except Exception as e:  # noqa: BLE001
        err = e
    try:
        settle(db, chrome, rules=rules)
    except SettleCapHit:
        chrome.cap_hit = True
    changes = take_changes(db)
    if db.in_transaction:
        db.execute('COMMIT')
    if err:
        raise err
    return result, chrome, changes


def splice_out_doomed(db, ids):
    """Port of bg-sync.js spliceOutDoomed."""
    db.execute('DROP TABLE IF EXISTS tmp_doomed')
    db.execute('CREATE TEMP TABLE tmp_doomed (id INTEGER PRIMARY KEY)')
    db.executemany('INSERT INTO tmp_doomed VALUES (?)', [(i,) for i in ids])
    with with_flag(db, 'no_close'), with_flag(db, 'splice_win'):
        db.executescript(SQL['SPLICE_OUT_DOOMED_SQL'])


def renumber(db, parent_ids=None):
    """Port of bg-db.js renumberOrderBy (None = every parent)."""
    if parent_ids is None:
        db.execute('INSERT OR IGNORE INTO q_ord SELECT DISTINCT parent_id FROM node')
    else:
        db.executemany('INSERT OR IGNORE INTO q_ord VALUES (?)', [(p,) for p in parent_ids])
    settle_order(db, None)
