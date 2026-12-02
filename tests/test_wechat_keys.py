import hashlib
import json
import tempfile
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
from threading import Event
from unittest.mock import patch

from sqlcipher3 import dbapi2

from server import wechat_keys
from server.ciphertalk import SourceError
from server.database_keys import DatabaseKeys
from server.local_accounts import ReaderProfile
from server.sqlcipher_reader import SqlCipherReader


class WechatKeyTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.local_data = self.root / "local-data"
        self.accounts = {}
        self.addCleanup(wechat_keys._last_scan.clear)
        wechat_keys._last_scan.clear()
        runtime = patch.object(wechat_keys, "active_account_paths", return_value=set())
        self.runtime = runtime.start()
        self.addCleanup(runtime.stop)

    def database(self, account="wxid_example", relative="contact/contact.db", key=None, salt=None):
        key = key or bytes(range(32))
        salt = salt or bytes(range(16))
        profile = self.accounts.setdefault(account, ReaderProfile(
            account=account, database_path=str(self.root / account / "db_storage")))
        path = Path(profile.database_path) / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        with closing(dbapi2.connect(path)) as db:
            db.execute(f"""PRAGMA key = "x'{(key + salt).hex()}'" """)
            db.execute("PRAGMA cipher_compatibility=4")
            db.execute("CREATE TABLE fixture(value TEXT)")
            db.execute("INSERT INTO fixture VALUES ('fixture')")
            db.commit()
        page = wechat_keys.DatabasePage(profile, relative, path.read_bytes()[:wechat_keys.PAGE_SIZE])
        return page, key

    @staticmethod
    def literal(key, salt):
        return b"x'" + (key + salt).hex().encode("ascii") + b"'"

    @staticmethod
    def mask(value):
        return bytes(byte ^ wechat_keys.CONFIG_MASK[index % len(wechat_keys.CONFIG_MASK)]
                     for index, byte in enumerate(value))

    def scanner(self, candidates):
        def scan(pages, found):
            wechat_keys.match_candidates(candidates, pages, found, time.monotonic() + 30)
            return {"processes": 1, "readable_processes": 1, "cipher_objects": 1}
        return scan

    def manifest(self, account, data):
        path = self.local_data / account / "all_keys.json"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(data), encoding="utf-8")
        return path

    def test_raw_and_masked_literals_validate_real_sqlcipher_page(self):
        page, key = self.database()
        literal = self.literal(key, page.salt)
        for blob in (literal, self.mask(literal)):
            candidates = list(wechat_keys.blob_candidates(blob))
            self.assertIn((key, page.salt), candidates)
            found = {}
            wechat_keys.match_candidates(candidates, [page], found, time.monotonic() + 30)
            self.assertEqual(found, {0: key})
        corrupted = page.page[:128] + bytes([page.page[128] ^ 1]) + page.page[129:]
        self.assertFalse(wechat_keys.verify_key(key, corrupted))
        self.assertFalse(wechat_keys.verify_key(key, page.page[:-1]))

    def test_embedded_salt_passphrase_derives_the_actual_database_key(self):
        passphrase, salt = bytes([77] * 32), bytes([26] * 16)
        derived = hashlib.pbkdf2_hmac("sha512", passphrase, salt, 256000, dklen=32)
        page, _ = self.database(key=derived, salt=salt)
        found = {}
        candidates = wechat_keys.blob_candidates(self.mask(self.literal(passphrase, salt)))
        wechat_keys.match_candidates(candidates, [page], found, time.monotonic() + 30)
        self.assertEqual(found, {0: derived})

    def test_wrong_candidates_never_create_a_manifest(self):
        page, _ = self.database()
        wrong = bytes([98] * 32)
        with patch.object(wechat_keys, "scan_processes", side_effect=self.scanner([(wrong, page.salt)])):
            result = wechat_keys.refresh_local_keys(list(self.accounts.values()), self.local_data)
        self.assertEqual(result["recovered_databases"], 0)
        self.assertEqual(result["accounts"][0]["missing_databases"], 1)
        self.assertFalse(self.local_data.exists())
        self.assertNotIn(wrong.hex(), json.dumps(result))

    def test_shared_salt_copies_are_verified_separately_from_another_account(self):
        first, first_key = self.database("wxid_first")
        first_root = Path(first.account.database_path)
        copy = first_root / "contact/copy.db"
        copy.write_bytes((first_root / first.relative).read_bytes())
        second, second_key = self.database("wxid_second", key=bytes([41] * 32), salt=first.salt)
        candidates = [(first_key, first.salt)]
        with patch.object(wechat_keys, "scan_processes", side_effect=self.scanner(candidates)):
            result = wechat_keys.refresh_local_keys(list(self.accounts.values()), self.local_data)
        first_result, second_result = result["accounts"]
        self.assertEqual(first_result["verified_databases"], 2)
        self.assertEqual(second_result["verified_databases"], 0)
        self.assertFalse((self.local_data / second.account.account).exists())
        manifest = self.local_data / first.account.account / "database-keys.json"
        keys = DatabaseKeys.load(manifest)
        for relative in (first.relative, "contact/copy.db"):
            self.assertEqual(keys.key_for(Path(relative), first.salt), first_key.hex())
        self.assertNotIn(second_key.hex(), manifest.read_text())
        reader = SqlCipherReader.from_key_manifest(first_root, first.account.account, manifest)
        with reader.open(first_root / first.relative) as db:
            self.assertEqual(db.execute("SELECT value FROM fixture").fetchone()[0], "fixture")

    def test_new_results_keep_existing_valid_keys_and_offline_entries(self):
        contact, contact_key = self.database()
        self.runtime.return_value = {contact.account.database_path}
        message, message_key = self.database(relative="message/message_0.db", key=bytes([51] * 32),
                                             salt=bytes([61] * 16))
        offline = {"enc_key": "43" * 32, "salt": "53" * 16}
        self.manifest(contact.account.account, {
            contact.relative: {"enc_key": contact_key.hex(), "salt": contact.salt.hex()},
            "message/offline.db": offline,
        })
        with patch.object(wechat_keys, "scan_processes", side_effect=self.scanner([(message_key, message.salt)])):
            result = wechat_keys.refresh_local_keys(list(self.accounts.values()), self.local_data)
        self.assertEqual(result["recovered_databases"], 1)
        target = self.local_data / contact.account.account / "database-keys.json"
        saved = json.loads(target.read_text())
        self.assertEqual(saved["message/offline.db"], offline)
        self.assertEqual(len(saved), 3)
        keys = DatabaseKeys.load(target)
        self.assertEqual(keys.key_for(Path(contact.relative), contact.salt), contact_key.hex())
        self.assertEqual(keys.key_for(Path(message.relative), message.salt), message_key.hex())

    def test_recovered_key_replaces_stale_legacy_path_spelling(self):
        contact, key = self.database()
        self.manifest(contact.account.account, {
            "db_storage\\Contact\\CONTACT.db": {"enc_key": "94" * 32, "salt": contact.salt.hex()},
        })
        with patch.object(wechat_keys, "scan_processes", side_effect=self.scanner([(key, contact.salt)])):
            result = wechat_keys.refresh_local_keys(list(self.accounts.values()), self.local_data)
        self.assertEqual(result["recovered_databases"], 1)
        target = self.local_data / contact.account.account / "database-keys.json"
        keys = DatabaseKeys.load(target)
        self.assertEqual(keys.key_for(Path(contact.relative), contact.salt), key.hex())

    def test_invalid_existing_json_is_preserved_and_scan_is_not_started(self):
        contact, _ = self.database()
        original = self.manifest(contact.account.account, {})
        original.write_text("{invalid", encoding="utf-8")
        with patch.object(wechat_keys, "scan_processes") as scan:
            with self.assertRaises(SourceError):
                wechat_keys.refresh_local_keys(list(self.accounts.values()), self.local_data)
            scan.assert_not_called()
        self.assertEqual(original.read_text(), "{invalid")
        self.assertFalse(original.with_name("database-keys.json").exists())

    def test_concurrent_requests_share_one_scan(self):
        contact, key = self.database()
        entered, release, second_ready = Event(), Event(), Event()

        def scan(pages, found):
            entered.set()
            self.assertTrue(release.wait(5))
            return self.scanner([(key, contact.salt)])(pages, found)

        def refresh_second():
            second_ready.set()
            return wechat_keys.refresh_local_keys(list(self.accounts.values()), self.local_data)

        with patch.object(wechat_keys, "scan_processes", side_effect=scan) as scanner:
            with ThreadPoolExecutor(max_workers=2) as pool:
                first = pool.submit(wechat_keys.refresh_local_keys, list(self.accounts.values()), self.local_data)
                self.assertTrue(entered.wait(5))
                second = pool.submit(refresh_second)
                self.assertTrue(second_ready.wait(5))
                release.set()
                self.assertEqual(first.result(timeout=10), second.result(timeout=10))
            self.assertEqual(scanner.call_count, 1)

    def test_memory_chunks_keep_contiguous_matches_and_drop_failed_read_tail(self):
        memory = object.__new__(wechat_keys.WindowsMemory)
        key, salt = bytes([71] * 32), bytes([31] * 16)
        literal = self.literal(key, salt)
        midpoint = len(literal) // 2
        first, last = literal[:midpoint], literal[midpoint:]
        start = 0x10000
        with patch.object(memory, "read", side_effect=[first, last]):
            chunks = list(memory.chunks(None, [(start, len(first)), (start + len(first), len(last))]))
        self.assertIn((key, salt), list(wechat_keys.blob_candidates(chunks[-1][1])))
        with patch.object(memory, "read", side_effect=[first, b"", last]):
            chunks = list(memory.chunks(None, [(start, len(first)), (start + len(first), 4096),
                                               (start + len(first) + 4096, len(last))]))
        self.assertFalse(any(list(wechat_keys.blob_candidates(data)) for _, data in chunks))

    def test_valid_keys_are_reused_while_inactive_accounts_remain_locked(self):
        contact, key = self.database()
        other, _ = self.database(account="wxid_other", key=bytes([49] * 32))
        self.manifest(contact.account.account, {contact.relative: {"enc_key": key.hex(), "salt": contact.salt.hex()}})
        self.runtime.return_value = {contact.account.database_path}
        with patch.object(wechat_keys, "scan_processes") as scanner:
            report = wechat_keys.refresh_local_keys(list(self.accounts.values()), self.local_data, force=True)
            scanner.assert_not_called()
        self.assertFalse(report["scanned"])
        status = wechat_keys.local_account_status(list(self.accounts.values()), self.local_data)
        self.assertEqual(status[(contact.account.account, contact.account.database_path)],
                         {"current_login": True, "keys_available": True})
        self.assertEqual(status[(other.account.account, other.account.database_path)],
                         {"current_login": False, "keys_available": False})
        self.runtime.return_value = set()
        self.assertFalse(wechat_keys.local_account_status([contact.account], self.local_data)[
            (contact.account.account, contact.account.database_path)]["current_login"])

    def test_newly_logged_in_account_is_not_hidden_by_the_scan_cache(self):
        first, first_key = self.database()
        second, second_key = self.database(account="wxid_other", key=bytes([49] * 32))
        self.runtime.return_value = {first.account.database_path}
        with patch.object(wechat_keys, "scan_processes", side_effect=self.scanner([(first_key, first.salt)])):
            wechat_keys.refresh_local_keys(list(self.accounts.values()), self.local_data)
        self.runtime.return_value = {second.account.database_path}
        with patch.object(wechat_keys, "scan_processes", side_effect=self.scanner([(second_key, second.salt)])) as scanner:
            report = wechat_keys.refresh_local_keys(list(self.accounts.values()), self.local_data)
            scanner.assert_called_once()
        self.assertEqual(report["recovered_databases"], 1)
