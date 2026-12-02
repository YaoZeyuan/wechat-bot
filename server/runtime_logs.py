"""Read-only, field-limited views of the local server's rotating JSON logs."""
from __future__ import annotations

import hashlib
import json
import math
import os
import re
import sqlite3
from contextlib import closing
from datetime import datetime, timezone
from ipaddress import ip_address
from pathlib import Path
from typing import Annotated
from urllib.parse import urlsplit
from uuid import UUID, uuid5

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response

from .business_logs import EVENT_ID, RUN_ID, LogExpired, LogMissing, business_log_store
from .logging_setup import MESSAGES, UVICORN_MESSAGES

router = APIRouter(prefix="/api/runtime-logs", tags=["运行日志"])
REPOSITORY = Path(__file__).resolve().parents[1]
LOG_DIR = REPOSITORY / "local-data" / "logs"
JOBS_DB = REPOSITORY / "local-data" / "sender" / "jobs.sqlite"
# RotatingFileHandler rolls at 5 MiB. Bound memory even for an oversized last entry.
MAX_FILE_BYTES = 6 * 1024 * 1024
ID_PATTERN = re.compile(r"[0-9a-f]{24}-[0-9a-f]{1,16}-[0-9a-f]{24}")
UUID_PATTERN = r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
LEVELS = {"debug", "info", "warning", "error", "critical"}
MODULES = {
    "wechat_bot.http": "HTTP 请求", "wechat_bot.ai_chat": "模型调用",
    "wechat_bot.chat_summary": "生成报告", "wechat_bot.trial": "群聊审判",
    "wechat_bot.sender": "手机发送", "wechat_bot.reader": "读取与监听",
    "wechat_bot.polling": "读取与监听", "wechat_bot.automation": "规则投递",
    "wechat_bot.business": "业务记录",
    "uvicorn": "服务运行", "uvicorn.error": "服务运行",
}
# Messages, exceptions, Uvicorn events, model prompts and command lines may all
# contain user data. Describe events from known source constants, never raw text.
EVENTS = {
    **MESSAGES,
    "ai_chat_request": "正在请求模型", "ai_chat_response": "已收到模型响应",
    "ai_chat_transport_error": "模型接口连接失败或超时", "ai_chat_http_error": "模型接口返回错误",
    "ai_chat_response_parse_failed": "模型响应解析失败", "ai_chat_response_content_invalid": "模型响应正文无效",
    "chat_summary_failed": "聊天梳理失败", "chat_summary_preview_failed": "聊天梳理预览失败",
    "chat_summary_cache_hit": "已使用梳理缓存", "chat_summary_pdf_ready": "梳理报告已生成",
    "sender_preflight": "发送依赖检查", "sender_step_screen_failed": "步骤截图失败",
    "sender_job_step": "发送任务执行步骤", "sender_history_cleanup_failed": "发送历史清理失败",
    "trial_group_step": "审判执行步骤", "trial_group_failed": "群聊审判失败",
    "trial_penalty_failed": "审判处置失败", "trial_penalties_skipped": "审判处置已跳过",
    "trial_resume_failed": "审判续跑失败", "trial_preview_step": "审判预览执行步骤",
    "trial_preview_failed": "审判预览失败", "trial_status_failed": "审判状态查询失败",
    "trial_ai_save_failed": "审判模型配置保存失败", "global_ai_save_failed": "全局模型配置保存失败",
    "desktop_group_cursor_reset": "群读取游标已重置", "desktop_group_rule_deleted": "已删除群规则",
    "desktop_plugin_defaults_changed": "插件默认配置已更新", "desktop_group_deleted": "已删除监听群",
    "adb_keepalive_ok": "无线连接检查完成", "adb_keepalive_failed": "无线连接检查失败",
    "adb_wireless_timeout": "无线调试超时", "adb_wireless_result": "无线调试操作完成",
    "adb_restart_started": "开始重启 ADB", "adb_restart_finished": "已重启 ADB",
    "adb_restart_failed": "重启 ADB 失败", "adb_stop_unconfirmed": "ADB 停止状态待确认",
    "chat_history_step": "聊天记录读取步骤",
    "chat_history_read": "聊天记录读取完成", "chat_history_read_failed": "聊天记录读取失败",
}
HISTORY_STEPS = {
    "account_source", "message_query", "shard_query_decode", "sender_profiles",
    "verify_query_account", "media", "avatar_links", "verify_response_account",
}
ERROR_TYPES = {
    "TimeoutError", "ConnectTimeout", "ReadTimeout", "HTTPError", "URLError", "OSError",
    "ConnectionError", "ConnectionRefusedError", "ConnectionResetError", "BrokenPipeError",
    "PermissionError", "FileNotFoundError", "SSLError", "SSLCertVerificationError", "gaierror",
    "ChatError", "SendError", "KeyError", "ValueError", "TypeError", "JSONDecodeError",
    "IndexError", "OperationalError", "DatabaseError", "IntegrityError", "ValidationError",
    "RuntimeError", "TimeoutExpired",
}
BUSINESS_STATES = {
    "queued", "pending", "ready", "running", "completed", "acknowledged", "failed",
    "uncertain", "unknown", "sending", "sent", "checked", "succeeded", "error",
}
REF_KEYS = ("trace_id", "http_request_id", "job_id", "model_request_id", "delivery_id", "run_id")
PHASE_LABELS = {"request": "输入参数", "result": "返回结果", "rows": "SQL 结果行", "error": "处理失败"}


