import json
import shutil
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from server.business_logs import BusinessLog
from server.config_store import ConfigStore
from server.reply import MessageEvent
from server import business_logs, runtime_logs
from server.workspace_plugins import PluginError, PluginSettings, dispatch_matching, execute, inventory, write_settings


ACCOUNT = "a" * 24
GROUP = "fixture@chatroom"


class WorkspacePluginTests(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name).resolve()
        self.local_data = root / "local-data"
        self.plugin_dir = self.local_data / "plugins"
        example = Path(__file__).resolve().parents[1] / "plugins/example_receipt"
        shutil.copytree(example, self.plugin_dir / "example_receipt")
        self.plugins, issues = inventory(self.plugin_dir)
        self.assertEqual(issues, [])
        self.plugin = self.plugins["example_receipt"]
        self.store = ConfigStore(root / "automation.db")

    def message(self, text="生成回执", message_id="message_0:7"):
        return MessageEvent(group_id=GROUP, message_id=message_id, sender_id="fixture-user", timestamp_ms=1000, text=text)

    def test_preview_publishes_text_file_and_stable_jsonl_with_phone_offline(self):
        event = self.message()
        result = execute(self.local_data, self.plugin, ACCOUNT, event, {"heading": "合成回执"}, preview=True)
        path = Path(result["path"])
        operations = [json.loads(line) for line in (path / "tasks.jsonl").read_text(encoding="utf-8").splitlines()]
        self.assertEqual(operations, result["operations"])
        self.assertEqual([item["type"] for item in operations], ["text", "file"])
        self.assertEqual(operations[0]["text"], "合成回执已生成。")
        self.assertEqual(operations[1]["attachment"]["media_type"], "text/plain")
        content = (path / operations[1]["attachment"]["path"]).read_text(encoding="utf-8")
        self.assertIn(event.message_id, content)
        self.assertEqual(execute(self.local_data, self.plugin, ACCOUNT, event, {}, preview=True), result)
        empty = execute(self.local_data, self.plugin, ACCOUNT, self.message("回执无操作", "2"), {}, preview=True)
        self.assertEqual(empty["operations"], [])
        self.assertEqual(execute(self.local_data, self.plugin, ACCOUNT, self.message("不触发", "3"), {}, preview=True)["matched_trigger"], None)
        self.assertFalse((self.local_data / "plugin-runs").exists())

    def test_enabled_plugin_is_group_and_account_scoped_and_never_republishes(self):
        write_settings(self.store, self.plugins, ACCOUNT, GROUP, "example_receipt", PluginSettings(enabled=True))
        event = self.message()
        dispatch_matching(self.local_data, self.store, "b" * 24, event)
        dispatch_matching(self.local_data, self.store, ACCOUNT, event.model_copy(update={"group_id": "other@chatroom"}))
        self.assertFalse((self.local_data / "plugin-runs").exists())
        dispatch_matching(self.local_data, self.store, ACCOUNT, event)
        dispatch_matching(self.local_data, self.store, ACCOUNT, event)
        batches = list((self.local_data / "plugin-runs").iterdir())
        self.assertEqual(len(batches), 1)
        write_settings(self.store, self.plugins, ACCOUNT, GROUP, "example_receipt", PluginSettings(enabled=False))
        dispatch_matching(self.local_data, self.store, ACCOUNT, self.message(message_id="message_0:8"))
        self.assertEqual(list((self.local_data / "plugin-runs").iterdir()), batches)

    def test_two_identical_timeouts_can_be_traced_independently_and_bad_output_fails(self):
        manifest, path = self.plugin
        source = path / manifest.entry
        source.write_text("import time\ntime.sleep(3)\n", encoding="utf-8")
        short = (manifest.model_copy(update={"timeout_seconds": 1}), path)
        with patch.object(business_logs, "_store", BusinessLog(self.local_data / "logs")):
            for number in (10, 11):
                with self.assertRaisesRegex(PluginError, "插件超时"):
                    execute(self.local_data, short, ACCOUNT, self.message(message_id=f"message_0:{number}"), {}, preview=True)
            errors = runtime_logs.list_events(source="business", failed_only=True)["items"]
            self.assertEqual(len(errors), 2)
            recent = runtime_logs.business_run(errors[0]["run_id"])["items"]
            request = next(event for event in recent if event["event"] == "plugin.preview.request")
            payload = json.loads(runtime_logs.business_payload(request["id"])["text"])
            self.assertEqual(payload["event"]["message_id"], "message_0:11")
            self.assertNotEqual(errors[0]["run_id"], errors[1]["run_id"])
        for output in ('{"operations":[{"type":"file","path":"../other.txt"}]}', '{"operations":[{"type":"invalid"}]}'):
            with self.subTest(output=output):
                source.write_text(f"print({output!r})\n", encoding="utf-8")
                with self.assertRaises(PluginError):
                    execute(self.local_data, self.plugin, ACCOUNT, self.message(), {}, preview=True)
        self.assertEqual(list((self.local_data / "plugin-previews").iterdir()), [])
