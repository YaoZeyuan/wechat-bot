"""Original business values, indexed by event and run ID for local diagnostics."""

from __future__ import annotations

import base64
import json
import re
import sqlite3
from collections.abc import Mapping
from contextlib import closing, contextmanager
from contextvars import ContextVar
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from time import perf_counter
from uuid import uuid4

import structlog
from structlog.contextvars import get_contextvars

BEIJING = timezone(timedelta(hours=8))
SEGMENT_NAME = re.compile(r"\d{4}-\d{2}-\d{2}\.\d+\.log")
EVENT_ID = re.compile(r"b-[a-f0-9]{32}")
RUN_ID = re.compile(r"[a-f0-9]{32}")
DEFAULT_ROOT = Path(__file__).resolve().parents[1] / "local-data/logs/business"
SCHEMA = """
CREATE TABLE IF NOT EXISTS segments (
    name TEXT PRIMARY KEY, day TEXT NOT NULL, volume INTEGER NOT NULL, size INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
    run_id TEXT NOT NULL, operation_id TEXT NOT NULL, operation TEXT NOT NULL,
    phase TEXT NOT NULL, timestamp TEXT NOT NULL, http_request_id TEXT,
    error_type TEXT, duration_ms REAL, size INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS events_run ON events(run_id, seq);
CREATE INDEX IF NOT EXISTS events_request ON events(http_request_id, seq);
CREATE TABLE IF NOT EXISTS parts (
    event_seq INTEGER NOT NULL REFERENCES events(seq) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL, segment TEXT NOT NULL REFERENCES segments(name),
    position INTEGER NOT NULL, size INTEGER NOT NULL,
    PRIMARY KEY (event_seq, ordinal)
);
CREATE INDEX IF NOT EXISTS parts_segment ON parts(segment);
"""


class LogExpired(Exception):
    """The requested event or cursor is outside the retained history."""


class LogMissing(Exception):
    """An indexed payload is absent or damaged."""


def _json_value(value):
    if isinstance(value, (bytes, bytearray, memoryview)):
        return {"encoding": "base64", "data": base64.b64encode(value).decode("ascii")}
    if isinstance(value, Path):
        return str(value)
    if isinstance(value, (date, datetime)):
        return value.isoformat()
    keys = getattr(value, "keys", None)
    if callable(keys):
        return {key: value[key] for key in keys()}
    raise TypeError(f"Unsupported business log value: {type(value).__name__}")


