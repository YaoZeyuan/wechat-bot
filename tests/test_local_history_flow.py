import asyncio
import hashlib
import io
import json
import os
import struct
import sys
import tempfile
import threading
import unittest
import zlib
from contextlib import closing, redirect_stderr, redirect_stdout
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import Path
from unittest.mock import Mock, patch
from urllib.parse import urlsplit

from fastapi import FastAPI
from sqlcipher3 import dbapi2

from server import export_history, reader, recent_history, wechat_keys
from server.automation import Automation
from server.ciphertalk import SourceError


CHAT = "history-fixture@chatroom"
CHAT_HASH = hashlib.md5(CHAT.encode(), usedforsecurity=False).hexdigest()
STAMP = int(datetime(2026, 6, 3, 12).timestamp())


def fixture_png(color):
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))

    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 1, 1, 8, 0, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(bytes([0, color]))) + chunk(b"IEND", b""))


class LocalHistoryFlowTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.data = self.root / "local-data"
        self.accounts = self.root / "xwechat_files"
        self.accounts.mkdir()
        environment = patch.dict(os.environ, {"WECHAT_DATA_DIR": str(self.accounts)})
        state = patch.object(reader, "profile_path", self.data / "reader-profile.json")
        test_automation = patch.object(reader, "automation", Automation(self.root / "automation.db"))
        for replacement in (environment, state, test_automation):
            replacement.start()
            self.addCleanup(replacement.stop)
        key_refresh = patch.object(reader, "refresh_local_keys", return_value={
            "accounts": [], "checked_databases": 0, "recovered_databases": 0, "scanned": False, "note": "",
        })
        self.key_refresh = key_refresh.start()
        self.addCleanup(key_refresh.stop)
        account_status = patch.object(reader, "local_account_status", return_value={})
        self.account_status = account_status.start()
        self.addCleanup(account_status.stop)
        image_keys = patch.object(reader, "ensure_image_keys", return_value={})
        image_keys.start()
        self.addCleanup(image_keys.stop)
        self.app = FastAPI()
        self.app.include_router(reader.router)

    def make_account(self, account, seed):
        owner = self.accounts / account
        db_path = owner / "db_storage" / "message" / "message_0.db"
        db_path.parent.mkdir(parents=True)
        image = fixture_png(seed)
        digest = hashlib.md5(image, usedforsecurity=False).hexdigest()
        image_path = owner / "msg" / "attach" / CHAT_HASH / "2026-06" / "Img" / (digest + "_h.dat")
        image_path.parent.mkdir(parents=True)
        image_path.write_bytes(image)

        key = bytes([seed] * 32)
        salt = bytes([seed + 1] * 16)
        with closing(dbapi2.connect(db_path)) as db:
            db.execute(f"""PRAGMA key = "x'{(key + salt).hex()}'" """)
            db.execute("PRAGMA cipher_compatibility=4")
            db.execute("CREATE TABLE Name2Id(user_name TEXT)")
            db.executemany("INSERT INTO Name2Id VALUES (?)", [(CHAT,), ("fixture-member",)])
            db.execute(f'CREATE TABLE "Msg_{CHAT_HASH}" (local_id INTEGER PRIMARY KEY, local_type INTEGER, '
                       'create_time INTEGER, sort_seq INTEGER, real_sender_id INTEGER, message_content TEXT)')
            for number in range(1, 8):
                content = f'<msg><img md5="{digest}"/></msg>' if number == 7 else f"{account} text {number}"
                db.execute(f'INSERT INTO "Msg_{CHAT_HASH}" VALUES (?, ?, ?, ?, 2, ?)',
                           (number, 3 if number == 7 else 1, STAMP + number, number, content))
            db.commit()
        manifest = self.data / account / "database-keys.json"
        manifest.parent.mkdir(parents=True)
        manifest.write_text(json.dumps({"message/message_0.db": {"enc_key": key.hex(), "salt": salt.hex()}}))
        return image

    def add_contacts(self, account, seed):
        path = self.accounts / account / "db_storage" / "contact" / "contact.db"
        path.parent.mkdir()
        key, salt = bytes([seed] * 32), bytes([seed + 1] * 16)
        with closing(dbapi2.connect(path)) as db:
            db.execute(f"""PRAGMA key = "x'{(key + salt).hex()}'" """)
            db.execute("PRAGMA cipher_compatibility=4")
            db.execute("CREATE TABLE contact(username TEXT, nick_name TEXT, remark TEXT)")
            db.executemany("INSERT INTO contact VALUES (?, ?, '')", [
                (account, "本人"), ("fixture-member", "成员"), (CHAT, "测试群"),
            ])
            db.commit()
        manifest = self.data / account / "database-keys.json"
        entries = json.loads(manifest.read_text())
        entries["contact/contact.db"] = {"enc_key": key.hex(), "salt": salt.hex()}
        manifest.write_text(json.dumps(entries))

    def add_sessions(self, account, seed):
        path = self.accounts / account / "db_storage" / "session" / "session.db"
        path.parent.mkdir()
        key, salt = bytes([seed] * 32), bytes([seed + 1] * 16)
        with closing(dbapi2.connect(path)) as db:
            db.execute(f"""PRAGMA key = "x'{(key + salt).hex()}'" """)
            db.execute("CREATE TABLE SessionTable(username TEXT, last_timestamp INTEGER, sort_timestamp INTEGER)")
            db.execute("INSERT INTO SessionTable VALUES (?, ?, ?)", (CHAT, STAMP, STAMP))
            db.commit()
        manifest = self.data / account / "database-keys.json"
        entries = json.loads(manifest.read_text())
        entries["session/session.db"] = {"enc_key": key.hex(), "salt": salt.hex()}
        manifest.write_text(json.dumps(entries))

    def request(self, method, url, body=None):
        parts = urlsplit(url)
        scope = {"type": "http", "asgi": {"version": "3.0", "spec_version": "2.4"},
                 "http_version": "1.1", "method": method,
                 "path": parts.path, "query_string": parts.query.encode(), "scheme": "http",
                 "headers": [(b"content-type", b"application/json")] if body is not None else []}
        events = []
        request_sent = False

        async def receive():
            nonlocal request_sent
            if not request_sent:
                request_sent = True
                return {"type": "http.request", "body": json.dumps(body).encode() if body is not None else b""}
            await asyncio.Event().wait()

        async def send(event):
            events.append(event)

        async def run():
            await asyncio.wait_for(self.app(scope, receive, send), timeout=20)

        asyncio.run(run())
        response = next(event for event in events if event["type"] == "http.response.start")
        data = b"".join(event.get("body", b"") for event in events)
        if dict(response["headers"]).get(b"content-type", b"").startswith(b"application/json"):
            data = json.loads(data)
        return response["status"], data

    def test_main_service_removed_legacy_key_and_configuration_routes(self):
        from server import main

        paths = [
            ("POST", "/api/reader/key/extract"),
            ("POST", "/api/reader/key/scan/database"),
            ("POST", "/api/reader/key/scan/image"),
            ("GET", "/api/reader/key/progress"),
            ("POST", "/api/reader/probe"),
            ("POST", "/api/reader/accounts/pick-directory"),
            ("POST", "/api/reader/accounts"),
            ("GET", "/api/reader/profile"),
            ("GET", "/api/reader/account-selection"),
            ("PUT", "/api/reader/account-selection"),
        ]
        with patch.object(self, "app", main.app), patch.object(main, "request_log"), \
                patch.dict(os.environ, {"WECHAT_BOT_KEY_EXTRACTION": "1"}), \
                patch("subprocess.run", side_effect=AssertionError("Removed endpoints must not launch tools")):
            for method, path in paths:
                with self.subTest(method=method, path=path):
                    self.assertEqual(self.request(method, path, {} if method != "GET" else None)[0], 404)
        self.key_refresh.assert_not_called()

    def test_main_service_reuses_manifests_for_history_images_and_rejects_stale_account(self):
        from server import main

        image = self.make_account("wxid_first", 31)
        self.add_contacts("wxid_first", 41)
        with patch.object(self, "app", main.app), patch.object(main, "request_log"), \
                patch.object(reader, "refresh_local_keys", wraps=wechat_keys.refresh_local_keys), \
                patch.object(wechat_keys, "active_account_paths", return_value=set()), \
                patch.object(wechat_keys, "scan_processes", side_effect=AssertionError("Cached keys must be reused")):
            status, initialization = self.request("POST", "/api/reader/local-keys/refresh")
            self.assertEqual(status, 200)
            self.assertEqual(initialization["checked_databases"], 2)
            self.assertEqual(initialization["recovered_databases"], 0)
            self.assertFalse(initialization["scanned"])
            status, history = self.request("GET", f"/api/reader/history/messages?session_id={CHAT}&limit=2")
            self.assertEqual(status, 200)
            self.assertEqual([row["messageId"] for row in history["items"]], ["message_0:7", "message_0:6"])
            self.assertEqual(history["items"][1]["text"], "wxid_first text 6")
            self.assertEqual(history["warnings"], [])
            self.assertEqual(history["items"][0]["image"]["status"], "original")
            image_url = history["items"][0]["image"]["url"]
            self.assertEqual(self.request("GET", image_url), (200, image))

            self.make_account("wxid_second", 32)
            self.add_contacts("wxid_second", 42)
            _, choices = self.request("POST", "/api/reader/local-accounts/refresh")
            other = next(item for item in choices["items"] if item["account"] == "wxid_second")
            self.assertEqual(self.request("PUT", "/api/reader/local-account", other)[0], 200)
            self.assertEqual(self.request("GET", image_url)[0], 409)
            status, current = self.request("GET", f"/api/reader/history/messages?session_id={CHAT}&limit=2")
            self.assertEqual(status, 200)
            self.assertEqual(current["items"][1]["text"], "wxid_second text 6")

    def test_default_export_initializes_and_reads_selected_local_account(self):
        self.make_account("wxid_first", 51)
        self.add_contacts("wxid_first", 61)
        self.make_account("wxid_second", 52)
        self.add_contacts("wxid_second", 62)
        _, choices = self.request("GET", "/api/reader/local-accounts")
        other = next(item for item in choices["items"] if item["account"] == "wxid_second")
        self.assertEqual(self.request("PUT", "/api/reader/local-account", other)[0], 200)
        output = self.root / "current-account.jsonl"
        with patch.object(sys, "argv", ["export-history", "--group", CHAT, "--output", str(output)]), \
                redirect_stdout(io.StringIO()):
            export_history.main()
        rows = [json.loads(line) for line in output.read_text(encoding="utf-8").splitlines()]
        self.assertEqual(len(rows), 6)
        self.assertTrue(all(row["text"].startswith("wxid_second text ") for row in rows))
        self.key_refresh.assert_called_once()

    def test_background_polling_uses_selected_history_source_and_account_cursor(self):
        source = Mock(account="wxid_selected", root=self.accounts / "wxid_selected" / "db_storage")
        reader.automation.set_group_monitoring(CHAT, "测试群", True)
        with patch.object(reader, "history_source", return_value=source) as history_source, \
                patch.object(reader, "reader_status", {"enabled": True}), \
                patch.object(reader, "poll_group") as poll:
            self.assertTrue(reader.poll_once())
            history_source.assert_called_once_with()
            poll.assert_called_once_with(source, reader.automation, CHAT, reader.local_account_id(source))
        self.key_refresh.assert_not_called()

    def test_offline_export_uses_cached_manifest_and_requires_initialization_when_missing(self):
        self.make_account("wxid_offline", 53)
        self.add_contacts("wxid_offline", 63)
        output = self.root / "offline-account.jsonl"
        arguments = ["export-history", "--snapshot", str(self.accounts / "wxid_offline" / "db_storage"),
                     "--account", "wxid_offline", "--group", CHAT, "--output", str(output)]
        with patch.object(export_history, "profile_path", self.data / "reader-profile.json"), \
                patch.object(sys, "argv", arguments), redirect_stdout(io.StringIO()):
            export_history.main()
            rows = [json.loads(line) for line in output.read_text(encoding="utf-8").splitlines()]
            self.assertEqual(len(rows), 6)
            self.assertTrue(all(row["text"].startswith("wxid_offline text ") for row in rows))
            output.unlink()
            (self.data / "wxid_offline" / "database-keys.json").unlink()
            error = io.StringIO()
            with redirect_stderr(error), self.assertRaises(SystemExit) as failure:
                export_history.main()
            self.assertEqual(failure.exception.code, 1)
            self.assertIn("先在「微信初始化」页读取", error.getvalue())
            self.assertFalse(output.exists())
        self.key_refresh.assert_not_called()

    def test_cli_defaults_to_five_newest_and_exports_correct_image(self):
        image = self.make_account("wxid_first", 1)
        output = self.root / "export"
        stdout = io.StringIO()
        with patch.object(sys, "argv", ["recent-history", "--image-dir", str(output)]), redirect_stdout(stdout):
            recent_history.main()
        report = json.loads(stdout.getvalue())
        self.assertEqual(report["account"], "wxid_first")
        self.assertEqual([item["source_message_id"] for item in report["items"]],
                         [f"message_0:{i}" for i in (7, 6, 5, 4, 3)])
        self.assertEqual(report["items"][1]["text"], "wxid_first text 6")
        asset = report["items"][0]["image"]
        self.assertEqual(asset["status"], "original")
        exported = Path(asset["file"])
        self.assertEqual(exported.parent, output)
        self.assertEqual(exported.read_bytes(), image)

    def test_cli_initializes_missing_key_files_before_querying(self):
        self.make_account("wxid_first", 3)
        manifest = self.data / "wxid_first" / "database-keys.json"
        known_keys = manifest.read_text()
        manifest.unlink()

        def initialize(accounts, local_data, *, force):
            self.assertEqual([account.account for account in accounts], ["wxid_first"])
            self.assertEqual(local_data, self.data)
            self.assertFalse(force)
            manifest.write_text(known_keys)
            return {"note": ""}

        self.key_refresh.side_effect = initialize
        stdout = io.StringIO()
        with patch.object(sys, "argv", ["recent-history"]), redirect_stdout(stdout):
            recent_history.main()
        report = json.loads(stdout.getvalue())
        self.assertEqual(report["account"], "wxid_first")
        self.assertEqual(len(report["items"]), 5)
        self.key_refresh.assert_called_once()

    def test_web_initializes_all_candidates_without_choosing_and_preserves_read_only_get(self):
        self.make_account("wxid_first", 4)
        self.make_account("wxid_second", 5)
        status, choices = self.request("GET", "/api/reader/local-accounts")
        self.assertEqual(status, 200)
        self.key_refresh.assert_not_called()
        self.assertIsNone(choices["selected"])

        self.assertEqual(self.request("POST", "/api/reader/local-keys/refresh")[0], 200)
        accounts, local_data = self.key_refresh.call_args.args
        self.assertEqual([account.account for account in accounts], ["wxid_first", "wxid_second"])
        self.assertEqual(local_data, self.data)
        self.assertEqual(self.key_refresh.call_args.kwargs, {"force": False})
        self.assertEqual(self.request("POST", "/api/reader/local-keys/refresh?force=true")[0], 200)
        self.assertEqual(self.key_refresh.call_args.kwargs, {"force": True})
        self.assertIsNone(self.request("GET", "/api/reader/local-accounts")[1]["selected"])

    def test_refresh_failure_keeps_existing_account_readable(self):
        self.make_account("wxid_first", 6)
        self.key_refresh.side_effect = SourceError("未找到已登录微信进程")
        self.assertEqual(self.request("POST", "/api/reader/local-keys/refresh?force=true"),
                         (422, {"detail": "未找到已登录微信进程"}))
        status, accounts = self.request("GET", "/api/reader/local-accounts")
        self.assertEqual(status, 200)
        self.assertEqual(accounts["selected"]["account"], "wxid_first")
        status, result = self.request("GET", "/api/reader/recent?limit=1")
        self.assertEqual(status, 200)
        self.assertEqual(len(result["items"]), 1)

    def test_login_snapshot_is_independent_of_selection_and_not_saved_in_selection_file(self):
        self.make_account("wxid_first", 8)
        self.add_contacts("wxid_first", 18)
        self.make_account("wxid_second", 9)
        items, _ = reader.local_account_choices()
        self.account_status.return_value = {
            (items[0].account, items[0].database_path): {"current_login": False, "keys_available": True},
            (items[1].account, items[1].database_path): {"current_login": True, "keys_available": False},
        }
        status, accounts = self.request("POST", "/api/reader/local-accounts/refresh")
        self.assertEqual(status, 200)
        first, second = accounts["items"]
        self.assertFalse(first["current_login"])
        self.assertTrue(first["keys_available"])
        self.assertTrue(second["current_login"])
        self.assertFalse(second["keys_available"])
        self.assertIsNone(accounts["selected"])

        self.assertEqual(self.request("PUT", "/api/reader/local-account", first), (200, first))
        identity = json.loads((self.data / "account-selection.json").read_text())
        self.assertEqual(set(identity), {"account", "database_path"})
        selected = self.request("GET", "/api/reader/local-accounts")[1]
        self.assertEqual(selected["selected"], first)
        self.assertTrue(selected["items"][1]["current_login"])

    def test_initialization_reuses_readable_legacy_profile_unless_forced(self):
        self.make_account("wxid_legacy", 7)
        (self.data / "wxid_legacy" / "database-keys.json").unlink()
        storage = self.accounts / "wxid_legacy" / "db_storage"
        contact_dir = storage / "contact"
        contact_dir.mkdir()
        secret, salt = b"q" * 32, b"r" * 16
        key = hashlib.pbkdf2_hmac("sha512", secret, salt, 256000, 32)
        with closing(dbapi2.connect(contact_dir / "contact.db")) as db:
            db.execute(f"""PRAGMA key = "x'{(key + salt).hex()}'" """)
            db.execute("CREATE TABLE contact(username TEXT, nick_name TEXT)")
            db.execute("INSERT INTO contact VALUES (?, ?)", ("wxid_legacy", "本人"))
            db.commit()
        (self.data / "reader-profile.json").write_text(json.dumps({
            "account": "wxid_legacy", "database_path": str(storage), "database_key": secret.hex(),
        }))

        reader.initialize_local_keys()
        self.assertEqual(self.key_refresh.call_args.args[0], [])
        reader.initialize_local_keys(force=True)
        self.assertEqual([item.account for item in self.key_refresh.call_args.args[0]], ["wxid_legacy"])

    def test_web_keeps_auto_selected_account_after_refresh_and_rejects_stale_image(self):
        first = self.make_account("wxid_first", 11)
        status, choices = self.request("GET", "/api/reader/local-accounts")
        self.assertEqual(status, 200)
        self.assertEqual(choices["selected"]["account"], "wxid_first")
        status, report = self.request("GET", "/api/reader/recent?limit=1")
        self.assertEqual(status, 200)
        url = report["items"][0]["image"]["url"]
        self.assertEqual(self.request("GET", url), (200, first))

        second = self.make_account("wxid_second", 21)
        status, choices = self.request("POST", "/api/reader/local-accounts/refresh")
        self.assertEqual(status, 200)
        self.assertEqual(choices["selected"]["account"], "wxid_first")
        self.assertEqual(self.request("GET", "/api/reader/recent")[0], 200)
        selected = next(item for item in choices["items"] if item["account"] == "wxid_second")
        self.assertEqual(self.request("PUT", "/api/reader/local-account", selected), (200, selected))
        self.assertEqual(self.request("GET", "/api/reader/local-accounts")[1]["selected"], selected)
        status, report = self.request("GET", "/api/reader/recent?limit=2")
        self.assertEqual(status, 200)
        self.assertEqual(report["items"][1]["text"], "wxid_second text 6")
        self.assertEqual(self.request("GET", url)[0], 409)
        self.assertEqual(self.request("GET", report["items"][0]["image"]["url"]), (200, second))

    def test_shared_manifest_only_unlocks_matching_selected_account(self):
        self.make_account("wxid_first", 1)
        self.make_account("wxid_second", 2)
        first_manifest = next((self.data / "wxid_first").glob("*.json"))
        first_manifest.rename(self.data / "all_keys.json")
        next((self.data / "wxid_second").glob("*.json")).unlink()
        status, choices = self.request("GET", "/api/reader/local-accounts")
        self.assertEqual(status, 200)
        first, second = choices["items"]
        self.assertIsNone(choices["selected"])
        self.assertEqual(self.request("PUT", "/api/reader/local-account", first)[0], 200)
        self.assertEqual(self.request("GET", "/api/reader/recent?limit=1")[0], 200)
        self.assertEqual(self.request("PUT", "/api/reader/local-account", second)[0], 200)
        self.assertEqual(self.request("GET", "/api/reader/recent?limit=1")[0], 422)

    def test_account_cards_have_owner_details_and_selection_file_only_persists_identity(self):
        for index, account in enumerate(("wxid_first", "wxid_second"), start=1):
            self.make_account(account, index)
            self_dir = self.accounts / account / "db_storage" / "contact"
            self_dir.mkdir()
            key, salt = bytes([30 + index] * 32), bytes([60 + index] * 16)
            with closing(dbapi2.connect(self_dir / "contact.db")) as db:
                db.execute(f"""PRAGMA key = "x'{(key + salt).hex()}'" """)
                db.execute("CREATE TABLE contact(username TEXT, alias TEXT, nick_name TEXT, small_head_url TEXT)")
                db.executemany("INSERT INTO contact VALUES (?, ?, ?, ?)", [
                    ("wxid_someone_else", "example-contact", "其他人", "http://wx.qlogo.cn/other"),
                    (account, f"example-{index}", "同名", f"http://wx.qlogo.cn/avatar-{index}"),
                ])
                db.commit()
            manifest = self.data / account / "database-keys.json"
            entries = json.loads(manifest.read_text())
            entries["contact/contact.db"] = {"enc_key": key.hex(), "salt": salt.hex()}
            manifest.write_text(json.dumps(entries))

        status, choices = self.request("GET", "/api/reader/local-accounts")
        self.assertEqual(status, 200)
        self.assertIsNone(choices["selected"])
        self.assertNotIn("note", choices)
        first, second = choices["items"]
        self.assertEqual([first["nickname"], second["nickname"]], ["同名", "同名"])
        self.assertEqual([first["wechat_id"], second["wechat_id"]], ["example-1", "example-2"])
        self.assertEqual([first["avatar_url"], second["avatar_url"]],
                         ["https://wx.qlogo.cn/avatar-1", "https://wx.qlogo.cn/avatar-2"])
        identity = {key: second[key] for key in ("account", "database_path")}
        self.assertEqual(self.request("PUT", "/api/reader/local-account", identity), (200, second))
        self.assertEqual(json.loads((self.data / "account-selection.json").read_text()), identity)

        (self.data / first["account"] / "database-keys.json").unlink()
        status, choices = self.request("GET", "/api/reader/local-accounts")
        self.assertEqual(status, 200)
        self.assertEqual(choices["items"][0]["nickname"], "同名")
        status, choices = self.request("POST", "/api/reader/local-accounts/refresh")
        self.assertEqual(status, 200)
        self.assertEqual(choices["items"][0]["nickname"], "")
        self.assertEqual(choices["items"][0]["wechat_id"], "")
        self.assertEqual(choices["items"][0]["avatar_url"], "")
        self.assertIn("登录对应账号", choices["note"])
        self.assertEqual(choices["selected"], second)

    def test_cached_list_history_and_images_never_rediscover_or_probe_other_accounts(self):
        image = self.make_account("wxid_cached", 31)
        self.add_contacts("wxid_cached", 41)
        self.make_account("wxid_other", 32)
        self.add_contacts("wxid_other", 42)
        _, choices = self.request("GET", "/api/reader/local-accounts")
        chosen = choices["items"][0]
        self.assertEqual(self.request("PUT", "/api/reader/local-account", chosen)[0], 200)
        cache = self.data / "account-cache.json"
        persisted = json.loads(cache.read_text(encoding="utf-8"))
        self.assertEqual(set(persisted), {"version", "data_directory", "refreshed_at", "inventory_complete", "items"})
        self.assertEqual(set(persisted["items"][0]),
                         {"account", "database_path", "nickname", "wechat_id", "avatar_url", "current_login", "keys_available"})
        with patch.object(reader, "discover_accounts", side_effect=AssertionError("Unexpected discovery")), \
                patch.object(reader, "local_account_status", side_effect=AssertionError("Unexpected status scan")), \
                patch.object(reader, "display_local_account", side_effect=AssertionError("Unexpected profile query")):
            # Forget process-local state to model a server restart. The disk
            # snapshot still avoids every directory/process/profile scan.
            reader._account_catalog_memory = None
            status, after_restart = self.request("GET", "/api/reader/local-accounts")
            self.assertEqual(status, 200)
            self.assertEqual(after_restart["selected"], chosen)
            with patch.object(Path, "read_text", autospec=True, side_effect=Path.read_text) as reads:
                self.assertEqual(self.request("GET", "/api/reader/local-accounts")[0], 200)
                # Only the tiny selected-identity file is reread, never avatars.
                self.assertLessEqual(reads.call_count, 1)
            status, recent = self.request("GET", "/api/reader/recent?limit=1")
            self.assertEqual(status, 200)
            self.assertEqual(self.request("GET", recent["items"][0]["image"]["url"]), (200, image))
            self.assertEqual(self.request("GET", f"/api/reader/history/messages?session_id={CHAT}&limit=1")[0], 200)

    def test_old_installation_bootstraps_only_its_selected_account(self):
        self.make_account("wxid_selected", 33)
        self.add_contacts("wxid_selected", 43)
        self.make_account("wxid_other", 34)
        chosen = reader.ReaderProfile(account="wxid_selected",
                                      database_path=str(self.accounts / "wxid_selected" / "db_storage"))
        reader.save_account_selection(chosen)
        with patch.object(reader, "discover_accounts", side_effect=AssertionError("Unexpected discovery")), \
                patch.object(reader, "local_account_status", side_effect=AssertionError("Unexpected process lookup")), \
                patch.object(reader, "display_local_account", wraps=reader.display_local_account) as profiles:
            status, listing = self.request("GET", "/api/reader/local-accounts")
        self.assertEqual(status, 200)
        self.assertEqual([item["account"] for item in listing["items"]], ["wxid_selected"])
        self.assertEqual(listing["selected"]["nickname"], "本人")
        profiles.assert_called_once_with(chosen, 1)
        self.assertIsNone(listing["refreshed_at"])

    def test_manual_refresh_is_the_only_way_to_discover_new_accounts_and_failure_keeps_cache(self):
        self.make_account("wxid_first", 35)
        with patch.object(reader, "discover_accounts", wraps=reader.discover_accounts) as discovery:
            status, listing = self.request("GET", "/api/reader/local-accounts")
            self.assertEqual(status, 200)
            self.assertEqual(listing["selected"]["account"], "wxid_first")
            self.make_account("wxid_second", 36)
            self.assertEqual(len(self.request("GET", "/api/reader/local-accounts")[1]["items"]), 1)
            self.assertEqual(discovery.call_count, 1)
            status, refreshed = self.request("POST", "/api/reader/local-accounts/refresh")
            self.assertEqual(status, 200)
            self.assertEqual(len(refreshed["items"]), 2)
            self.assertFalse(refreshed["cached"])
            self.assertEqual(refreshed["selected"]["account"], "wxid_first")
            self.assertEqual(discovery.call_count, 2)
        self.key_refresh.assert_not_called()
        cache = self.data / "account-cache.json"
        previous = cache.read_bytes()
        with patch.object(reader, "discover_accounts", side_effect=SourceError("fixture unavailable")):
            self.assertEqual(self.request("POST", "/api/reader/local-accounts/refresh")[0], 422)
        self.assertEqual(cache.read_bytes(), previous)
        self.assertEqual(self.request("GET", "/api/reader/local-accounts")[1]["selected"]["account"], "wxid_first")

    def test_missing_selected_directory_does_not_select_another_cached_account(self):
        self.make_account("wxid_first", 37)
        self.request("GET", "/api/reader/local-accounts")
        self.make_account("wxid_second", 38)
        self.request("POST", "/api/reader/local-accounts/refresh")
        owner = self.accounts / "wxid_first"
        owner.rename(self.root / "removed-account")
        with patch.object(reader, "discover_accounts", side_effect=AssertionError("Unexpected discovery")):
            self.assertEqual(self.request("GET", "/api/reader/local-account/check")[0], 422)
            self.assertEqual(self.request("GET", "/api/reader/local-accounts")[1]["selected"]["account"], "wxid_first")
        refreshed = self.request("POST", "/api/reader/local-accounts/refresh")[1]
        self.assertEqual(refreshed["selected"]["account"], "wxid_first")
        self.assertFalse(refreshed["selected"]["keys_available"])

    def test_lightweight_check_reads_only_contact_and_session_and_repairs_cached_status(self):
        self.make_account("wxid_first", 39)
        self.add_contacts("wxid_first", 49)
        self.add_sessions("wxid_first", 59)
        self.request("GET", "/api/reader/local-accounts")
        source = reader.history_source()
        selected = reader.ReaderProfile(account=source.account, database_path=str(source.root))
        reader.cache_account_readability(selected, False)
        tracked_open = Mock(wraps=source.open)
        source.open = tracked_open
        with patch.object(reader, "open_local_account", return_value=source), \
                patch.object(reader, "recent_messages", side_effect=AssertionError("Unexpected global recent query")), \
                patch.object(reader, "attach_message_images", side_effect=AssertionError("Unexpected image derivation")), \
                patch.object(reader, "discover_accounts", side_effect=AssertionError("Unexpected discovery")):
            status, checked = self.request("GET", "/api/reader/local-account/check")
        self.assertEqual(status, 200)
        self.assertTrue(checked["readable"])
        self.assertEqual(checked["warnings"], [])
        self.assertEqual([call.args[0].name for call in tracked_open.call_args_list], ["contact.db", "session.db"])
        self.assertTrue(self.request("GET", "/api/reader/local-accounts")[1]["selected"]["keys_available"])
        (self.data / "wxid_first" / "database-keys.json").unlink()
        self.assertEqual(self.request("GET", "/api/reader/local-account/check")[0], 422)
        selected = self.request("GET", "/api/reader/local-accounts")[1]["selected"]
        self.assertFalse(selected["keys_available"])
        self.assertEqual(selected["nickname"], "本人")

    def test_key_preparation_only_updates_the_selected_account(self):
        self.make_account("wxid_first", 40)
        self.add_contacts("wxid_first", 50)
        self.make_account("wxid_second", 41)
        self.add_contacts("wxid_second", 51)
        _, listing = self.request("GET", "/api/reader/local-accounts")
        self.request("PUT", "/api/reader/local-account", listing["items"][1])
        with patch.object(reader, "discover_accounts", side_effect=AssertionError("Unexpected discovery")), \
                patch.object(reader, "local_account_status", side_effect=AssertionError("Unexpected all-account status")), \
                patch.object(reader, "display_local_account", wraps=reader.display_local_account) as display:
            self.assertEqual(self.request("POST", "/api/reader/local-keys/refresh")[0], 200)
        targets = self.key_refresh.call_args.args[0]
        self.assertEqual([item.account for item in targets], ["wxid_second"])
        self.assertEqual([call.args[0].account for call in display.call_args_list], ["wxid_second"])
        self.assertEqual(self.request("GET", "/api/reader/local-accounts")[1]["items"][0], listing["items"][0])

    def test_corrupt_cache_recovers_selected_only_or_requires_manual_refresh(self):
        self.make_account("wxid_first", 42)
        self.request("GET", "/api/reader/local-accounts")
        cache = self.data / "account-cache.json"
        cache.write_text("{broken", encoding="utf-8")
        with patch.object(reader, "discover_accounts", side_effect=AssertionError("Unexpected discovery")):
            self.assertEqual(self.request("GET", "/api/reader/local-accounts")[0], 200)
        cache.write_text("{broken-again", encoding="utf-8")
        (self.data / "account-selection.json").unlink()
        self.assertEqual(self.request("GET", "/api/reader/local-accounts")[0], 422)
        self.assertEqual(self.request("POST", "/api/reader/local-accounts/refresh")[0], 200)

    def test_changing_data_directory_does_not_reuse_old_account_cache(self):
        self.make_account("wxid_first", 43)
        self.request("GET", "/api/reader/local-accounts")
        alternate = self.root / "alternate"
        alternate.mkdir()
        with patch.dict(os.environ, {"WECHAT_DATA_DIR": str(alternate)}):
            status, listing = self.request("GET", "/api/reader/local-accounts")
        self.assertEqual(status, 200)
        self.assertEqual(listing["items"], [])
        self.assertIsNone(listing["selected"])

    def test_slow_manual_refresh_does_not_block_reads_or_override_newer_check_and_selection(self):
        self.make_account("wxid_first", 44)
        self.add_contacts("wxid_first", 54)
        self.add_sessions("wxid_first", 64)
        self.make_account("wxid_second", 45)
        self.add_contacts("wxid_second", 55)
        listing = self.request("GET", "/api/reader/local-accounts")[1]
        self.request("PUT", "/api/reader/local-account", listing["items"][0])
        self.assertFalse(listing["items"][0]["current_login"])
        first_identity = listing["items"][0]
        self.account_status.return_value = {
            (first_identity["account"], first_identity["database_path"]): {"current_login": True, "keys_available": True},
        }
        entered, release = threading.Event(), threading.Event()
        original_display = reader.display_local_account

        def slow_display(candidate, *args, **kwargs):
            display = original_display(candidate, *args, **kwargs)
            if candidate.account == "wxid_first":
                entered.set()
                if not release.wait(5):
                    raise AssertionError("Fixture refresh was not released")
            return display

        with patch.object(reader, "display_local_account", side_effect=slow_display), \
                ThreadPoolExecutor(max_workers=3) as executor:
            refresh = executor.submit(reader.refresh_local_accounts)
            try:
                self.assertTrue(entered.wait(2))
                read = executor.submit(reader.list_local_accounts)
                self.assertEqual(read.result(timeout=2)["selected"].account, "wxid_first")
                (self.data / "wxid_first" / "database-keys.json").unlink()
                self.assertEqual(self.request("GET", "/api/reader/local-account/check")[0], 422)
                self.assertEqual(self.request("PUT", "/api/reader/local-account", listing["items"][1])[0], 200)
            finally:
                release.set()
            result = refresh.result(timeout=3)
        self.assertEqual(result["selected"].account, "wxid_second")
        first = next(item for item in result["items"] if item.account == "wxid_first")
        self.assertFalse(first.keys_available)
        self.assertEqual(first.nickname, "本人")
        self.assertTrue(first.current_login)
        self.assertTrue(self.request("GET", "/api/reader/local-accounts")[1]["items"][0]["current_login"])

    def test_selected_only_bootstrap_does_not_treat_partial_inventory_as_single_account(self):
        self.make_account("wxid_first", 46)
        self.make_account("wxid_second", 47)
        chosen = reader.ReaderProfile(account="wxid_first",
                                      database_path=str(self.accounts / "wxid_first" / "db_storage"))
        reader.save_account_selection(chosen)
        reader.list_local_accounts()
        with patch.object(reader, "load_image_keys", return_value={}) as load:
            reader.image_options(chosen, 1)
        load.assert_called_once_with(self.data, "wxid_first", allow_shared=False)
        self.assertFalse(reader.account_catalog().inventory_complete)