def _route_templates(request: Request):
    # The cached OpenAPI contains effective paths for nested routers, too.
    return frozenset(request.app.openapi()["paths"])


RouteTemplates = Annotated[frozenset[str], Depends(_route_templates)]


def _iso(value):
    if not isinstance(value, str) or len(value) > 48:
        return None
    try:
        dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
        if dt.tzinfo is not None:
            return dt.astimezone(timezone.utc).isoformat(timespec="microseconds")
    except (ValueError, OverflowError):
        pass
    return None


def _valid(value, pattern):
    return value if isinstance(value, str) and re.fullmatch(pattern, value) else None


def _milliseconds(value):
    return value if type(value) in (float, int) and 0 <= value <= 10**11 and math.isfinite(value) else None


def _history_ids():
    """Validate legacy model/request associations against the browsable task list."""
    try:
        with closing(sqlite3.connect(JOBS_DB.as_uri() + "?mode=ro", uri=True, timeout=.15)) as conn:
            return {row[0] for row in conn.execute("SELECT job_id FROM sender_history ORDER BY rowid DESC LIMIT 100")}
    except sqlite3.Error:
        return set()


def _event(raw, identifier, tasks, routes, *, include_capture_error=False):
    try:
        data = json.loads(raw)
    except (ValueError, RecursionError):
        return None
    if not isinstance(data, dict):
        return None
    timestamp = _iso(data.get("timestamp"))
    if timestamp is None:
        return None
    name = data.get("event")
    logger = data.get("logger")
    module = logger if isinstance(logger, str) and logger in MODULES else "other"
    if isinstance(name, str) and name in EVENTS:
        event, summary = name, EVENTS[name]
    elif module.startswith("uvicorn"):
        event = "server_lifecycle"
        summary = next((msg for prefix, msg in UVICORN_MESSAGES.items()
                        if isinstance(name, str) and name.startswith(prefix)), "服务运行事件")
    else:
        event, summary = "other", "其他运行事件"
    level = data.get("level")
    level = level if isinstance(level, str) and level in LEVELS else "unknown"
    raw_status = data.get("status")
    http_status = raw_status if type(raw_status) is int and 100 <= raw_status <= 599 else None
    route = data.get("route")
    method = data.get("method")
    if event == "http_request" and isinstance(route, str) and route in routes and method in ("GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"):
        summary = f"{method} {route}"
    business = raw_status if isinstance(raw_status, str) and raw_status in BUSINESS_STATES else None
    if data.get("ok") is False:
        business = "failed"
    failed = (level in {"error", "critical"} or (http_status or 0) >= 400
              or business in {"failed", "error", "uncertain"}
              or event.endswith(("_failed", "_error", "_timeout", "_unavailable", "_invalid"))
              or event == "trial_penalties_skipped")
    old_id = data.get("request_id")
    http_id = _valid(data.get("http_request_id"), r"[a-f0-9]{32}") or _valid(old_id, r"[a-f0-9]{32}")
    trace_id = _valid(data.get("trace_id"), r"[a-f0-9]{32}") or http_id
    step = data.get("step")
    step = step if event == "chat_history_step" and isinstance(step, str) and step in HISTORY_STEPS else None
    if step:
        summary = f"聊天记录读取 · {step}"
    model_id = (_valid(old_id, UUID_PATTERN + "(?::" + UUID_PATTERN + ")?")
                if module == "wechat_bot.ai_chat" else None)
    job_candidate = (model_id or "").partition(":")[0] or _valid(old_id, UUID_PATTERN)
    trial = _valid(data.get("trial_id"), UUID_PATTERN)
    if trial and module == "wechat_bot.trial":
        job_candidate = str(uuid5(UUID(trial), "start"))
    job_id = job_candidate if job_candidate in tasks else None
    delivery = data.get("delivery_id")
    delivery = delivery if type(delivery) is int and 0 < delivery <= 2**53 - 1 else None
    duration = data.get("duration_ms")
    if duration is None and type(data.get("elapsed_seconds")) in (float, int):
        seconds = data["elapsed_seconds"]
        duration = seconds * 1000 if 0 <= seconds <= 10**8 else None
    duration = _milliseconds(duration)
    error = data.get("error_type")
    error = error if isinstance(error, str) and error in ERROR_TYPES else None
    model = _valid(data.get("model"), r"[A-Za-z0-9][A-Za-z0-9_./:-]{0,95}") if module == "wechat_bot.ai_chat" else None
    if model and model.lower().startswith(("sk-", "sk_", "bearer", "eyj")):
        model = None
    provider = data.get("provider")
    row = {
        "id": identifier, "timestamp": timestamp, "level": level, "module": module, "event": event,
        "summary": summary, "stage": MODULES.get(module, "服务运行"), "failed": failed,
        "http_status": http_status, "business_status": business, "http_request_id": http_id,
        "job_id": job_id, "model_request_id": model_id, "delivery_id": delivery, "error_type": error,
        "duration_ms": duration, "model": model,
        "trace_id": trace_id, "step": step,
        "step_during_ms": _milliseconds(data.get("step_during_ms")) if step else None,
        "total_during_ms": _milliseconds(data.get("total_during_ms"))
        if step or event in {"http_request", "chat_history_read", "chat_history_read_failed"} else None,
        "provider": provider if provider in ("deepseek", "doubao", "compatible") else None,
    }
    run = _valid(data.get("business_run_id"), RUN_ID)
    if run:
        row["run_id"] = run
    if include_capture_error and event == "business_capture_failed":
        failure = data.get("capture_error")
        row["capture_error"] = failure[:2048] if isinstance(failure, str) else "这条业务记录的原文未写入"
    return row


