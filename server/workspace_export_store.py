"""Durable, account-scoped metadata for local workbench exports."""

import json
import re
import sqlite3
from contextlib import closing, contextmanager
from datetime import datetime
from pathlib import Path
from threading import Lock

from .business_logs import BusinessLog, LogExpired, LogMissing
from .chat_transcript import BEIJING


class ExportQueueFull(Exception):
    pass


class ExportJobStore:
    def __init__(self, root, log_root, legacy_scope):
        self.root = Path(root).resolve()
        self.index = self.root / ".jobs.sqlite"
        self.log = BusinessLog(Path(log_root))
        self.legacy_scope = legacy_scope
        self.ready = False
        self.prepare_lock = Lock()

    def _prepare(self):
        # Mounting the router must not create files or read a person's log history.
        with self.prepare_lock:
            if self.ready:
                return
            self.root.mkdir(parents=True, exist_ok=True)
            with closing(sqlite3.connect(self.index, timeout=10)) as db, db:
                db.execute("""CREATE TABLE IF NOT EXISTS jobs (
                    id TEXT PRIMARY KEY, account_ref TEXT NOT NULL,
                    status TEXT NOT NULL, created_at TEXT NOT NULL, metadata TEXT NOT NULL
                )""")
                db.execute("CREATE INDEX IF NOT EXISTS jobs_account ON jobs(account_ref, created_at DESC)")
                db.execute("CREATE INDEX IF NOT EXISTS jobs_status ON jobs(status)")
                existing = {row[0] for row in db.execute("SELECT id FROM jobs")}
                old = {folder.name[9:]: folder for folder in self.root.iterdir()
                       if re.fullmatch(r"\d{8}-[0-9a-f]{32}", folder.name) and folder.name[9:] not in existing}
                if old and self.log.index.is_file():
                    for job in self._legacy_jobs(old):
                        self._insert(db, job, ignore_existing=True)
            self.ready = True

    def _metadata(self, event):
        # Only the small request and result envelopes carry ownership and file
        # metadata. Never load a "rows" event, which contains the chat transcript.
        if event["size"] > 32_768:
            return None
        return json.loads(self.log.payload(event["id"], 0, 32_768)["text"])

    def _legacy_jobs(self, folders):
        matches = {}
        cursor = None
        while True:
            try:
                events, cursor = self.log.events(event="history.export.result", cursor=cursor, limit=100)
            except (LogExpired, LogMissing, OSError, sqlite3.Error):
                break
            for event in events:
                if event["operation"] != "history.export" or event["phase"] != "result":
                    continue
                try:
                    result = self._metadata(event)
                    if not isinstance(result, dict) or result.get("job_id") not in folders:
                        continue
                    job_id = result["job_id"]
                    if job_id in matches:
                        matches[job_id] = None  # Ambiguous provenance.
                        continue
                    requests, more = self.log.events(run_id=event["run_id"], event="history.export.request", limit=2)
                    if (more or len(requests) != 1 or requests[0]["operation"] != "history.export"
                            or requests[0]["phase"] != "request" or requests[0]["operation_id"] != event["operation_id"]):
                        continue
                    params = self._metadata(requests[0])
                    started = datetime.fromisoformat(requests[0]["timestamp"]).astimezone(BEIJING)
                    folder = folders[job_id]
                    # The worker can start after midnight. The published folder
                    # carries the submission day used when the range was chosen.
                    day = datetime.strptime(folder.name[:8], "%Y%m%d").replace(tzinfo=BEIJING)
                    scope = self.legacy_scope(params, day)
                    path = Path(result["path"])
                    allowed_files = ("chat.txt",) if params["format"] == "txt" else ("index.html", "wechat-chat.zip")
                    if (path.parent != folder or path.name not in allowed_files or path.resolve() != path
                            or not path.is_file() or path.stat().st_size != result["bytes"]):
                        continue
                    matches[job_id] = {
                        "id": job_id, "account_ref": params["account_ref"], "session_id": params["session_id"],
                        "session_name": params["session_id"], "scope": scope, "format": params["format"],
                        "created_at": started.isoformat(), "status": "completed", "count": result["count"],
                        "total_count": result["count"], "missing_media": result["missing_media"], "path": str(path),
                        "run_id": event["run_id"], "request_id": event["http_request_id"],
                    }
                except (LogExpired, LogMissing, OSError, sqlite3.Error, ValueError, KeyError, TypeError):
                    continue
            if cursor is None:
                break
        return [job for job in matches.values() if job is not None]

    @contextmanager
    def _transaction(self):
        self._prepare()
        with closing(sqlite3.connect(self.index, timeout=10)) as db, db:
            db.execute("BEGIN IMMEDIATE")
            yield db

    @staticmethod
    def _insert(db, job, *, ignore_existing=False):
        sql = "INSERT OR IGNORE" if ignore_existing else "INSERT"
        db.execute(sql + " INTO jobs(id,account_ref,status,created_at,metadata) VALUES (?,?,?,?,?)",
                   (job["id"], job["account_ref"], job["status"], job["created_at"], json.dumps(job, ensure_ascii=False)))

    @staticmethod
    def _save(db, job):
        db.execute("UPDATE jobs SET status=?, metadata=? WHERE id=?",
                   (job["status"], json.dumps(job, ensure_ascii=False), job["id"]))

    def _lease_file(self, job_id):
        return self.root / f".worker-{job_id}.sqlite"

    def _recover_pending(self, db):
        for row, in db.execute("SELECT metadata FROM jobs WHERE status IN ('running','queued','cancelling')").fetchall():
            job = json.loads(row)
            lease = self._lease_file(job["id"])
            if lease.exists():
                try:
                    with closing(sqlite3.connect(lease, timeout=0)) as probe:
                        probe.execute("BEGIN IMMEDIATE")
                except sqlite3.OperationalError:
                    # A live worker, or ownership cannot currently be verified.
                    continue
                lease.unlink(missing_ok=True)
            if job["status"] == "cancelling":
                # A committed cancellation always wins over an abandoned file.
                # A live worker keeps the lease locked until its cleanup ends.
                job.update(status="cancelled")
                job.pop("path", None)
                job.pop("error", None)
                self._save(db, job)
                continue
            folder = self.root / (datetime.fromisoformat(job["created_at"]).strftime("%Y%m%d") + "-" + job["id"])
            if job.get("kind") == "moments":
                names = ("moments.md",) if job["format"] == "markdown" else ("wechat-moments.zip",)
            else:
                names = ("chat.txt",) if job["format"] == "txt" else ("wechat-chat.zip", "index.html")
            artifact = next((folder / name for name in names if (folder / name).is_file()
                             and (folder / name).resolve() == folder / name), None)
            if artifact:
                job.update(status="completed", path=str(artifact))
            else:
                job.update(status="failed", error="导出在生成文件前中断，请重新导出。")
            self._save(db, job)

    def create(self, job):
        with self._transaction() as db:
            self._recover_pending(db)
            if db.execute("SELECT count(*) FROM jobs WHERE status IN ('running','queued','cancelling')").fetchone()[0] >= 8:
                raise ExportQueueFull()
            # This per-task SQLite write lock is released by the OS on process
            # exit. A second server can query state without taking over live work.
            lease = sqlite3.connect(self._lease_file(job["id"]), timeout=0, check_same_thread=False)
            try:
                lease.execute("BEGIN IMMEDIATE")
                self._insert(db, job)
                db.commit()
            except BaseException:
                lease.close()
                raise
            return lease

    def release(self, job_id, lease):
        lease.close()
        self._lease_file(job_id).unlink(missing_ok=True)

    def update(self, job_id, **fields):
        with self._transaction() as db:
            row = db.execute("SELECT metadata FROM jobs WHERE id=?", (job_id,)).fetchone()
            if row is None:
                raise KeyError(job_id)
            job = json.loads(row[0])
            state, target = job["status"], fields.get("status")
            # A worker may have verified more images just before seeing the
            # cancellation. Keep its final counters while it unwinds.
            if state == "cancelled" or (state == "cancelling" and fields.keys() != {"image_progress"}):
                return False
            if target and target != state:
                allowed = {"queued": {"running", "failed"}, "running": {"completed", "failed"}}
                if target not in allowed.get(state, set()):
                    return False
            elif target and state in {"completed", "failed"}:
                return False
            job.update(fields)
            self._save(db, job)
            return True

    def start(self, job_id, **fields):
        """Claim a queued task without resurrecting a cancelled queue entry."""
        with self._transaction() as db:
            row = db.execute("SELECT metadata FROM jobs WHERE id=?", (job_id,)).fetchone()
            if row is None:
                raise KeyError(job_id)
            job = json.loads(row[0])
            if job["status"] != "queued":
                return False
            job.update(fields, status="running")
            self._save(db, job)
            return True

    def request_cancel(self, job_id, account_ref):
        """Persist intent for the owning account; terminal states are unchanged."""
        with self._transaction() as db:
            row = db.execute("SELECT metadata FROM jobs WHERE id=? AND account_ref=?",
                             (job_id, account_ref)).fetchone()
            if row is None:
                return None
            job = json.loads(row[0])
            if job["status"] == "queued":
                job["status"] = "cancelled"
            elif job["status"] == "running":
                job["status"] = "cancelling"
            else:
                return job
            job.pop("error", None)
            job.pop("path", None)
            self._save(db, job)
            return job

    def cancel_requested(self, job_id):
        """Check one row without a write transaction, lease probing or recovery."""
        self._prepare()
        with closing(sqlite3.connect(self.index.as_uri() + "?mode=ro", uri=True, timeout=5)) as db:
            row = db.execute("SELECT status FROM jobs WHERE id=?", (job_id,)).fetchone()
        if row is None:
            raise KeyError(job_id)
        return row[0] in {"cancelling", "cancelled"}

    def finish_cancel(self, job_id):
        """Acknowledge cooperative cleanup; do not cancel a completed export."""
        with self._transaction() as db:
            row = db.execute("SELECT metadata FROM jobs WHERE id=?", (job_id,)).fetchone()
            if row is None:
                raise KeyError(job_id)
            job = json.loads(row[0])
            if job["status"] == "cancelled":
                return True
            if job["status"] != "cancelling":
                return False
            job.update(status="cancelled")
            job.pop("path", None)
            job.pop("error", None)
            self._save(db, job)
            return True

    def publish(self, job_id, publish_callback, **fields):
        """Serialize the final rename and completed state against cancellation.

        The callback must only publish an already completed temporary artifact,
        not render or archive it. A cancellation committed first prevents the
        callback; publication committed first leaves a completed download.
        """
        with self._transaction() as db:
            row = db.execute("SELECT metadata FROM jobs WHERE id=?", (job_id,)).fetchone()
            if row is None:
                raise KeyError(job_id)
            job = json.loads(row[0])
            if job["status"] != "running":
                return False
            publish_callback()
            job.update(fields, status="completed")
            job.pop("error", None)
            self._save(db, job)
            return True

    def get(self, job_id, account_ref):
        with self._transaction() as db:
            self._recover_pending(db)
            row = db.execute("SELECT metadata FROM jobs WHERE id=? AND account_ref=?", (job_id, account_ref)).fetchone()
            return json.loads(row[0]) if row else None

    def for_account(self, account_ref):
        with self._transaction() as db:
            self._recover_pending(db)
            rows = db.execute("SELECT metadata FROM jobs WHERE account_ref=? ORDER BY created_at DESC, rowid DESC",
                              (account_ref,))
            return [json.loads(row[0]) for row in rows]
