"""Short-lived exclusive leases for the server's read-only message shards."""

from collections import OrderedDict
from contextlib import contextmanager
from threading import Condition, Thread
from time import monotonic
from weakref import WeakSet


class _ReadLease:
    def __init__(self, connection):
        self._db = connection
        self._cursors = WeakSet()
        self._row_factory = connection.row_factory
        self._closed_error = connection.ProgrammingError

    def _live(self):
        if self._db is None:
            raise self._closed_error("The read lease has ended")
        return self._db

    def __getattr__(self, name):
        value = getattr(self._live(), name)
        if callable(value) and not isinstance(value, type):
            # A saved callback (e.g. rollback) must expire with its lease as well.
            def call(*args, **kwargs):
                return getattr(self._live(), name)(*args, **kwargs)
            return call
        return value

    def cursor(self, *args, **kwargs):
        cursor = self._live().cursor(*args, **kwargs)
        self._cursors.add(cursor)
        return cursor

    def execute(self, *args):
        return self.cursor().execute(*args)

    def executemany(self, *args):
        return self.cursor().executemany(*args)

    def executescript(self, *args):
        return self.cursor().executescript(*args)

    def finish(self):
        db, self._db = self._db, None
        try:
            for cursor in self._cursors:
                cursor.close()
        finally:
            db.set_progress_handler(None, 0)
            if db.in_transaction:
                db.rollback()
            db.row_factory = self._row_factory


class MessageConnectionPool:
    def __init__(self, *, max_idle=32, idle_seconds=5):
        self._max_idle = max_idle
        self._idle_seconds = idle_seconds
        self._condition = Condition()
        self._idle = OrderedDict()
        self._generation = 0
        self._worker = None

    def start(self):
        with self._condition:
            if self._worker is None:
                self._worker = Thread(target=self._expire, args=(self._generation,), name="message-db-idle", daemon=True)
                self._worker.start()

    def close(self):
        with self._condition:
            self._generation += 1
            worker, self._worker = self._worker, None
            idle = list(self._idle.values())
            self._idle.clear()
            self._condition.notify_all()
        for _, _, db in idle:
            db.close()
        if worker is not None:
            worker.join()

    def _expire(self, generation):
        while True:
            with self._condition:
                if generation != self._generation:
                    return
                if not self._idle:
                    self._condition.wait()
                    continue
                _, expires, _ = next(iter(self._idle.values()))
                delay = expires - monotonic()
                if delay > 0:
                    self._condition.wait(delay)
                    continue
                _, (_, _, db) = self._idle.popitem(last=False)
            db.close()

    @contextmanager
    def open(self, path, identity, connect):
        with self._condition:
            pooled = self._worker is not None and identity is not None
            generation = self._generation
            item = self._idle.pop(path, None) if pooled else None
        db = None
        if item is not None:
            previous, expires, connection = item
            if previous == identity and expires > monotonic():
                db = connection
            else:
                connection.close()
        if db is None:
            db = connect(pooled)
        if not pooled:
            try:
                yield db
            finally:
                db.close()
            return

        lease = _ReadLease(db)
        try:
            try:
                yield lease
            finally:
                lease.finish()
        except BaseException:
            db.close()
            raise
        with self._condition:
            if generation == self._generation and path not in self._idle:
                self._idle[path] = (identity, monotonic() + self._idle_seconds, db)
                if len(self._idle) > self._max_idle:
                    _, (_, _, db) = self._idle.popitem(last=False)
                else:
                    db = None
                self._condition.notify()
        if db is not None:
            db.close()
