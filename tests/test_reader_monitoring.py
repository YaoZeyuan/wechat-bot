import asyncio
import os
import tempfile
import threading
import unittest
from contextlib import ExitStack
from pathlib import Path
from unittest.mock import Mock, patch

from fastapi import HTTPException

from server import reader
from server.automation import Automation, GroupLimitError, MAX_MONITORED_GROUPS
from server.ciphertalk import SourceError
from server.local_accounts import ReaderProfile


class ReaderMonitoringTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        root = Path(self.stack.enter_context(tempfile.TemporaryDirectory()))
        self.bot = Automation(root / "automation.db")
        self.bot.set_group_monitoring("fixture@chatroom", "测试群", True)
        self.stack.enter_context(patch.object(reader, "automation", self.bot))
        self.stack.enter_context(patch.object(reader, "profile_path", root / "reader-profile.json"))
        self.stack.enter_context(patch.dict(os.environ, {"WECHAT_BOT_POLL": "0"}))
        self.state = {
            "enabled": False, "running": False, "error": None,
            "last_success_at": None, "interval_seconds": 5,
        }
        self.stack.enter_context(patch.object(reader, "reader_status", self.state))
        self.stack.enter_context(patch.object(reader, "monitoring_generation", 0))
        self.stack.enter_context(patch.object(reader, "monitoring_control_lock", threading.Lock()))
        self.stack.enter_context(patch.object(reader, "monitoring_wake", None))

    async def test_start_resets_old_success_and_interval_save_preserves_observed_state(self):
        self.state.update(last_success_at="2026-01-01T00:00:00+00:00", error="旧错误")
        started = await reader.set_status(reader.MonitoringSettings(enabled=True))
        self.assertIsNone(started["last_success_at"])
        self.assertIsNone(started["error"])
        self.assertTrue(self.bot.monitoring_enabled())
        self.state.update(last_success_at="2026-01-02T00:00:00+00:00", error="读取失败")
        adjusted = await reader.set_status(reader.MonitoringSettings(enabled=True, interval_seconds=7))
        self.assertEqual(adjusted["last_success_at"], "2026-01-02T00:00:00+00:00")
        self.assertEqual(adjusted["error"], "读取失败")
        self.assertEqual(self.bot.monitoring_interval(), 7)

    async def test_cannot_start_without_an_enabled_group(self):
        self.bot.set_group_monitoring("fixture@chatroom", "测试群", False)
        with self.assertRaises(HTTPException) as failure:
            await reader.set_status(reader.MonitoringSettings(enabled=True))
        self.assertEqual(failure.exception.status_code, 409)
        self.assertFalse(self.state["enabled"])
        self.assertFalse(self.bot.monitoring_enabled())

    async def test_one_second_polling_waits_for_the_previous_read(self):
        self.bot.set_monitoring(True, 1)
        entered, release, ran_again = threading.Event(), threading.Event(), threading.Event()

        def poll(generation):
            if entered.is_set():
                ran_again.set()
            else:
                entered.set()
                if not release.wait(4):
                    raise AssertionError("测试轮询没有释放")
            return True

        with patch.object(reader, "poll_once", side_effect=poll):
            async with reader.reader_lifespan(None):
                try:
                    await self.wait_until(entered.is_set)
                    await asyncio.sleep(1.05)
                    self.assertEqual(reader.status()["interval_seconds"], 1)
                    self.assertFalse(ran_again.is_set())
                    release.set()
                    await self.wait_until(ran_again.is_set)
                finally:
                    release.set()

    async def wait_until(self, condition):
        async def wait():
            while not condition():
                await asyncio.sleep(0.005)
        await asyncio.wait_for(wait(), 2)

    async def check_superseded_poll(self, first_failure=False):
        self.bot.set_monitoring(True, 100)
        first_entered, first_release = threading.Event(), threading.Event()
        second_entered, second_release = threading.Event(), threading.Event()
        calls = 0

        def poll(generation):
            nonlocal calls
            calls += 1
            if calls == 1:
                first_entered.set()
                if not first_release.wait(3):
                    raise AssertionError("Timed out releasing first poll")
                if first_failure:
                    raise SourceError("旧一轮读取失败")
            else:
                second_entered.set()
                if not second_release.wait(3):
                    raise AssertionError("Timed out releasing second poll")
            return True

        with patch.object(reader, "poll_once", side_effect=poll):
            async with reader.reader_lifespan(None):
                try:
                    await self.wait_until(first_entered.is_set)
                    self.assertTrue(reader.status()["running"])
                    await reader.set_status(reader.MonitoringSettings(enabled=False))
                    await reader.set_status(reader.MonitoringSettings(enabled=True))
                    first_release.set()
                    await self.wait_until(second_entered.is_set)
                    # An old success or exception cannot overwrite the restarted listener.
                    self.assertIsNone(reader.status()["last_success_at"])
                    self.assertIsNone(reader.status()["error"])
                    second_release.set()
                    await self.wait_until(lambda: self.state["last_success_at"] is not None)
                    self.assertFalse(reader.status()["running"])
                    self.assertTrue(reader.status()["enabled"])
                    await reader.set_status(reader.MonitoringSettings(enabled=False))
                finally:
                    first_release.set()
                    second_release.set()

    async def test_old_poll_success_cannot_mark_restarted_listener_healthy(self):
        await self.check_superseded_poll()

    async def test_old_poll_error_cannot_fail_restarted_listener(self):
        await self.check_superseded_poll(first_failure=True)

    async def test_switch_account_clears_old_status_without_starting_listener(self):
        old = ReaderProfile(account="wxid_old", database_path="old/db_storage")
        new = ReaderProfile(account="wxid_new", database_path="new/db_storage")
        self.state.update(last_success_at="2026-01-01T00:00:00+00:00", error="旧账号错误")
        with patch.object(reader, "local_account_choices", return_value=([old, new], old)), \
                patch.object(Path, "is_dir", return_value=True), \
                patch.object(reader, "save_account_selection") as save, \
                patch.object(reader, "update_cached_account", return_value=new):
            self.assertEqual(reader.choose_local_account(new), new)
            save.assert_called_once_with(new)
        self.assertIsNone(self.state["last_success_at"])
        self.assertIsNone(self.state["error"])
        self.assertFalse(self.state["enabled"])
        self.assertFalse(self.bot.monitoring_enabled())

    async def test_switch_waits_for_inflight_reads_and_persisted_stop(self):
        old = ReaderProfile(account="wxid_old", database_path="old/db_storage")
        new = ReaderProfile(account="wxid_new", database_path="new/db_storage")
        with patch.object(reader, "local_account_choices", return_value=([old, new], old)), \
                patch.object(reader, "local_account_status", return_value={}), \
                patch.object(reader, "save_account_selection") as save:
            for enabled, running, persisted in ((True, False, False), (False, True, False), (False, False, True)):
                with self.subTest(enabled=enabled, running=running, persisted=persisted):
                    self.state.update(enabled=enabled, running=running)
                    self.bot.set_monitoring(persisted)
                    with self.assertRaises(HTTPException) as failure:
                        reader.choose_local_account(new)
                    self.assertEqual(failure.exception.status_code, 409)
            save.assert_not_called()

    async def test_poll_stops_remaining_groups_when_generation_changes(self):
        self.bot.set_group_monitoring("other@chatroom", "另一个测试群", True)
        self.state["enabled"] = True
        source = Mock(account="fixture", root=Path("fixture/db_storage"))

        def stop_and_restart(*args):
            reader.update_monitoring(reader.MonitoringSettings(enabled=False))
            reader.update_monitoring(reader.MonitoringSettings(enabled=True))

        with patch.object(reader, "history_source", return_value=source), \
                patch.object(reader, "poll_group", side_effect=stop_and_restart) as poll:
            self.assertFalse(reader.poll_once())
            self.assertEqual(poll.call_count, 1)


class MonitoredGroupLimitTests(unittest.TestCase):
    def test_fifty_enabled_groups_survive_reopening_and_limit_is_enforced(self):
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / "automation.db"
            bot = Automation(path)
            for number in range(MAX_MONITORED_GROUPS):
                bot.set_group_monitoring(f"{number:02}@chatroom", f"群 {number}", True)
            reopened = Automation(path)
            self.assertEqual(sum(group["enabled"] for group in reopened.monitored_groups()), 50)
            with self.assertRaises(GroupLimitError):
                reopened.set_group_monitoring("extra@chatroom", "额外群", True)
            reopened.set_group_monitoring("00@chatroom", "群 0", False)
            reopened.set_group_monitoring("extra@chatroom", "额外群", True)
            persisted = Automation(path).monitored_groups()
            self.assertEqual(sum(group["enabled"] for group in persisted), 50)
            self.assertFalse(next(group for group in persisted if group["group_id"] == "00@chatroom")["enabled"])


if __name__ == "__main__":
    unittest.main()
