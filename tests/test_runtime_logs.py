import asyncio
import json
import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch
from urllib.error import URLError
from uuid import uuid4

from fastapi import HTTPException
from structlog.testing import capture_logs

from server import runtime_logs as logs
from server.plugin import ai_chat


class RuntimeLogTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.log = self.root / "server.log"
        self.db = self.root / "jobs.sqlite"
        for name, value in (("LOG_DIR", self.root), ("JOBS_DB", self.db)):
            p = patch.object(logs, name, value)
            p.start()
            self.addCleanup(p.stop)

    def append(self, **fields):
        record = {"timestamp": "2026-12-01T10:00:00Z", "level": "info", "logger": "wechat_bot.http",
                  "event": "http_request", **fields}
        with self.log.open("ab") as stream:
            stream.write(json.dumps(record, ensure_ascii=False).encode() + b"\n")

    def test_two_model_timeouts_are_distinct_and_only_explicitly_related(self):
        attempts = []
        provider = ai_chat.Provider(base_url="https://fixture.invalid", api_key="fixture-secret", models={})
        model = ai_chat.Model(id="fixture-model")
        with closing(sqlite3.connect(self.db)) as conn, conn:
            conn.execute("CREATE TABLE sender_history(job_id TEXT)")
            for _ in range(2):
                job = str(uuid4())
                conn.execute("INSERT INTO sender_history VALUES(?)", (job,))
                attempt = job + ":" + str(uuid4())
                attempts.append(attempt)
                with capture_logs() as entries, patch.object(ai_chat, "build_opener") as opener:
                    opener.return_value.open.side_effect = URLError(TimeoutError("fixture timeout"))
                    with self.assertRaises(ai_chat.ChatError):
                        ai_chat.complete(provider, model, "compatible", "private prompt", "", request_id=attempt)
                self.assertNotIn("fixture-secret", json.dumps(entries))
                for entry in entries:
                    self.append(logger="wechat_bot.ai_chat", level=entry.pop("log_level"), **entry)
        failures = logs.list_events(failed_only=True)["items"]
        self.assertEqual([e["model_request_id"] for e in failures], attempts[::-1])
        self.assertNotEqual(failures[0]["id"], failures[1]["id"])
        detail = logs.event_detail(failures[0]["id"])
        self.assertEqual(detail["repository_path"], str(Path(logs.__file__).resolve().parents[1]))
        self.assertEqual(detail["event"]["error_type"], "TimeoutError")
        self.assertEqual(detail["event"]["stage"], "模型调用")
        self.assertEqual(detail["event"]["job_id"], attempts[1].split(":")[0])
        self.assertEqual([row["event"] for row in detail["related"]], ["ai_chat_request"])
        self.assertNotIn(attempts[0], json.dumps(detail))
        self.assertNotIn("private prompt", json.dumps(detail))

    def test_filters_include_http_and_business_failures_logged_at_info(self):
        http_id = uuid4().hex
        self.append(status=422, request_id=http_id, method="GET", route="/api/reader/history/messages")
        self.append(timestamp="2026-12-01T10:01:00Z", logger="wechat_bot.automation", event="keyword_delivery",
                    delivery_id=34, status="failed")
        self.append(timestamp="2026-12-01T10:02:00Z", level="warning", event="adb_stop_unconfirmed")
        self.append(timestamp="2026-12-01T10:03:00Z", status=200)
        self.assertEqual(len(logs.list_events(failed_only=True)["items"]), 2)
        selected = logs.list_events(start="2026-12-01T18:01:00+08:00", end="2026-12-01T18:01:00+08:00",
                                    level="INFO", module="automation", event="delivery", reference="34")["items"]
        self.assertEqual([row["business_status"] for row in selected], ["failed"])
        http = logs.list_events(reference=http_id, routes={"/api/reader/history/messages"})["items"][0]
        self.assertEqual(http["http_status"], 422)
        self.assertEqual(http["summary"], "GET /api/reader/history/messages")
        for params in ({"start": "2026-12-01"}, {"start": "2026-12-02T00:00Z", "end": "2026-12-01T12:00Z"},
                       {"level": "nope"}, {"cursor": "../not-an-id"}):
            with self.assertRaises(HTTPException) as failure:
                logs.list_events(**params)
            self.assertEqual(failure.exception.status_code, 422)

    def test_cursor_and_duplicate_lines_keep_identity_through_append_and_rotation(self):
        for _ in range(3):
            self.append(status=200)
        initial = logs.list_events()["items"]
        old = [row["id"] for row in initial]
        self.assertEqual(len(set(old)), 3)
        first = logs.list_events(limit=1)
        self.assertEqual(first["next_cursor"], old[0])
        self.log.rename(self.log.with_name("server.log.1"))
        self.append(status=503)
        page = logs.list_events(cursor=first["next_cursor"])
        self.assertEqual([row["id"] for row in page["items"]], old[1:])
        self.assertIsNone(page["next_cursor"])
        self.assertEqual(logs.event_detail(old[1])["event"], initial[1])
        self.log.with_name("server.log.1").unlink()
        for read in (lambda: logs.event_detail(old[1]), lambda: logs.list_events(cursor=old[1])):
            with self.assertRaises(HTTPException) as gone:
                read()
            self.assertEqual(gone.exception.status_code, 410)

    def test_does_not_echo_raw_values_or_claim_association_for_preview_ids(self):
        key = "SENSITIVE_SENTINEL"
        preview_id = str(uuid4())
        self.append(event="ai_chat_transport_error", logger="wechat_bot.ai_chat", request_id=preview_id,
                    msg=key, request_body=key, response_body=key, error=key, curl=key, error_type=key,
                    provider=key, model="sk-" + key)
        self.append(event=key, logger=key, level=key, request_id=key, status=key, method="GET", route="/" + key)
        self.append(logger="uvicorn.error", event="Started server process " + key)
        self.append(event="ai_chat_request", logger="wechat_bot.ai_chat", request_id=preview_id)
        result = logs.list_events()
        preview = result["items"][-1]
        self.assertIsNone(preview["job_id"])
        self.assertEqual(preview["model_request_id"], preview_id)
        self.assertEqual([e["model_request_id"] for e in logs.event_detail(preview["id"])["related"]], [preview_id])
        self.assertNotIn(key, json.dumps(result))
        self.assertFalse(self.db.exists())

    def test_invalid_partial_and_overwritten_lines(self):
        self.log.write_bytes(b'invalid json\n{"timestamp":[]}\n')
        self.append(status=200)
        old = logs.list_events()["items"][0]
        with self.log.open("ab") as stream:
            stream.write(b'{"event":')
        self.assertEqual(logs.list_events()["items"], [old])
        self.log.write_bytes(b'invalid json\n{"timestamp":[]}\n')
        self.append(status=404)
        with self.assertRaises(HTTPException) as gone:
            logs.event_detail(old["id"])
        self.assertEqual(gone.exception.status_code, 410)

    def test_history_steps_filter_and_relate_only_the_same_request_trace(self):
        first, second = uuid4().hex, uuid4().hex
        self.append(logger="wechat_bot.reader", event="chat_history_step", trace_id=first,
                    step="message_query", step_during_ms=12.5, total_during_ms=20, delivery_id=34,
                    request_body="PRIVATE_MESSAGE")
        self.append(logger="wechat_bot.reader", event="chat_history_step", trace_id=second,
                    step="media", step_during_ms=5, total_during_ms=30, delivery_id=34)
        self.append(trace_id=first, duration_ms=35, total_during_ms=35, delivery_id=34, status=200)
        rows = logs.list_events(trace_id=first)["items"]
        self.assertEqual([row["event"] for row in rows], ["http_request", "chat_history_step"])
        self.assertEqual(rows[1]["step"], "message_query")
        self.assertEqual(rows[1]["step_during_ms"], 12.5)
        self.assertEqual(rows[1]["total_during_ms"], 20)
        self.assertEqual(rows[0]["duration_ms"], 35)
        self.assertEqual(rows[0]["total_during_ms"], 35)
        self.assertEqual(logs.list_events(reference=first)["items"], rows)
        detail = logs.event_detail(rows[0]["id"])
        self.assertEqual([row["trace_id"] for row in detail["related"]], [first])
        self.assertNotIn("PRIVATE_MESSAGE", json.dumps(detail))
        self.assertNotIn(second, json.dumps(detail))

    def test_step_fields_are_bounded_and_unknown_values_are_not_exposed(self):
        secret = "PRIVATE_SENTINEL"
        self.append(logger="wechat_bot.reader", event="chat_history_step", trace_id=secret,
                    step=secret, step_during_ms=secret, total_during_ms=secret)
        self.append(logger="wechat_bot.reader", event="chat_history_step", request_id=uuid4().hex,
                    step="media", step_during_ms=True, total_during_ms=float("inf"))
        rows = logs.list_events()["items"]
        self.assertEqual(rows[0]["trace_id"], rows[0]["http_request_id"])
        self.assertIsNone(rows[0]["step_during_ms"])
        self.assertIsNone(rows[0]["total_during_ms"])
        self.assertIsNone(rows[1]["step"])
        self.assertNotIn(secret, json.dumps(rows))
        with self.assertRaises(HTTPException) as failure:
            logs.list_events(trace_id="not-a-trace")
        self.assertEqual(failure.exception.status_code, 422)

    def test_actual_http_routes_and_middleware_do_not_log_diagnostic_queries(self):
        # Invoke the production ASGI app without starting its lifespan or any device services.
        from server import main

        async def get(path, query=b""):
            scope = {"type": "http", "asgi": {"version": "3.0", "spec_version": "2.4"},
                     "http_version": "1.1", "method": "GET", "scheme": "http",
                     "path": path, "raw_path": path.encode(), "query_string": query, "headers": [],
                     "server": ("test", 80), "client": ("test", 1), "root_path": ""}
            frames = []
            async def receive():
                return {"type": "http.request", "body": b"", "more_body": False}
            async def send(message):
                frames.append(message)
            await main.app(scope, receive, send)
            return frames[0]["status"], json.loads(b"".join(f.get("body", b"") for f in frames[1:]))

        self.append(status=500, method="GET", route="/api/reader/local-accounts")
        with patch.object(main, "request_log") as http_log:
            status, page = asyncio.run(get("/api/runtime-logs", b"failed_only=true&limit=1"))
            self.assertEqual(status, 200)
            event = page["items"][0]
            self.assertEqual(event["summary"], "GET /api/reader/local-accounts")
            status, detail = asyncio.run(get("/api/runtime-logs/" + event["id"]))
            self.assertEqual((status, detail["event"]), (200, event))
            self.assertEqual(asyncio.run(get("/api/runtime-logs", b"limit=101"))[0], 422)
            http_log.log.assert_not_called()


if __name__ == "__main__":
    unittest.main()
