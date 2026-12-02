import json
import logging
import os
import subprocess
import sys
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event
from time import monotonic
from unittest.mock import patch

from server import runtime_logs
from server.batched_file_handler import BatchedRotatingFileHandler


class ObservedHandler(BatchedRotatingFileHandler):
    def __init__(self, *args, **kwargs):
        self.writes = []
        self.written = Event()
        super().__init__(*args, **kwargs)

    def _write_batch(self, batch):
        super()._write_batch(batch)
        self.writes.append((monotonic(), len(batch)))
        self.written.set()


class BatchedFileHandlerTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / "server.log"

    def handler(self, **options):
        handler = ObservedHandler(self.path, backupCount=3, **{"maxBytes": 5 * 1024 * 1024, **options})
        self.addCleanup(handler.close)
        return handler

    def send(self, handler, message):
        handler.handle(logging.LogRecord("fixture", logging.INFO, __file__, 0, message, (), None))

    def test_polling_or_explicit_flush_does_not_publish_a_partial_batch(self):
        handler = self.handler(interval=0.35)
        started = monotonic()
        self.send(handler, '{"event":"fixture"}')
        handler.flush()
        with patch.object(runtime_logs, "LOG_DIR", self.path.parent):
            self.assertEqual(runtime_logs.list_events()["items"], [])
        self.assertFalse(self.path.exists())
        self.assertTrue(handler.written.wait(3))
        self.assertGreaterEqual(handler.writes[0][0] - started, 0.35)
        self.assertEqual(json.loads(self.path.read_text(encoding="utf-8")), {"event": "fixture"})
        # A still-running service must not hold the Windows handle between batches.
        self.path.rename(self.path.with_suffix(".rotated"))

    def test_exactly_one_thousand_lines_trigger_a_batch_and_producers_keep_all_records(self):
        handler = self.handler(interval=4)
        with ThreadPoolExecutor(max_workers=6) as pool:
            list(pool.map(lambda n: self.send(handler, str(n)), range(999)))
        self.assertFalse(self.path.exists())
        self.send(handler, "999")
        self.assertTrue(handler.written.wait(2))
        self.assertEqual([count for _, count in handler.writes], [1000])
        self.assertEqual(sorted(map(int, self.path.read_text(encoding="utf-8").splitlines())), list(range(1000)))

    def test_rotation_uses_utf8_and_platform_newline_bytes_without_splitting_records(self):
        lines = ["首条", "次条", "三号", "四号", "五号", "六号"]
        size = 2 * len((lines[0] + os.linesep).encode("utf-8"))
        self.path.write_bytes((lines[0] + os.linesep).encode("utf-8"))
        handler = self.handler(batch_size=5, maxBytes=size)
        for line in lines[1:]:
            self.send(handler, line)
        self.assertTrue(handler.written.wait(2))
        handler.close()
        files = [self.path.with_name("server.log.2"), self.path.with_name("server.log.1"), self.path]
        self.assertEqual([file.stat().st_size for file in files], [size] * 3)
        self.assertEqual([line for file in files for line in file.read_text(encoding="utf-8").splitlines()], lines)

    def test_close_releases_a_partial_batch_immediately_and_is_idempotent(self):
        handler = self.handler(interval=10)
        self.send(handler, "last")
        self.assertFalse(self.path.exists())
        started = monotonic()
        handler.close()
        handler.close()
        self.assertLess(monotonic() - started, 2)
        self.assertEqual(self.path.read_text(encoding="utf-8").splitlines(), ["last"])

    def test_normal_process_exit_and_keyboard_interrupt_flush_the_last_record(self):
        # A separate interpreter exercises real logging.shutdown, which acquires handler.lock before close().
        code = """
import io, json, signal, sys
from contextlib import redirect_stderr
from pathlib import Path
from unittest.mock import patch
import structlog
from server.logging_setup import configure_logging
directory = Path(sys.argv[1])
with patch('server.business_logs.enable_business_logging'), redirect_stderr(io.StringIO()) as console:
    configure_logging(directory)
    structlog.get_logger('fixture').info('chat_history_read', count=3)
    print(json.dumps([json.loads(console.getvalue()), (directory / 'server.log').exists()]))
if sys.argv[2] == 'interrupt':
    signal.raise_signal(signal.SIGINT)
"""
        for mode in ("normal", "interrupt"):
            with self.subTest(mode=mode):
                directory = self.path.parent / mode
                result = subprocess.run([sys.executable, "-X", "utf8", "-c", code, str(directory), mode],
                                        capture_output=True, encoding="utf-8", timeout=18)
                if mode == "interrupt":
                    self.assertIn("KeyboardInterrupt", result.stderr)
                else:
                    self.assertEqual(result.returncode, 0, result.stderr)
                immediate, file_existed = json.loads(result.stdout)
                self.assertFalse(file_existed)
                persisted = json.loads((directory / "server.log").read_text(encoding="utf-8"))
                self.assertEqual(persisted, immediate)
                self.assertEqual(persisted["msg"], "聊天记录读取完成")
                self.assertEqual(persisted["count"], 3)
