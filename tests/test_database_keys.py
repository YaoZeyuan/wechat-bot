import json
import tempfile
import unittest
from contextlib import closing
from pathlib import Path

from server.ciphertalk import SourceError
from server.database_keys import DatabaseKeys, find_key_manifest
from server.sqlcipher_reader import SqlCipherReader


class DatabaseKeyTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.manifest = self.root / "all_keys.json"
        self.key = bytes(range(32)).hex()
        self.salt = bytes(range(16))

    def test_scoped_manifest_precedes_single_account_fallback(self):
        self.manifest.write_text("{}", encoding="utf-8")
        scoped = self.root / "first" / "database-keys.json"
        scoped.parent.mkdir()
        scoped.write_text("{}", encoding="utf-8")
        self.assertEqual(find_key_manifest(self.root, "first"), scoped)
        self.assertEqual(find_key_manifest(self.root, "second"), self.manifest)
        self.assertIsNone(find_key_manifest(self.root, "second", allow_shared=False))
        with self.assertRaises(SourceError):
            find_key_manifest(self.root, "../first")

    def test_workbuddy_manifest_salt_and_partial_coverage(self):
        self.manifest.write_text(json.dumps({
            "_metadata": {},
            r"message\message_0.db": {"enc_key": self.key, "salt": self.salt.hex(), "size_mb": 1},
        }), encoding="utf-8-sig")
        keys = DatabaseKeys.load(self.manifest)
        self.assertEqual(keys.key_for(Path("message/message_0.db"), self.salt), self.key)
        with self.assertRaisesRegex(SourceError, "不匹配"):
            keys.key_for(Path("message/message_0.db"), bytes(16))
        with self.assertRaisesRegex(SourceError, "缺少 message/message_1.db"):
            keys.key_for(Path("message/message_1.db"), self.salt)

    def test_invalid_manifests_do_not_expose_keys(self):
        for raw in (
            {"../private.db": self.key},
            {"message/a.db": {"enc_key": self.key, "salt": self.key}},
            {"message/a.db": self.key, r"message\A.db": "00" * 32},
        ):
            self.manifest.write_text(json.dumps(raw), encoding="utf-8")
            with self.assertRaises(SourceError) as caught:
                DatabaseKeys.load(self.manifest)
            self.assertNotIn(self.key, str(caught.exception))

    def test_existing_per_file_raw_keys_read_two_encrypted_files(self):
        from sqlcipher3 import dbapi2

        storage = self.root / "account" / "db_storage"
        records = {}
        for index in range(2):
            relative = f"message/message_{index}.db"
            path = storage / relative
            path.parent.mkdir(parents=True, exist_ok=True)
            key = bytes([index + 1] * 32)
            salt = bytes([index + 3] * 16)
            with closing(dbapi2.connect(path)) as db:
                db.execute(f"""PRAGMA key = "x'{(key + salt).hex()}'" """)
                db.execute("PRAGMA cipher_compatibility=4")
                db.execute("CREATE TABLE fixture(value INTEGER)")
                db.execute("INSERT INTO fixture VALUES (?)", (index,))
                db.commit()
            records[relative] = {"enc_key": key.hex(), "salt": salt.hex()}

        self.manifest.write_text(json.dumps(records), encoding="utf-8")
        reader = SqlCipherReader.from_key_manifest(storage.parent, "account", self.manifest)
        for index, relative in enumerate(records):
            with reader.open(storage / relative) as db:
                self.assertEqual(db.execute("SELECT value FROM fixture").fetchone()[0], index)
                self.assertEqual(db.execute("PRAGMA query_only").fetchone()[0], 1)
                with self.assertRaises(dbapi2.Error):
                    db.execute("DELETE FROM fixture")

        # Without a salt hint the encrypted DB is still authenticated by SQLCipher.
        records["message/message_0.db"] = {"enc_key": "ff" * 32}
        self.manifest.write_text(json.dumps(records), encoding="utf-8")
        reader = SqlCipherReader.from_key_manifest(storage, "account", self.manifest)
        with self.assertRaises(SourceError) as caught:
            with reader.open(storage / "message/message_0.db") as db:
                db.execute("SELECT value FROM fixture").fetchone()
        self.assertNotIn("ff" * 32, str(caught.exception))