def _snapshots():
    seen = set()
    for index in range(4):
        path = LOG_DIR / ("server.log" if not index else f"server.log.{index}")
        try:
            with path.open("rb") as stream:
                stat = os.fstat(stream.fileno())
                # The identity survives renames. A line digest also checks the exact
                # occurrence after truncation/replacement, even at the same offset.
                signature = (stat.st_dev, stat.st_ino, getattr(stat, "st_birthtime_ns", 0))
                file_id = hashlib.blake2s(str(signature).encode(), digest_size=12).hexdigest()
                if file_id in seen:
                    continue
                seen.add(file_id)
                start = max(0, stat.st_size - MAX_FILE_BYTES)
                stream.seek(start)
                contents = stream.read(min(stat.st_size, MAX_FILE_BYTES))
        except FileNotFoundError:
            continue
        except OSError as exc:
            raise HTTPException(503, "运行日志暂时无法读取") from exc
        if start:
            skip = contents.find(b"\n") + 1
            if not skip:
                continue
            start += skip
            contents = contents[skip:]
        yield file_id, start, contents


def _lines():
    for file_id, start, contents in _snapshots():
        end = contents.rfind(b"\n")
        while end >= 0:
            begin = contents.rfind(b"\n", 0, end) + 1
            raw = contents[begin:end]
            end = begin - 1
            if raw:
                digest = hashlib.blake2s(raw, digest_size=12).hexdigest()
                yield f"{file_id}-{start + begin:x}-{digest}", raw


