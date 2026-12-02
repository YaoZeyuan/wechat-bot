import os
import tempfile
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Barrier
from unittest.mock import patch

from sqlcipher3 import dbapi2

from server import sqlcipher_reader
from server.ciphertalk import SourceError
from server.database_keys import DatabaseKeys
from server.message_connection_pool import MessageConnectionPool


class MessageConnectionPoolTests(unittest.TestCase):
    key = "12" * 32

    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.path = self.root / "message" / "message_0.db"
        self.path.parent.mkdir()
        self.create_db(self.path, 1)
        self.pool = MessageConnectionPool()
        self.enterContext(patch.object(sqlcipher_reader, "_message_connections", self.pool))
        self.addCleanup(sqlcipher_reader.close_message_connection_pool)
        sqlcipher_reader.start_message_connection_pool()

    def create_db(self, path, value):
        db = dbapi2.connect(str(path))
        try:
            db.execute(f"""PRAGMA key = "x'{self.key}'" """)
            db.execute("PRAGMA journal_mode=WAL")
            db.execute("CREATE TABLE fixture(n)")
            db.execute("INSERT INTO fixture VALUES (?)", (value,))
            db.commit()
        finally:
            db.close()

    def reader(self, *, account="synthetic", key=None):
        keys = DatabaseKeys({"message/message_0.db": (key or self.key, None)})
        return sqlcipher_reader.SqlCipherReader(self.root, None, account, database_keys=keys)

    def count(self, source=None):
        with (source or self.reader()).open(self.path) as db:
            return db.execute("SELECT COUNT(*) FROM fixture").fetchone()[0]

    def test_reuses_across_reader_instances_and_sees_committed_wal_updates(self):
        writer = dbapi2.connect(str(self.path))
        self.addCleanup(writer.close)
        writer.execute(f"""PRAGMA key = "x'{self.key}'" """)
        with patch.object(dbapi2, "connect", wraps=dbapi2.connect) as connect:
            with self.reader().open(self.path) as first:
                self.assertEqual(first.execute("PRAGMA query_only").fetchone()[0], 1)
                first.execute("BEGIN")
                saved_rollback = first.rollback
                cursor = first.execute("SELECT n FROM fixture UNION ALL SELECT n FROM fixture")
                self.assertEqual(cursor.fetchone()[0], 1)
            with self.assertRaises(dbapi2.ProgrammingError):
                cursor.fetchone()
            with self.assertRaises(dbapi2.ProgrammingError):
                first.execute("SELECT 1")
            with self.assertRaises(dbapi2.ProgrammingError):
                saved_rollback()
            writer.execute("INSERT INTO fixture VALUES (2)")
            writer.commit()
            with self.reader().open(self.path) as second:
                self.assertFalse(second.in_transaction)
                self.assertEqual(second.execute("SELECT COUNT(*) FROM fixture").fetchone()[0], 2)
            self.assertEqual(connect.call_count, 1)

    def test_concurrent_workers_get_separate_handles_and_can_then_borrow_across_threads(self):
        barrier = Barrier(2, timeout=5)

        def concurrent():
            with self.reader().open(self.path) as db:
                barrier.wait()
                return db.execute("SELECT n FROM fixture").fetchone()[0]

        with patch.object(dbapi2, "connect", wraps=dbapi2.connect) as connect:
            with ThreadPoolExecutor(max_workers=2) as workers:
                futures = [workers.submit(concurrent) for _ in range(2)]
                self.assertEqual([f.result() for f in futures], [1, 1])
            self.assertEqual(self.count(), 1)
            self.assertEqual(connect.call_count, 2)

    def test_account_and_credentials_never_reuse_an_old_handle(self):
        with patch.object(dbapi2, "connect", wraps=dbapi2.connect) as connect:
            self.assertEqual(self.count(), 1)
            self.assertEqual(self.count(self.reader(account="other")), 1)
            with self.assertRaises(SourceError):
                self.count(self.reader(account="other", key="34" * 32))
            self.assertEqual(self.count(self.reader(account="other")), 1)
            self.assertEqual(connect.call_count, 4)

    def test_idle_expiration_releases_actual_file_for_replacement_without_another_borrow(self):
        self.pool.close()
        pool = MessageConnectionPool(idle_seconds=0.12)
        self.addCleanup(pool.close)
        with patch.object(sqlcipher_reader, "_message_connections", pool):
            pool.start()
            replacement = self.path.with_name("replacement.db")
            self.create_db(replacement, 9)
            self.count()
            deadline = time.monotonic() + 4
            while True:
                try:
                    os.replace(replacement, self.path)
                    break
                except PermissionError:
                    if time.monotonic() >= deadline:
                        raise
                    time.sleep(0.02)
            with self.reader().open(self.path) as db:
                self.assertEqual(db.execute("SELECT n FROM fixture").fetchone()[0], 9)

    def test_lru_bounds_and_shutdown_do_not_retain_an_outstanding_borrow(self):
        pool = MessageConnectionPool(max_idle=2)
        self.addCleanup(pool.close)
        pool.start()
        opened = []

        def connect(pooled):
            db = dbapi2.connect(":memory:", check_same_thread=not pooled)
            opened.append(db)
            return db

        for path in ["a", "b", "c"]:
            with pool.open(path, path, connect) as db:
                db.execute("SELECT 1").fetchone()
        with self.assertRaises(dbapi2.ProgrammingError):
            opened[0].execute("SELECT 1")
        with pool.open("c", "c", connect) as db:
            pool.close()
            self.assertEqual(db.execute("SELECT 1").fetchone()[0], 1)
        for db in opened:
            with self.assertRaises(dbapi2.ProgrammingError):
                db.execute("SELECT 1")
