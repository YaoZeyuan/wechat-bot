import hashlib
import json
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

from sqlcipher3 import dbapi2
import zstandard

from server import business_logs
from server.ciphertalk import SourceError
from server.recent_reader import recent_messages
from server.sqlcipher_reader import SqlCipherReader


class RecentReaderTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.keys = {}
        self.manifest = self.root / "database-keys.json"

    def database(self, relative):
        path = self.root / relative
        path.parent.mkdir(exist_ok=True)
        key = bytes([len(self.keys) + 1] * 32).hex()
        self.keys[relative] = {"enc_key": key}
        db = dbapi2.connect(path)
        db.execute(f"""PRAGMA key = "x'{key}'" """)
        return closing(db)

    def shard(self, number, session, rows, *, resolve_name=True):
        relative = f"message/message_{number}.db"
        table = "Msg_" + hashlib.md5(session.encode(), usedforsecurity=False).hexdigest()
        with self.database(relative) as db:
            db.execute("CREATE TABLE Name2Id(user_name TEXT)")
            db.execute("INSERT INTO Name2Id VALUES ('member')")
            if resolve_name:
                db.execute("INSERT INTO Name2Id VALUES (?)", (session,))
            db.execute(f"""CREATE TABLE {table}(
                create_time INTEGER, sort_seq INTEGER, local_id INTEGER, local_type INTEGER,
                message_content TEXT, real_sender_id INTEGER DEFAULT 1
            )""")
            db.executemany(f"""INSERT INTO {table}
                (create_time,sort_seq,local_id,local_type,message_content) VALUES (?,?,?,?,?)""", rows)
            db.commit()
        return relative

    def read(self, limit):
        self.manifest.write_text(json.dumps(self.keys), encoding="utf-8")
        reader = SqlCipherReader.from_key_manifest(self.root, "account", self.manifest)
        return recent_messages(reader, limit)

    def test_merges_sessions_and_shards_by_timestamp_and_sequence(self):
        self.shard(0, "fixture@chatroom", [
            (10, 12, 2, 1, "member:\nfirst"), (11, 15, 3, 3, ""),
        ])
        self.shard(1, "second", [(11, 14, 1, 1, "member:\nlater")], resolve_name=False)
        with self.database("session/session.db") as db:
            db.execute("CREATE TABLE SessionTable(username TEXT)")
            db.execute("INSERT INTO SessionTable VALUES ('second')")
            db.commit()
        rows, warnings = self.read(2)
        self.assertEqual(warnings, [])
        self.assertEqual([r["source_message_id"] for r in rows], ["message_0:3", "message_1:1"])
        self.assertEqual([r["session_id"] for r in rows], ["fixture@chatroom", "second"])
        self.assertEqual([r["timestamp_ms"] for r in rows], [11000, 11000])
        self.assertEqual(rows[0]["kind"], "image")
        self.assertEqual((rows[1]["text"], rows[1]["sender"]), ("later", "member"))

    def test_recent_preview_preserves_notice_labels_without_replacing_sender_identity(self):
        pat = '<msg><appmsg><type>62</type><title>"测试甲" 拍了拍 "测试乙"</title></appmsg></msg>'
        self.shard(0, "fixture@chatroom", [
            (1, 1, 1, (62 << 32) | 49, pat),
            (2, 2, 2, 10000, "测试成员加入了群聊"),
            (3, 3, 3, 1, "member:\n普通文本提到拍一拍"),
        ])
        rows, warnings = self.read(3)
        self.assertEqual(warnings, [])
        self.assertEqual([row["message_label"] for row in rows], [None, "系统消息", "拍一拍"])
        self.assertEqual([row["sender"] for row in rows], ["member", "member", "member"])
        self.assertEqual(rows[0]["text"], "普通文本提到拍一拍")
        self.assertEqual(rows[2]["text"], '"测试甲" 拍了拍 "测试乙"')

    def test_recent_business_log_records_display_values_and_sql_rows_without_resource_credentials(self):
        self.shard(0, "fixture@chatroom", [
            (1, 1, 1, 1, "member:\n收到"),
            (2, 2, 2, 47, '<msg><emoji aeskey="fixture-resource-secret" md5="sample"/></msg>'),
        ])
        logs = business_logs.BusinessLog(self.root / "business")
        with patch.object(business_logs, "_store", logs):
            rows, warnings = self.read(3)
        self.assertEqual(warnings, [])
        self.assertEqual(rows[1]["text"], "收到")
        events, _ = logs.events()
        self.assertTrue(any(item["operation"] == "sql.query" and item["phase"] == "rows" for item in events))
        self.assertEqual(len({item["run_id"] for item in events}), 1)
        raw = [logs.payload(item["id"], 0, 8192)["text"] for item in events]
        self.assertIn("收到", "".join(raw))
        self.assertNotIn("fixture-resource-secret", "".join(raw))

    def test_partial_results_empty_database_and_missing_keys(self):
        absent = self.shard(0, "first", [(1, 1, 1, 1, "a")])
        empty = self.shard(1, "later", [])
        del self.keys[absent]
        items, warnings = self.read(5)
        self.assertEqual(items, [])
        self.assertEqual(len(warnings), 1)
        self.assertIn("message_0.db", warnings[0])
        del self.keys[empty]
        self.keys["session/session.db"] = {"enc_key": "11" * 32}
        with self.assertRaisesRegex(SourceError, "没有可读的消息分库"):
            self.read(5)

    def test_recent_emoji_caption_and_notice_flag_do_not_expose_resource_metadata(self):
        xml = '<msg><emoji productid="pack" desc="拍一拍" md5="0123456789abcdef0123456789abcdef" aeskey="private-key" cdnurl="https://example.test/private-token"/></msg>'
        self.shard(0, "fixture@chatroom", [(1, 1, 1, 47, xml)])
        rows, warnings = self.read(1)
        self.assertEqual(warnings, [])
        self.assertEqual((rows[0]["kind"], rows[0]["message_label"], rows[0]["text"]), ("emoji", "拍一拍", ""))
        self.assertFalse(rows[0]["is_system_notice"])
        self.assertNotIn("private-key", json.dumps(rows))
        self.assertNotIn("private-token", json.dumps(rows))

    def test_mini_program_history_and_preview_preserve_display_fields(self):
        session = "fixture@chatroom"
        xml = """<msg><appmsg><type>33</type><title><![CDATA[课程作业 & 资料]]></title>
            <sourcedisplayname>腾讯文档</sourcedisplayname><url>https://example.test/private-token</url>
            <weappinfo><pagepath>pages/sheet?key=private-token</pagepath>
            <username>private-mini-user</username></weappinfo></appmsg></msg>"""
        compressed = zstandard.ZstdCompressor().compress(("member:\n" + xml).encode())
        self.shard(0, session, [(1, 1, 1, (33 << 32) | 49, compressed)])
        preview, warnings = self.read(1)
        source = SqlCipherReader.from_key_manifest(self.root, "account", self.manifest)
        history = source.messages(session)["items"]
        self.assertEqual(warnings, [])
        for row in (history[0], preview[0]):
            self.assertEqual((row["kind"], row["message_label"], row["text"]), ("mini_program", "小程序", "课程作业 & 资料"))
            self.assertEqual(row["mini_program"], {"name": "腾讯文档", "title": "课程作业 & 资料"})
            self.assertNotIn("private-", json.dumps(row))
        self.assertIsNone(history[0]["link"])
        self.assertIsNone(history[0]["file_name"])
        partial = SqlCipherReader.app_card("<appmsg><type>36</type><title>练习</title></appmsg>")
        self.assertEqual(partial["mini_program"], {"name": "", "title": "练习"})
        link = SqlCipherReader.app_card("<appmsg><type>5</type><title>文章</title><url>https://example.test/read</url></appmsg>")
        self.assertNotIn("mini_program", link)

    def test_history_and_preview_share_card_projection(self):
        session = "fixture@chatroom"
        finder = """<appmsg><type>51</type><finderFeed><desc>测试短片</desc><nickname>测试作者</nickname>
            <mediaList><media><coverUrl>https://finder.video.qq.com/sample-cover</coverUrl>
            <url>https://finder.video.qq.com/private-playback</url></media></mediaList></finderFeed></appmsg>"""
        contact = '<msg nickname="测试联系人" smallheadimgurl="https://wx.qlogo.cn/sample-avatar"/>'
        app_video = ('<appmsg><type>53</type><title>片段</title>'
                     '<thumburl>https://mmbiz.qpic.cn/sample-cover</thumburl></appmsg>')
        self.shard(0, session, [(1, 1, 1, 49, finder), (2, 2, 2, 66, contact),
                                 (3, 3, 3, 49, app_video), (4, 4, 4, 43, '<videomsg playlength="3661"/>')])
        recent, warnings = self.read(4)
        history = SqlCipherReader.from_key_manifest(self.root, "account", self.manifest).messages(session, limit=4)["items"]
        self.assertEqual(warnings, [])
        for projected, shown, key in zip(history, recent, ("video_card", "video_card", "profile_card", "channel_post"), strict=True):
            self.assertEqual(shown[key], projected[key])
            self.assertEqual(shown["kind"], projected["kind"])
            self.assertEqual(shown["text"], projected["text"])
        self.assertEqual(recent[0]["video_card"], {"duration": "61:01"})
        self.assertEqual(recent[1]["video_card"], {"cover_url": "https://mmbiz.qpic.cn/sample-cover"})
        self.assertNotIn("private-playback", json.dumps(recent))

    def test_preview_preserves_original_type_id_for_unknown_messages(self):
        session = "fixture@chatroom"
        self.shard(0, session, [(1, 1, 1, -9999, ""), (2, 2, 2, (9877 << 32) | 49, ""),
                                 (3, 3, 3, 49, "<appmsg><type>9876</type></appmsg>")])
        recent, warnings = self.read(3)
        self.assertEqual(warnings, [])
        self.assertEqual([(row["type_code"], row["message_label"]) for row in recent], [
            (49, "其他消息 · 类型 ID 49 / 9876"),
            ((9877 << 32) | 49, "其他消息 · 类型 ID 49 / 9877"),
            (-9999, "其他消息 · 类型 ID -9999"),
        ])

    def test_history_and_preview_share_activity_card_projection(self):
        session = "fixture@chatroom"
        cards = (
            (48, '<location poiname="公园" label="公园北门"/>', "location_card"),
            (49, '<appmsg><type>2000</type><wcpayinfo><feedesc>¥18.00</feedesc></wcpayinfo></appmsg>', "transfer_card"),
            (49, '<appmsg><type>115</type><skutitle>礼物</skutitle></appmsg>', "gift_card"),
            (49, '<appmsg><type>3</type><title>歌曲</title></appmsg>', "music_card"),
            (-1879048186, '我发起了位置共享', None),
        )
        self.shard(0, session, [(index, index, index, code, xml)
                               for index, (code, xml, _) in enumerate(cards, start=1)])
        recent, warnings = self.read(len(cards))
        history = SqlCipherReader.from_key_manifest(self.root, "account", self.manifest).messages(
            session, limit=len(cards))["items"]
        self.assertEqual(warnings, [])
        for projected, shown, (_, _, key) in zip(history, recent, reversed(cards), strict=True):
            if key:
                self.assertEqual(shown[key], projected[key])
            self.assertEqual(shown["kind"], projected["kind"])
            self.assertEqual(shown["text"], projected["text"])
            self.assertEqual(shown["direction"], projected["direction"])

    def test_red_packet_history_and_preview_keep_greeting_without_payment_metadata(self):
        session = "fixture@chatroom"
        packet = """<msg><appmsg><type>2001</type><title>收到红包，请在手机上查看</title>
            <url>https://example.test/private-token</url><wcpayinfo>
            <receivertitle><![CDATA[ 春节平安 & 如意 ]]></receivertitle><sendertitle>发送方标题</sendertitle>
            <nativeurl>wxpay://fixture/private-token</nativeurl></wcpayinfo></appmsg></msg>"""
        compressed = zstandard.ZstdCompressor().compress(("member:\n" + packet).encode())
        self.shard(0, session, [(1, 1, 1, (2001 << 32) | 49, compressed)])
        preview, warnings = self.read(1)
        source = SqlCipherReader.from_key_manifest(self.root, "account", self.manifest)
        history = source.messages(session)["items"]
        self.assertEqual(warnings, [])
        for row in (history[0], preview[0]):
            self.assertEqual((row["kind"], row["message_label"], row["text"]), ("red_packet", "微信红包", "春节平安 & 如意"))
            self.assertFalse(row["is_system_notice"])
            self.assertNotIn("private-token", json.dumps(row))
        self.assertIsNone(history[0]["link"])
        self.assertIsNone(history[0]["file_name"])
        self.assertEqual(history[0]["sender"]["username"], "member")
        self.assertEqual(preview[0]["sender"], "member")

    def test_red_packet_greeting_fallback_is_limited_to_red_packet_messages(self):
        xml = """<appmsg><type>2001</type><title>点击查看红包</title><wcpayinfo>
            <receivertitle> </receivertitle><sendertitle>万事如意</sendertitle>
            <sendid>private-id</sendid></wcpayinfo></appmsg>"""
        self.assertEqual(SqlCipherReader.app_card(xml)["title"], "万事如意")
        self.assertEqual(SqlCipherReader.app_card(xml.replace("万事如意", ""))["title"], "")
        transfer = SqlCipherReader.app_card(xml.replace("<type>2001", "<type>2000"))
        self.assertEqual(transfer, {"kind": "transfer", "label": "转账", "title": "",
                                    "transfer_card": {"amount": "", "note": ""}})
        quote = f"<appmsg><type>57</type><refermsg><type>49</type><content>{xml}</content></refermsg></appmsg>"
        self.assertEqual(SqlCipherReader.app_card(quote)["quotes"][0]["text"], "[红包] 万事如意")

    def test_unresolved_conversation_keeps_message_without_attributing_an_account(self):
        self.shard(2, "no-session-id", [(1, 5, 9, 1, "text")], resolve_name=False)
        rows, warnings = self.read(1)
        self.assertEqual(rows[0]["session_id"], "")
        self.assertEqual(rows[0]["source_message_id"], "message_2:9")
        self.assertTrue(warnings)
