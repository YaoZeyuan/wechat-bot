import json
import sqlite3
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
from threading import Barrier
from unittest.mock import patch

from server import global_ai, group_plugins, reader
from server.automation import Automation
from server.config_store import ConfigStore, MIGRATION
from server.plugin.ai_chat import RouteUpdate


ROUTE = {"base_url": "https://fixture.invalid/v1", "prefixes": ["fixture"], "strip_prefixes": [],
         "model": {"id": "fixture-model"}, "timeout_seconds": 12}


class ConfigStoreTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "automation.db"
        self.legacy = self.path.parent / "local-data"
        self.legacy.mkdir()
        self.bot = Automation(self.path)
        self.patch = patch.object(reader, "automation", self.bot)
        self.patch.start()
        self.addCleanup(self.patch.stop)

    def write(self, name, value):
        (self.legacy / name).write_text(json.dumps(value, ensure_ascii=False), encoding="utf-8-sig")

    def plugin(self, group, plugin="chat_trial"):
        return next(item for item in reader.list_group_plugins(group) if item["id"] == plugin)

    def test_import_preserves_inheritance_legacy_switches_and_new_writes_across_restart(self):
        groups = ["a@chatroom", "b@chatroom"]
        # Leave the connection open so the pre-migration snapshot must include WAL pages.
        db = sqlite3.connect(self.path)
        self.addCleanup(db.close)
        self.assertEqual(db.execute("PRAGMA journal_mode=WAL").fetchone()[0], "wal")
        with db:
            db.execute("CREATE TABLE group_plugins (group_id TEXT, plugin_id TEXT, enabled INTEGER, PRIMARY KEY(group_id,plugin_id))")
            db.executemany("INSERT INTO group_plugins VALUES (?, 'chat_trial', ?)", zip(groups, (1, 0)))
        self.write("group-plugins.json", {
            "_defaults": {"chat_trial": {"enabled": False, "trial_prompt": "默认规则"}},
            "_robot_wxid": "fixture-bot",
            groups[1]: {"chat_trial": {"enabled": True, "trial_prompt": "本群规则"}, "ai_chat_routes": {"route": ROUTE}},
        })
        self.write("global-ai.json", {"model": "default-test", "api_key": "fixture-default"})
        self.write("trial-ai.json", {"api_key": "fixture-trial"})
        for group in groups:
            self.bot.set_group_monitoring(group, group, True)
        self.assertEqual(reader.get_robot_account(), {"wxid": "fixture-bot"})
        self.assertEqual(group_plugins.ai_routes(groups[1], store=self.bot.settings), {"route": ROUTE})
        self.assertTrue(all(self.plugin(group)["enabled"] for group in groups))
        self.assertEqual([self.plugin(group)["trial_prompt"] for group in groups], ["默认规则", "本群规则"])
        reader.update_plugin_defaults("chat_trial", group_plugins.Defaults(trial_prompt="更新默认值"))
        reader.set_robot_account(reader.RobotSettings(wxid="new-bot"))
        self.assertEqual(reader.get_trial_ai()["model"], "qwen3.7-flash")
        reader.set_global_ai(global_ai.Settings(model="new-default", api_key=""))
        reader.set_trial_ai(global_ai.Settings(model="new-trial", api_key=""))
        self.write("global-ai.json", {"api_key": "modified-after-import"})
        with patch.object(reader, "automation", Automation(self.path)):
            self.assertEqual(reader.get_global_ai()["api_key"], "fixture-default")
            self.assertEqual(reader.get_trial_ai()["api_key"], "fixture-trial")
            self.assertEqual(reader.get_global_ai()["model"], "new-default")
            self.assertEqual(reader.get_trial_ai()["model"], "new-trial")
            self.assertEqual(reader.get_robot_account()["wxid"], "new-bot")
            self.assertEqual([self.plugin(group)["trial_prompt"] for group in groups], ["更新默认值", "本群规则"])
        copies = list((self.legacy / "config-backups").iterdir())
        self.assertEqual(len(copies), 1)
        self.assertEqual({p.name for p in copies[0].iterdir()},
                         {"automation.db", "global-ai.json", "trial-ai.json", "group-plugins.json"})
        self.assertEqual(json.loads((copies[0] / "global-ai.json").read_text(encoding="utf-8-sig"))["model"], "default-test")
        with closing(sqlite3.connect(copies[0] / "automation.db")) as old:
            self.assertEqual(old.execute("SELECT COUNT(*) FROM group_plugins").fetchone(), (2,))
            self.assertIsNone(old.execute("SELECT name FROM sqlite_master WHERE name='plugin_defaults'").fetchone())

    def test_invalid_old_source_is_actionable_without_leaking_values_and_can_be_repaired(self):
        self.write("group-plugins.json", {"_robot_wxid": "fixture"})
        self.write("trial-ai.json", {"provider": "sensitive-invalid-value", "api_key": "fixture-secret"})
        with self.assertRaises(ValueError) as failure:
            self.bot.monitored_groups()
        self.assertIn("trial-ai.json", str(failure.exception))
        self.assertNotIn("sensitive-invalid-value", str(failure.exception))
        self.assertNotIn("fixture-secret", str(failure.exception))
        with closing(sqlite3.connect(self.path)) as db:
            self.assertIsNone(db.execute("SELECT name FROM sqlite_master WHERE name='robot_identity'").fetchone())
        self.write("trial-ai.json", {})
        self.assertEqual(reader.get_robot_account()["wxid"], "fixture")
        self.assertEqual(reader.get_global_ai()["model"], "")

    def test_database_failure_after_some_inserts_rolls_back_all_configuration_and_the_marker(self):
        self.write("group-plugins.json", {"_robot_wxid": "fixture"})
        self.write("global-ai.json", {"model": "fixture-model"})
        with closing(sqlite3.connect(self.path)) as db:
            def fail_one_insert(action, table, *unused):
                if action == sqlite3.SQLITE_INSERT and table == "model_connections":
                    return sqlite3.SQLITE_DENY
                return sqlite3.SQLITE_OK

            db.set_authorizer(fail_one_insert)
            with self.assertRaises(sqlite3.DatabaseError):
                self.bot.settings.ensure(db)
            db.set_authorizer(None)
            self.assertEqual(db.execute("SELECT count(*) FROM sqlite_master WHERE type='table'").fetchone()[0], 0)
            self.bot.settings.ensure(db)
            self.assertEqual(db.execute("SELECT wxid FROM robot_identity").fetchone()[0], "fixture")

    def test_simultaneous_first_reads_import_once_and_simultaneous_patches_merge(self):
        group = "a@chatroom"
        self.write("group-plugins.json", {"_robot_wxid": "fixture"})
        start = Barrier(3)

        def initialize(_):
            start.wait(timeout=5)
            return group_plugins.robot_wxid(store=ConfigStore(self.path))

        with ThreadPoolExecutor(3) as pool:
            self.assertEqual(list(pool.map(initialize, range(3))), ["fixture"] * 3)
        self.assertEqual(len(list((self.legacy / "config-backups").iterdir())), 1)
        self.bot.set_group_monitoring(group, group, False)
        start = Barrier(2)

        def update(fields):
            start.wait(timeout=5)
            return group_plugins.save(group, "chat_trial", group_plugins.Settings(enabled=True, **fields),
                                      store=ConfigStore(self.path))

        with ThreadPoolExecutor(2) as pool:
            self.assertEqual(list(pool.map(update, ({"trial_limit": 73}, {"trial_prompt": "群规"}))), [True, True])
        result = self.plugin(group)
        self.assertEqual((result["trial_limit"], result["trial_prompt"]), (73, "群规"))
        with self.bot.database() as db:
            self.assertEqual(db.execute("SELECT count(*) FROM automation_migrations WHERE name=?", (MIGRATION,)).fetchone()[0], 1)

    def test_group_deletion_rolls_back_together_and_removed_groups_cannot_be_resurrected_by_late_saves(self):
        group = "a@chatroom"
        self.bot.set_group_monitoring(group, group, False)
        settings = group_plugins.Settings(enabled=True, trial_prompt="群规")
        route = RouteUpdate.model_validate(ROUTE)
        group_plugins.save(group, "chat_trial", settings, store=self.bot.settings)
        group_plugins.save_ai_route(group, "route", route, store=self.bot.settings)
        with self.bot.database() as db:
            db.execute("CREATE TRIGGER reject_delete BEFORE DELETE ON group_model_routes "
                       "BEGIN SELECT RAISE(ABORT, 'fixture failure'); END")
        with self.assertRaises(sqlite3.IntegrityError):
            self.bot.delete_monitored_group(group)
        self.assertEqual(self.bot.monitored_groups()[0]["group_id"], group)
        self.assertEqual(self.plugin(group)["trial_prompt"], "群规")
        with self.bot.database() as db:
            db.execute("DROP TRIGGER reject_delete")
        self.assertTrue(self.bot.delete_monitored_group(group))
        self.assertFalse(group_plugins.save(group, "chat_trial", settings, store=self.bot.settings))
        self.assertFalse(group_plugins.save_ai_route(group, "route", route, store=self.bot.settings))
        self.assertEqual(self.bot.settings.plugin_data(group)[group], {"ai_chat_routes": {}})


if __name__ == "__main__":
    unittest.main()
