import sqlite3
import tempfile
import unittest
from contextlib import closing, contextmanager
from pathlib import Path

from server.ciphertalk import SourceError
from server.sqlcipher_reader import SqlCipherReader


ADDED_MARCH_7_BEIJING = b"\xc8\x02\x88\xb6\xf1\xb6\x05"  # Field 41, 2016-03-06T16:30:00Z.


class ContactExportReader(SqlCipherReader):
    @contextmanager
    def open(self, path):
        with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as db:
            db.row_factory = sqlite3.Row
            yield db


def short_string_field(field, value):
    return bytes((field << 3 | 2, len(value))) + value


class ContactExportProfilesTests(unittest.TestCase):
    def setUp(self):
        workspace = tempfile.TemporaryDirectory()
        self.addCleanup(workspace.cleanup)
        self.source = ContactExportReader(Path(workspace.name), "a" * 64, "fixture_self")
        self.database = self.source.root / "contact" / "contact.db"
        self.database.parent.mkdir()

    def test_real_people_only_and_original_label_names(self):
        with closing(sqlite3.connect(self.database)) as db, db:
            db.execute("CREATE TABLE contact (username, local_type, verify_flag, delete_flag, remark, nick_name, alias, extra_buffer)")
            db.executemany("INSERT INTO contact VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [
                ("wxid_friend", 1, 0, 0, "公司同事", "真实昵称", "personal_alias", b"\xf2\x01\x0912,7,12,0"),
                ("wxid_old", 1, 0, 0, "", "没有标签", "", b"\x2a\x0212"),
                ("wxid_broken", 1, None, None, "", "损坏标签", "", b"\xf2\x01\x10"),
                ("gh_official", 1, 0, 0, "", "公众号", "", None),
                ("test@chatroom", 1, 0, 0, "", "群聊", "", None),
                ("corp@openim", 6, 0, 0, "", "企业", "", None),
                ("corp@qywx", 1, 0, 0, "", "其他企业", "", None),
                ("wechat_service", 1, 8, 0, "", "认证服务", "", None),
                ("known_brand", 1, 0, 0, "", "品牌", "", None),
                ("wxid_removed", 1, 0, 1, "", "已删除", "", None),
                ("wxid_stranger", 3, 0, 0, "", "陌生人", "", None),
                ("filehelper", 1, 0, 0, "", "文件传输助手", "", None),
                ("fixture_self", 1, 0, 0, "", "本机账号", "", None),
            ])
            db.execute("CREATE TABLE biz_info (username)")
            db.execute("INSERT INTO biz_info VALUES ('known_brand')")
            db.execute("CREATE TABLE contact_label (label_id_ INTEGER, label_name_ TEXT, sort_order_ INTEGER)")
            db.executemany("INSERT INTO contact_label VALUES (?, ?, ?)", [(12, "同事", 1), (7, "关注事项", 0)])

        people = {profile["id"]: profile for profile in self.source.export_contact_profiles()}
        self.assertEqual(set(people), {"wxid_friend", "wxid_old", "wxid_broken"})
        friend = people["wxid_friend"]
        self.assertEqual((friend["name"], friend["remark"], friend["original_name"], friend["wechat_id"]),
                         ("公司同事", "公司同事", "真实昵称", "personal_alias"))
        self.assertEqual(friend["labels"], ["同事", "关注事项"])
        self.assertEqual(people["wxid_old"]["labels"], [])
        self.assertEqual(people["wxid_broken"]["labels"], [])
        self.assertEqual([profile["id"] for profile in self.source.contact_profiles(["gh_official", "wxid_stranger"])],
                         ["gh_official", "wxid_stranger"])

    def test_friend_details_and_local_shared_groups(self):
        phone_entries = b"".join(
            short_string_field(2, short_string_field(1, phone))
            for phone in (b"+1 202-555-0100", b"+1 202-555-0101", b"+1 202-555-0100")
        )
        details = b"\x10\x02" + b"".join(short_string_field(field, value) for field, value in (
            (4, "测试签名".encode()), (5, b"CN"), (6, b"Beijing"), (7, b"Beijing"), (14, phone_entries),
        )) + ADDED_MARCH_7_BEIJING
        with closing(sqlite3.connect(self.database)) as db, db:
            db.execute("""CREATE TABLE contact (
                id INTEGER PRIMARY KEY, username TEXT, local_type INTEGER, flag INTEGER,
                description TEXT, extra_buffer BLOB
            )""")
            db.executemany("INSERT INTO contact VALUES (?, ?, ?, ?, ?, ?)", [
                (1, "fixture_self", 1, 3, None, None),
                (2, "wxid_friend", 1, 67, "  测试描述\n第二行  ", details),
                (3, "wxid_only_other_groups", 1, 3, None, b"\xc8\x02\x01"),
            ])
            db.execute("CREATE TABLE chat_room (id INTEGER PRIMARY KEY)")
            db.executemany("INSERT INTO chat_room VALUES (?)", [(10,), (20,), (30,)])
            db.execute("CREATE TABLE chatroom_member (room_id INTEGER, member_id INTEGER)")
            db.executemany("INSERT INTO chatroom_member VALUES (?, ?)", [
                (10, 1), (10, 2), (10, 2), (20, 1), (20, 2), (30, 2), (30, 3), (40, 1), (40, 3),
            ])

        people = {profile["id"]: profile for profile in self.source.export_contact_profiles()}
        friend = people["wxid_friend"]
        self.assertEqual(friend["phone"], "+1 202-555-0100、+1 202-555-0101")
        self.assertEqual(friend["gender"], "女")
        self.assertEqual(friend["region"], "CN Beijing")
        self.assertEqual(friend["signature"], "测试签名")
        self.assertEqual(friend["description"], "测试描述\n第二行")
        self.assertEqual(friend["added_at"], "2016-03-07")
        self.assertEqual(friend["common_group_count"], 2)
        self.assertTrue(friend["favorite"])
        self.assertEqual(people["wxid_only_other_groups"]["common_group_count"], 0)
        self.assertEqual(people["wxid_only_other_groups"]["added_at"], "")
        self.assertFalse(people["wxid_only_other_groups"]["favorite"])

    def test_named_source_and_added_at_and_missing_local_memberships(self):
        with closing(sqlite3.connect(self.database)) as db, db:
            db.execute("""CREATE TABLE contact (
                id INTEGER PRIMARY KEY, username TEXT, local_type INTEGER,
                mobile TEXT, friend_source TEXT, add_time TEXT, extra_buffer BLOB
            )""")
            db.execute("INSERT INTO contact VALUES (1, 'wxid_friend', 1, '+1 202-555-0100', '扫描二维码', '2025-04-05', ?)",
                       (ADDED_MARCH_7_BEIJING,))
        [friend] = self.source.export_contact_profiles()
        self.assertEqual(friend["phone"], "+1 202-555-0100")
        self.assertEqual(friend["source"], "扫描二维码")
        self.assertEqual(friend["added_at"], "2025-04-05")
        self.assertIsNone(friend["common_group_count"])
        self.assertIsNone(friend["favorite"])

    def test_legacy_schema_with_friend_flag_and_no_label_lookup(self):
        with closing(sqlite3.connect(self.database)) as db, db:
            db.execute("CREATE TABLE contact (username, nick_name, flag)")
            db.executemany("INSERT INTO contact VALUES (?, ?, ?)", [
                ("wxid_known", "无标签", 3), ("wxid_other", "非好友", 2), ("gh_feed", "公众号", 3),
            ])
        profiles = list(self.source.export_contact_profiles())
        self.assertEqual([(item["id"], item["labels"]) for item in profiles], [("wxid_known", [])])
        self.assertEqual(profiles[0]["source"], "")
        self.assertEqual(profiles[0]["added_at"], "")

    def test_no_type_evidence_does_not_guess(self):
        with closing(sqlite3.connect(self.database)) as db, db:
            db.execute("CREATE TABLE contact (username, nick_name)")
        with self.assertRaisesRegex(SourceError, "缺少个人联系人类型标志"):
            list(self.source.export_contact_profiles())