def _check_id(value):
    if not ID_PATTERN.fullmatch(value):
        raise HTTPException(422, "日志定位编号格式不正确")


def _gone():
    raise HTTPException(410, "对应日志已轮转清理、已替换或超出可查询范围，请保留复制时的故障摘要。")


def _business_summary(row):
    failed = row["error_type"] is not None
    return {
        "id": row["id"], "timestamp": row["timestamp"], "level": "error" if failed else "info",
        "module": row["operation"].partition(".")[0], "event": f'{row["operation"]}.{row["phase"]}',
        "summary": f'{row["operation"]} · {PHASE_LABELS.get(row["phase"], row["phase"])}',
        "stage": "业务记录", "failed": failed, "business_status": "failed" if failed else None,
        "http_request_id": row["http_request_id"], "error_type": row["error_type"],
        "trace_id": _valid(row["http_request_id"], r"[a-f0-9]{32}"),
        "duration_ms": row["duration_ms"], "run_id": row["run_id"], "operation_id": row["operation_id"],
        "payload_bytes": row["size"], "http_status": None, "job_id": None, "model_request_id": None,
        "delivery_id": None, "model": None, "provider": None,
    }


def _business_call(reader, *args, **kwargs):
    try:
        return reader(*args, **kwargs)
    except LogExpired:
        _gone()
    except (LogMissing, sqlite3.Error, OSError) as exc:
        raise HTTPException(503, str(exc) if isinstance(exc, LogMissing) else "业务日志暂时无法读取") from exc
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc


def _is_loopback(host):
    if host == "localhost":
        return True
    try:
        return ip_address(host).is_loopback
    except (TypeError, ValueError):
        return False


def _local_business_access(request, response):
    if request is not None:
        origin = request.headers.get("origin")
        try:
            origin_ok = not origin or _is_loopback(urlsplit(origin).hostname)
        except ValueError:
            origin_ok = False
        if not (request.client and _is_loopback(request.client.host)
                and _is_loopback(request.url.hostname) and origin_ok):
            raise HTTPException(403, "业务原文仅限本机回环地址访问")
    if response is not None:
        response.headers["Cache-Control"] = "no-store"


@router.get("/runs/{run_id}")
def business_run(run_id: str, cursor: str | None = None, limit: Annotated[int, Query(ge=1, le=100)] = 50,
                 request: Request = None, response: Response = None):
    _local_business_access(request, response)
    if not RUN_ID.fullmatch(run_id) or (cursor and not EVENT_ID.fullmatch(cursor)):
        raise HTTPException(422, "业务运行编号或分页位置无效")
    rows, next_cursor = _business_call(business_log_store().events, run_id=run_id, cursor=cursor, limit=limit)
    return {"run_id": run_id, "items": [_business_summary(row) for row in rows], "next_cursor": next_cursor}


@router.get("/{identifier}/payload")
def business_payload(identifier: str, offset: Annotated[int, Query(ge=0)] = 0,
                     limit: Annotated[int, Query(ge=4, le=262144)] = 65536,
                     request: Request = None, response: Response = None):
    _local_business_access(request, response)
    if not EVENT_ID.fullmatch(identifier):
        raise HTTPException(422, "业务事件编号无效")
    return _business_call(business_log_store().payload, identifier, offset, limit)


