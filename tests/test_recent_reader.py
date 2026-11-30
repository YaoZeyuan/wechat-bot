import hashlib
import json
import tempfile
import unittest
from contextlib import closing
from pathlib import Path

from sqlcipher3 import dbapi2

from server.ciphertalk import SourceError
from server.recent_reader import recent_messages
from server.sqlcipher_reader import SqlCipherReader


class RecentReaderTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.keys = {}
        self.manifest = self.root / "database-keys.json"

    def database(self, relative):
        path = self.root / relative
        path.parent.mkdir(exist_ok=True)
        key = bytes([len(self.keys) + 1] * 32).hex()
        self.keys[relative] = {"enc_key": key}
        db = dbapi2.connect(path)
        db.execute(f"""PRAGMA key = "x'{key}'" """)
        return closing(db)

    def shard(self, number, session, rows, *, resolve_name=True):
        relative = f"message/message_{number}.db"
        table = "Msg_" + hashlib.md5(session.encode(), usedforsecurity=False).hexdigest()
        with self.database(relative) as db:
            db.execute("CREATE TABLE Name2Id(user_name TEXT)")
            db.execute("INSERT INTO Name2Id VALUES ('member')")
            if resolve_name:
                db.execute("INSERT INTO Name2Id VALUES (?)", (session,))
            db.execute(f"""CREATE TABLE {table}(
                create_time INTEGER, sort_seq INTEGER, local_id INTEGER, local_type INTEGER,
                message_content TEXT, real_sender_id INTEGER DEFAULT 1
            )""")
            db.executemany(f"""INSERT INTO {table}
                (create_time,sort_seq,local_id,local_type,message_content) VALUES (?,?,?,?,?)""", rows)
            db.commit()
        return relative

    def read(self, limit):
        self.manifest.write_text(json.dumps(self.keys), encoding="utf-8")
        reader = SqlCipherReader.from_key_manifest(self.root, "account", self.manifest)
        return recent_messages(reader, limit)

    def test_merges_sessions_and_shards_by_timestamp_and_sequence(self):
        self.shard(0, "fixture@chatroom", [
            (10, 12, 2, 1, "member:\nfirst"), (11, 15, 3, 3, ""),
        ])
        self.shard(1, "second", [(11, 14, 1, 1, "member:\nlater")], resolve_name=False)
        with self.database("session/session.db") as db:
            db.execute("CREATE TABLE SessionTable(username TEXT)")
            db.execute("INSERT INTO SessionTable VALUES ('second')")
            db.commit()
        rows, warnings = self.read(2)
        self.assertEqual(warnings, [])
        self.assertEqual([r["source_message_id"] for r in rows], ["message_0:3", "message_1:1"])
        self.assertEqual([r["session_id"] for r in rows], ["fixture@chatroom", "second"])
        self.assertEqual([r["timestamp_ms"] for r in rows], [11000, 11000])
        self.assertEqual(rows[0]["kind"], "image")
        self.assertEqual((rows[1]["text"], rows[1]["sender"]), ("later", "member"))

    def test_partial_results_empty_database_and_missing_keys(self):
        absent = self.shard(0, "first", [(1, 1, 1, 1, "a")])
        empty = self.shard(1, "later", [])
        del self.keys[absent]
        items, warnings = self.read(5)
        self.assertEqual(items, [])
        self.assertEqual(len(warnings), 1)
        self.assertIn("message_0.db", warnings[0])
        del self.keys[empty]
        self.keys["session/session.db"] = {"enc_key": "11" * 32}
        with self.assertRaisesRegex(SourceError, "没有可读的消息分库"):
            self.read(5)

    def test_unresolved_conversation_keeps_message_without_attributing_an_account(self):
        self.shard(2, "no-session-id", [(1, 5, 9, 1, "text")], resolve_name=False)
        rows, warnings = self.read(1)
        self.assertEqual(rows[0]["session_id"], "")
        self.assertEqual(rows[0]["source_message_id"], "message_2:9")
        self.assertTrue(warnings)
