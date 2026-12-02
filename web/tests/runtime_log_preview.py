"""Serve the built workspace and production log reader against disposable synthetic logs."""

import argparse
import json
from pathlib import Path
import sqlite3
import sys
from contextlib import closing
from tempfile import TemporaryDirectory
from uuid import UUID, uuid5

from fastapi import FastAPI
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
import uvicorn

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from server import business_logs, runtime_logs


def fixture(directory):
    runtime_logs.LOG_DIR = directory
    runtime_logs.JOBS_DB = directory / "jobs.sqlite"
    namespace = UUID("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
    jobs = []
    records = []
    for minute in (1, 2):
        job = str(uuid5(namespace, str(minute)))
        call = f"{job}:{uuid5(namespace, str(minute) + '-model')}"
        jobs.append({"id": job, "source": "chat_trial", "status": "failed", "created_ms": 1796083200000 + minute * 60000,
                     "target": {"name": "测试讨论组"}})
        for second, event in enumerate(("ai_chat_request", "ai_chat_transport_error")):
            records.append({"timestamp": f"2026-12-01T00:0{minute}:0{second}Z", "logger": "wechat_bot.ai_chat",
                            "event": event, "request_id": call, "level": "warning" if second else "info",
                            "model": "fixture-model", "error_type": "TimeoutError" if second else None})
    with closing(sqlite3.connect(runtime_logs.JOBS_DB)) as db, db:
        db.execute("CREATE TABLE sender_history (job_id TEXT PRIMARY KEY)")
        db.executemany("INSERT INTO sender_history VALUES (?)", ((job["id"],) for job in jobs))
    (directory / "server.log").write_text("".join(json.dumps(r) + "\n" for r in records), encoding="utf-8")
    business_logs.enable_business_logging(directory)
    with closing(sqlite3.connect(":memory:")) as db:
        db.execute("CREATE TABLE fixture_messages (message_id INTEGER, body TEXT)")
        db.executemany("INSERT INTO fixture_messages VALUES (?, ?)", [(1, "第一次请求的记录"), (2, "第二次请求的记录")])
        for attempt in (1, 2):
            try:
                with business_logs.business_operation("fixture.history", {"attempt": attempt, "session_id": "fixture@chatroom"}):
                    business_logs.execute_business_sql(
                        db, "SELECT body FROM fixture_messages WHERE message_id=?", (attempt,),
                    ).fetchall()
                    raise TimeoutError("合成查询超时")
            except TimeoutError:
                pass
    return jobs


def app_for(jobs, dist):
    app = FastAPI()
    app.include_router(runtime_logs.router)
    app.mount("/assets", StaticFiles(directory=dist / "assets"))

    @app.get("/api/reader/local-accounts")
    def accounts():
        return {"items": [], "selected": None}

    @app.get("/api/sender/history")
    def history(offset: int = 0):
        return jobs[::-1][offset:offset + 50]

    @app.get("/api/sender/jobs/{job_id}")
    def job_detail(job_id: str):
        return {"request_id": job_id, "steps": ["模型调用超时"], "status": "failed", "items": ["failed"]}

    @app.get("/api/sender/history/{job_id}/ai")
    def model_history(job_id: str):
        return [{"msg": "ai_chat_transport_error", "model": "fixture-model"}] if any(job["id"] == job_id for job in jobs) else []

    @app.get("/favicon.svg")
    def favicon():
        return FileResponse(dist / "favicon.svg")

    @app.get("/sender-history")
    @app.get("/runtime-logs")
    def page():
        return FileResponse(dist / "index.html")

    return app


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8146)
    args = parser.parse_args()
    dist = ROOT / "web" / "dist"
    if not (dist / "index.html").is_file():
        parser.error("Build web/dist first")
    with TemporaryDirectory() as temp:
        uvicorn.run(app_for(fixture(Path(temp)), dist), host="127.0.0.1", port=args.port, access_log=False)
