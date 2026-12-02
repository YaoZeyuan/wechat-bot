import base64
import json
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

from sqlcipher3 import dbapi2

from server.account_profile import MAX_AVATAR_BYTES, _owner_contact, read_contact_profile
from server.sqlcipher_reader import SqlCipherReader


class AccountProfileTests(unittest.TestCase):
    owner = "wxid_example"
    png = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8"
                           "/x8AAwMCAO+nmf8AAAAASUVORK5CYII=")

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.storage = Path(directory.name) / "db_storage"
        self.manifest = Path(directory.name) / "database-keys.json"
        self.keys = {}

    def database(self, name, schema, rows):
        path = self.storage / name / f"{name}.db"
        path.parent.mkdir(parents=True)
        index = len(self.keys) + 1
        key, salt = bytes([index] * 32), bytes([index + 9] * 16)
        with closing(dbapi2.connect(path)) as db:
            db.execute(f"""PRAGMA key = "x'{(key + salt).hex()}'" """)
            db.execute(f"CREATE TABLE {name} ({schema})")
            if rows:
                db.executemany(f"INSERT INTO {name} VALUES ({','.join('?' for _ in rows[0])})", rows)
            db.commit()
        relative = path.relative_to(self.storage).as_posix()
        self.keys[relative] = {"enc_key": key.hex(), "salt": salt.hex()}
        return relative

    def reader(self, account=None):
        self.manifest.write_text(json.dumps(self.keys), encoding="utf-8")
        return SqlCipherReader.from_key_manifest(self.storage, account or self.owner, self.manifest)

    def profile(self, account=None):
        return read_contact_profile(self.reader(account))

    def direction(self, reader, sender):
        row = {"local_id": 1, "create_time": 1, "local_type": 1, "message_content": "",
               "message_source": None, "user_name": sender}
        return reader.message(row, "message_0")["direction"]

    def use_custom_account_folder(self):
        self.owner = "Happy_Alice_a0F8"
        self.storage = self.storage.parent / self.owner / "db_storage"

    def test_reads_exact_owner_and_prefers_local_avatar(self):
        self.database("contact", "username TEXT COLLATE NOCASE, alias TEXT, nick_name TEXT, small_head_url TEXT", [
            (self.owner.upper(), "similar-account", "同名账号", ""),
            (self.owner, " example-owner ", " 我自己 ", "http://wx.qlogo.cn/owner"),
        ])
        self.database("head_image", "username TEXT COLLATE NOCASE, image_buffer BLOB", [
            (self.owner.upper(), b"not my avatar"), (self.owner, self.png),
        ])
        expected = "data:image/png;base64," + base64.b64encode(self.png).decode("ascii")
        self.assertEqual(self.profile(), {"wechat_id": "example-owner", "nickname": "我自己", "avatar_url": expected})

    def test_rejects_untrusted_url_and_oversize_cache_then_uses_big_avatar(self):
        self.database("contact", "username TEXT, small_head_url TEXT, big_head_url TEXT", [
            (self.owner, "https://evil.invalid\\@wx.qlogo.cn/p", "http://thirdwx.qlogo.cn/a/132"),
        ])
        self.database("head_image", "username TEXT, image_buffer BLOB", [
            (self.owner, b"x" * (MAX_AVATAR_BYTES + 1)),
        ])
        self.assertEqual(self.profile(), {"avatar_url": "https://thirdwx.qlogo.cn/a/132"})

    def test_other_contacts_and_remarks_are_never_used_as_owner_fallback(self):
        self.database("contact", "username TEXT, remark TEXT, big_head_url TEXT", [
            (self.owner, "私人备注", "https://qlogo.cn.evil.invalid/p"),
            ("wxid_other", "另一个人", "https://wx.qlogo.cn/other"),
        ])
        self.database("head_image", "username TEXT, image_buffer BLOB", [
            (self.owner, b"<svg/>"), ("wxid_other", self.png),
        ])
        self.assertEqual(self.profile(), {})

    def test_partial_manifest_allows_either_database_to_supply_owner_details(self):
        contact = self.database("contact", "username TEXT, nick_name TEXT", [(self.owner, "我自己")])
        avatar = self.database("head_image", "username TEXT, image_buffer BLOB", [(self.owner, self.png)])
        avatar_key = self.keys.pop(avatar)
        self.assertEqual(self.profile(), {"nickname": "我自己"})
        del self.keys[contact]
        self.keys[avatar] = avatar_key
        self.assertEqual(self.profile(), {"avatar_url": "data:image/png;base64," + base64.b64encode(self.png).decode("ascii")})

    def test_custom_folder_matches_unique_alias_and_resolves_cached_avatar_by_username(self):
        self.use_custom_account_folder()
        self.database("contact", "username TEXT COLLATE NOCASE, alias TEXT COLLATE NOCASE, nick_name TEXT", [
            ("wxid_other", "happy_alice", "其他人"), ("wxid_self", "Happy_Alice", "本人"),
        ])
        self.database("head_image", "username TEXT, image_buffer BLOB", [("wxid_self", self.png)])
        self.assertEqual(self.profile(), {"wechat_id": "Happy_Alice", "nickname": "本人", "avatar_url": "data:image/png;base64," +
                                          base64.b64encode(self.png).decode("ascii")})
        self.assertEqual(self.profile("Happy_Alice_bfff"), {})
        reader = self.reader()
        self.assertEqual(self.direction(reader, "wxid_self"), "out")
        self.assertEqual(self.direction(reader, "wxid_other"), "in")

    def test_custom_folder_prefers_exact_full_username(self):
        self.use_custom_account_folder()
        self.database("contact", "username TEXT, alias TEXT, nick_name TEXT", [
            ("wxid_other", "Happy_Alice", "其他人"), (self.owner, "", "本人"),
        ])
        self.assertEqual(self.profile(), {"nickname": "本人"})

    def test_custom_folder_matches_username_when_alias_column_missing(self):
        self.use_custom_account_folder()
        self.database("contact", "username TEXT, nick_name TEXT", [("Happy_Alice", "本人")])
        self.assertEqual(self.profile(), {"nickname": "本人"})

    def test_custom_folder_must_resolve_unambiguously_across_username_and_alias(self):
        self.use_custom_account_folder()
        self.database("contact", "username TEXT, alias TEXT, nick_name TEXT", [
            ("Happy_Alice", "", "一"), ("wxid_two", "Happy_Alice", "二"),
        ])
        self.database("head_image", "username TEXT, image_buffer BLOB", [("Happy_Alice", self.png)])
        self.assertEqual(self.profile(), {})
        reader = self.reader()
        self.assertEqual(self.direction(reader, "Happy_Alice"), "in")
        self.assertEqual(self.direction(reader, "wxid_two"), "in")

    def test_message_direction_uses_resolved_username_and_caches_the_lookup_per_reader(self):
        self.use_custom_account_folder()
        self.database("contact", "username TEXT, alias TEXT, nick_name TEXT", [
            ("account-without-wxid-prefix", "Happy_Alice", "同名"),
            ("wxid_friend", "another-alias", "同名"),
        ])
        reader = self.reader()
        with patch("server.account_profile._owner_contact", wraps=_owner_contact) as lookup:
            self.assertEqual(self.direction(reader, "account-without-wxid-prefix"), "out")
            self.assertEqual(self.direction(reader, "wxid_friend"), "in")
            self.assertEqual(self.direction(reader, "Happy_Alice"), "in")
            self.assertEqual(self.direction(reader, None), "in")
            lookup.assert_called_once_with(reader)

    def test_wxid_directory_does_not_need_an_additional_contact_lookup_for_direction(self):
        reader = SqlCipherReader(self.storage, "0" * 64, self.owner)
        with patch("server.account_profile._owner_contact", side_effect=AssertionError("unexpected contact query")):
            self.assertEqual(self.direction(reader, self.owner), "out")
            self.assertEqual(self.direction(reader, "wxid_other"), "in")
