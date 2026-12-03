import hashlib
import json
import re
import sqlite3
import tempfile
import unittest
from contextlib import closing
from io import BytesIO
from pathlib import Path
from unittest.mock import patch
from zipfile import ZipFile

from PIL import Image

from server.local_accounts import account_reference
from server.wechat_cdn_cache import fetch_cdn_image
from server.workspace_exports import ChatExportRequest, _write_html_zip, write_chat_export
from tests.workspace_53_fixture import CHAT_HASH, SESSION, STAMP, seed_workspace


class ExportCachedImageTests(unittest.TestCase):
    def test_downloaded_zip_reuses_verified_digest_and_exact_cover_only_within_the_account(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            source, _, _ = seed_workspace(root)
            account = account_reference(source.account, source.root)
            cache = root / "wechat-cdn-images"
            url = "https://mmsns.qpic.cn/mmsns/fixture1000000000000000000000/150"
            elsewhere = "https://mmsns.qpic.cn/mmsns/fixture2000000000000000000000/150"
            buf = BytesIO()
            Image.new("RGB", (3, 3), "#7d2135").save(buf, "PNG")
            cached = buf.getvalue()
            digest = hashlib.md5(cached, usedforsecurity=False).hexdigest()
            with patch("server.wechat_cdn_cache._download", return_value=cached):
                fetch_cdn_image(cache, account, {"url": url}, thumbnail=True)
                fetch_cdn_image(cache, "f" * 24, {"url": elsewhere}, thumbnail=True)

            def link(cover):
                return ("<msg><appmsg><type>5</type><title>合成图文</title><url>https://example.org/read</url>"
                        f"<thumburl>{cover}</thumburl></appmsg></msg>")

            native = next((source.root.parent / "msg" / "attach").rglob("*.png")).read_bytes()
            records = [
                (7, 3, f'<msg><img md5="{digest}"/></msg>'),
                (8, 49, link(url)),
                (9, 49, link(elsewhere)),
                (10, 3, f'<msg><img md5="{"1" * 32}" cdnthumburl="{url}"/></msg>'),
                (11, 3, f'<msg><img cdnthumburl="{elsewhere}"/></msg>'),
                (12, 49, link(url + "?size=other")),
            ]
            with closing(sqlite3.connect(source.root / "message" / "message_0.db")) as db:
                db.executemany(f'INSERT INTO "Msg_{CHAT_HASH}" VALUES(?,?,?,?,?,1)',
                               [(STAMP, idx, idx, kind, xml) for idx, kind, xml in records])
                db.commit()
            folder = root / "export"
            folder.mkdir()
            request = ChatExportRequest(account_ref=account, session_id=SESSION, format="html", range="all")
            with patch("server.wechat_cdn_cache._download", side_effect=AssertionError("offline export sent a network request")):
                write_chat_export(source, request, (None, STAMP + 1, "全部"), folder, title="合成会话",
                                  local_data=root, on_total=lambda _: None, notify=lambda *_: None,
                                  check_account=lambda: None)
            archive = root / "history.zip"
            _write_html_zip(folder, archive)
            with ZipFile(archive) as zip_file:
                raw = zip_file.read("index.html").decode()
                packed = re.search(r'<script[^>]*id="chat-page-data"[^>]*>(.*?)</script>', raw, re.S)[1]
                rows = json.loads(packed)["rows"]
                for idx, expected in [(7, cached), (8, cached), (9, None), (10, native), (11, None), (12, None)]:
                    row = next(r for r in rows if f'id="message_0:{idx}"' in r)
                    stem = hashlib.sha256(f"message_0:{idx}".encode()).hexdigest()
                    relative = f"resource/img/{stem}.png"
                    with self.subTest(message=idx):
                        if expected is None:
                            self.assertNotIn(relative, row)
                            self.assertNotIn(relative, zip_file.namelist())
                        else:
                            self.assertIn(relative, row)
                            self.assertEqual(zip_file.read(relative), expected)
                        self.assertNotIn("qpic.cn", row)