class BusinessLog:
    def __init__(self, root: Path, *, max_volume=1_000_000_000, retention_days=30,
                 max_total=100_000_000_000, now=None):
        if min(max_volume, retention_days, max_total) < 1:
            raise ValueError("Log limits must be positive")
        self.root = root
        self.index = root / "index.sqlite"
        self.max_volume = min(max_volume, max_total)
        self.retention_days = retention_days
        self.max_total = max_total
        self.now = now or (lambda: datetime.now(timezone.utc))
        self.last_error: str | None = None
        self.last_error_run: str | None = None
        self._prepared = False

    @contextmanager
    def _write(self):
        self.root.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(self.index, timeout=10)) as db, db:
            db.row_factory = sqlite3.Row
            db.execute("PRAGMA foreign_keys=ON")
            if not self._prepared:
                db.executescript(SCHEMA)
                self._prepared = True
            db.execute("BEGIN IMMEDIATE")
            yield db

    @contextmanager
    def _read(self):
        try:
            db = sqlite3.connect(self.index.resolve().as_uri() + "?mode=ro", uri=True, timeout=5)
        except sqlite3.OperationalError:
            if self.index.exists():
                raise
            yield None
            return
        with closing(db):
            db.row_factory = sqlite3.Row
            db.execute("BEGIN")
            yield db

    def _part(self, name, position, payload):
        if not SEGMENT_NAME.fullmatch(name):
            raise LogMissing("日志分卷名称无效")
        path = self.root / name
        with path.open("r+b" if path.exists() else "w+b") as stream:
            if stream.seek(0, 2) < position:
                raise LogMissing("日志分卷长度小于索引")
            stream.seek(position)
            stream.write(payload)
            # Recover bytes left by an interrupted append before the index commit.
            stream.truncate()
            stream.flush()

    def append(self, operation, operation_id, run_id, phase, value, *, request_id=None,
               error_type=None, duration_ms=None):
        now = self.now()
        day = now.astimezone(BEIJING).date()
        timestamp = now.astimezone(timezone.utc).isoformat(timespec="microseconds")
        payload = (json.dumps(value, ensure_ascii=False, default=_json_value, separators=(",", ":")) + "\n").encode("utf-8")
        event_id = "b-" + uuid4().hex
        with self._write() as db:
            seq = db.execute(
                """INSERT INTO events(id, run_id, operation_id, operation, phase, timestamp,
                                      http_request_id, error_type, duration_ms, size)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (event_id, run_id, operation_id, operation, phase, timestamp, request_id,
                 error_type, duration_ms, len(payload)),
            ).lastrowid
            last = db.execute("SELECT volume, size FROM segments WHERE day=? ORDER BY volume DESC LIMIT 1",
                              (day.isoformat(),)).fetchone()
            volume, used = last if last else (1, 0)
            position = 0
            ordinal = 0
            while position < len(payload):
                if used >= self.max_volume:
                    volume, used = volume + 1, 0
                name = f"{day.isoformat()}.{volume:04d}.log"
                length = min(len(payload) - position, self.max_volume - used)
                self._part(name, used, payload[position:position + length])
                db.execute(
                    """INSERT INTO segments(name, day, volume, size) VALUES (?, ?, ?, ?)
                       ON CONFLICT(name) DO UPDATE SET size=excluded.size""",
                    (name, day.isoformat(), volume, used + length),
                )
                db.execute(
                    "INSERT INTO parts(event_seq, ordinal, segment, position, size) VALUES (?, ?, ?, ?, ?)",
                    (seq, ordinal, name, used, length),
                )
                used += length
                position += length
                ordinal += 1
            self._prune(db, day)
        return event_id

    def maintain(self):
        with self._write() as db:
            self._prune(db, self.now().astimezone(BEIJING).date())
            sizes = dict(db.execute("SELECT name, size FROM segments"))
            for path in self.root.glob("*.log"):
                if not SEGMENT_NAME.fullmatch(path.name):
                    continue
                try:
                    if path.name not in sizes:
                        path.unlink()
                    elif path.stat().st_size > sizes[path.name]:
                        with path.open("r+b") as stream:
                            stream.truncate(sizes[path.name])
                except OSError as exc:
                    self.last_error = f"无法修复日志分卷 {path.name}：{type(exc).__name__}: {exc}"

    def _prune(self, db, today):
        oldest = (today - timedelta(days=self.retention_days - 1)).isoformat()
        segments = db.execute("SELECT * FROM segments ORDER BY day, volume").fetchall()
        remaining = sum(row["size"] for row in segments)
        for segment in segments:
            if segment["day"] >= oldest and remaining <= self.max_total:
                break
            name = segment["name"]
            if not SEGMENT_NAME.fullmatch(name):
                raise LogMissing("日志分卷名称无效")
            try:
                (self.root / name).unlink(missing_ok=True)
            except OSError as exc:
                self.last_error = f"无法清理日志分卷 {name}：{type(exc).__name__}: {exc}"
                break
            db.execute("DELETE FROM events WHERE seq IN (SELECT event_seq FROM parts WHERE segment=?)", (name,))
            db.execute("DELETE FROM segments WHERE name=?", (name,))
            remaining -= segment["size"]

    def event(self, event_id):
        with self._read() as db:
            row = db and db.execute("SELECT * FROM events WHERE id=?", (event_id,)).fetchone()
            if row is None:
                raise LogExpired()
            return dict(row)

    def events(self, *, cursor=None, limit=50, start=None, end=None, level="", module="",
               event="", reference="", failed_only=False, run_id=None):
        with self._read() as db:
            if db is None:
                if cursor or run_id:
                    raise LogExpired()
                return [], None
            filters, params = [], []
            columns = [("timestamp >= ?", start), ("timestamp <= ?", end),
                       ("instr(lower(operation), lower(?)) > 0", module),
                       ("instr(lower(operation || '.' || phase), lower(?)) > 0", event),
                       ("run_id=?", run_id)]
            for statement, value in columns:
                if value:
                    filters.append(statement)
                    params.append(value)
            if reference:
                filters.append("(run_id=? OR operation_id=? OR http_request_id=? OR id=?)")
                params.extend((reference,) * 4)
            if failed_only or level == "error":
                filters.append("error_type IS NOT NULL")
            if level == "info":
                filters.append("error_type IS NULL")
            elif level not in {"", "error"}:
                return [], None
            if cursor:
                prior = db.execute("SELECT seq, run_id FROM events WHERE id=?", (cursor,)).fetchone()
                if prior is None or (run_id and prior["run_id"] != run_id):
                    raise LogExpired()
                filters.append("seq < ?" if run_id is None else "seq > ?")
                params.append(prior["seq"])
            where = " WHERE " + " AND ".join(filters) if filters else ""
            direction = "DESC" if run_id is None else "ASC"
            rows = db.execute(f"SELECT * FROM events{where} ORDER BY seq {direction} LIMIT ?", (*params, limit + 1)).fetchall()
            if run_id and not rows and not cursor:
                raise LogExpired()
            return [dict(row) for row in rows[:limit]], rows[limit - 1]["id"] if len(rows) > limit else None

    def payload(self, event_id, offset, limit):
        with self._read() as db:
            event = db and db.execute("SELECT seq, size FROM events WHERE id=?", (event_id,)).fetchone()
            if event is None:
                raise LogExpired()
            size = event["size"]
            if offset > size:
                raise ValueError("分页位置超出日志长度")
            parts = db.execute(
                "SELECT segment, position, size FROM parts WHERE event_seq=? ORDER BY ordinal",
                (event["seq"],),
            )
            raw = bytearray()
            pending = min(limit, size - offset)
            skip = offset
            for name, start, length in parts:
                if skip >= length:
                    skip -= length
                    continue
                take = min(pending - len(raw), length - skip)
                if not SEGMENT_NAME.fullmatch(name):
                    raise LogMissing("日志分卷名称无效")
                try:
                    with (self.root / name).open("rb") as stream:
                        stream.seek(start + skip)
                        content = stream.read(take)
                except FileNotFoundError as exc:
                    raise LogMissing("日志分卷文件缺失") from exc
                if len(content) != take:
                    raise LogMissing("日志分卷内容短于索引")
                raw.extend(content)
                if len(raw) == pending:
                    break
                skip = 0
            if len(raw) != pending:
                raise LogMissing("日志分卷索引不完整")
            try:
                text = raw.decode("utf-8")
            except UnicodeDecodeError as exc:
                if exc.reason != "unexpected end of data":
                    raise ValueError("分页位置无效，请使用上页返回的字节偏移") from exc
                del raw[exc.start:]
                text = raw.decode("utf-8")
            next_offset = offset + len(raw)
            return {"text": text, "next_offset": next_offset if next_offset < size else None, "total_bytes": size}


_store: BusinessLog | None = None
_operation: ContextVar[BusinessOperation | None] = ContextVar("business_operation", default=None)


def business_log_store():
    return _store if _store is not None else BusinessLog(DEFAULT_ROOT)


def enable_business_logging(log_dir=None):
    global _store
    if log_dir is None and _store is not None:
        return _store
    root = Path(log_dir) / "business" if log_dir is not None else DEFAULT_ROOT
    if _store is None or _store.root != root:
        _store = BusinessLog(root)
        try:
            _store.maintain()
        except (OSError, sqlite3.Error, LogMissing) as exc:
            _store.last_error = f"{type(exc).__name__}: {exc}"
    return _store


class BusinessOperation:
    def __init__(self, operation, store=None):
        self.operation = operation
        self.store = store
        parent = _operation.get()
        self.id = uuid4().hex
        self.run_id = parent.run_id if parent else self.id
        self.request_id = parent.request_id if parent else get_contextvars().get("http_request_id")
        self.request_event: str | None = None
        self.started = perf_counter()
        self.returned = False

    def record(self, phase, value, **metadata):
        if self.store is None:
            return None
        try:
            return self.store.append(self.operation, self.id, self.run_id, phase, value,
                                     request_id=self.request_id, **metadata)
        except (OSError, sqlite3.Error, LogMissing, TypeError, ValueError, RecursionError) as exc:
            self.store.last_error = f"{type(exc).__name__}: {exc}"
            self.store.last_error_run = self.run_id
            structlog.get_logger("wechat_bot.business").warning(
                "business_capture_failed", business_run_id=self.run_id, capture_error=self.store.last_error,
            )
            return None

    def result(self, value):
        self.returned = True
        self.record("result", value, duration_ms=self.elapsed())

    def elapsed(self):
        return round((perf_counter() - self.started) * 1000, 3)


@contextmanager
def business_operation(operation, params):
    state = BusinessOperation(operation, _store)
    token = _operation.set(state)
    state.request_event = state.record("request", params)
    try:
        yield state
    except Exception as exc:
        state.record("error", {"type": type(exc).__name__, "message": str(exc)},
                     error_type=type(exc).__name__, duration_ms=state.elapsed())
        raise
    else:
        if not state.returned:
            state.result(None)
    finally:
        _operation.reset(token)


def execute_business_sql(connection, sql, params=(), *, record_columns=None):
    """Execute one registered query and record only the rows its caller obtains."""
    if _store is None:
        return connection.execute(sql, params)
    with business_operation("sql.query", {"sql": sql, "bindings": params}) as op:
        cursor = connection.execute(sql, params)
        wrapped = BusinessCursor(cursor, op, record_columns)
        op.result({"columns": wrapped.columns})
        return wrapped


def iter_sql_rows(cursor, batch_size):
    """Use batched SQLite reads while recording rows as they are consumed."""
    if isinstance(cursor, BusinessCursor):
        return cursor.iter_rows(batch_size)
    return _fetch_batches(cursor, batch_size)


def _fetch_batches(cursor, batch_size):
    while rows := cursor.fetchmany(batch_size):
        yield from rows
        del rows


class BusinessCursor:
    def __init__(self, cursor, operation, record_columns):
        self.cursor = cursor
        self.operation = operation
        columns = [column[0] for column in cursor.description or ()]
        allowed = set(record_columns) if record_columns is not None else set(columns)
        self.indexes = [index for index, column in enumerate(columns) if column in allowed]
        self.columns = [columns[index] for index in self.indexes]

    def _rows(self, rows):
        values = [[row[column] for column in self.columns] if isinstance(row, Mapping)
                  else [row[index] for index in self.indexes] for row in rows]
        self.operation.record("rows", {"columns": self.columns, "rows": values},
                              duration_ms=self.operation.elapsed())

    def fetchone(self):
        row = self._fetch(self.cursor.fetchone)
        self._rows([] if row is None else [row])
        return row

    def fetchmany(self, size=None):
        rows = self._fetch(self.cursor.fetchmany) if size is None else self._fetch(self.cursor.fetchmany, size)
        self._rows(rows)
        return rows

    def fetchall(self):
        rows = self._fetch(self.cursor.fetchall)
        for start in range(0, len(rows), 100):
            self._rows(rows[start:start + 100])
        if not rows:
            self._rows([])
        return rows

    def __iter__(self):
        return self.iter_rows()

    def iter_rows(self, batch_size=None):
        batch = []
        wrote = False
        rows = self.cursor if batch_size is None else _fetch_batches(self.cursor, batch_size)
        try:
            for row in rows:
                batch.append(row)
                if len(batch) == 100:
                    self._rows(batch)
                    batch.clear()
                    wrote = True
                yield row
        except Exception as exc:
            self._error(exc)
            raise
        finally:
            if batch or not wrote:
                self._rows(batch)

    def _fetch(self, fetch, *args):
        try:
            return fetch(*args)
        except Exception as exc:
            self._error(exc)
            raise

    def _error(self, exc):
        self.operation.record("error", {"type": type(exc).__name__, "message": str(exc)},
                              error_type=type(exc).__name__, duration_ms=self.operation.elapsed())

    def __getattr__(self, name):
        return getattr(self.cursor, name)
