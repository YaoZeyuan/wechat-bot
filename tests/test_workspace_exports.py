import asyncio
import hashlib
import csv
import io
import json
import re
import sqlite3
import tempfile
import unittest
from base64 import b64encode
from contextlib import closing
from datetime import date, datetime, timezone
from pathlib import Path
from threading import Event
from time import monotonic, sleep
from types import SimpleNamespace
from unittest.mock import Mock, patch
from unicodedata import normalize
from urllib.parse import unquote, urlencode
from uuid import uuid4
from zipfile import ZipFile

from fastapi import APIRouter, FastAPI
from structlog.contextvars import bound_contextvars
from server.chat_transcript import BEIJING, transcript_message_lines
from server.workspace_exports import ChatExportRequest, _chat_filename, _render_html_row, _roster_filename, export_range, mount_workspace_exports

from tests.workspace_53_fixture import ACCOUNT, CHAT_HASH, SESSION, STAMP, create_app, seed_workspace


async def asgi_request(app, method, path, *, payload=None, params=None):
    scope = {
        "type": "http", "asgi": {"version": "3.0", "spec_version": "2.4"}, "http_version": "1.1",
        "method": method, "scheme": "http", "path": path,
        "headers": [(b"content-type", b"application/json"), (b"host", b"127.0.0.1:8000")],
        "query_string": urlencode(params or {}).encode(), "client": ("127.0.0.1", 54321),
        "server": ("127.0.0.1", 8000), "root_path": "",
    }
    events = []

    async def receive():
        return {"type": "http.request", "body": json.dumps(payload).encode() if payload is not None else b"",
                "more_body": False}

    async def send(event):
        events.append(event)

    await app(scope, receive, send)
    start = next(event for event in events if event["type"] == "http.response.start")
    content = b"".join(event.get("body", b"") for event in events)
    headers = {name.decode("ascii"): value.decode("latin-1") for name, value in start["headers"]}
    return SimpleNamespace(status_code=start["status"], content=content, text=content.decode(errors="replace"), headers=headers,
                           json=lambda: json.loads(content))


def request(app, method, path, **kwargs):
    return asyncio.run(asgi_request(app, method, path, **kwargs))


def offline_message_html(document):
    data, = re.findall(r'<script id="chat-page-data" type="application/json">(.*?)</script>', document, re.DOTALL)
    return "".join(json.loads(data)["rows"])


class WorkspaceExportTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.directory = Path(tmp.name).resolve()
        self.source, self.alpha, self.beta = seed_workspace(self.directory)
        self.ref = ACCOUNT
        router = APIRouter(prefix="/api/reader")
        mount_workspace_exports(router, history_source=lambda: self.source, local_account_id=lambda _: self.ref,
                                list_group_members=lambda source, group: source.group_member_profiles(group),
                                export_root=self.directory / "exports", local_data=self.directory)
        self.app = FastAPI()
        self.app.include_router(router)

    def submit_export(self, format, **overrides):
        body = {"account_ref": ACCOUNT, "session_id": SESSION, "format": format, "range": "custom",
                "start": "2025-03-28", "end": "2025-03-28", **overrides}
        response = request(self.app, "POST", "/api/reader/exports/chat", payload=body)
        self.assertEqual(response.status_code, 202, response.text)
        return response.json()

    def wait_for_export(self, endpoint):
        deadline = monotonic() + 8
        while monotonic() < deadline:
            response = request(self.app, "GET", endpoint, params={"account_ref": ACCOUNT})
            self.assertEqual(response.status_code, 200, response.text)
            job = response.json()
            if job["status"] in {"completed", "failed", "cancelled"}:
                return job
            sleep(0.01)
        self.fail("导出任务未完成")

    def run_export(self, format, **overrides):
        endpoint = "/api/reader/exports/chat/" + self.submit_export(format, **overrides)["id"]
        job = self.wait_for_export(endpoint)
        self.assertEqual(job["status"], "completed", job)
        return endpoint, job

    def test_list_recovers_running_queued_and_finished_exports_for_the_current_account(self):
        endpoint = "/api/reader/exports/chat"
        account = {"account_ref": ACCOUNT}
        failing_session = "fixture-failed@chatroom"
        entered, release = Event(), Event()
        stream = self.source.iter_messages_in_range

        def controlled_stream(session, **options):
            if session == failing_session:
                raise RuntimeError("合成导出失败")
            entered.set()
            if not release.wait(10):
                raise TimeoutError("等待恢复导出测试失败")
            yield from stream(session, **options)

        def jobs():
            response = request(self.app, "GET", endpoint, params=account)
            self.assertEqual(response.status_code, 200, response.text)
            self.assertEqual(response.headers["cache-control"], "no-store")
            return response.json()

        with patch.object(self.source, "iter_messages_in_range", side_effect=controlled_stream):
            first = self.submit_export("txt")
            first_endpoint = f'{endpoint}/{first["id"]}'
            second_endpoint = None
            try:
                self.assertTrue(entered.wait(5), "第一个任务未进入读取阶段")
                second = self.submit_export("txt", session_id=failing_session)
                second_endpoint = f'{endpoint}/{second["id"]}'
                queued, running = jobs()
                self.assertEqual([queued["id"], running["id"]], [second["id"], first["id"]])
                self.assertEqual((queued["status"], running["status"]), ("queued", "running"))
                self.assertEqual((running["count"], running["total_count"]), (0, None))
                self.assertEqual(running["session_id"], SESSION)
                self.assertEqual(running["session_name"], "合成群聊")
                self.assertIn("2025-03-28", running["scope"])
                self.assertIsNotNone(datetime.fromisoformat(running["created_at"]).tzinfo)
            finally:
                release.set()
                self.wait_for_export(first_endpoint)
                if second_endpoint:
                    self.wait_for_export(second_endpoint)

        failed, completed = jobs()
        self.assertEqual((failed["status"], failed["error"]), ("failed", "合成导出失败"))
        self.assertEqual((completed["status"], completed["count"], completed["total_count"]), ("completed", 6, 6))
        recovered = request(self.app, "GET", f'{endpoint}/{completed["id"]}/txt', params=account)
        self.assertEqual(recovered.status_code, 200, recovered.text)
        self.assertIn("合成群聊", recovered.text)

        self.ref = "0" * 24
        self.assertEqual(request(self.app, "GET", endpoint, params=account).status_code, 409)
        other_account = request(self.app, "GET", endpoint, params={"account_ref": self.ref})
        self.assertEqual(other_account.status_code, 200, other_account.text)
        self.assertEqual(other_account.json(), [])

    def test_txt_reports_partial_progress_with_large_sqlite_read_batch(self):
        with closing(sqlite3.connect(self.source.root / "message" / "message_0.db")) as db:
            db.executemany(f"INSERT INTO Msg_{CHAT_HASH} VALUES (?,?,?,?,?,1)", [
                (STAMP, index, index, 1, "进度测试消息") for index in range(7, 1006)
            ])
            db.commit()

        entered, release = Event(), Event()
        formatted = 0

        def pause_formatting(row):
            nonlocal formatted
            formatted += 1
            if formatted == 1001:
                entered.set()
                if not release.wait(10):
                    raise TimeoutError("等待恢复导出测试失败")
            return transcript_message_lines(row)

        with (
            patch.object(self.source, "iter_messages_in_range", wraps=self.source.iter_messages_in_range) as stream,
            patch("server.workspace_exports.transcript_message_lines", side_effect=pause_formatting),
        ):
            submitted = self.submit_export("txt")
            endpoint = f'/api/reader/exports/chat/{submitted["id"]}'
            try:
                self.assertTrue(entered.wait(5), "任务未进入部分写入阶段")
                response = request(self.app, "GET", endpoint, params={"account_ref": ACCOUNT})
                self.assertEqual(response.status_code, 200, response.text)
                progress = response.json()
                self.assertEqual(progress["status"], "running")
                self.assertEqual(progress["total_count"], 1005)
                self.assertGreater(progress["count"], 0)
                self.assertLess(progress["count"], progress["total_count"])
                self.assertEqual(stream.call_args.kwargs["batch_size"], 100_000)
            finally:
                release.set()
                completed = self.wait_for_export(endpoint)

        self.assertEqual((completed["status"], completed["count"], completed["total_count"]), ("completed", 1005, 1005))

    def test_cancel_running_and_queued_exports_without_publishing_a_file(self):
        entered, release = Event(), Event()
        original = self.source.iter_messages_in_range
        base = "/api/reader/exports/chat"
        params = {"account_ref": ACCOUNT}

        def wait_before_rows(session, **options):
            entered.set()
            if not release.wait(8):
                raise TimeoutError("等待取消测试超时")
            yield from original(session, **options)

        with patch.object(self.source, "iter_messages_in_range", side_effect=wait_before_rows) as read:
            current = self.submit_export("html")["id"]
            try:
                self.assertTrue(entered.wait(5))
                pending = self.submit_export("txt")["id"]
                cancelled = request(self.app, "POST", f"{base}/{pending}/cancel", params=params)
                self.assertEqual((cancelled.status_code, cancelled.json()["status"]), (200, "cancelled"))
                cancelling = request(self.app, "POST", f"{base}/{current}/cancel", params=params)
                self.assertEqual((cancelling.status_code, cancelling.json()["status"]), (200, "cancelling"))
            finally:
                release.set()
            self.assertEqual(self.wait_for_export(f"{base}/{current}")["status"], "cancelled")
            self.assertEqual(self.wait_for_export(f"{base}/{pending}")["status"], "cancelled")
            self.assertEqual(read.call_count, 1)

        result = request(self.app, "POST", f"{base}/{current}/cancel", params=params)
        self.assertEqual(result.json()["status"], "cancelled")
        self.assertEqual(request(self.app, "GET", f"{base}/{current}/zip", params=params).status_code, 409)
        exports = self.directory / "exports"
        self.assertFalse(list(exports.glob(".workspace-export-*")))
        self.assertFalse(list(exports.glob(f"*-{current}")))

    def test_cancel_after_zip_starts_discards_the_partial_archive(self):
        entered, release = Event(), Event()
        original_open = ZipFile.open
        params = {"account_ref": ACCOUNT}

        def pause_zip(archive, name, mode="r", *args, **kwargs):
            stream = original_open(archive, name, mode, *args, **kwargs)
            if mode == "w" and name == "index.html":
                entered.set()
                if not release.wait(8):
                    stream.close()
                    raise TimeoutError("等待打包取消测试超时")
            return stream

        with patch.object(ZipFile, "open", pause_zip):
            current = self.submit_export("html")["id"]
            endpoint = f"/api/reader/exports/chat/{current}"
            try:
                self.assertTrue(entered.wait(5))
                result = request(self.app, "POST", endpoint + "/cancel", params=params)
                self.assertEqual(result.json()["status"], "cancelling")
            finally:
                release.set()
            self.assertEqual(self.wait_for_export(endpoint)["status"], "cancelled")
        exports = self.directory / "exports"
        self.assertFalse(list(exports.glob(".workspace-export-*")))
        self.assertFalse(list(exports.glob(f"*-{current}")))

    def test_empty_date_range_completes_with_a_known_zero_total(self):
        _, job = self.run_export("txt", start="2025-03-27", end="2025-03-27")
        self.assertEqual((job["count"], job["total_count"]), (0, 0))

    def test_txt_and_downloaded_html_zip_keep_message_order_and_display_attachment_names(self):
        endpoint, txt = self.run_export("txt")
        html_endpoint, html = self.run_export("html")
        self.assertEqual(txt["count"], html["count"])
        self.assertEqual(html["count"], 6)
        self.assertEqual(html["missing_media"], 1)
        text_response = request(self.app, "GET", endpoint + "/txt", params={"account_ref": ACCOUNT})
        self.assertEqual(text_response.status_code, 200)
        text = text_response.text
        self.assertEqual(text.count("同一个文件名.txt"), 2)
        self.assertIn("[语音消息:7.5秒]", text)
        path = Path(html["path"])
        self.assertEqual(list(path.parent.iterdir()), [path])
        response = request(self.app, "GET", html_endpoint + "/zip", params={"account_ref": ACCOUNT})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["content-type"], "application/zip")
        self.assertIn('attachment; filename="wechat-chat.zip"', response.headers["content-disposition"])
        self.assertEqual(response.headers["cache-control"], "no-store")
        self.assertEqual(response.content, path.read_bytes())
        other = self.directory / "unpacked"
        with ZipFile(io.BytesIO(response.content)) as archive:
            self.assertIsNone(archive.testzip())
            self.assertIn("index.html", archive.namelist())
            self.assertTrue(all(name == "index.html" or name.startswith("resource/") for name in archive.namelist()))
            self.assertFalse(any(name.startswith("resource/file/") for name in archive.namelist()))
            archive.extractall(other)
        rendered = (other / "index.html").read_text(encoding="utf-8")
        body = offline_message_html(rendered)
        self.assertTrue(re.search(r'<main id="chat-virtual"[^>]*></main>', rendered))
        self.assertIn('id="chat-export-config" type="application/json">{"visibleMessages":500}', rendered)
        self.assertEqual(re.findall(r'<article id="([^"]+)"', body), [
            f"message_0:{number}" for number in range(1, 7)
        ])
        script, = re.findall(r"<script>(.*?)</script>", rendered, re.DOTALL)
        digest = b64encode(hashlib.sha256(script.encode("utf-8")).digest()).decode("ascii")
        self.assertIn(f"script-src 'sha256-{digest}'", rendered)
        self.assertIn("&lt;script&gt;", body)
        self.assertIn("本机媒体不可用", body)
        self.assertEqual(body.count('aria-label="文件附件">同一个文件名.txt</p>'), 2)
        self.assertNotIn("resource/file/", body)
        self.assertIn('aria-haspopup="dialog"', body)
        self.assertIn('<dialog class="image-preview-dialog"', rendered)
        self.assertEqual(body.count('id="day-2025-03-28"'), 1)
        self.assertIn('type="date" id="chat-jump-date"', rendered)
        self.assertEqual(len(list((other / "resource/img").iterdir())), 1)
        self.assertTrue(all((other / name).is_file() for name in re.findall('(?:src|href)="([^"]+)"', body)))
        self.assertEqual(request(self.app, "GET", endpoint + "/zip", params={"account_ref": ACCOUNT}).status_code, 409)
        self.assertEqual(request(self.app, "GET", html_endpoint + "/txt", params={"account_ref": ACCOUNT}).status_code, 409)
        self.ref = "0" * 24
        self.assertEqual(request(self.app, "GET", endpoint, params={"account_ref": ACCOUNT}).status_code, 409)
        self.assertEqual(request(self.app, "GET", html_endpoint + "/zip", params={"account_ref": ACCOUNT}).status_code, 409)

    def test_failed_zip_is_never_published_and_keeps_log_references(self):
        real_write = ZipFile.write

        def interrupt(archive, file, *args, **kwargs):
            real_write(archive, file, *args, **kwargs)
            raise OSError("合成打包失败")

        request_id = uuid4().hex
        with patch.object(ZipFile, "write", interrupt), bound_contextvars(http_request_id=request_id):
            submitted = self.submit_export("html")
            endpoint = "/api/reader/exports/chat/" + submitted["id"]
            failed = self.wait_for_export(endpoint)
        self.assertEqual(submitted["request_id"], request_id)
        self.assertEqual(failed["request_id"], request_id)
        self.assertRegex(failed["run_id"], r"^[0-9a-f]{32}$")
        self.assertEqual((failed["status"], failed["error"]), ("failed", "合成打包失败"))
        self.assertFalse(failed.get("path"))
        self.assertEqual(request(self.app, "GET", endpoint + "/zip", params={"account_ref": ACCOUNT}).status_code, 409)
        output = self.directory / "exports"
        self.assertFalse(list(output.glob(".workspace-export-*")))
        self.assertFalse(list(output.glob("*-" + submitted["id"])))
        self.assertFalse(list(output.rglob("*.zip")))

    def test_legacy_directory_can_be_downloaded_repeatedly_without_changing_its_contents(self):
        directory = self.directory / "exports" / "legacy-job"
        image = directory / "resource" / "img" / ("a" * 64 + ".png")
        image.parent.mkdir(parents=True)
        attachment = directory / "resource" / "file" / ("b" * 64 + ".txt")
        attachment.parent.mkdir()
        attachment.write_bytes(b"synthetic legacy attachment")
        image.write_bytes(b"synthetic offline media")
        page = directory / "index.html"
        page.write_text(f'<img src="resource/img/{image.name}"><a href="resource/file/{attachment.name}">文件</a>',
                        encoding="utf-8")
        job = {"status": "completed", "format": "html", "path": str(page)}
        url = "/api/reader/exports/chat/legacy-job/zip"
        with patch("server.workspace_exports.WorkbenchExports.job", return_value=job):
            response = request(self.app, "GET", url, params={"account_ref": ACCOUNT})
            self.assertEqual(response.status_code, 200, response.text)
            with ZipFile(io.BytesIO(response.content)) as archive:
                self.assertEqual(archive.read("index.html"), page.read_bytes())
                self.assertEqual(archive.read("resource/img/" + image.name), image.read_bytes())
                self.assertEqual(archive.read("resource/file/" + attachment.name), attachment.read_bytes())
            with patch("server.workspace_exports._write_html_zip", side_effect=AssertionError("重复打包")):
                again = request(self.app, "GET", url, params={"account_ref": ACCOUNT})
            self.assertEqual(again.content, response.content)

    def test_html_conversation_distinguishes_authors_with_same_name_and_keeps_quotes_outside_bubbles(self):
        source = SimpleNamespace(account="self", contact_avatar=Mock(return_value=None))
        avatars = {}
        same_name = "同一昵称 <甲>"

        def render(identifier, sender, *, group=False, previous=None, minute=0, media=(None, 0, ""), **values):
            row = {"messageId": identifier, "kind": "text", "message_label": None, "type_code": 1,
                   "timestampMs": (STAMP + 60 * minute) * 1000, "text": "聊天 <消息>",
                   "sender": {"username": sender, "display_name": same_name, "avatar_url": "https://example.invalid/avatar"},
                   **values}
            target = io.StringIO()
            stamp = _render_html_row(target, row, media, source=source, folder=self.directory, avatars=avatars,
                                     group=group, previous_stamp=previous)
            html = target.getvalue()
            self.assertNotIn("example.invalid", html)
            return html, stamp

        incoming, stamp = render("first", "friend", direction="in")
        self.assertIn('class="message incoming"', incoming)
        self.assertIn('class="time-marker"', incoming)
        self.assertNotIn('class="sender-name"', incoming)
        outgoing, stamp = render("second", "self", previous=stamp, direction="out", kind="quote",
                                 quotes=[{"sender": "<引用人>", "text": "同一句 & 原文"}])
        self.assertIn('class="message outgoing"', outgoing)
        self.assertNotIn('class="time-marker"', outgoing)
        self.assertIn('<p class="bubble">聊天 &lt;消息&gt;</p><blockquote>&lt;引用人&gt;：同一句 &amp; 原文</blockquote>', outgoing)
        empty_quote, _ = render("missing-quote", "self", kind="quote", text="")
        self.assertIn("[引用内容不可用]", empty_quote)
        group, stamp = render("group", "friend", previous=stamp, minute=6, group=True)
        self.assertIn('<span class="sender-name">同一昵称 &lt;甲&gt;</span>', group)
        self.assertIn('class="time-marker"', group)
        fallback, _ = render("legacy", "self")
        self.assertIn('class="message outgoing"', fallback)
        system, _ = render("notice", "self", direction="out", is_system_notice=True, text="成员 <进群>")
        self.assertIn('class="system"', system)
        self.assertIn('成员 &lt;进群&gt;', system)
        self.assertNotIn('class="bubble"', system)
        self.assertNotIn('class="avatar', system)
        for native, kind, label in [(3, "other", None), (47, "emoji", "拍一拍")]:
            media = ("resource/img/" + "f" * 64 + ".gif", 34, "image")
            html, _ = render(str(native), "friend", kind=kind, type_code=native, message_label=label, media=media)
            self.assertIn('class="media-preview', html)
            self.assertNotIn('class="bubble"', html)
            self.assertIn('class="message incoming"', html)
        self.assertEqual([call.args for call in source.contact_avatar.call_args_list], [("friend",), ("self",)])

    def test_offline_link_card_keeps_the_full_address_only_on_the_link(self):
        url = "https://example.test/article?from=share&context=long-value"
        cover = "resource/img/" + "a" * 64 + ".png"
        link = {"url": url, "title": "分享 <文档>", "description": "会议记录 & 任务分工",
                "source": '项目 "周报"', "cover": "https://example.test/external-cover"}
        row = {"messageId": "link", "kind": "link", "type_code": 49, "timestampMs": STAMP * 1000,
               "sender": {"username": "friend"}, "link": link}
        source = SimpleNamespace(account="self")
        for media in ((cover, 32, "image"), (None, 0, "")):
            with self.subTest(media=media[2]):
                target = io.StringIO()
                _render_html_row(target, row, media, source=source, folder=self.directory,
                                 avatars={}, group=False, previous_stamp=None)
                html = target.getvalue()
                self.assertIn('class="bubble link-card"', html)
                self.assertIn("分享 &lt;文档&gt;", html)
                self.assertIn("会议记录 &amp; 任务分工", html)
                self.assertIn("项目 &quot;周报&quot;", html)
                self.assertIn("href=\"https://example.test/article?from=share&amp;context=long-value\"", html)
                self.assertIn('target="_blank" rel="noopener noreferrer">点击访问</a>', html)
                self.assertEqual(html.count("<a "), 1)
                self.assertEqual(cover in html, media[0] is not None)
                self.assertNotIn(link["cover"], html)
                self.assertNotIn("[链接]", html)
        malicious = {**row, "link": {**link, "url": "javascript:alert(1)"}}
        target = io.StringIO()
        _render_html_row(target, malicious, (None, 0, ""), source=source, folder=self.directory,
                         avatars={}, group=False, previous_stamp=None)
        self.assertNotIn("href=", target.getvalue())

    def test_offline_rich_messages_keep_preview_card_content(self):
        cover = "resource/img/" + "b" * 64 + ".png"
        samples = (
            ({"kind": "red_packet", "text": "一路顺风"}, "packet-card", "一路顺风"),
            ({"mini_program": {"name": "腾讯文档", "title": "共享表格"}}, "mini-card", "共享表格"),
            ({"profile_card": {"name": "张三", "subtitle": "简介"}, "message_label": "个人名片"}, "profile-card", "个人名片"),
            ({"profile_card": {"name": "创作者", "subtitle": "视频创作者", "verified": True},
              "message_label": "视频号名片"}, "profile-verified", "视频创作者"),
            ({"kind": "call", "text": "通话结束"}, "detail-card call", "通话结束"),
            ({"channel_post": {"title": "演示", "author": "作者"}}, "channel-post", "作者"),
            ({"kind": "video", "message_label": "视频: 12"}, "video-fallback", "[视频: 00:12]"),
            ({"kind": "video", "video_card": {"duration": "01:12"}}, "channel-post", "01:12"),
            ({"message_label": "聊天记录", "forwarded": [{"sender": "李四", "depth": 2, "text": "转发原文"}]}, "forwarded-item depth-2", "转发原文"),
        )
        source = SimpleNamespace(account="self")
        for payload, css, text in samples:
            with self.subTest(card=css, text=text):
                target = io.StringIO()
                media = (cover, 20, "image") if "video_card" in payload else (None, 0, "")
                row = {"messageId": "rich", "kind": "other", "type_code": 49, "timestampMs": STAMP * 1000,
                       "sender": {"username": "self"}, "message_label": None, "text": "", **payload}
                _render_html_row(target, row, media, source=source, folder=self.directory,
                                 avatars={}, group=False, previous_stamp=None)
                html = target.getvalue()
                self.assertIn(css, html)
                self.assertIn(text, html)
                self.assertIn("message outgoing", html)
                if media[0]:
                    self.assertIn(f'src="{cover}"', html)

    def test_csv_roster_uses_current_members_and_quotes_formula_like_remark(self):
        def parse(endpoint, **params):
            response = request(self.app, "GET", "/api/reader/exports/" + endpoint, params={"account_ref": ACCOUNT, **params})
            self.assertEqual(response.status_code, 200, response.text)
            self.assertTrue(response.content.startswith(b"\xef\xbb\xbf"))
            return list(csv.DictReader(io.StringIO(response.content.decode("utf-8-sig"))))
        contacts = parse("contacts")
        self.assertEqual([row["内部 ID"] for row in contacts], ["one", "two"])
        self.assertEqual(contacts[0]["联系人备注"], '\'=公式, "引号"\n换行')
        self.assertEqual(contacts[1]["微信号"], "account-two")
        members = parse("group-members", group_id=SESSION)
        self.assertEqual(len(members), 1)
        self.assertEqual(members[0]["群 ID"], SESSION)
        self.assertEqual(members[0]["内部 ID"], contacts[0]["内部 ID"])
        self.assertNotIn("电话", members[0])

    def test_contact_csv_includes_readable_profile_fields_and_leaves_unknown_values_empty(self):
        profile = {
            "id": "one", "name": "合成备注", "remark": "合成备注", "original_name": "合成昵称", "wechat_id": "alice",
            "labels": ["家人", "常用"], "favorite": True, "gender": "女", "region": "北京 海淀",
            "phone": "+1 202 555 0100", "description": "一行\n第二行", "signature": "=测试签名",
            "common_group_count": 0, "added_at": "2016-03-07", "avatar_url": "https://example.test/avatar",
        }
        with patch.object(self.source, "export_contact_profiles", return_value=iter([profile, {"id": "two"}])):
            response = request(self.app, "GET", "/api/reader/exports/contacts", params={"account_ref": ACCOUNT})
        self.assertEqual(response.status_code, 200, response.text)
        first, second = csv.DictReader(io.StringIO(response.content.decode("utf-8-sig")))
        for column, value in {"标签": "家人、常用", "星标": "是", "性别": "女", "地区": "北京 海淀",
                              "电话": "'+1 202 555 0100", "描述": "一行\n第二行", "个性签名": "'=测试签名",
                              "共同群聊（本机）": "0", "来源": "", "添加时间": "2016-03-07",
                              "头像地址": "https://example.test/avatar"}.items():
            with self.subTest(column=column):
                self.assertEqual(first[column], value)
                self.assertEqual(second[column], "")

    def test_roster_download_filename_uses_profile_names_actual_rows_and_beijing_date(self):
        with closing(sqlite3.connect(self.source.root / "contact" / "contact.db")) as db:
            db.execute("INSERT INTO contact VALUES (4, ?, ?, ?, '', 0)",
                       (self.source.account, "账号备注", '测试:账号<>"|?*'))
            db.execute("UPDATE contact SET nick_name=?, remark=? WHERE username=?", ("实际/\\\n群名", "群备注", SESSION))
            db.commit()

        class AtBeijingMidnight(datetime):
            @classmethod
            def now(cls, tz=None):
                return datetime(2025, 3, 27, 16, 3, tzinfo=timezone.utc).astimezone(tz)

        for endpoint, params, fallback, label in (
            ("contacts", {}, "wechat-contacts.csv", "联系人"),
            ("group-members", {"group_id": SESSION}, "wechat-members.csv", f"实际／＼␊群名-{SESSION}-成员导出"),
        ):
            with self.subTest(endpoint=endpoint), patch("server.workspace_exports.datetime", AtBeijingMidnight):
                response = request(self.app, "GET", "/api/reader/exports/" + endpoint,
                                   params={"account_ref": ACCOUNT, **params})
                self.assertEqual(response.status_code, 200, response.text)
                rows = list(csv.DictReader(io.StringIO(response.content.decode("utf-8-sig"))))
                disposition = response.headers["content-disposition"]
                start = f'attachment; filename="{fallback}"; filename*=UTF-8\'\''
                self.assertTrue(disposition.startswith(start), disposition)
                self.assertEqual(unquote(disposition.removeprefix(start)),
                                 f"测试：账号＜＞＂｜？＊-{label}-共{len(rows)}人-导出时间-2025-03-28.csv")

    def test_roster_filename_keeps_group_id_and_suffix_with_long_unicode_names(self):
        group = "é群😀" * 100
        source = SimpleNamespace(account="fallback", conversation_details=lambda ids: {SESSION: {"original_name": group}})
        with patch("server.workspace_exports.read_contact_profile", return_value={"nickname": "NUL.txt\x00" + group}):
            filename = _roster_filename(source, SESSION, 42)
        self.assertTrue(filename.startswith("＿NUL.txt␀"))
        self.assertIn(f"-{SESSION}-成员导出-共42人-导出时间-", filename)
        self.assertTrue(filename.endswith(".csv"))
        self.assertLessEqual(len(normalize("NFD", filename).encode("utf-8")), 255)

    def test_chat_downloads_keep_original_names_and_submission_time_after_contacts_change(self):
        with closing(sqlite3.connect(self.source.root / "contact/contact.db")) as db:
            db.execute("INSERT INTO contact VALUES (4, ?, '自己的备注', '测试：账号', NULL, 1)", (self.source.account,))
            db.execute("UPDATE contact SET remark='群备注', nick_name='群/名称' WHERE username=?", (SESSION,))
            db.commit()
        for format, extension in (("txt", "txt"), ("html", "zip")):
            with self.subTest(format=format):
                url, job = self.run_export(format)
                self.assertEqual(job["session_name"], "群备注")
                created = datetime.fromisoformat(job["created_at"]).astimezone(BEIJING)
                expected = f"测试：账号-群／名称-共6条-2025-03-28-导出时间-{created:%Y-%m-%d_%H-%M-%S-%f}.{extension}"
                with patch.object(self.source, "conversation_details", side_effect=AssertionError("快照后重复查联系人")):
                    for _ in range(2):
                        response = request(self.app, "GET", url + "/" + extension, params={"account_ref": ACCOUNT})
                        self.assertEqual(response.status_code, 200)
                        header = response.headers["content-disposition"]
                        self.assertEqual(unquote(header.split("filename*=UTF-8''")[1]), expected)

    def test_legacy_chat_job_backfills_names_only_on_first_download(self):
        url, job = self.run_export("txt")
        index = self.directory / "exports/.jobs.sqlite"
        with closing(sqlite3.connect(index)) as db, db:
            old = dict(job)
            old.pop("export_account_name")
            old.pop("export_session_name")
            old["session_name"] = SESSION
            db.execute("UPDATE jobs SET metadata=? WHERE id=?", (json.dumps(old), job["id"]))
        params = {"account_ref": ACCOUNT}
        with patch.object(self.source, "conversation_details", wraps=self.source.conversation_details) as lookup:
            self.assertEqual(request(self.app, "GET", url, params=params).status_code, 200)
            self.assertEqual(lookup.call_count, 0)
            first = request(self.app, "GET", url + "/txt", params=params)
            repeat = request(self.app, "GET", url + "/txt", params=params)
            self.assertEqual(lookup.call_count, 1)
        name = first.headers["content-disposition"]
        self.assertIn("合成群聊-共6条", unquote(name))
        self.assertEqual(name, repeat.headers["content-disposition"])

    def test_portable_chat_name_keeps_range_extension_and_same_second_precision(self):
        job = {"format": "html", "count": 12, "created_at": "2026-12-02T00:00:01.000123+08:00",
               "scope": "北京时间 2026-11-29 至 2026-12-02", "export_account_name": "CONOUT$.docs",
               "export_session_name": '<>:"/\\|?*\x00' + "繁é😀" * 80}
        name = _chat_filename(job)
        self.assertTrue(name.startswith("＿CONOUT$.docs-＜＞：＂／＼｜？＊␀"))
        self.assertTrue(name.endswith("-共12条-2026-11-29至2026-12-02-导出时间-2026-12-02_00-00-01-000123.zip"))
        self.assertLessEqual(len(normalize("NFD", name).encode("utf-8")), 255)
        self.assertNotEqual(_chat_filename({**job, "created_at": "2026-12-02T00:00:01.000124+08:00"}), name)
        self.assertIn("-全部记录-", _chat_filename({**job, "scope": "本机可读的全部聊天记录"}))

    def test_ranges_follow_beijing_civil_dates_and_cutoff(self):
        now = datetime(2025, 3, 31, 0, 1, tzinfo=BEIJING)
        for value, expected in {"day": date(2025, 3, 31), "week": date(2025, 3, 25),
                                "month": date(2025, 2, 28), "quarter": date(2024, 12, 31), "all": None}.items():
            request = ChatExportRequest(account_ref=ACCOUNT, session_id=SESSION, format="txt", range=value)
            start, end, _ = export_range(request, now)
            self.assertEqual(datetime.fromtimestamp(start, BEIJING).date() if start is not None else None, expected)
            self.assertEqual(end, int(now.timestamp()) + 1)


