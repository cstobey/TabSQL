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


# ── Port of bg-sync.js reconcileTreeToStrip (keep step for step with the JS) ──

WIN_SUBTREE_SQL = '''
  WITH RECURSIVE ws(id, node_type) AS (
    SELECT id, node_type FROM node WHERE parent_id = :w
    UNION ALL
    SELECT n.id, n.node_type FROM node n JOIN ws ON n.parent_id = ws.id WHERE ws.node_type != 'win'
  ) SELECT id FROM ws'''


def lis(items, key):
    """Longest subsequence of items with strictly increasing key."""
    tails, prev = [], []
    for i, it in enumerate(items):
        lo, hi = 0, len(tails)
        while lo < hi:
            m = (lo + hi) // 2
            if key(items[tails[m]]) < key(it): lo = m + 1
            else: hi = m
        prev.append(tails[lo - 1] if lo else -1)
        if lo == len(tails): tails.append(i)
        else: tails[lo] = i
    out, i = [], (tails[-1] if tails else -1)
    while i >= 0:
        out.insert(0, items[i]); i = prev[i]
    return out


def win_tree(db, win_id):
    """Port of winTree: (by_id, pre); nodes are dicts with pre, end, grp, pin."""
    rs = [dict(r) for r in db.execute(
        f'SELECT id, parent_id, order_by, node_type, chrome_id, is_open, is_pinned FROM node WHERE id IN ({WIN_SUBTREE_SQL})',
        {'w': win_id})]
    by_id, kids = {r['id']: r for r in rs}, {}
    for r in rs:
        kids.setdefault(r['parent_id'], []).append(r)
    for k in kids.values():
        k.sort(key=lambda n: (n['order_by'], n['id']))
    pre = []

    def walk(pid, grp, pin):
        for n in kids.get(pid, []):
            n['pre'], n['grp'], n['pin'] = len(pre), grp, pin
            pre.append(n)
            if n['node_type'] != 'win':
                walk(n['id'], n if n['node_type'] == 'group' and n['chrome_id'] is not None else grp,
                     pin or (n['node_type'] == 'tab' and bool(n['is_pinned'])))
            n['end'] = len(pre)
    walk(win_id, None, False)
    return by_id, pre


def adopt_stray_tabs(db, win_id, tab_cids):
    own = {r[0] for r in db.execute(
        f"SELECT chrome_id FROM node WHERE id IN ({WIN_SUBTREE_SQL}) AND node_type='tab' AND is_open=1", {'w': win_id})}
    for cid in [c for c in tab_cids if c not in own]:
        x = db.execute("SELECT id, parent_id, order_by FROM node WHERE node_type='tab' AND chrome_id=?", (cid,)).fetchone()
        if not x:
            continue
        db.execute('UPDATE node SET parent_id=:pid, order_by=:ob + (order_by + 1) * 1e-6 WHERE parent_id=:x',
                   {'pid': x['parent_id'], 'ob': x['order_by'], 'x': x['id']})
        db.execute('UPDATE node SET parent_id=?, order_by=1e9 WHERE id=?', (win_id, x['id']))
        renumber(db, [x['parent_id'], win_id])


def reconcile_window(db, win_id, tabs, mover=None):
    """tabs: the window's strip as [(tab chrome id, groupId)] (-1 = ungrouped). True when settled.
    mover: chrome id of the tab an event just relocated (treated as misplaced until placed)."""
    rank = {cid: i for i, (cid, _) in enumerate(tabs)}
    chrome_group = dict(tabs)
    adopt_stray_tabs(db, win_id, [c for c, _ in tabs])
    for _ in range(len(tabs) + 1):
        by_id, pre = win_tree(db, win_id)
        order = [n for n in pre if n['node_type'] == 'tab' and n['is_open'] and n['chrome_id'] in rank]
        tree_groups = {n['chrome_id'] for n in pre if n['node_type'] == 'group' and n['chrome_id'] is not None}
        want_group = lambda cid: chrome_group[cid] if chrome_group[cid] in tree_groups else -1
        fits = [n for n in order if not n['pin'] and n['chrome_id'] != mover and (n['grp']['chrome_id'] if n['grp'] else -1) == want_group(n['chrome_id'])]
        kept_list = lis(fits, lambda n: rank[n['chrome_id']])
        if len(kept_list) == len(order):
            return True
        kept = {n['id'] for n in kept_list}
        x = min((n for n in order if n['id'] not in kept), key=lambda n: rank[n['chrome_id']])
        if x['chrome_id'] == mover:
            mover = None
        kept_by_cid = {n['chrome_id']: n['id'] for n in kept_list}
        p_id = None
        for i in range(rank[x['chrome_id']] - 1, -1, -1):
            if tabs[i][0] in kept_by_cid:
                p_id = kept_by_cid[tabs[i][0]]; break

        old_parent = x['parent_id']
        if x['pre'] + 1 < len(pre) and pre[x['pre'] + 1]['parent_id'] == x['id']:
            db.execute('UPDATE node SET parent_id=:pid, order_by=:ob + (order_by + 1) * 1e-6 WHERE parent_id=:x',
                       {'pid': old_parent, 'ob': x['order_by'], 'x': x['id']})
            by_id, pre = win_tree(db, win_id)

        g = want_group(x['chrome_id'])
        B = win_id if g == -1 else next(n for n in pre if n['node_type'] == 'group' and n['chrome_id'] == g)['id']
        p = by_id.get(p_id)

        def place_after(under):
            if not p:
                return None
            up, c = [], p
            while c:
                up.append(c)
                if c['parent_id'] == under:
                    spot = next((a for a in reversed(up)
                                 if not any(n['id'] in kept for n in pre[p['pre'] + 1:a['end']])), None)
                    return (spot['parent_id'], spot['order_by'] + 0.5) if spot else (p['id'], -0.5)
                c = by_id.get(c['parent_id'])
            return None

        touched = [old_parent]
        parent, ob = place_after(B) or (B, -0.5)
        if B != win_id and not place_after(B):
            gp, gob = place_after(win_id) or (win_id, -0.5)
            touched += [by_id[B]['parent_id'], gp]
            db.execute('UPDATE node SET parent_id=?, order_by=? WHERE id=?', (gp, gob, B))
        db.execute('UPDATE node SET parent_id=?, order_by=? WHERE id=?', (parent, ob, x['id']))
        renumber(db, touched + [parent])
    return False


def reconcile_tree_to_strip(db, strips, mover=None):
    """strips: {win chrome id: [(tab chrome id, groupId)]} — what chrome.tabs.query returns per window."""
    wins = db.execute("SELECT id, chrome_id FROM node WHERE node_type='win' AND is_open=1 AND chrome_id IS NOT NULL").fetchall()
    db.execute('DROP TRIGGER IF EXISTS node_touch')
    try:
        return all([reconcile_window(db, w['id'], strips.get(w['chrome_id'], []), mover) for w in wins])
    finally:
        db.executescript(SQL['NODE_TOUCH_SQL'])
