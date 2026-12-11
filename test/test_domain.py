"""domain: SQL (DOMAIN_EXPR via triggers) vs JS `new URL(url).hostname || null`.

No JS runtime here, so JS expectations are written out from the WHATWG URL rules
(Chromium's parser for chrome:/chrome-extension:). KNOWN_DIFFERENCES lists inputs where
the SQL knowingly disagrees; none of them occur in canonical URLs Chrome reports for
ordinary pages except IDN hosts. To check parity in a real browser, see
test/README.md (sidebar console snippet).
"""
import pathlib
import sqlite3
import unittest
import urllib.parse

from harness import DbCase, SQL, ROOT, mk, scalar

# url → JS hostname || null
PARITY = {
    'https://www.Example.COM/path?q=1#f': 'www.example.com',
    'https://example.com': 'example.com',
    'https://example.com?x=1': 'example.com',
    'https://example.com#frag': 'example.com',
    'https://example.com./': 'example.com.',
    'http://example.com:80': 'example.com',
    'http://user:pw@host.com:8080/x': 'host.com',
    'http://a.com@b.com/': 'b.com',
    'http://example.com/a@b': 'example.com',
    'http://example.com/a:b': 'example.com',
    'http://[::1]:8080/': '[::1]',
    'http://[2001:db8::1]/x': '[2001:db8::1]',
    'http://127.0.0.1:3000/': '127.0.0.1',
    'ws://host:1/': 'host',
    'ftp://ftp.example.org/f': 'ftp.example.org',
    'chrome://newtab/': 'newtab',
    'chrome://settings': 'settings',
    'chrome-extension://abcdefghijklmnop/index.html': 'abcdefghijklmnop',
    'file:///home/x.html': None,
    'file://server/share/x': 'server',
    'about:blank': None,
    'about:newtab': None,
    'data:text/html,<a href="http://x.com/">': None,
    'javascript:location="http://x.com/"': None,
    'view-source:https://example.com/': None,
    'blob:https://example.com/0b1c': None,
    'mailto:a@b.com': None,
    'not a url://x': None,
    '1http://x.com/': None,
    '': None,
    'http://': None,
}

KNOWN_DIFFERENCES = {
    # url: (JS, SQL)
    'http://Bücher.de/': ('xn--bcher-kva.de', 'bücher.de'),          # IDNA; SQLite lower() is ASCII-only
    'http://ex%41mple.com/': ('example.com', 'ex%41mple.com'),     # host percent-decoding
    'http://0x7f.1/': ('127.0.0.1', '0x7f.1'),                     # IPv4 number normalisation
    'http://[0:0::1]/': ('[::1]', '[0:0::1]'),                     # IPv6 compression
    'http:///example.com/': ('example.com', None),                 # special schemes skip extra slashes
    'http:example.com': ('example.com', None),                     # ... and missing ones
    ' http://x.com/': ('x.com', None),                             # leading whitespace is stripped
}


def sql_domain(db, url):
    return scalar(db, f'SELECT {SQL["DOMAIN_EXPR"]} FROM (SELECT ? AS url)', (url,))


def ref_hostname(url):
    """Independent second parse for plain canonical URLs (ascii, no %, no IPv6)."""
    parts = urllib.parse.urlsplit(url)
    return parts.hostname or None


class DomainExprTest(DbCase):
    def test_parity(self):
        for url, js in PARITY.items():
            with self.subTest(url=url):
                self.assertEqual(sql_domain(self.db, url), js)
        self.assertIsNone(sql_domain(self.db, None))

    def test_known_differences_still_differ(self):
        # documents current behaviour; update KNOWN_DIFFERENCES if the SQL improves
        for url, (js, sql) in KNOWN_DIFFERENCES.items():
            with self.subTest(url=url):
                self.assertEqual(sql_domain(self.db, url), sql)
                self.assertNotEqual(js, sql)

    def test_sample_data(self):
        sample = ROOT / 'taboutliner.db'
        if not sample.exists():
            self.skipTest('no taboutliner.db sample')
        src = sqlite3.connect(f'file:{sample}?mode=ro&immutable=1', uri=True)  # no -wal/-shm sidecars
        self.addCleanup(src.close)
        urls = [r[0] for r in src.execute("SELECT DISTINCT url FROM node WHERE url IS NOT NULL")]
        checked, mismatches = 0, []
        for url in urls:
            if not url.isascii() or '%' in url.split('/')[2:3] or '[' in url or ' ' in url:
                continue
            if not url.lower().startswith(('http://', 'https://', 'ftp://', 'file://', 'chrome://', 'chrome-extension://')):
                self.assertIsNone(sql_domain(self.db, url), url)
                continue
            checked += 1
            if sql_domain(self.db, url) != ref_hostname(url):
                mismatches.append(url)
        self.assertGreater(checked, 0)
        self.assertEqual(mismatches, [])


class DomainTriggerTest(DbCase):
    def domain(self, nid):
        return scalar(self.db, 'SELECT domain FROM node WHERE id=?', (nid,))

    def test_insert_derives(self):
        self.assertEqual(self.domain(mk(self.db, 'tab', url='https://A.example.com/x')), 'a.example.com')
        self.assertIsNone(self.domain(mk(self.db, 'tab', url='about:blank')))
        self.assertIsNone(self.domain(mk(self.db, 'tab')))

    def test_insert_explicit_domain_wins(self):
        self.assertEqual(self.domain(mk(self.db, 'tab', url='https://a.com/', domain='custom')), 'custom')

    def test_update_url_rederives(self):
        nid = mk(self.db, 'tab', url='https://a.com/')
        self.db.execute("UPDATE node SET url='https://b.com/' WHERE id=?", (nid,))
        self.assertEqual(self.domain(nid), 'b.com')
        self.db.execute("UPDATE node SET url=NULL WHERE id=?", (nid,))
        self.assertIsNone(self.domain(nid))

    def test_update_with_explicit_domain_wins(self):
        nid = mk(self.db, 'tab', url='https://a.com/')
        self.db.execute("UPDATE node SET url='https://b.com/', domain='mine' WHERE id=?", (nid,))
        self.assertEqual(self.domain(nid), 'mine')

    def test_unrelated_update_keeps_domain(self):
        nid = mk(self.db, 'tab', url='https://a.com/', domain='custom')
        self.db.execute("UPDATE node SET title='t', url=url WHERE id=?", (nid,))
        self.assertEqual(self.domain(nid), 'custom')

    def test_domain_write_does_not_touch_updated_at(self):
        nid = mk(self.db, 'tab', url='https://a.com/', updated_at='2000-01-01 00:00:00')
        self.assertEqual(scalar(self.db, 'SELECT updated_at FROM node WHERE id=?', (nid,)), '2000-01-01 00:00:00')


if __name__ == '__main__':
    unittest.main()
