import io
import unittest
from html.parser import HTMLParser
from unittest.mock import patch

from server.workspace_export_activity import render_activity_card


class Elements(HTMLParser):
    def __init__(self, html):
        super().__init__()
        self.elements = []
        self.feed(html)

    def handle_starttag(self, tag, attrs):
        self.elements.append((tag, dict(attrs)))


class ExportActivityTests(unittest.TestCase):
    def render(self, row, cover=None):
        stream = io.StringIO()
        self.assertTrue(render_activity_card(stream, row, cover))
        return stream.getvalue()

    def test_location_uses_only_packaged_map_and_escapes_structured_fields(self):
        row = {"kind": "location", "text": "旧内容", "location_card": {
            "name": '<img src=x onerror="bad">', "address": '路口 & "街道"',
            "map_url": "https://example.invalid/remote-map.png",
        }}
        html = self.render(row, "resource/img/map.png")
        tags = Elements(html).elements
        self.assertEqual([attrs["src"] for tag, attrs in tags if tag == "img"], ["resource/img/map.png"])
        self.assertIn("&lt;img src=x onerror=&quot;bad&quot;&gt;", html)
        self.assertNotIn("remote-map", html)
        self.assertNotIn("旧内容", html)
        for bad in (None, "https://example.invalid/map.png", "resource/../secret.png", "resource\\map.png"):
            with self.subTest(cover=bad):
                fallback = self.render(row, bad)
                self.assertIn("暂无地图预览", fallback)
                self.assertFalse(any(tag == "img" for tag, _ in Elements(fallback).elements))

    def test_transfer_and_gift_keep_structured_labels_without_html_injection(self):
        transfer = self.render({"kind": "transfer", "transfer_card": {
            "title": "已收款", "amount": "￥123.45", "note": "谢谢\n<script>bad</script>",
        }})
        self.assertIn("activity-transfer", transfer)
        self.assertIn("￥123.45", transfer)
        self.assertIn("已收款", transfer)
        self.assertIn("谢谢\n&lt;script&gt;bad&lt;/script&gt;", transfer)
        gift = self.render({"gift_card": {"title": "周末礼物", "description": "愿你 & 快乐"}})
        self.assertIn("activity-gift", gift)
        self.assertIn("周末礼物", gift)
        self.assertIn("愿你 &amp; 快乐", gift)
        self.assertFalse(any(tag == "script" for tag, _ in Elements(transfer + gift).elements))

    def test_music_keeps_safe_share_link_and_local_cover(self):
        html = self.render({"music_card": {
            "title": '歌曲 "一"', "artist": "歌手 <二>", "source": "QQ 音乐",
            "url": "https://example.invalid/song?id=1&from=share",
            "cover_url": "https://example.invalid/remote.jpg",
        }}, "resource/img/album.jpg")
        elements = Elements(html).elements
        image = next(attrs for tag, attrs in elements if tag == "img")
        anchor = next(attrs for tag, attrs in elements if tag == "a")
        self.assertEqual(image["src"], "resource/img/album.jpg")
        self.assertEqual(anchor["href"], "https://example.invalid/song?id=1&from=share")
        self.assertEqual(anchor["rel"], "noopener noreferrer")
        self.assertEqual(anchor["aria-label"], '打开音乐分享页 歌曲 "一"')
        self.assertIn("歌手 &lt;二&gt;", html)
        self.assertIn("qq-music", html)
        self.assertNotIn("remote.jpg", html)

    def test_music_invalid_links_never_render_navigation_or_remote_images(self):
        for url in ("javascript:alert(1)", "file:///secret", "https://user:pass@example.invalid/a", "https://example.invalid/a\n"):
            with self.subTest(url=url):
                html = self.render({"music_card": {"title": "音乐", "url": url, "cover_url": "https://example.invalid/cover"}})
                self.assertFalse(any(tag in {"a", "img"} for tag, _ in Elements(html).elements))
                self.assertIn("暂无专辑封面", html)
        with patch("server.workspace_export_activity.SqlCipherReader.is_web_url", return_value=False) as check:
            html = self.render({"music_card": {"url": "https://example.invalid/song"}})
            check.assert_called_once_with("https://example.invalid/song")
            self.assertFalse(any(tag == "a" for tag, _ in Elements(html).elements))

    def test_legacy_text_fallbacks_and_location_share_states(self):
        cases = [
            ({"kind": "location", "text": "某公园\n北门"}, ("activity-place", "某公园", "北门")),
            ({"kind": "transfer", "text": "￥42.00\n晚饭"}, ("activity-transfer", "￥42.00", "晚饭")),
            ({"kind": "transfer", "text": "已收款"}, ("activity-transfer", "已收款")),
            ({"message_label": "微信礼物", "text": "礼盒\n节日快乐"}, ("activity-gift", "礼盒", "节日快乐")),
            ({"message_label": "音乐", "text": "某首歌\n某位歌手"}, ("activity-music", "某首歌", "某位歌手")),
            ({"kind": "location_share", "text": "发起位置共享"}, ("activity-share", "发起位置共享")),
            ({"kind": "location_share", "is_system_notice": True}, ("activity-share-ended", "位置共享已经结束")),
        ]
        for row, expected in cases:
            with self.subTest(row=row):
                html = self.render(row)
                for value in expected:
                    self.assertIn(value, html)

    def test_unrelated_messages_leave_output_untouched(self):
        stream = io.StringIO()
        self.assertFalse(render_activity_card(stream, {"kind": "text", "text": "普通消息"}, None))
        self.assertEqual(stream.getvalue(), "")


if __name__ == "__main__":
    unittest.main()
