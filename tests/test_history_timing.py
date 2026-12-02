import tempfile
import unittest
from contextlib import ExitStack
from pathlib import Path
from unittest.mock import patch

from fastapi import FastAPI

from server import main, reader
from server.ciphertalk import SourceError
from tests.test_history_query_mcp import GROUP, STAMP, LocalFixture
from tests.test_workspace_exports import asgi_request
from tests.workspace_53_fixture import SESSION, seed_workspace


class HistoryTimingTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        stack = self.enterContext(ExitStack())
        directory = Path(stack.enter_context(tempfile.TemporaryDirectory())).resolve()
        source, _, _ = seed_workspace(directory)
        self.account_ref = reader.local_account_id(source)
        self.get_source = stack.enter_context(patch.object(reader, "history_source", return_value=source))
        stack.enter_context(patch.object(reader, "current_account_reference", return_value=self.account_ref))
        stack.enter_context(patch.object(reader, "local_account_choices", return_value=([], None)))
        stack.enter_context(patch.object(reader, "image_options", return_value=({}, None)))
        self.log = stack.enter_context(patch.object(reader, "log"))
        self.http = stack.enter_context(patch.object(main, "request_log"))
        self.app = FastAPI()
        self.app.middleware("http")(main.log_api_request)
        self.path = "/api/reader/history/messages"
        self.app.add_api_route(self.path, reader.browse_messages, methods=["GET"])

    async def test_normal_history_uses_one_trace_and_reports_real_stages(self):
        response = await asgi_request(self.app, "GET", self.path, params={"account_ref": self.account_ref, "session_id": SESSION})
        self.assertEqual((response.status_code, len(response.json()["items"])), (200, 6))
        trace = response.headers["x-trace-id"]
        self.assertRegex(trace, "^[a-f0-9]{32}$")
        self.assertEqual(trace, response.headers["x-request-id"])
        stages = [call.kwargs for call in self.log.info.call_args_list if call.args == ("chat_history_step",)]
        self.assertEqual([data["step"] for data in stages], [
            "account_source", "shard_query_decode", "sender_profiles", "verify_query_account",
            "message_query", "media", "avatar_links", "verify_response_account",
        ])
        self.assertEqual([s["total_during_ms"] for s in stages], sorted(s["total_during_ms"] for s in stages))
        for stage in stages:
            self.assertEqual(set(stage), {"trace_id", "step", "ok", "total_during_ms", "step_during_ms"})
            self.assertEqual(stage["trace_id"], trace)
            self.assertTrue(stage["ok"])
            self.assertGreaterEqual(stage["step_during_ms"], 0)
            self.assertGreaterEqual(stage["total_during_ms"], stage["step_during_ms"])
        # The HTTP access record is rounded to one decimal place.
        self.assertGreaterEqual(self.http.log.call_args.kwargs["total_during_ms"] + 0.05, stages[-1]["total_during_ms"])

    async def test_failure_records_only_completed_or_failed_stages_without_error_content(self):
        self.get_source.side_effect = SourceError("private synthetic account detail")
        response = await asgi_request(self.app, "GET", self.path, params={"session_id": SESSION})
        self.assertEqual(response.status_code, 502)
        stage = self.log.info.call_args.kwargs
        self.assertEqual((stage["trace_id"], stage["step"], stage["ok"]), (response.headers["x-trace-id"], "account_source", False))
        self.assertNotIn("private synthetic", str(self.log.mock_calls))
        self.assertEqual(self.log.warning.call_args.kwargs["error_type"], "SourceError")

    async def test_workspace_loads_two_200_message_pages_without_duplicates(self):
        directory = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        source = LocalFixture(directory)
        source.load_group()
        for shard in (0, 1):
            source.shard(shard, [(index, index, STAMP + index, 1, "sample") for index in range(1, 202)])
        account = reader.local_account_id(source)
        self.get_source.return_value = source
        self.enterContext(patch.object(reader, "current_account_reference", return_value=account))
        query = {"account_ref": account, "session_id": GROUP}
        first = await asgi_request(self.app, "GET", self.path, params=query)
        self.assertEqual(first.status_code, 200)
        self.assertTrue(first.json()["next_cursor"])
        second = await asgi_request(self.app, "GET", self.path, params={**query, "cursor": first.json()["next_cursor"]})
        self.assertEqual(second.status_code, 200)
        pages = [[item["messageId"] for item in response.json()["items"]] for response in (first, second)]
        self.assertEqual([len(page) for page in pages], [200, 200])
        expected = [f"message_{shard}:{index}" for index in range(201, 1, -1) for shard in (1, 0)]
        self.assertEqual(pages[0] + pages[1], expected)
        oversized = await asgi_request(self.app, "GET", self.path, params={**query, "limit": 201})
        self.assertEqual(oversized.status_code, 422)
