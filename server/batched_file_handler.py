"""Write ordinary runtime logs in bounded batches without delaying console output."""

import logging
import os
from logging.handlers import RotatingFileHandler
from threading import Condition, Thread
from time import monotonic


class BatchedRotatingFileHandler(RotatingFileHandler):
    def __init__(self, filename, *, maxBytes, backupCount, encoding="utf-8",
                 batch_size=1000, interval=5.0):
        if batch_size < 1 or interval <= 0:
            raise ValueError("batch_size and interval must be positive")
        super().__init__(filename, maxBytes=maxBytes, backupCount=backupCount, encoding=encoding, delay=True)
        self._batch_size = batch_size
        self._interval = interval
        self._condition = Condition()
        self._pending = []
        self._deadline = 0.0
        self._closing = False
        self._worker = Thread(target=self._run, name="runtime-log-writer", daemon=True)
        self._worker.start()

    def emit(self, record):
        try:
            # Render now, while the emitting thread's context and mutable arguments are still current.
            line = (self.format(record) + self.terminator).replace("\n", os.linesep).encode(self.encoding)
            with self._condition:
                while len(self._pending) >= self._batch_size and not self._closing:
                    self._condition.wait()
                if self._closing:
                    return
                if not self._pending:
                    self._deadline = monotonic() + self._interval
                self._pending.append(line)
                if len(self._pending) == 1 or len(self._pending) == self._batch_size:
                    self._condition.notify_all()
        except Exception:
            self.handleError(record)

    def _run(self):
        while True:
            with self._condition:
                while not self._pending:
                    if self._closing:
                        return
                    self._condition.wait()
                remaining = self._deadline - monotonic()
                if not self._closing and len(self._pending) < self._batch_size and remaining > 0:
                    self._condition.wait(remaining)
                    continue
                batch, self._pending = self._pending, []
                self._condition.notify_all()
            try:
                self._write_batch(batch)
            except Exception:
                error = logging.LogRecord(__name__, logging.ERROR, __file__, 0,
                                          "Could not write a batch of %d runtime log lines", (len(batch),), None)
                self.handleError(error)

    def _write_batch(self, batch):
        try:
            size = os.path.getsize(self.baseFilename)
        except FileNotFoundError:
            size = 0
        start = 0
        for index, line in enumerate(batch):
            if self.maxBytes and self.backupCount and size and size + len(line) > self.maxBytes:
                if start < index:
                    self._append_lines(batch[start:index])
                self.doRollover()
                size = 0
                start = index
            size += len(line)
        self._append_lines(batch[start:])

    def _append_lines(self, lines):
        # Release the Windows file handle between batches so other local workers can rotate it.
        with self._builtin_open(self.baseFilename, "ab") as stream:
            stream.write(b"".join(lines))

    def flush(self):
        # Only close() may publish an underfilled batch before its deadline.
        pass

    def close(self):
        with self.lock, self._condition:
            self._closing = True
            self._condition.notify_all()
        # logging.shutdown calls close while holding the handler lock. The writer only needs its condition.
        self._worker.join()
        super().close()