@router.get("")
def list_events(start: str | None = None, end: str | None = None, level: str = "",
                module: Annotated[str, Query(max_length=100)] = "",
                event: Annotated[str, Query(max_length=100)] = "",
                reference: Annotated[str, Query(max_length=100)] = "", failed_only: bool = False,
                cursor: str | None = None, limit: Annotated[int, Query(ge=1, le=100)] = 50,
                source: str = "system",
                routes: RouteTemplates = frozenset(), request: Request = None, response: Response = None,
                trace_id: Annotated[str, Query(max_length=32)] = ""):
    lower, upper = _iso(start), _iso(end)
    if (start and not lower) or (end and not upper) or (lower and upper and lower > upper):
        raise HTTPException(422, "请指定有效的带时区时间范围")
    if level and level.lower() not in LEVELS:
        raise HTTPException(422, "不支持此日志级别")
    if trace_id and not _valid(trace_id, r"[a-f0-9]{32}"):
        raise HTTPException(422, "链路编号应为完整的 32 位十六进制 trace_id")
    if source == "business":
        if trace_id and reference and reference != trace_id:
            raise HTTPException(422, "业务记录的链路编号与其他关联编号请分别查询")
        _local_business_access(request, response)
        if cursor and not EVENT_ID.fullmatch(cursor):
            raise HTTPException(422, "业务日志分页位置无效")
        store = business_log_store()
        rows, next_cursor = _business_call(
            store.events, cursor=cursor, limit=limit, start=lower, end=upper,
            level=level.lower(), module=module, event=event, reference=trace_id or reference, failed_only=failed_only,
        )
        return {"items": [_business_summary(row) for row in rows],
                "next_cursor": next_cursor, "recording_error": store.last_error}
    if source != "system":
        raise HTTPException(422, "不支持此日志来源")
    if cursor:
        _check_id(cursor)
    tasks = _history_ids()
    items = []
    for identifier, raw in _lines():
        if cursor:
            if cursor == identifier:
                cursor = None
            continue
        row = _event(raw, identifier, tasks, routes)
        if not row or (lower and row["timestamp"] < lower) or (upper and row["timestamp"] > upper):
            continue
        if level and level.lower() != row["level"] or failed_only and not row["failed"]:
            continue
        if module.casefold() not in row["module"].casefold() or event.casefold() not in row["event"].casefold():
            continue
        if reference and not any(row.get(key) is not None and str(row[key]) == reference for key in REF_KEYS):
            continue
        if trace_id and row.get("trace_id") != trace_id:
            continue
        if len(items) == limit:
            return {"items": items, "next_cursor": items[-1]["id"]}
        items.append(row)
    if cursor:
        _gone()
    return {"items": items, "next_cursor": None}


@router.get("/{identifier}")
def event_detail(identifier: str, routes: RouteTemplates = frozenset(), request: Request = None, response: Response = None):
    if EVENT_ID.fullmatch(identifier):
        _local_business_access(request, response)
        store = business_log_store()
        row = _business_call(store.event, identifier)
        # Request chains take precedence; legacy records retain their run lookup.
        trace_id = _valid(row["http_request_id"], r"[a-f0-9]{32}")
        related, _ = _business_call(store.events, reference=trace_id or row["run_id"], limit=21)
        return {"event": _business_summary(row), "repository_path": str(REPOSITORY),
                "related": [_business_summary(item) for item in related if item["id"] != identifier][:20],
                "recording_error": store.last_error if row["run_id"] == store.last_error_run else None}
    _check_id(identifier)
    tasks = _history_ids()
    row = next((_event(raw, key, tasks, routes, include_capture_error=True)
                for key, raw in _lines() if key == identifier), None)
    if row is None:
        _gone()
    refs = ({"trace_id": row["trace_id"]} if row.get("trace_id")
            else {key: row[key] for key in REF_KEYS if row.get(key) is not None})
    related = []
    if refs:
        for key, raw in _lines():
            if key == identifier:
                continue
            candidate = _event(raw, key, tasks, routes)
            if candidate and any(candidate.get(field) == value for field, value in refs.items()):
                related.append(candidate)
                if len(related) == 20:
                    break
    failure = row.pop("capture_error", None)
    result = {"event": row, "repository_path": str(REPOSITORY), "related": related}
    if failure:
        # The summary remains available when its original payload could not be appended.
        _local_business_access(request, response)
        result["recording_error"] = failure
    return result
