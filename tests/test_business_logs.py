import json
import sqlite3
import tempfile
import unittest
from contextlib import closing
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

from fastapi import HTTPException
from starlette.requests import Request
from starlette.responses import Response
from structlog.testing import capture_logs

from server import business_logs, runtime_logs
from server.plugin import ai_chat


class BusinessLogTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.timestamp = datetime(2026, 12, 1, 15, 59, 59, tzinfo=timezone.utc)
        self.options = {"max_volume": 73, "retention_days": 2, "max_total": 8192, "now": lambda: self.timestamp}
        self.store = business_logs.BusinessLog(self.root, **self.options)
        swap = patch.object(business_logs, "_store", self.store)
        swap.start()
        self.addCleanup(swap.stop)

    def raw(self, identifier, *, limit=7):
        offset = 0
        chunks = []
        while offset is not None:
            page = runtime_logs.business_payload(identifier, offset, limit)
            chunks.append(page["text"])
            if page["next_offset"] is not None:
                self.assertGreater(page["next_offset"], offset)
            offset = page["next_offset"]
        return json.loads("".join(chunks))

    def test_beijing_days_and_volumes_preserve_run_and_utf8_payloads_after_restart(self):
        body = {"session_id": "测试群@chatroom", "text": "晚间排障😀" * 14, "raw": b"\x00\x9c"}
        with business_logs.business_operation("test.history", {"before": True}) as op:
            self.timestamp += timedelta(seconds=2)
            op.result(body)
        files = sorted(self.root.glob("*.log"))
        self.assertEqual({item.name[:10] for item in files}, {"2026-12-01", "2026-12-02"})
        self.assertGreater(len(files), 4)
        self.assertTrue(all(0 < item.stat().st_size <= 73 for item in files))
        restored = business_logs.BusinessLog(self.root, **self.options)
        with patch.object(business_logs, "_store", restored):
            first = runtime_logs.business_run(op.run_id, limit=1)
            last = runtime_logs.business_run(op.run_id, cursor=first["next_cursor"], limit=1)
            self.assertEqual(first["items"][0]["event"], "test.history.request")
            self.assertEqual(last["items"][0]["event"], "test.history.result")
            self.assertEqual(self.raw(first["items"][0]["id"]), {"before": True})
            self.assertEqual(self.raw(last["items"][0]["id"]),
                             {**body, "raw": {"encoding": "base64", "data": "AJw="}})
            self.assertEqual(runtime_logs.event_detail(last["items"][0]["id"])["related"], first["items"])

    def test_sql_and_multiple_identical_failures_are_kept_separate(self):
        sql = "SELECT content, recipient FROM fixture WHERE recipient=? ORDER BY content"
        with closing(sqlite3.connect(":memory:")) as db:
            db.execute("CREATE TABLE fixture (content TEXT, recipient TEXT)")
            db.executemany("INSERT INTO fixture VALUES (?, ?)", [("答复一", "一组"), ("答复二", "一组"), ("另一个群", "二组")])
            scopes = []
            for number in (1, 2):
                with self.assertRaisesRegex(TimeoutError, "same error"):
                    with business_logs.business_operation("history.query", {"attempt": number}) as op:
                        self.assertEqual(business_logs.execute_business_sql(db, sql, ("一组",)).fetchall(),
                                         [("答复一", "一组"), ("答复二", "一组")])
                        scopes.append(op.run_id)
                        raise TimeoutError("same error")
        failures = runtime_logs.list_events(source="business", failed_only=True)["items"]
        self.assertEqual([event["run_id"] for event in failures], scopes[::-1])
        self.assertNotEqual(failures[0]["id"], failures[1]["id"])
        latest = runtime_logs.event_detail(failures[0]["id"])
        self.assertEqual(latest["event"]["error_type"], "TimeoutError")
        self.assertEqual({row["run_id"] for row in latest["related"]}, {scopes[1]})
        events = runtime_logs.business_run(scopes[1])["items"]
        values = {item["event"]: self.raw(item["id"]) for item in events}
        self.assertEqual(values["history.query.request"], {"attempt": 2})
        self.assertEqual(values["sql.query.request"], {"sql": sql, "bindings": ["一组"]})
        self.assertEqual(values["sql.query.rows"], {"columns": ["content", "recipient"],
                                                   "rows": [["答复一", "一组"], ["答复二", "一组"]]})
        self.assertEqual(values["history.query.error"], {"type": "TimeoutError", "message": "same error"})

    def test_retention_date_and_total_bytes_expire_only_older_event_links(self):
        with business_logs.business_operation("test.initial", {"n": 0}) as op:
            op.result("first")
        first = runtime_logs.list_events(source="business")["items"][0]["id"]
        self.timestamp += timedelta(days=2)
        self.store.maintain()
        with self.assertRaises(HTTPException) as expired:
            runtime_logs.event_detail(first)
        self.assertEqual(expired.exception.status_code, 410)
        now = self.store.now
        self.store = business_logs.BusinessLog(self.root, max_volume=60, max_total=130, now=now)
        with patch.object(business_logs, "_store", self.store):
            for n in range(10):
                with business_logs.business_operation("test.loop", {"n": n}) as op:
                    op.result("write a small event" * 2)
                if n == 0:
                    old_cursor = runtime_logs.list_events(source="business")["items"][0]["id"]
            self.assertLessEqual(sum(item.stat().st_size for item in self.root.glob("*.log")), 130)
            for read in (lambda: runtime_logs.event_detail(old_cursor),
                         lambda: runtime_logs.list_events(source="business", cursor=old_cursor)):
                with self.assertRaises(HTTPException) as gone:
                    read()
                self.assertEqual(gone.exception.status_code, 410)
            current = runtime_logs.list_events(source="business")["items"][0]
            self.assertEqual(self.raw(current["id"]), "write a small event" * 2)

    def test_missing_file_and_write_failure_are_reported(self):
        with business_logs.business_operation("test.field", {"n": 0}) as op:
            op.result({"ok": True})
        latest = runtime_logs.list_events(source="business")["items"][0]["id"]
        next(self.root.glob("*.log")).unlink()
        with self.assertRaises(HTTPException) as failure:
            runtime_logs.business_payload(latest)
        self.assertEqual(failure.exception.status_code, 503)
        self.assertIn("缺失", failure.exception.detail)
        with patch.object(self.store, "append", side_effect=OSError("fixture disk full")):
            with business_logs.business_operation("test.field", {"n": 1}) as op:
                op.result({"ok": True})
        self.assertIn("fixture disk full", runtime_logs.list_events(source="business")["recording_error"])

    def test_raw_business_routes_require_loopback_and_disable_http_caching(self):
        def request(host=b"127.0.0.1:8146", origin=b"http://localhost:8133", remote="127.0.0.1"):
            return Request({"type": "http", "method": "GET", "scheme": "http", "path": "/",
                            "server": ("127.0.0.1", 8146), "client": (remote, 55000),
                            "headers": [(b"host", host), (b"origin", origin)]})

        with business_logs.business_operation("test.local", {"text": "测试输入"}) as run:
            run.result({"ok": True})
        response = Response()
        result = runtime_logs.business_run(run.run_id, request=request(), response=response)
        self.assertEqual(response.headers["Cache-Control"], "no-store")
        identifier = result["items"][0]["id"]
        self.assertEqual(json.loads(runtime_logs.business_payload(identifier, request=request())["text"]),
                         {"text": "测试输入"})
        for blocked in (request(origin=b"https://fixture.invalid"), request(host=b"fixture.invalid"),
                        request(remote="192.0.2.1")):
            with self.assertRaises(HTTPException) as forbidden:
                runtime_logs.business_payload(identifier, request=blocked)
            self.assertEqual(forbidden.exception.status_code, 403)

    def test_model_body_is_stored_once_without_api_key_and_remains_available_to_sender_view(self):
        from server.sender_jobs import _stored_ai_body

        provider = ai_chat.Provider(base_url="https://fixture.invalid", api_key="fixture-secret", models={})
        model = ai_chat.Model(id="fixture-model")
        answer = json.dumps({"choices": [{"message": {"content": "测试答复"}}]}, ensure_ascii=False).encode()
        with capture_logs() as entries, patch.object(ai_chat, "build_opener") as opener:
            response = opener.return_value.open.return_value.__enter__.return_value
            response.read.return_value = answer
            response.status = 200
            result, _ = ai_chat.complete(provider, model, "compatible", "测试问题", "")
        self.assertEqual(result, "测试答复")
        request, response = entries
        self.assertIsNone(request["request_body"])
        self.assertIsNone(response["response_body"])
        self.assertEqual(json.loads(_stored_ai_body(request))["messages"], [{"role": "user", "content": "测试问题"}])
        self.assertEqual(_stored_ai_body(response), answer.decode())
        events = runtime_logs.business_run(request["business_run_id"])["items"]
        self.assertEqual([row["event"] for row in events], ["model.complete.request", "model.complete.response", "model.complete.result"])
        self.assertNotIn("fixture-secret", json.dumps([self.raw(row["id"]) for row in events]))
        self.assertIsNone(_stored_ai_body({**response, "business_run_id": "other"}))

    def test_original_rows_are_returned_while_only_registered_sql_fields_are_logged(self):
        with closing(sqlite3.connect(":memory:")) as db, business_logs.business_operation("test.scope", {}) as op:
            sql = "SELECT '甲' AS sender, 'fixture-resource-token' AS resource_xml"
            rows = list(business_logs.execute_business_sql(db, sql, record_columns=("sender",)))
            self.assertEqual(rows, [("甲", "fixture-resource-token")])
        events = runtime_logs.business_run(op.run_id)["items"]
        item = next(row for row in events if row["event"] == "sql.query.rows")
        self.assertEqual(self.raw(item["id"]), {"columns": ["sender"], "rows": [["甲"]]})
