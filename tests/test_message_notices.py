"""System-notice presentation using synthetic rows only; no database access."""

import unittest
from datetime import datetime
from unittest.mock import Mock
from xml.sax.saxutils import escape

from server.chat_transcript import BEIJING, format_transcript
from server.sqlcipher_reader import SqlCipherReader


STAMP = int(datetime(2026, 12, 1, 10, 34, 2, tzinfo=BEIJING).timestamp())
PAT_TEXT = '"测试成员甲" 拍了拍 "测试成员乙" 实事求是与时俱进'


class MessageNoticeTests(unittest.TestCase):
    def setUp(self):
        # message() only needs the account identity; do not construct/open a reader.
        self.reader = object.__new__(SqlCipherReader)
        self.reader.account = "fixture-self"
        self.source = Mock()
        self.source.conversation_details.return_value = {
            "fixture@chatroom": {"original_name": "测试讨论组"},
        }

    def message(self, content, *, type_code=49, sender=None):
        return self.reader.message({
            "user_name": sender,
            "local_type": type_code,
            "message_content": content,
            "local_id": 1,
            "create_time": STAMP,
            "message_source": None,
        }, "message_0")

    def transcript(self, message):
        return format_transcript(self.source, "fixture@chatroom", [message], "合成测试消息")

    def test_pat_notice_without_sender_keeps_body_and_uses_system_heading(self):
        message = self.message(f"<msg><appmsg><type>62</type><title>{escape(PAT_TEXT)}</title></appmsg></msg>")
        self.assertEqual(message["message_label"], "拍一拍")
        self.assertEqual(message["text"], PAT_TEXT)
        self.assertIsNone(message["sender"]["username"])
        transcript = self.transcript(message)
        self.assertIn("### 系统消息 · 2026-12-01 10:34:02", transcript)
        self.assertIn(f"[拍一拍] {PAT_TEXT}", transcript)
        self.assertNotIn("未知发送者", transcript)
        self.assertIsNone(message["sender"]["username"])

    def test_packed_app_type_is_also_a_pat_notice(self):
        packed = (62 << 32) | 49
        message = self.message(f"<appmsg><type>62</type><title>{escape(PAT_TEXT)}</title></appmsg>",
                               type_code=packed)
        self.assertEqual(message["type_code"], packed)
        self.assertEqual(message["message_label"], "拍一拍")
        self.assertIn("### 系统消息 · ", self.transcript(message))

    def test_pat_with_a_known_sender_still_displays_as_a_notice_without_changing_identity(self):
        for sender in ("fixture-actor", "fixture-self"):
            with self.subTest(sender=sender):
                message = self.message(f"<appmsg><type>62</type><title>{escape(PAT_TEXT)}</title></appmsg>",
                                       sender=sender)
                message["sender"]["display_name"] = "已知测试成员"
                transcript = self.transcript(message)
                self.assertIn("### 系统消息 · ", transcript)
                self.assertNotIn("### 已知测试成员", transcript)
                self.assertEqual(message["sender"]["username"], sender)
                self.assertEqual(message["sender"]["display_name"], "已知测试成员")

    def test_native_system_message_types_have_an_explicit_system_heading(self):
        for type_code in (10000, 10002):
            with self.subTest(type_code=type_code):
                message = self.message("测试成员撤回了一条消息", type_code=type_code, sender="fixture-actor")
                message["sender"]["display_name"] = "测试成员"
                self.assertEqual(message["message_label"], "系统消息")
                transcript = self.transcript(message)
                self.assertIn("### 系统消息 · 2026-12-01 10:34:02", transcript)
                self.assertIn("[系统消息] 测试成员撤回了一条消息", transcript)

    def test_plain_text_mentioning_pat_is_not_a_system_notice(self):
        message = self.message("[拍一拍] 这是我输入的普通文本", type_code=1, sender="fixture-actor")
        message["sender"]["display_name"] = "测试成员"
        self.assertIsNone(message["message_label"])
        transcript = self.transcript(message)
        self.assertIn("### 测试成员 · ", transcript)
        self.assertNotIn("### 系统消息 · ", transcript)

    def test_emoji_caption_cannot_turn_a_member_message_into_a_system_notice(self):
        for caption in ("拍一拍", "系统消息"):
            with self.subTest(caption=caption):
                message = self.message("ordinary", type_code=1, sender="fixture-member")
                message.update(kind="emoji", type_code=47, message_label=caption, is_system_notice=False)
                message["sender"]["display_name"] = "测试成员"
                transcript = self.transcript(message)
                self.assertIn("### 测试成员 · ", transcript)
                self.assertNotIn("### 系统消息 · ", transcript)

    def test_other_messages_with_missing_senders_keep_the_unknown_fallback(self):
        for content, type_code in (
            ("普通消息", 1),
            ("<appmsg><type>53</type><title>拍一拍演示视频</title></appmsg>", 49),
            ("<malformed>拍一拍", 49),
        ):
            with self.subTest(content=content):
                message = self.message(content, type_code=type_code)
                transcript = self.transcript(message)
                self.assertIn("### 未知发送者 · ", transcript)
                self.assertNotIn("### 系统消息 · ", transcript)


if __name__ == "__main__":
    unittest.main()