class Workspace53FlowTests(unittest.IsolatedAsyncioTestCase):
    async def test_one_group_covers_history_export_mcp_plugin_and_timeout_diagnostics(self):
        app = create_app(serve_frontend=False)
        async with app.router.lifespan_context(app):
            async def call(method, path, *, status=200, **kwargs):
                response = await asgi_request(app, method, path, **kwargs)
                self.assertEqual(response.status_code, status, response.text if "avatar" not in path else path)
                return response

            accounts = (await call("GET", "/api/reader/local-accounts")).json()
            account = accounts["selected"]["account_ref"]
            refs = {"account_ref": account}
            group_params = {**refs, "group_id": SESSION}
            conversations = (await call("GET", "/api/reader/history/conversations")).json()["items"]
            self.assertEqual(conversations[0]["id"], SESSION)
            page = (await call("GET", "/api/reader/history/messages",
                               params={**refs, "session_id": SESSION, "member_id": "one"})).json()
            self.assertEqual(len(page["items"]), 6)
            self.assertEqual(page["items"][0]["message_label"], "语音消息:7.5秒")
            avatar = page["items"][0]["sender"]["avatar_url"]
            self.assertTrue(avatar.startswith("/api/reader/history/avatar?"))
            await call("GET", "/api/reader/history/avatar", params={**refs, "member_id": "one"})
            members = (await call("GET", f"/api/reader/monitored-groups/{SESSION}/members", params=refs)).json()
            self.assertEqual({member["id"] for member in members}, {"one", "two"})
            await call("GET", "/api/reader/exports/group-members", params=group_params)
            job = (await call("POST", "/api/reader/exports/chat", status=202, payload={
                **refs, "session_id": SESSION, "format": "html", "range": "all",
            })).json()
            deadline = monotonic() + 8
            while job["status"] in {"queued", "running"} and monotonic() < deadline:
                await asyncio.sleep(0.02)
                job = (await call("GET", "/api/reader/exports/chat/" + job["id"], params=refs)).json()
            self.assertEqual(job["status"], "completed", job)
            self.assertEqual(job["count"], 7)
            download = await call("GET", "/api/reader/exports/chat/" + job["id"] + "/zip", params=refs)
            with ZipFile(io.BytesIO(download.content)) as archive:
                messages = offline_message_html(archive.read("index.html").decode())
                avatars = re.findall(r'<img class="avatar" src="(resource/avatar/[^"]+)"', messages)
                self.assertEqual(len(avatars), 6)
                self.assertEqual(len(set(avatars)), 1)
                self.assertTrue(archive.read(avatars[0]).startswith(b"\x89PNG"))
                self.assertNotIn("/api/reader/history/avatar", messages)

            async def mcp(method, params=None):
                response = await call("POST", "/mcp", payload={
                    "jsonrpc": "2.0", "id": 1, "method": method, "params": params or {},
                })
                return response.json()["result"]

            tools = (await mcp("tools/list"))["tools"]
            self.assertEqual({tool["name"] for tool in tools}, {"query_group_history", "query_group_member_history"})
            result = await mcp("tools/call", {"name": "query_group_member_history",
                                             "arguments": {**group_params, "member_id": "two"}})
            self.assertEqual(result["structuredContent"]["items"][0]["text"], "生成回执")

            plugin = "/api/reader/user-plugins"
            listing = (await call("GET", plugin, params=group_params)).json()
            self.assertIn("example_receipt", {item["id"] for item in listing["items"]})
            preview = (await call("POST", plugin + "/example_receipt/preview", params={"group_id": SESSION},
                                  payload={**refs, "preview_id": str(uuid4()), "text": "生成回执"})).json()
            self.assertEqual([operation["type"] for operation in preview["operations"]], ["text", "file"])
            reference = f'{plugin}/preview-runs/{preview["run_id"]}'
            await call("GET", reference + "/tasks.jsonl", params=refs)
            await call("GET", reference + "/" + preview["operations"][1]["attachment"]["path"], params=refs)

            attempts = [str(uuid4()), str(uuid4())]
            for identity in attempts:
                timed_out = (await call("POST", plugin + "/fixture_timeout/preview", status=422,
                                       params={"group_id": SESSION},
                                       payload={**refs, "preview_id": identity, "text": "验收超时"})).json()
                self.assertIn("插件超时", timed_out["detail"])
            deadline = monotonic() + 8
            while True:
                logs = (await call("GET", "/api/runtime-logs", params={
                    "source": "business", "event": "plugin.preview", "failed_only": "true",
                })).json()["items"]
                if len(logs) == 2 or monotonic() >= deadline:
                    break
                await asyncio.sleep(0.1)
            self.assertEqual(len(logs), 2)
            self.assertNotEqual(logs[0]["run_id"], logs[1]["run_id"])
            run = (await call("GET", "/api/runtime-logs/runs/" + logs[0]["run_id"])).json()
            payloads = [(await call("GET", f'/api/runtime-logs/{item["id"]}/payload')).json()["text"]
                        for item in run["items"]]
            self.assertTrue(any(attempts[1] in text for text in payloads))
            self.assertFalse(any(attempts[0] in text for text in payloads))
