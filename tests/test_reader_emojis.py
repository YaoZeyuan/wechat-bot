import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from fastapi import HTTPException

from server import reader
from server.history_images import MessageImage
from server.local_accounts import ReaderProfile


class ReaderEmojiTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        self.account = ReaderProfile(account="fixture", database_path=str(self.root / "db_storage"))
        self.source = SimpleNamespace(account=self.account.account, root=Path(self.account.database_path))
        self.reference = reader.local_account_id(self.source)
        for replacement in (
            patch.object(reader, "profile_path", self.root / "local-data" / "reader-profile.json"),
            patch.object(reader, "local_account_choices", return_value=([self.account], self.account)),
            patch.object(reader, "open_local_account", return_value=self.source),
        ):
            replacement.start()
            self.addCleanup(replacement.stop)

    def read(self, reference=None):
        return reader.preview_recent_emoji(reference or self.reference, "fixture@chatroom", "message_0:47")

    def test_history_and_recent_metadata_do_not_read_or_download_emoji(self):
        for row in (
            {"kind": "emoji", "type_code": 47, "messageId": "message_0:47", "message_label": "自定义表情"},
            {"kind": "emoji", "source_message_id": "message_0:47", "session_id": "fixture@chatroom", "message_label": "摊手"},
        ):
            with self.subTest(row=row), patch.object(reader, "read_message_emoji") as media, \
                    patch.object(reader, "image_options") as image_keys:
                warnings = reader.attach_message_images(self.source, [row], session_id="fixture@chatroom")
                self.assertEqual(warnings, [])
                self.assertEqual(row["emoji"]["label"], row["message_label"])
                self.assertIn("/api/reader/recent/emoji?", row["emoji"]["url"])
                self.assertIn("account_ref=" + self.reference, row["emoji"]["url"])
                media.assert_not_called()
                image_keys.assert_not_called()

    def test_missing_session_keeps_caption_without_an_invalid_resource_url(self):
        row = {"kind": "emoji", "source_message_id": "message_0:47", "message_label": "摊手"}
        reader.attach_message_images(self.source, [row])
        self.assertEqual(row["emoji"]["url"], "")
        self.assertEqual(row["emoji"]["detail"], "无法确定表情所在会话")

    def test_resource_endpoint_preserves_media_bytes_and_checks_account(self):
        data = b"GIF89a\x00synthetic-animated-payload;"
        with patch.object(reader, "read_message_emoji", return_value=MessageImage("original", "image/gif", data)) as media:
            response = self.read()
        self.assertEqual(response.body, data)
        self.assertEqual(response.media_type, "image/gif")
        self.assertEqual(response.headers["cache-control"], "no-store")
        media.assert_called_once_with(self.source, "fixture@chatroom", "message_0:47",
                                      local_data=self.root / "local-data", allow_download=True)

    def test_stale_account_is_rejected_before_loading_a_resource(self):
        with patch.object(reader, "read_message_emoji") as media, self.assertRaises(HTTPException) as failure:
            self.read("0" * 24)
        self.assertEqual(failure.exception.status_code, 409)
        media.assert_not_called()

    def test_account_switch_during_download_does_not_return_old_account_bytes(self):
        other = ReaderProfile(account="other", database_path=str(self.root / "other"))
        with patch.object(reader, "local_account_choices", side_effect=[([self.account], self.account), ([other], other)]), \
                patch.object(reader, "read_message_emoji", return_value=MessageImage("original", "image/gif", b"private")), \
                self.assertRaises(HTTPException) as failure:
            self.read()
        self.assertEqual(failure.exception.status_code, 409)

    def test_missing_resource_has_a_clear_fallback(self):
        with patch.object(reader, "read_message_emoji", return_value=MessageImage("missing")), \
                self.assertRaises(HTTPException) as failure:
            self.read()
        self.assertEqual(failure.exception.status_code, 404)
        self.assertIn("本地尚未缓存", failure.exception.detail)


if __name__ == "__main__":
    unittest.main()
