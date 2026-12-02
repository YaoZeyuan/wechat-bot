import asyncio
import csv
import io
import json
import sqlite3
import tempfile
import unittest
from contextlib import closing
from datetime import date, datetime, timezone
from pathlib import Path
from threading import Event
from time import monotonic, sleep
from types import SimpleNamespace
from unittest.mock import patch
from unicodedata import normalize
from urllib.parse import unquote, urlencode
from uuid import uuid4

from fastapi import APIRouter, FastAPI
from server.chat_transcript import BEIJING, transcript_message_lines
from server.workspace_exports import ChatExportRequest, _roster_filename, export_range, mount_workspace_exports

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
            if job["status"] in {"completed", "failed"}:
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

    def test_empty_date_range_completes_with_a_known_zero_total(self):
        _, job = self.run_export("txt", start="2025-03-27", end="2025-03-27")
        self.assertEqual((job["count"], job["total_count"]), (0, 0))

    def test_txt_and_movable_html_export_share_order_and_resolve_same_second_files(self):
        import re
        from shutil import copytree

        endpoint, txt = self.run_export("txt")
        _, html = self.run_export("html")
        self.assertEqual(txt["count"], html["count"])
        self.assertEqual(html["count"], 6)
        self.assertEqual(html["missing_media"], 1)
        text_response = request(self.app, "GET", endpoint + "/txt", params={"account_ref": ACCOUNT})
        self.assertEqual(text_response.status_code, 200)
        text = text_response.text
        self.assertEqual(text.count("同一个文件名.txt"), 2)
        self.assertIn("[语音消息:7.5秒]", text)
        index = Path(html["path"])
        other = Path(copytree(index.parent, self.directory / "copied"))
        rendered = (other / "index.html").read_text(encoding="utf-8")
        self.assertEqual(re.findall(r'<article id="([^"]+)"', rendered), [
            f"message_0:{number}" for number in range(1, 7)
        ])
        self.assertNotIn("<script>", rendered)
        self.assertIn("&lt;script&gt;", rendered)
        self.assertIn("本机媒体不可用", rendered)
        references = re.findall(r'href="(resource/file/[^"]+)"', rendered)
        self.assertEqual([(other / path).read_bytes() for path in references], [self.alpha, self.beta])
        self.assertEqual(len(list((other / "resource/img").iterdir())), 1)
        self.ref = "0" * 24
        self.assertEqual(request(self.app, "GET", endpoint, params={"account_ref": ACCOUNT}).status_code, 409)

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
            logs = (await call("GET", "/api/runtime-logs", params={
                "source": "business", "event": "plugin.preview", "failed_only": "true",
            })).json()["items"]
            self.assertEqual(len(logs), 2)
            self.assertNotEqual(logs[0]["run_id"], logs[1]["run_id"])
            run = (await call("GET", "/api/runtime-logs/runs/" + logs[0]["run_id"])).json()
            payloads = [(await call("GET", f'/api/runtime-logs/{item["id"]}/payload')).json()["text"]
                        for item in run["items"]]
            self.assertTrue(any(attempts[1] in text for text in payloads))
            self.assertFalse(any(attempts[0] in text for text in payloads))
