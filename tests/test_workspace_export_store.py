import json
import subprocess
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Event
from unittest.mock import Mock, patch
from uuid import uuid4

from server.business_logs import BusinessLog
from server.workspace_export_store import ExportJobStore, ExportQueueFull
from server.workspace_exports import ChatExportRequest, export_range


def legacy_scope(params, at):
    return export_range(ChatExportRequest.model_validate(params), at)[2]


class ExportStoreTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name).resolve()
        self.root = self.base / "exports"
        self.logs = self.base / "logs/business"
        self.account = "a" * 24

    def store(self):
        return ExportJobStore(self.root, self.logs, legacy_scope)

    def job(self):
        return {"id": uuid4().hex, "account_ref": self.account, "session_id": "fixture",
                "created_at": "2026-01-14T20:10:00+08:00", "status": "queued", "format": "txt",
                "count": 0, "total_count": None, "missing_media": 0}

    def test_second_service_can_read_live_progress_and_completed_history_only_for_owner(self):
        worker, reader = self.store(), self.store()
        job = self.job()
        lease = worker.create(job)
        try:
            worker.update(job["id"], status="running", total_count=12, count=9)
            live = reader.get(job["id"], self.account)
            self.assertEqual((live["status"], live["count"]), ("running", 9))
            self.assertIsNone(reader.get(job["id"], "b" * 24))
            self.assertEqual(reader.for_account("b" * 24), [])
            worker.update(job["id"], status="completed", count=12)
        finally:
            worker.release(job["id"], lease)
        self.assertEqual(self.store().for_account(self.account)[0]["status"], "completed")

    def test_queue_limit_applies_across_live_workers(self):
        one, two = self.store(), self.store()
        active = []
        try:
            for _ in range(8):
                job = self.job()
                active.append((job["id"], one.create(job)))
            with self.assertRaises(ExportQueueFull):
                two.create(self.job())
        finally:
            for job_id, lease in active:
                one.update(job_id, status="failed")
                one.release(job_id, lease)

    def test_dead_worker_after_publish_and_before_publish(self):
        done, partial = self.job(), self.job()
        # A real separate process exits without running any Python cleanup.
        script = ("import json, os, sys; from server.workspace_export_store import ExportJobStore; "
                  "s=ExportJobStore(sys.argv[1],sys.argv[2],None); "
                  "leases=[s.create(j) for j in json.loads(sys.argv[3])]; os._exit(0)")
        subprocess.run([sys.executable, "-B", "-c", script, str(self.root), str(self.logs),
                        json.dumps([done, partial])], cwd=Path(__file__).resolve().parents[1], check=True)
        target = self.root / ("20260114-" + done["id"]) / "chat.txt"
        target.parent.mkdir()
        target.write_text("synthetic", encoding="utf-8")
        again = self.store()
        self.assertEqual(again.get(done["id"], self.account)["path"], str(target))
        failed = again.get(partial["id"], self.account)
        self.assertEqual(failed["status"], "failed")
        self.assertIn("中断", failed["error"])

    def test_legacy_restore_requires_matching_account_request_and_published_artifact(self):
        log = BusinessLog(self.logs)

        def historic(account, *, malformed=False, foreign=False, duplicate=False):
            job_id = uuid4().hex
            target = self.root / ("20260114-" + job_id) / "chat.txt"
            target.parent.mkdir(parents=True)
            target.write_text("synthetic", encoding="utf-8")
            for account_ref in ([account, "b" * 24] if duplicate else [account]):
                op = uuid4().hex
                log.append("history.export", op, op, "request", {
                    "account_ref": account_ref, "session_id": "fixture", "range": "day", "format": "txt",
                })
                log.append("history.export", op, op, "result", {
                    "job_id": job_id, "count": 1, "missing_media": 0,
                    "path": str(self.base / "elsewhere.txt") if foreign else str(target),
                    "bytes": 99999 if malformed else target.stat().st_size,
                })
            return job_id

        # The release folder predates the business log timestamp in this test.
        good = historic(self.account)
        historic(self.account, malformed=True)
        historic(self.account, foreign=True)
        historic(self.account, duplicate=True)
        job = self.store().get(good, self.account)
        self.assertEqual((job["status"], job["count"], job["scope"]),
                         ("completed", 1, "北京时间 2026-01-14 至 2026-01-14"))
        self.assertIsNone(self.store().get(good, "b" * 24))
        self.assertEqual([row["id"] for row in self.store().for_account(self.account)], [good])
        self.assertEqual(self.store().for_account("b" * 24), [])

    def test_queued_cancel_is_owner_scoped_idempotent_and_cannot_restart(self):
        store = self.store()
        job = self.job()
        lease = store.create(job)
        try:
            self.assertIsNone(store.request_cancel(job["id"], "b" * 24))
            self.assertFalse(store.cancel_requested(job["id"]))
            cancelled = store.request_cancel(job["id"], self.account)
            self.assertEqual(cancelled["status"], "cancelled")
            self.assertEqual(store.request_cancel(job["id"], self.account), cancelled)
            self.assertTrue(store.cancel_requested(job["id"]))
            self.assertFalse(store.start(job["id"], run_id="late-worker"))
            self.assertFalse(store.update(job["id"], status="running"))
            self.assertFalse(store.update(job["id"], status="failed", error="late error"))
            self.assertTrue(store.finish_cancel(job["id"]))
            self.assertEqual(store.get(job["id"], self.account), cancelled)
        finally:
            store.release(job["id"], lease)

    def test_running_cancel_prevents_publish_and_late_progress_or_failure(self):
        worker, caller = self.store(), self.store()
        job = self.job()
        lease = worker.create(job)
        publish = Mock()
        try:
            self.assertTrue(worker.start(job["id"], count=31, total_count=100))
            self.assertFalse(worker.start(job["id"]))
            cancelling = caller.request_cancel(job["id"], self.account)
            self.assertEqual((cancelling["status"], cancelling["count"]), ("cancelling", 31))
            self.assertEqual(caller.request_cancel(job["id"], self.account), cancelling)
            with patch.object(worker, "_recover_pending", side_effect=AssertionError("must not recover at checkpoints")):
                self.assertTrue(worker.cancel_requested(job["id"]))
            self.assertFalse(worker.publish(job["id"], publish, count=100, path="unused"))
            publish.assert_not_called()
            self.assertFalse(worker.update(job["id"], status="completed", count=100))
            self.assertFalse(worker.update(job["id"], status="failed", error="late failure"))
            self.assertFalse(worker.update(job["id"], count=40))
            self.assertEqual(caller.get(job["id"], self.account)["status"], "cancelling")
            self.assertTrue(worker.finish_cancel(job["id"]))
            self.assertTrue(worker.finish_cancel(job["id"]))
            final = caller.get(job["id"], self.account)
            self.assertEqual((final["status"], final["count"]), ("cancelled", 31))
            self.assertNotIn("error", final)
            self.assertNotIn("path", final)
        finally:
            worker.release(job["id"], lease)

    def test_publish_and_cancel_are_serialized_across_store_instances(self):
        worker, caller = self.store(), self.store()
        job = self.job()
        lease = worker.create(job)
        entered, release, cancelling = Event(), Event(), Event()
        published = []

        def publish():
            entered.set()
            if not release.wait(5):
                raise TimeoutError("synthetic publish was not released")
            published.append(job["id"])

        def cancel():
            cancelling.set()
            return caller.request_cancel(job["id"], self.account)

        try:
            worker.start(job["id"])
            with ThreadPoolExecutor(max_workers=2) as pool:
                complete = pool.submit(worker.publish, job["id"], publish, count=12, path="synthetic.txt")
                try:
                    self.assertTrue(entered.wait(3))
                    cancelled = pool.submit(cancel)
                    self.assertTrue(cancelling.wait(3))
                finally:
                    release.set()
                self.assertTrue(complete.result(timeout=5))
                self.assertEqual(cancelled.result(timeout=5)["status"], "completed")
            self.assertEqual(published, [job["id"]])
            self.assertFalse(worker.finish_cancel(job["id"]))
            self.assertFalse(worker.cancel_requested(job["id"]))
            self.assertFalse(worker.update(job["id"], status="failed", error="too late"))
            self.assertTrue(worker.update(job["id"], export_account_name="cached download name"))
            final = caller.get(job["id"], self.account)
            self.assertEqual((final["status"], final["count"], final["path"]), ("completed", 12, "synthetic.txt"))
        finally:
            release.set()
            worker.release(job["id"], lease)

    def test_publish_failure_rolls_back_status_and_can_then_be_cancelled(self):
        store = self.store()
        job = self.job()
        lease = store.create(job)
        try:
            store.start(job["id"])
            with self.assertRaisesRegex(OSError, "synthetic rename failure"):
                store.publish(job["id"], Mock(side_effect=OSError("synthetic rename failure")), count=12)
            self.assertEqual(store.get(job["id"], self.account)["status"], "running")
            self.assertEqual(store.request_cancel(job["id"], self.account)["status"], "cancelling")
            self.assertTrue(store.finish_cancel(job["id"]))
        finally:
            store.release(job["id"], lease)

    def test_restart_recovers_abandoned_cancellation_even_with_a_leftover_artifact(self):
        worker, reader = self.store(), self.store()
        job = self.job()
        lease = worker.create(job)
        try:
            worker.start(job["id"], count=7)
            worker.request_cancel(job["id"], self.account)
            self.assertEqual(reader.get(job["id"], self.account)["status"], "cancelling")
            target = self.root / ("20260114-" + job["id"]) / "chat.txt"
            target.parent.mkdir()
            target.write_text("synthetic abandoned output", encoding="utf-8")
        finally:
            # Closing without the normal release simulates a dead owner's OS
            # handle cleanup, leaving the unlocked lease file for recovery.
            lease.close()
        recovered = self.store().get(job["id"], self.account)
        self.assertEqual((recovered["status"], recovered["count"]), ("cancelled", 7))
        self.assertNotIn("path", recovered)
        self.assertFalse(worker._lease_file(job["id"]).exists())

    def test_cancelling_worker_still_occupies_capacity_until_cleanup_finishes(self):
        store = self.store()
        active = []
        try:
            for _ in range(8):
                job = self.job()
                active.append((job["id"], store.create(job)))
            first = active[0][0]
            store.start(first)
            store.request_cancel(first, self.account)
            with self.assertRaises(ExportQueueFull):
                self.store().create(self.job())
            store.finish_cancel(first)
            replacement = self.job()
            active.append((replacement["id"], store.create(replacement)))
        finally:
            for job_id, lease in active:
                store.update(job_id, status="failed")
                store.release(job_id, lease)

    def test_failed_job_is_unchanged_by_cancel_or_late_completion(self):
        store = self.store()
        job = self.job()
        lease = store.create(job)
        try:
            store.update(job["id"], status="failed", error="original error")
            failed = store.get(job["id"], self.account)
            self.assertEqual(store.request_cancel(job["id"], self.account), failed)
            publish = Mock()
            self.assertFalse(store.publish(job["id"], publish))
            publish.assert_not_called()
            self.assertFalse(store.finish_cancel(job["id"]))
            self.assertEqual(store.get(job["id"], self.account), failed)
        finally:
            store.release(job["id"], lease)
