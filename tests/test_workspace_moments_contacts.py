import sqlite3
import unittest
from contextlib import contextmanager
from pathlib import Path

from server.ciphertalk import SourceError
from server.workspace_moments_contacts import moment_contacts


class ContactSource:
    root = Path("synthetic-account")

    def __init__(self):
        self.db = sqlite3.connect(":memory:")
        self.calls = []

    @contextmanager
    def open(self, path):
        self.calls.append(path)
        if path != self.root / "contact" / "contact.db":
            raise AssertionError("unexpected store")
        yield self.db


class MomentContactTests(unittest.TestCase):
    def setUp(self):
        self.source = ContactSource()
        self.addCleanup(self.source.db.close)

    def test_batch_resolves_only_stable_ids_and_unique_aliases(self):
        db = self.source.db
        db.execute("CREATE TABLE contact(username TEXT COLLATE NOCASE, remark, nick_name, alias TEXT COLLATE NOCASE)")
        db.executemany("INSERT INTO contact VALUES(?, ?, ?, ?)", [
            ("wxid_1", " 备注 ", "同名", "public"),
            ("wxid_2", "", "同名", "ambiguous"),
            ("wxid_3", "", "丙", "ambiguous"),
            ("public", "另一个人", "乙", "public-two"),
        ])
        queries = []
        db.set_trace_callback(queries.append)
        batch = ["wxid_1", "WXID_1", "public", "public-two", "PUBLIC-TWO", "ambiguous",
                 "同名", "wxid_1", None, "", *[f"unknown{i}" for i in range(1100)]]
        profiles = moment_contacts(self.source, batch)
        self.assertEqual(set(profiles), {"wxid_1", "public", "public-two"})
        self.assertEqual(profiles["wxid_1"], {"remark": "备注", "nickname": "同名", "alias": "public"})
        self.assertEqual(profiles["public"]["remark"], "另一个人")
        self.assertEqual(profiles["public-two"], profiles["public"])
        self.assertEqual(len(self.source.calls), 1)
        self.assertEqual(sum("FROM contact WHERE" in query for query in queries), 1)

    def test_legacy_contact_schema_and_empty_request(self):
        self.assertEqual(moment_contacts(self.source, [None, ""]), {})
        self.assertEqual(self.source.calls, [])
        self.source.db.execute("CREATE TABLE contact(username, nick_name)")
        self.source.db.execute("INSERT INTO contact VALUES ('known', '昵称')")
        self.assertEqual(moment_contacts(self.source, ["known", "unknown"]), {
            "known": {"remark": "", "nickname": "昵称", "alias": ""},
        })
        self.assertNotIn("avatar_url", moment_contacts(self.source, ["known"], include_avatars=True)["known"])

    def test_html_avatar_projection_uses_the_existing_contact_batch(self):
        db = self.source.db
        db.execute("CREATE TABLE contact(username, remark, small_head_url, big_head_url)")
        db.executemany("INSERT INTO contact VALUES(?,?,?,?)", [
            ("one", "one", "http://wx.qlogo.cn/a/0", "https://qlogo.cn.evil.test/c"),
            ("two", "", "http://other.qpic.cn/x", "https://wework.qpic.cn/head/0"),
            ("three", "", "https://wx.qlogo.cn@evil.test/x", None),
        ])
        profiles = moment_contacts(self.source, ["one", "two", "three"], include_avatars=True)
        self.assertEqual(len(self.source.calls), 1)
        self.assertEqual(profiles["one"]["avatar_url"], "https://wx.qlogo.cn/a/0")
        self.assertEqual(profiles["two"]["avatar_url"], "https://wework.qpic.cn/head/0")
        self.assertNotIn("avatar_url", profiles["three"])
        self.assertNotIn("avatar_url", moment_contacts(self.source, ["one"])["one"])

    def test_unavailable_contact_store_or_missing_username(self):
        self.source.db.execute("CREATE TABLE contact(alias)")
        self.assertEqual(moment_contacts(self.source, ["known"]), {})

        def unavailable(path):
            raise SourceError("联系人库无法读取")
        self.source.open = unavailable
        self.assertEqual(moment_contacts(self.source, ["known"]), {})
