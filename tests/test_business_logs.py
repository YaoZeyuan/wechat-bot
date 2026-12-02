import json
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from datetime import datetime, timedelta, timezone
from pathlib import Path
from threading import Event
from time import perf_counter
from unittest.mock import Mock, patch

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

    def test_export_sql_log_batches_are_independent_of_fetch_size(self):
        with closing(sqlite3.connect(":memory:")) as db:
            db.execute("CREATE TABLE fixture(id INTEGER PRIMARY KEY, body TEXT)")
            db.executemany("INSERT INTO fixture VALUES(?, '正文')", ((i,) for i in range(4025)))
            sql = "SELECT id, body FROM fixture ORDER BY id"
            operation = Mock()
            cursor = business_logs.BusinessCursor(db.execute(sql), operation, ("id",))
            rows = list(business_logs.iter_sql_rows(cursor, 17, log_batch_size=2000))
            self.assertEqual(rows, [(i, "正文") for i in range(4025)])
            payloads = [call.args[1] for call in operation.record.call_args_list]
            self.assertEqual([len(data["rows"]) for data in payloads], [2000, 2000, 25])
            self.assertTrue(all(data["columns"] == ["id"] for data in payloads))
            self.assertEqual([row for data in payloads for row in data["rows"]], [[i] for i in range(4025)])

            # An ordinary query still logs every 100 rows and flushes just the consumed tail on close.
            operation.reset_mock()
            cursor = business_logs.BusinessCursor(db.execute(sql), operation, ("id",))
            with closing(business_logs.iter_sql_rows(cursor, 512)) as stream:
                for _ in range(101):
                    next(stream)
            self.assertEqual([len(call.args[1]["rows"]) for call in operation.record.call_args_list], [100, 1])
            self.assertEqual(operation.record.call_args.args[1]["rows"], [[100]])

            # Without business logging, export reads still return ordinary SQLite rows.
            self.assertEqual(list(business_logs.iter_sql_rows(db.execute(sql + " LIMIT 1"), 17, log_batch_size=2000)),
                             [(0, "正文")])


class BufferedBusinessLogTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)

    def store(self, **options):
        store = business_logs.BufferedBusinessLog(self.root, **options)
        self.addCleanup(store.shutdown)
        return store

    @staticmethod
    def append(store, value):
        return store.append("test.buffer", "1" * 32, "2" * 32, "result", value, request_id="3" * 32)

    def test_reads_do_not_flush_and_threshold_commits_one_transaction(self):
        store = self.store(flush_interval=60, batch_size=1000)
        value = {"text": "原始消息😀"}
        identifier = self.append(store, value)
        value["text"] = "已改变"
        self.assertEqual(json.loads(store.payload(identifier, 0, 999)["text"]), {"text": "原始消息😀"})
        self.assertEqual(store.event(identifier)["http_request_id"], "3" * 32)
        self.assertEqual(store.events()[0], [])
        self.assertFalse(store.flush(timeout=.01))
        self.assertFalse(store.index.exists())
        with patch.object(store, "_write", wraps=store._write) as writes:
            for number in range(999):
                self.append(store, {"number": number})
            self.assertTrue(store.flush(timeout=3))
            self.assertEqual(writes.call_count, 1)
        with closing(sqlite3.connect(store.index)) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM events").fetchone()[0], 1000)
        self.assertEqual(json.loads(store.payload(identifier, 0, 999)["text"]), {"text": "原始消息😀"})

    def test_elapsed_time_triggers_without_requiring_another_append(self):
        store = self.store(flush_interval=.15, batch_size=1000)
        committed = Event()
        original = store._append_entries
        def persist(entries):
            original(entries)
            committed.set()
        with patch.object(store, "_append_entries", side_effect=persist):
            started = perf_counter()
            self.append(store, "timer")
            self.assertFalse(committed.wait(.03))
            self.assertTrue(committed.wait(2))
            self.assertGreaterEqual(perf_counter() - started, .12)
        self.assertEqual(len(store.events()[0]), 1)

    def test_shutdown_immediately_persists_last_batch_and_is_idempotent(self):
        store = self.store(flush_interval=60)
        identifier = self.append(store, "exit before threshold")
        self.assertTrue(store.shutdown(timeout=2))
        self.assertTrue(store.shutdown(timeout=2))
        self.assertEqual(business_logs.BusinessLog(self.root).event(identifier)["id"], identifier)
        with self.assertRaises(business_logs.LogMissing):
            self.append(store, "after shutdown")

    def test_byte_budget_backpressures_without_early_write_and_allows_large_entry(self):
        store = self.store(flush_interval=.2, max_pending_bytes=32)
        first = self.append(store, "大" * 100)
        started, completed = Event(), Event()
        def append_second():
            started.set()
            identifier = self.append(store, "second")
            completed.set()
            return identifier
        with ThreadPoolExecutor(max_workers=1) as pool:
            future = pool.submit(append_second)
            self.assertTrue(started.wait(1))
            self.assertFalse(completed.wait(.03))
            self.assertFalse(store.index.exists())
            self.assertTrue(completed.wait(3))
            second = future.result()
        self.assertTrue(store.shutdown(timeout=2))
        self.assertEqual({row["id"] for row in store.events()[0]}, {first, second})

    def test_failed_batch_retains_payload_and_retries_without_partial_index(self):
        store = self.store(flush_interval=.15, batch_size=2)
        failed, committed = Event(), Event()
        original_prune, original_append = store._prune, store._append_entries
        def prune(db, today):
            if not failed.is_set():
                failed.set()
                raise OSError("fixture write failure")
            return original_prune(db, today)
        def persist(entries):
            original_append(entries)
            committed.set()
        with patch.object(store, "_prune", side_effect=prune), patch.object(store, "_append_entries", side_effect=persist):
            identifiers = [self.append(store, "甲😀"), self.append(store, "乙")]
            self.assertTrue(failed.wait(2))
            self.assertEqual(json.loads(store.payload(identifiers[0], 0, 999)["text"]), "甲😀")
            self.assertEqual(business_logs.BusinessLog(self.root).events()[0], [])
            self.assertTrue(committed.wait(3))
        self.assertTrue(store.flush(timeout=2))
        self.assertEqual({row["id"] for row in store.events()[0]}, set(identifiers))
        self.assertIn("fixture write failure", store.last_error)

    def test_post_commit_cleanup_failure_does_not_retry_committed_events(self):
        store = self.store(flush_interval=60, batch_size=2)
        with patch.object(store, "_remove_segments", side_effect=OSError("fixture cleanup failure")), \
                patch.object(store, "_append_entries", wraps=store._append_entries) as writes:
            identifiers = [self.append(store, "one"), self.append(store, "two")]
            self.assertTrue(store.flush(timeout=2))
            self.assertEqual(writes.call_count, 1)
        self.assertEqual({row["id"] for row in store.events()[0]}, set(identifiers))
        self.assertIn("fixture cleanup failure", store.last_error)

    def test_enable_reuses_production_store_and_shutdown_helper_drains(self):
        with patch.object(business_logs, "_store", None):
            store = business_logs.enable_business_logging(self.root)
            try:
                self.assertIsInstance(store, business_logs.BufferedBusinessLog)
                self.assertIs(business_logs.enable_business_logging(), store)
                self.assertIs(business_logs.enable_business_logging(self.root), store)
                identifier = self.append(store, "production")
                self.assertTrue(business_logs.shutdown_business_logging(timeout=2))
                self.assertEqual(business_logs.BusinessLog(self.root / "business").event(identifier)["id"], identifier)
            finally:
                store.shutdown()

    def test_independent_writers_share_sqlite_lock_and_keep_payload_offsets(self):
        first = self.store(flush_interval=60, batch_size=30)
        second = self.store(flush_interval=60, batch_size=30)
        expected = {}
        for number in range(30):
            for store, name in ((first, "one"), (second, "two")):
                value = {"writer": name, "number": number}
                expected[self.append(store, value)] = value
        self.assertTrue(first.flush(timeout=3))
        self.assertTrue(second.flush(timeout=3))
        for identifier, value in expected.items():
            self.assertEqual(json.loads(first.payload(identifier, 0, 999)["text"]), value)

    def test_normal_process_exit_flushes_after_executor_finishes(self):
        script = """from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Event
import sys
from server.business_logs import enable_business_logging
store = enable_business_logging(Path(sys.argv[1]))
def record():
    Event().wait(.05)
    store.append('test.exit', '1' * 32, '2' * 32, 'result', 'executor complete')
ThreadPoolExecutor(max_workers=1).submit(record)
"""
        result = subprocess.run([sys.executable, "-c", script, str(self.root)],
                                cwd=Path(__file__).resolve().parents[1], capture_output=True, timeout=20)
        self.assertEqual(result.returncode, 0, result.stderr.decode(errors="replace"))
        rows = business_logs.BusinessLog(self.root / "business").events()[0]
        self.assertEqual(len(rows), 1)
