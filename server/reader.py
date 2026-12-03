"""Desktop message-source setup endpoints."""

import asyncio
import hashlib
import json
import os
import sqlite3
import structlog
from contextlib import asynccontextmanager, contextmanager
from datetime import date, datetime, timezone
from fastapi.responses import FileResponse, PlainTextResponse, Response

from .chat_transcript import read_transcript
from . import global_ai
from .plugin import ai_chat
from .plugin import chat_summary
from uuid import UUID, uuid4
from urllib.parse import quote, urlencode
from pathlib import Path
from typing import Annotated, Literal
from threading import Lock, RLock
from time import perf_counter
from tempfile import NamedTemporaryFile

from fastapi import APIRouter, BackgroundTasks, HTTPException, Query, Request
from pydantic import BaseModel, Field, SecretStr, computed_field

from .ciphertalk import SourceError
from .sqlcipher_reader import SqlCipherReader, history_step_timer
from .database_keys import find_key_manifest
from .account_profile import read_contact_profile
from .local_accounts import ReaderProfile, account_reference, discover_accounts, storage_path
from .history_images import load_image_keys, read_link_card_cover, read_location_map, read_message_image, read_mini_program_cover, read_video_cover
from .history_emojis import read_message_emoji
from .image_keys import ensure_image_keys
from .recent_reader import recent_messages
from .wechat_keys import local_account_status, refresh_local_keys
from .automation import Automation, GroupLimitError, MAX_MONITORED_GROUPS, Rule
from .plugins import HANDLERS, PLUGINS
from . import group_plugins as builtin_plugins
from .polling import incoming_text, message_id, poll_group
from .reply import SendTask
from .business_logs import business_operation
from .history_query import HistoryQueryError, query_history
from .text_emojis import text_emoji_asset, text_emoji_labels
from .workspace_exports import mount_workspace_exports
from .workspace_moments_contacts import moment_avatar_urls, moment_contacts
from .workspace_moments_content import MomentContactNames, parse_moment_with_media
from .workspace_moments_store import MOMENTS_PAGE_SIZE, get_own_moment, list_own_moments, local_moment_media, moment_media_roots
from .wechat_cdn_cache import CdnImageError, cached_cdn_image, cdn_image_available, fetch_cdn_image

router = APIRouter(prefix="/api/reader", tags=["desktop reader"])
WORKBENCH_MESSAGE_PAGE_SIZE = 200
local_history_router = APIRouter()


@router.get("/trial-preview")
def trial_preview():
    from fastapi.responses import FileResponse

    path = Path(__file__).resolve().parents[1] / "local-data" / "chat-trial-preview" / "index.html"
    if not path.is_file():
        raise HTTPException(404, "请先生成本地审判预览")
    return FileResponse(path, media_type="text/html", headers={"Cache-Control": "no-store"})


@router.get("/monitored-groups/{group_id}/plugins/ai_chat/routes")
def get_ai_chat_routes(group_id: str):
    try:
        return ai_chat.route_settings(builtin_plugins.ai_routes(group_id, store=automation.settings))
    except (OSError, ValueError, KeyError):
        raise HTTPException(422, "AI 问答配置无效，请检查本机配置文件") from None
    except sqlite3.Error:
        raise HTTPException(502, "无法读取群模型路由") from None


@router.put("/monitored-groups/{group_id}/plugins/ai_chat/routes/{route_id}")
def set_ai_chat_route(group_id: str, route_id: str, patch: ai_chat.RouteUpdate):
    try:
        if not any(item["group_id"] == group_id for item in automation.monitored_groups()):
            raise HTTPException(404, "未找到监听群")
        if route_id not in ai_chat.editable_settings().routes:
            raise KeyError(route_id)
        url = patch.base_url
        if url.scheme != "https" or url.username or url.password or url.query or url.fragment:
            raise ValueError("Invalid API Base")
        if not builtin_plugins.save_ai_route(group_id, route_id, patch, store=automation.settings):
            raise HTTPException(404, "未找到监听群")
    except KeyError:
        raise HTTPException(404, "未找到 AI 问答路由") from None
    except ValueError:
        raise HTTPException(422, "AI 问答配置无效，请检查模型参数和 API Base") from None
    except (OSError, sqlite3.Error):
        raise HTTPException(502, "无法保存 AI 问答配置") from None
    return get_ai_chat_routes(group_id)


class SummaryPreview(BaseModel):
    group_id: str = Field(min_length=1, max_length=256)
    day: date


@router.post("/plugins/chat_summary/preview")
def preview_chat_summary(request: SummaryPreview):
    if not any(group["group_id"] == request.group_id for group in automation.monitored_groups()):
        raise HTTPException(404, "未找到所选监听群")
    request_id = uuid4()
    try:
        source = history_source()
        path = chat_summary.report_pdf(source, request.group_id, request_id, request.day)
        filename = quote(chat_summary.report_filename(source, request.group_id, request.day), safe="")
        pdf = path.read_bytes()
    except (OSError, RuntimeError, ValueError, chat_summary.subprocess.SubprocessError) as exc:
        log.warning("chat_summary_preview_failed", msg="聊天梳理预览失败",
                    request_id=str(request_id), error_type=type(exc).__name__)
        reason = str(exc) if isinstance(exc, (ai_chat.ChatError, SourceError)) else "无法生成 PDF，请查看 Server 日志"
        raise HTTPException(502, reason) from None
    return Response(pdf, media_type="application/pdf", headers={
        "Content-Disposition": f"inline; filename*=UTF-8''{filename}",
        "Cache-Control": "no-store",
    })


trial_runs: dict[str, dict] = {}
trial_runs_lock = Lock()


@router.get("/trial-preview/status")
def trial_preview_status(group_id: str):
    with trial_runs_lock:
        run = trial_runs.get(group_id)
        if not run:
            return {"status": "idle", "steps": []}
        return {**run, "steps": list(run["steps"])}


@router.post("/trial-preview", status_code=202)
def generate_trial_preview(group_id: str, tasks: BackgroundTasks):
    with trial_runs_lock:
        if trial_runs.get(group_id, {}).get("status") != "running":
            trial_runs[group_id] = {"status": "running", "steps": [], "id": str(uuid4())}
            tasks.add_task(run_trial_preview, group_id, trial_runs[group_id])
    return trial_preview_status(group_id)


def run_trial_preview(group_id, run):
    from .plugin.chat_trial.__main__ import preview, read_group

    def progress(message):
        with trial_runs_lock:
            run["steps"].append(message)
        log.info("trial_preview_step", group_id=group_id, trial_id=run["id"], msg=message)

    try:
        settings = builtin_plugins.config(group_id, "chat_trial", automation.group_plugins(group_id), store=automation.settings)
        output = Path(__file__).resolve().parents[1] / "local-data" / "chat-trial-preview" / f"{run['id']}.html"
        progress(f"读取本群最近 {settings.trial_hours} 小时内最多 {settings.trial_limit} 条消息")
        transcript, names, evidence = read_group(group_id, settings.trial_hours, settings.trial_limit)
        preview(output, transcript, names, real_group=True, evidence=evidence, intro=settings.trial_intro, rules=settings.trial_prompt,
                summary_rules=settings.trial_summary, judges=settings.trial_judges.splitlines(),
                clerk_id=settings.trial_clerk, auto_warn=settings.trial_auto_warn, progress=progress)
        progress("HTML 报告已生成")
        with trial_runs_lock:
            run.update(status="completed", url=f"/api/reader/trial-preview/{run['id']}")
    except Exception as exc:
        progress(f"审判停止 · {exc}")
        log.exception("trial_preview_failed", group_id=group_id, trial_id=run["id"])
        with trial_runs_lock:
            run.update(status="failed")


@router.get("/trial-preview/{report_id}")
def open_trial_report(report_id: UUID):
    from fastapi.responses import FileResponse

    path = Path(__file__).resolve().parents[1] / "local-data" / "chat-trial-preview" / f"{report_id}.html"
    if not path.is_file():
        raise HTTPException(404, "未找到审判报告")
    return FileResponse(path, media_type="text/html", headers={"Cache-Control": "no-store"})


@router.get("/trial-request-preview")
def trial_request_preview(group_id: str):
    from .plugin.chat_trial.__main__ import TRANSCRIPT, judge_prompt

    settings = builtin_plugins.config(group_id, "chat_trial", automation.group_plugins(group_id), store=automation.settings)
    return {"text": judge_prompt(TRANSCRIPT, settings.trial_intro, settings.trial_prompt)}


@router.get("/trial-ai")
def get_trial_ai():
    try:
        return global_ai.public_settings("trial", include_api_key=True, store=automation.settings)
    except global_ai.ChatError as exc:
        raise HTTPException(502, str(exc)) from exc
    except sqlite3.Error:
        raise HTTPException(502, "无法读取审判模型配置") from None


@router.put("/trial-ai")
def set_trial_ai(settings: global_ai.Settings):
    url = settings.base_url
    if url.scheme != "https" or url.username or url.password or url.query or url.fragment:
        raise HTTPException(422, "模型 API 地址应为 HTTPS Base URL")
    try:
        global_ai.save(settings, "trial", store=automation.settings)
        return global_ai.public_settings("trial", include_api_key=True, store=automation.settings)
    except (OSError, sqlite3.Error, global_ai.ChatError) as exc:
        log.warning("trial_ai_save_failed", msg="审判模型配置保存失败", error_type=type(exc).__name__)
        raise HTTPException(502, "无法保存审判模型配置") from exc


class RobotSettings(BaseModel):
    wxid: str = Field(default="", max_length=256)


@router.get("/robot-contacts")
def search_robot_contacts(q: str = Query("", max_length=256)):
    try:
        source = history_source()
        with source.open(source.root / "contact" / "contact.db") as db:
            rows = db.execute("""
                SELECT username, nick_name, remark FROM contact
                WHERE username <> '' AND username NOT LIKE '%@chatroom'
                  AND substr(username, 1, 3) <> 'gh_'
                  AND (instr(lower(username), lower(?)) OR instr(lower(nick_name), lower(?))
                       OR instr(lower(remark), lower(?)))
                ORDER BY username = ? DESC, coalesce(nullif(remark, ''), nick_name), username
                LIMIT 50
            """, (q, q, q, q)).fetchall()
        return [{"id": row["username"], "nickname": row["nick_name"] or "", "remark": row["remark"] or ""}
                for row in rows]
    except SourceError as exc:
        raise HTTPException(502, str(exc)) from exc


@router.get("/robot-account")
def get_robot_account():
    return {"wxid": builtin_plugins.robot_wxid(store=automation.settings)}


@router.put("/robot-account")
def set_robot_account(settings: RobotSettings):
    builtin_plugins.save_robot_wxid(settings.wxid, store=automation.settings)
    return get_robot_account()


@router.get("/global-ai")
def get_global_ai():
    try:
        return global_ai.public_settings(include_api_key=True, store=automation.settings)
    except global_ai.ChatError as exc:
        raise HTTPException(502, str(exc)) from None
    except sqlite3.Error:
        raise HTTPException(502, "无法读取全局模型配置") from None


@router.put("/global-ai")
def set_global_ai(settings: global_ai.Settings):
    if settings.base_url.scheme != "https" or settings.base_url.username or settings.base_url.password or settings.base_url.query or settings.base_url.fragment:
        raise HTTPException(422, "模型 API 地址应为 HTTPS Base URL")
    try:
        global_ai.save(settings, store=automation.settings)
        return global_ai.public_settings(include_api_key=True, store=automation.settings)
    except (OSError, sqlite3.Error, global_ai.ChatError) as exc:
        log.warning("global_ai_save_failed", msg="全局 AI 配置保存失败", error_type=type(exc).__name__)
        raise HTTPException(502, "无法保存全局 AI 配置") from None
log = structlog.get_logger("wechat_bot.reader")
automation = Automation(Path(__file__).resolve().parent.parent / "automation.db")
reader_status = {"enabled": False, "running": False, "error": None, "last_success_at": None, "interval_seconds": 5}
monitoring_control_lock = Lock()
monitoring_generation = 0
monitoring_wake: asyncio.Event | None = None
profile_path = Path(__file__).resolve().parent.parent / "local-data" / "reader-profile.json"


def poll_once(generation: int | None = None):
    if generation is None:
        generation = monitoring_generation
    groups = {item["group_id"] for item in automation.monitored_groups() if item["enabled"]}
    if not groups:
        return False
    source = history_source()
    source_id = local_account_id(source)
    errors = []
    for group_id in sorted(groups):
        if not reader_status["enabled"] or generation != monitoring_generation:
            break
        try:
            with business_operation("history.poll", {"account_ref": source_id, "group_id": group_id}) as operation:
                operation.result({"processed": poll_group(source, automation, group_id, source_id)})
        except SourceError as exc:
            errors.append(str(exc))
            log.warning("desktop_group_poll_failed", group_id=group_id, error=str(exc))
    if errors:
        raise SourceError(errors[0])
    return bool(reader_status["enabled"] and generation == monitoring_generation)


@asynccontextmanager
async def reader_lifespan(app):
    global monitoring_wake, monitoring_generation
    await asyncio.to_thread(automation.recover_interrupted)
    enabled = await asyncio.to_thread(automation.monitoring_enabled, os.getenv("WECHAT_BOT_POLL") == "1")
    interval = await asyncio.to_thread(automation.monitoring_interval)
    with monitoring_control_lock:
        monitoring_generation += 1
        reader_status.update(enabled=enabled, running=False, error=None, last_success_at=None, interval_seconds=interval)
    stop = asyncio.Event()
    wake = monitoring_wake = asyncio.Event()

    async def worker():
        while not stop.is_set():
            wake.clear()
            with monitoring_control_lock:
                enabled = reader_status["enabled"]
                generation = monitoring_generation
                if enabled:
                    reader_status["running"] = True
            if enabled:
                try:
                    succeeded = await asyncio.to_thread(poll_once, generation)
                    with monitoring_control_lock:
                        if generation == monitoring_generation and reader_status["enabled"]:
                            if succeeded:
                                reader_status["last_success_at"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
                            reader_status["error"] = None
                except Exception as exc:
                    error = str(exc) if isinstance(exc, SourceError) else type(exc).__name__
                    with monitoring_control_lock:
                        if generation == monitoring_generation and reader_status["enabled"]:
                            if reader_status["error"] != error:
                                log.warning("desktop_poll_unavailable", error=error)
                            reader_status["error"] = error
                finally:
                    with monitoring_control_lock:
                        reader_status["running"] = False
            try:
                await asyncio.wait_for(wake.wait(), timeout=reader_status["interval_seconds"])
            except TimeoutError:
                pass

    task = asyncio.create_task(worker())
    try:
        yield
    finally:
        stop.set()
        wake.set()
        await task
        monitoring_wake = None


@router.get("/status")
def status() -> dict:
    with monitoring_control_lock:
        return {**reader_status, "mock_enabled": os.getenv("WECHAT_BOT_MOCK") == "1"}


class MonitoringSettings(BaseModel):
    enabled: bool
    interval_seconds: int | None = Field(default=None, ge=1, le=100)


def update_monitoring(settings: MonitoringSettings):
    global monitoring_generation
    # Serialize account selection and listener changes, including their persisted state.
    with monitoring_control_lock:
        changed = settings.enabled != reader_status["enabled"]
        if settings.enabled and changed and not any(group["enabled"] for group in automation.monitored_groups()):
            raise HTTPException(409, "请先启用至少一个监听群")
        automation.set_monitoring(settings.enabled, settings.interval_seconds)
        if changed:
            monitoring_generation += 1
            reader_status["error"] = None
            if settings.enabled:
                reader_status["last_success_at"] = None
        reader_status["enabled"] = settings.enabled
        if settings.interval_seconds is not None:
            reader_status["interval_seconds"] = settings.interval_seconds


@router.put("/status")
async def set_status(settings: MonitoringSettings) -> dict:
    await asyncio.to_thread(update_monitoring, settings)
    if monitoring_wake is not None:
        monitoring_wake.set()
    log.info("desktop_polling_changed", enabled=settings.enabled, interval_seconds=reader_status["interval_seconds"])
    return status()


@router.get("/rules")
def rules() -> dict:
    return {"items": automation.rules(), "handlers": list(HANDLERS)}


@router.put("/rules")
def save_rule(rule: Rule) -> Rule:
    automation.save_rule(rule)
    log.info("desktop_group_rule_saved", group_id=rule.group_id, handler=rule.handler, enabled=rule.enabled)
    return rule


@router.delete("/rules")
def delete_rule(group_id: str = Query(min_length=1), keyword: str = Query(min_length=1)) -> dict:
    if not automation.delete_rule(group_id, keyword):
        raise HTTPException(404, "触发规则不存在")
    log.info("desktop_group_rule_deleted", group_id=group_id)
    return {"ok": True}


class RulePreview(BaseModel):
    rule: Rule
    text: str = Field(max_length=4000)


@router.post("/rules/preview")
def preview_rule(request: RulePreview) -> dict:
    rule = request.rule
    matched = rule.enabled and request.text.strip() == rule.keyword
    return {"matched": matched, "handler": rule.handler, "reply": None}


@router.get("/plugins")
def list_plugins() -> list[dict]:
    data = automation.settings.plugin_data()
    return [plugin_catalog_item(plugin_id, data) for plugin_id in PLUGINS]


def plugin_catalog_item(plugin_id: str, data=None) -> dict:
    settings = builtin_plugins.defaults(plugin_id, data, store=automation.settings)
    return {"id": plugin_id, **PLUGINS[plugin_id], "default_enabled": settings.enabled,
            **settings.model_dump(exclude={"enabled"})}


@router.put("/plugins/{plugin_id}")
def update_plugin_defaults(plugin_id: str, settings: builtin_plugins.Defaults) -> dict:
    if plugin_id not in PLUGINS:
        raise HTTPException(404, "未找到所选插件")
    builtin_plugins.save_defaults(plugin_id, settings, store=automation.settings)
    log.info("desktop_plugin_defaults_changed", plugin_id=plugin_id,
             enabled=settings.enabled, global_enabled=settings.global_enabled)
    return plugin_catalog_item(plugin_id)


class MockMessage(BaseModel):
    group_id: str = Field(min_length=1, max_length=256)
    messageId: str = Field(min_length=1, max_length=256)
    timestampMs: int = Field(gt=0)
    direction: Literal["in", "out"] = "in"
    kind: Literal["text", "other"] = "text"
    sender: dict[str, str]
    text: str = Field(max_length=4000)


@router.post("/mock/messages")
def dispatch_mock(message: MockMessage) -> dict:
    """Run a fixture through the normal rule engine without accessing WeChat."""
    if os.getenv("WECHAT_BOT_MOCK") != "1":
        raise HTTPException(404)
    row = message.model_dump()
    row["messageId"] = "mock:" + message_id(row)
    try:
        event = incoming_text(message.group_id, row, row["messageId"])
    except SourceError as exc:
        raise HTTPException(422, str(exc)) from None
    return {"status": automation.dispatch(event) if event else "ignored"}


@router.get("/deliveries")
def deliveries() -> dict:
    return {"items": automation.deliveries()}


class PendingTask(BaseModel):
    delivery_id: int
    task: SendTask


@router.get("/tasks", response_model=list[PendingTask])
def pending_tasks() -> list[PendingTask]:
    """List pending actions for the phone executor without claiming them."""
    with automation.database() as db:
        rows = db.execute(
            "SELECT id, task FROM deliveries WHERE status='pending' AND task IS NOT NULL "
            "ORDER BY id LIMIT 100"
        ).fetchall()
    return [
        PendingTask(delivery_id=row["id"], task=SendTask.model_validate_json(row["task"]))
        for row in rows
    ]


@router.post("/tasks/{delivery_id}/claim", response_model=PendingTask)
def claim_task(delivery_id: int) -> PendingTask:
    with automation.database() as db:
        row = db.execute(
            "UPDATE deliveries SET status='sending' WHERE id=? AND status='pending' "
            "AND task IS NOT NULL RETURNING task", (delivery_id,),
        ).fetchone()
        if row is None:
            raise HTTPException(409, "任务已被领取或不可领取")
        task = SendTask.model_validate_json(row["task"])
    log.info("phone_task_claimed", delivery_id=delivery_id)
    return PendingTask(delivery_id=delivery_id, task=task)


class TaskResult(BaseModel):
    status: Literal["sent", "send_failed"]


@router.put("/tasks/{delivery_id}/result")
def finish_task(delivery_id: int, result: TaskResult) -> TaskResult:
    with automation.database() as db:
        changed = db.execute(
            "UPDATE deliveries SET status=? WHERE id=? AND status IN ('sending', ?)",
            (result.status, delivery_id, result.status),
        ).rowcount
        if not changed:
            raise HTTPException(409, "任务未领取或已有不同执行结果")
    log.info("phone_task_result", delivery_id=delivery_id, status=result.status)
    return result


@router.post("/deliveries/{delivery_id}/retry")
def retry_delivery(delivery_id: int) -> dict:
    result = automation.retry(delivery_id)
    if result is None:
        raise HTTPException(409, "此投递没有可重试的失败记录")
    return {"status": result}


class StoredReaderProfile(ReaderProfile):
    database_key: SecretStr
    image_xor_key: SecretStr = SecretStr("")
    image_aes_key: SecretStr = SecretStr("")


def load_profile() -> StoredReaderProfile | None:
    try:
        return StoredReaderProfile.model_validate_json(profile_path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None
    except (OSError, ValueError):
        log.warning("reader_profile_load_failed")
        raise SourceError("无法读取本机 reader-profile.json") from None


def history_source() -> SqlCipherReader:
    items, selected = local_account_choices()
    return open_local_account(selected, len(items))


def local_account_choices():
    # Every history/image request comes through here. Directory discovery and
    # account-status probing belong to explicit refresh, never to this hot path.
    with account_catalog_lock:
        catalog = account_catalog()
        items = [ReaderProfile(account=item.account, database_path=item.database_path)
                 for item in catalog.items]
        return items, selected_catalog_account(items)


def matching_profile(selection: ReaderProfile):
    profile = load_profile()
    if (profile and profile.account == selection.account and
            storage_path(Path(profile.database_path)) == Path(selection.database_path)):
        return profile
    return None


def open_local_account(selected: ReaderProfile | None, count: int) -> SqlCipherReader:
    if not selected:
        if count:
            raise SourceError("有多个账号，请在 Web 的「账号与读取」页选择账号，或运行 python -m server.recent_history --web 打开本地选择页")
        raise SourceError("未发现微信数据目录；自定义位置可通过 WECHAT_DATA_DIR 指定")
    path = Path(selected.database_path)
    # A shared manifest is validated against the files under this candidate's root.
    manifest = find_key_manifest(profile_path.parent, selected.account)
    if manifest:
        return SqlCipherReader.from_key_manifest(path, selected.account, manifest)
    profile = matching_profile(selected)
    if profile and profile.database_key.get_secret_value():
        return SqlCipherReader(path, profile.database_key.get_secret_value(), selected.account)
    raise SourceError("未找到所选账号的逐库密钥清单，请在「账号与读取」页重试读取；"
                      "也可将已有的 all_keys.json 或 database-keys.json 放在 local-data/<账号 ID>/")


def local_account_id(source):
    return account_reference(source.account, source.root)


def current_account_reference():
    _, selected = local_account_choices()
    return account_reference(selected.account, storage_path(Path(selected.database_path))) if selected else None


class LocalAccountDisplay(ReaderProfile):
    nickname: str = ""
    wechat_id: str = ""
    avatar_url: str = ""
    current_login: bool = False
    keys_available: bool = False

    @computed_field
    @property
    def account_ref(self) -> str:
        return account_reference(self.account, storage_path(Path(self.database_path)))


class AccountCatalog(BaseModel):
    version: Literal[1] = 1
    data_directory: str = ""
    refreshed_at: str | None = None
    inventory_complete: bool = False
    items: list[LocalAccountDisplay] = Field(default_factory=list)


account_catalog_lock = RLock()
account_refresh_lock = Lock()
_account_catalog_memory = None
_account_activity_serial = 0
_account_activity = {}


def touch_cached_account(candidate):
    global _account_activity_serial
    _account_activity_serial += 1
    key = (profile_path, candidate.account, candidate.database_path)
    _account_activity[key] = _account_activity_serial


def account_activity(candidate):
    return _account_activity.get((profile_path, candidate.account, candidate.database_path), 0)


def configured_account_directory():
    directory = os.getenv("WECHAT_DATA_DIR", "").strip()
    return str(Path(directory).expanduser().resolve()) if directory else ""


def same_account(first, second):
    return bool(first and second and first.account == second.account
                and Path(first.database_path) == Path(second.database_path))


def configured_selection():
    remembered = get_account_selection()
    if remembered is None:
        return None
    # Explicitly project only identity; the legacy profile also contains keys.
    selection = ReaderProfile(account=remembered.account,
                              database_path=str(storage_path(Path(remembered.database_path))))
    directory = configured_account_directory()
    if directory and not Path(selection.database_path).is_relative_to(Path(directory)):
        return None
    return selection


def selected_catalog_account(items):
    remembered = configured_selection()
    if remembered:
        # A missing selected directory is an error for that account. It must not
        # silently turn another cached account into the selected identity.
        return next((item for item in items if same_account(item, remembered)), remembered)
    if len(items) == 1:
        selected = ReaderProfile(account=items[0].account, database_path=items[0].database_path)
        # Automatic selection can occur in the JSON-producing CLI as well.
        # Keep its stdout reserved for the command result.
        save_local_json(profile_path.with_name("account-selection.json"), selected.model_dump())
        return selected
    return None


def save_account_catalog(catalog):
    global _account_catalog_memory
    path = profile_path.with_name("account-cache.json")
    save_local_json(path, catalog.model_dump(exclude={"items": {"__all__": {"account_ref"}}}))
    stat = path.stat()
    _account_catalog_memory = (path, stat.st_mtime_ns, stat.st_size, catalog.model_copy(deep=True))


def account_catalog():
    """Read the persisted snapshot, bootstrapping only once per configured root."""
    global _account_catalog_memory
    cache = profile_path.with_name("account-cache.json")
    corrupt = False
    try:
        stat = cache.stat()
        saved = _account_catalog_memory
        if (saved and saved[:3] == (cache, stat.st_mtime_ns, stat.st_size)
                and saved[3].data_directory == configured_account_directory()):
            return saved[3].model_copy(deep=True)
        catalog = AccountCatalog.model_validate_json(cache.read_text(encoding="utf-8"))
        if catalog.data_directory == configured_account_directory():
            _account_catalog_memory = (cache, stat.st_mtime_ns, stat.st_size, catalog.model_copy(deep=True))
            return catalog
    except FileNotFoundError:
        pass
    except (OSError, ValueError):
        corrupt = True
    remembered = configured_selection()
    if corrupt and not remembered:
        raise SourceError("本地账号列表缓存无法读取，请点击「刷新账号列表」重新生成")
    # Upgrading an existing installation should not enumerate every historical
    # account merely to display the already selected, readable one.
    if remembered:
        choices = [display_local_account(remembered, 1)]
        catalog = AccountCatalog(data_directory=configured_account_directory(), items=choices)
    else:
        items = discover_accounts()
        statuses = local_account_status(items, profile_path.parent) if items else {}
        choices = [display_local_account(item, len(items), **statuses.get((item.account, item.database_path), {}))
                   for item in items]
        catalog = AccountCatalog(data_directory=configured_account_directory(),
                                 refreshed_at=datetime.now(timezone.utc).isoformat(), inventory_complete=True, items=choices)
    save_account_catalog(catalog)
    selected_catalog_account(catalog.items)
    return catalog


def account_catalog_result(catalog, *, cached):
    selected = selected_catalog_account(catalog.items)
    choices = list(catalog.items)
    current = next((item for item in choices if same_account(item, selected)), None)
    if selected and current is None:
        current = LocalAccountDisplay(**selected.model_dump())
        choices.append(current)
    result = {"items": choices, "selected": current, "cached": cached,
              "refreshed_at": catalog.refreshed_at}
    if any(not choice.nickname or not choice.avatar_url for choice in choices):
        result["note"] = "部分账号资料尚未读全。登录对应账号并准备读取后，可主动刷新账号列表。"
    return result


def update_cached_account(candidate):
    """Update only the account the user is preparing/selecting; retain peers."""
    with account_catalog_lock:
        catalog = account_catalog()
        previous = next((item for item in catalog.items if same_account(item, candidate)), None)
        display = display_local_account(candidate, len(catalog.items),
                                        current_login=bool(previous and previous.current_login))
        if previous:
            for field in ("nickname", "wechat_id", "avatar_url"):
                if not getattr(display, field):
                    setattr(display, field, getattr(previous, field))
        catalog.items = [display if same_account(item, candidate) else item for item in catalog.items]
        if previous is None:
            catalog.items.append(display)
        save_account_catalog(catalog)
        touch_cached_account(candidate)
        return display


def cache_account_readability(identity, readable):
    with account_catalog_lock:
        catalog = account_catalog()
        candidate = next((item for item in catalog.items if same_account(item, identity)), None)
        if candidate:
            if candidate.keys_available != readable:
                candidate.keys_available = readable
                save_account_catalog(catalog)
            touch_cached_account(candidate)


def display_local_account(candidate: ReaderProfile, count: int, *, current_login: bool = False,
                          keys_available: bool = False) -> LocalAccountDisplay:
    try:
        source = open_local_account(candidate, count)
        details = read_contact_profile(source)
        if not keys_available:
            with source.open(source.root / "contact" / "contact.db") as db:
                db.execute("SELECT name FROM sqlite_master LIMIT 1").fetchone()
            keys_available = True
    except SourceError:
        details = {}
    return LocalAccountDisplay(**candidate.model_dump(), **details,
                               current_login=current_login, keys_available=keys_available)


def initialize_local_keys(*, force: bool = False) -> dict:
    items, selected = local_account_choices()
    targets = [selected] if selected else items
    pending = []
    for candidate in targets:
        if not force:
            try:
                profile = matching_profile(candidate)
                if profile and profile.database_key.get_secret_value():
                    source = open_local_account(candidate, len(items))
                    with source.open(source.root / "contact" / "contact.db") as db:
                        db.execute("SELECT name FROM sqlite_master LIMIT 1").fetchone()
                    continue
            except SourceError:
                pass
        pending.append(candidate)
    result = refresh_local_keys(pending, profile_path.parent, force=force)
    for candidate in targets:
        update_cached_account(candidate)
    return result


@local_history_router.post("/local-keys/refresh")
def refresh_local_key_files(force: bool = False):
    try:
        return initialize_local_keys(force=force)
    except SourceError as exc:
        raise HTTPException(422, str(exc)) from None


@local_history_router.get("/local-accounts")
def list_local_accounts():
    try:
        with account_catalog_lock:
            return account_catalog_result(account_catalog(), cached=True)
    except SourceError as exc:
        raise HTTPException(422, str(exc)) from None


@local_history_router.post("/local-accounts/refresh")
def refresh_local_accounts():
    try:
        with account_refresh_lock:
            started_revision = _account_activity_serial
            remembered = configured_selection()
            items = discover_accounts(remembered=remembered)
            statuses = local_account_status(items, profile_path.parent) if items else {}
            choices = [display_local_account(item, len(items), **statuses.get((item.account, item.database_path), {}))
                       for item in items]
            with account_catalog_lock:
                # The expensive refresh must not block normal reads or account
                # switching. Resolve the selection again at commit time.
                remembered = configured_selection()
                # A readiness probe or account switch may have finished after
                # this scan began. Preserve that account's more recent result.
                if profile_path.with_name("account-cache.json").is_file():
                    try:
                        previous = account_catalog()
                    except SourceError:
                        previous = None
                    if previous:
                        recent = [item for item in previous.items if account_activity(item) > started_revision]
                        # Probes update readability/profile data, not login
                        # state. Keep the login observation from this refresh.
                        choices = [next((item.model_copy(update={"current_login": choice.current_login})
                                         for item in recent if same_account(item, choice)), choice)
                                   for choice in choices]
                        choices.extend(item for item in recent if not any(same_account(item, choice) for choice in choices))
                if remembered and not any(same_account(item, remembered) for item in choices):
                    choices.append(LocalAccountDisplay(**remembered.model_dump()))
                catalog = AccountCatalog(data_directory=configured_account_directory(),
                                         refreshed_at=datetime.now(timezone.utc).isoformat(), inventory_complete=True, items=choices)
                # Commit only a complete refresh. A discovery/status failure
                # leaves the previous snapshot and selected identity untouched.
                save_account_catalog(catalog)
                return account_catalog_result(catalog, cached=False)
    except SourceError as exc:
        raise HTTPException(422, str(exc)) from None


@local_history_router.get("/local-account/check")
def check_local_account(response: Response):
    response.headers["Cache-Control"] = "no-store"
    selected = None
    try:
        items, selected = local_account_choices()
        source = open_local_account(selected, len(items))
        # Bounded real queries establish that the workspace can open contacts
        # and sessions. Message shards and images remain lazy per conversation.
        with source.open(source.root / "contact" / "contact.db") as db:
            db.execute("SELECT username FROM contact LIMIT 1").fetchone()
        with source.open(source.root / "session" / "session.db") as db:
            db.execute("SELECT username FROM SessionTable LIMIT 1").fetchone()
        cache_account_readability(selected, True)
        return {"account": source.account, "database_path": str(source.root),
                "readable": True, "warnings": []}
    except SourceError as exc:
        if selected is not None:
            cache_account_readability(selected, False)
        raise HTTPException(422, str(exc)) from None


@local_history_router.put("/local-account", response_model=LocalAccountDisplay)
def choose_local_account(selection: ReaderProfile):
    global monitoring_generation
    with monitoring_control_lock:
        try:
            items, current = local_account_choices()
        except SourceError as exc:
            raise HTTPException(422, str(exc)) from None
        chosen = next((item for item in items if item == selection), None)
        if not chosen:
            raise HTTPException(404, "所选账号目录已不存在，请刷新列表")
        monitoring = reader_status["enabled"] or reader_status["running"]
        if chosen != current and (monitoring or (automation.path.is_file() and automation.monitoring_enabled())):
            raise HTTPException(409, "切换账号前请先停止后台监听，并等待当前读取结束")
        if not Path(chosen.database_path).is_dir():
            raise HTTPException(404, "所选账号目录已不存在，请刷新列表")
        display = update_cached_account(chosen)
        save_account_selection(chosen)
        if chosen != current:
            monitoring_generation += 1
            reader_status.update(last_success_at=None, error=None)
    return display


def image_options(selected, count, *, source=None):
    keys = {}
    try:
        with account_catalog_lock:
            catalog = account_catalog()
            allow_shared = count == 1 and catalog.inventory_complete and len(catalog.items) == 1
        keys = load_image_keys(profile_path.parent, selected.account, allow_shared=allow_shared)
        profile = matching_profile(selected)
        if profile:
            for field in ("image_xor_key", "image_aes_key"):
                keys.setdefault(field, getattr(profile, field).get_secret_value())
        if not keys.get("image_aes_key") or keys.get("image_xor_key") in ("", None):
            keys.update(ensure_image_keys(source or open_local_account(selected, count), profile_path.parent))
        return keys, None
    except SourceError as exc:
        return keys, str(exc)


def attach_message_images(source, rows, *, session_id: str | None = None, image_dir: Path | None = None):
    """Use one image pipeline for the main history page and the standalone preview."""
    warnings = []
    account_ref = local_account_id(source)
    keys = None
    for row in rows:
        native_type = row.get("type_code", 0) & 0xFFFFFFFF
        is_emoji = row["kind"] == "emoji" or native_type == 47
        link = row.get("link")
        needs_link_cover = link and (link.get("has_local_thumbnail") or not link.get("cover"))
        if is_emoji or native_type == 43 or row["kind"] == "mini_program" or row.get("location_card") is not None or needs_link_cover:
            media_session = session_id or row.get("session_id")
            source_message_id = row.get("source_message_id") or row.get("messageId")
            if is_emoji:
                row["emoji"] = {"label": row.get("message_label") or "表情", "url": ""}
            if media_session and source_message_id:
                params = urlencode({"account_ref": account_ref, "session_id": media_session,
                                    "message_id": source_message_id})
                if is_emoji:
                    row["emoji"]["url"] = "/api/reader/recent/emoji?" + params
                elif native_type == 43:
                    if row.get("video_card") is None:
                        row["video_card"] = {}
                    row["video_card"]["cover_url"] = "/api/reader/recent/video-cover?" + params
                elif row.get("location_card") is not None:
                    row["location_card"]["map_url"] = "/api/reader/recent/location-map?" + params
                elif needs_link_cover:
                    link["local_cover"] = "/api/reader/recent/link-cover?" + params
                else:
                    row["mini_program"]["cover_url"] = "/api/reader/recent/mini-program-cover?" + params
            elif is_emoji:
                row["emoji"]["detail"] = "无法确定表情所在会话"
            # Resolve media lazily when the browser requests the visible image.
            # Reading the message list must not wait on CDN requests or decoding.
            continue
        if row["kind"] != "image" and native_type != 3:
            continue
        image_session = session_id or row.get("session_id")
        if not image_session:
            row["image"] = {"status": "unsupported", "detail": "无法确定图片所在会话"}
            continue
        if keys is None:
            accounts, _ = local_account_choices()
            selected = ReaderProfile(account=source.account, database_path=str(source.root))
            keys, warning = image_options(selected, len(accounts), source=source)
            if warning:
                warnings.append(warning)
        source_message_id = row.get("source_message_id") or row["messageId"]
        try:
            image = read_message_image(source, image_session, source_message_id, **keys)
        except SourceError as exc:
            row["image"] = {"status": "unsupported", "detail": str(exc)}
            continue
        status = {"key_required": "locked", "unreadable": "unsupported", "not_image": "missing"}.get(image.status, image.status)
        info = {"status": status}
        if image.data:
            params = urlencode({"account_ref": account_ref, "session_id": image_session,
                                "message_id": source_message_id})
            info.update({"url": "/api/reader/recent/image?" + params, "bytes": len(image.data)})
            if image_dir:
                image_dir.mkdir(parents=True, exist_ok=True)
                suffix = image.media_type.split("/")[-1]
                name = hashlib.sha256(params.encode()).hexdigest()[:24] + "." + suffix
                file = image_dir / name
                file.write_bytes(image.data)
                info["file"] = str(file)
        row["image"] = info
    return warnings


def recent_preview(limit: int, image_dir: Path | None = None):
    source = history_source()
    rows, warnings = recent_messages(source, limit)
    warnings.extend(attach_message_images(source, rows, image_dir=image_dir))
    return {"account": source.account, "database_path": str(source.root), "items": rows, "warnings": warnings}


@local_history_router.get("/recent")
def preview_recent(response: Response, limit: int = Query(5, ge=1, le=50)):
    response.headers["Cache-Control"] = "no-store"
    try:
        return recent_preview(limit)
    except SourceError as exc:
        raise HTTPException(422, str(exc)) from None


@local_history_router.get("/recent/image")
def preview_recent_image(account_ref: str = Query(min_length=24, max_length=24),
                         session_id: str = Query(min_length=1, max_length=256),
                         message_id: str = Query(min_length=1, max_length=64)):
    return _local_image_response(account_ref, session_id, message_id, read_message_image)


@local_history_router.get("/recent/mini-program-cover")
def preview_mini_program_cover(account_ref: str = Query(min_length=24, max_length=24),
                               session_id: str = Query(min_length=1, max_length=256),
                               message_id: str = Query(min_length=1, max_length=64)):
    return _local_image_response(account_ref, session_id, message_id, read_mini_program_cover)


@local_history_router.get("/recent/location-map")
def preview_location_map(account_ref: str = Query(min_length=24, max_length=24),
                         session_id: str = Query(min_length=1, max_length=256),
                         message_id: str = Query(min_length=1, max_length=64)):
    return _local_image_response(account_ref, session_id, message_id, read_location_map)


@local_history_router.get("/recent/video-cover")
def preview_video_cover(account_ref: str = Query(min_length=24, max_length=24),
                        session_id: str = Query(min_length=1, max_length=256),
                        message_id: str = Query(min_length=1, max_length=64)):
    return _local_image_response(account_ref, session_id, message_id, read_video_cover)


@local_history_router.get("/recent/link-cover")
def preview_link_cover(account_ref: str = Query(min_length=24, max_length=24),
                       session_id: str = Query(min_length=1, max_length=256),
                       message_id: str = Query(min_length=1, max_length=64)):
    return _local_image_response(account_ref, session_id, message_id, read_link_card_cover, cached_keys_only=True)


@local_history_router.get("/text-emoji")
def text_emoji_catalog(response: Response):
    response.headers["Cache-Control"] = "no-store"
    return {"labels": text_emoji_labels(profile_path.parent)}


@local_history_router.get("/text-emoji/{label}.png")
def text_emoji_image(label: str):
    path = text_emoji_asset(label, profile_path.parent)
    if path is None:
        raise HTTPException(404, "未找到内置表情")
    return FileResponse(path, media_type="image/png", headers={"Cache-Control": "private, max-age=3600",
                                                                "X-Content-Type-Options": "nosniff"})


def _local_image_response(account_ref, session_id, message_id, read_media, *, cached_keys_only=False):
    try:
        accounts, selected = local_account_choices()
        source = open_local_account(selected, len(accounts))
        if account_ref != local_account_id(source):
            raise HTTPException(409, "读取账号已切换，请重新加载消息")
        # These posters are often plain images or absent, so defer looking up image keys.
        image = read_media(source, session_id, message_id) if read_media in (read_link_card_cover, read_location_map, read_video_cover) else None
        if image is None or image.status == "key_required":
            if cached_keys_only:
                keys = load_image_keys(profile_path.parent, selected.account, allow_shared=False)
            else:
                keys, _ = image_options(selected, len(accounts), source=source)
            image = read_media(source, session_id, message_id, **keys)
        _, current = local_account_choices()
        if not same_account(selected, current):
            raise HTTPException(409, "读取账号已切换，请重新加载消息")
        if not image.data:
            raise HTTPException(404, "这条消息没有可读取的本地图片")
        return Response(image.data, media_type=image.media_type,
                        headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"})
    except SourceError as exc:
        raise HTTPException(422, str(exc)) from None


@local_history_router.get("/recent/emoji")
def preview_recent_emoji(account_ref: str = Query(min_length=24, max_length=24),
                         session_id: str = Query(min_length=1, max_length=256),
                         message_id: str = Query(min_length=1, max_length=64)):
    try:
        accounts, selected = local_account_choices()
        source = open_local_account(selected, len(accounts))
        if account_ref != local_account_id(source):
            raise HTTPException(409, "读取账号已切换，请重新加载消息")
        image = read_message_emoji(source, session_id, message_id,
                                   local_data=profile_path.parent, allow_download=True)
        # A resource download may outlive an account switch in another page.
        _, current = local_account_choices()
        if not same_account(selected, current):
            raise HTTPException(409, "读取账号已切换，请重新加载消息")
        if not image.data:
            details = {
                "missing": "未找到可用表情：本地尚未缓存，或资源地址已失效",
                "key_required": "表情缓存暂时无法解密，且没有可用的在线资源",
                "unreadable": "表情文件暂时无法解码，或不是支持的图片格式",
                "not_image": "这条记录没有可读取的表情资源",
            }
            raise HTTPException(404, details.get(image.status, "这条记录没有可读取的表情资源"))
        return Response(image.data, media_type=image.media_type,
                        headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"})
    except SourceError as exc:
        raise HTTPException(422, str(exc)) from None


router.include_router(local_history_router)


@router.get("/groups")
def monitor_groups(q: str = Query("", max_length=100)) -> dict:
    try:
        result = history_source().sessions(q=q, limit=50)
    except SourceError as exc:
        log.warning("desktop_probe_failed", error=str(exc))
        raise HTTPException(502, str(exc)) from None
    log.info("desktop_probe_succeeded", group_count=len(result["items"]))
    return result


class GroupMonitoring(BaseModel):
    group_id: str = Field(min_length=1, max_length=256, pattern=r"^[^\s]+@chatroom$")
    name: str = Field(min_length=1, max_length=256)
    enabled: bool
    original_name: str = ""
    remark: str = ""


@router.get("/monitored-groups", response_model=list[GroupMonitoring])
def list_monitored_groups():
    groups = automation.monitored_groups()
    if not groups:
        return []
    try:
        details = history_source().conversation_details([group["group_id"] for group in groups])
    except SourceError as exc:
        log.warning("chat_history_read_failed", area="group_metadata", error=str(exc))
        return groups
    for group in groups:
        group.update(details.get(group["group_id"], {}))
        group["name"] = group.get("remark") or group.get("original_name") or group["name"]
    return sorted(groups, key=lambda group: (group["name"].casefold(), group.get("original_name", "").casefold(), group["group_id"]))


@router.put("/monitored-groups")
def update_monitored_group(group: GroupMonitoring) -> GroupMonitoring:
    try:
        automation.set_group_monitoring(group.group_id, group.name, group.enabled)
    except GroupLimitError as exc:
        log.warning("desktop_group_limit_reached", limit=MAX_MONITORED_GROUPS)
        raise HTTPException(409, str(exc)) from None
    log.info("desktop_group_monitoring_changed", group_id=group.group_id, enabled=group.enabled)
    return group


@router.delete("/monitored-groups/{group_id}")
def delete_monitored_group(group_id: str):
    if not automation.delete_monitored_group(group_id):
        raise HTTPException(404, "未找到监听群")
    log.info("desktop_group_deleted", msg="已删除监听群及配置", group_id=group_id)
    return {"ok": True}


class GroupPluginSettings(builtin_plugins.Settings):
    pass


@router.get("/monitored-groups/{group_id}/plugins")
def list_group_plugins(group_id: str) -> list[dict]:
    settings = automation.group_plugins(group_id)
    data = automation.settings.plugin_data(group_id)
    return [
        {"id": plugin_id, **meta, "global_enabled": builtin_plugins.defaults(plugin_id, data).global_enabled, **(
            builtin_plugins.config(group_id, plugin_id, settings, data).model_dump() if plugin_id in builtin_plugins.BUILTINS else
            {"enabled": settings.get(plugin_id, meta["default_enabled"])}
        )}
        for plugin_id, meta in PLUGINS.items()
    ]


@router.get("/monitored-groups/{group_id}/members")
def list_group_members(group_id: str, account_ref: str | None = None) -> list[dict]:
    source = history_source()
    actual_ref = local_account_id(source)
    if account_ref and actual_ref != account_ref:
        raise HTTPException(409, "读取账号已切换，请刷新页面")
    result = workspace_group_members(source, group_id)
    if account_ref and current_account_reference() != actual_ref:
        raise HTTPException(409, "读取账号已切换，请刷新页面")
    return result


def workspace_group_members(source, group_id):
    try:
        if hasattr(source, "group_member_profiles"):
            with business_operation("history.members", {"account_ref": local_account_id(source), "group_id": group_id}) as operation:
                result = sorted(source.group_member_profiles(group_id), key=lambda member: (member["name"].casefold(), member["id"]))
                add_avatar_links(source, result)
                operation.result(result)
                return result
        ids = sorted(source.group_members(group_id))
        names = source.group_nicknames(group_id)
        contacts = {}
        for start in range(0, len(ids), 100):
            contacts.update(source.conversation_details(ids[start:start + 100]))
    except SourceError as exc:
        raise HTTPException(502, str(exc)) from exc
    return sorted([
        {"id": user_id, "name": contacts.get(user_id, {}).get("remark") or names.get(user_id) or contacts.get(user_id, {}).get("original_name") or user_id,
         "group_nickname": names.get(user_id) or "", **contacts.get(user_id, {})}
        for user_id in ids
    ], key=lambda member: (member["name"].casefold(), member["id"]))


@router.put("/monitored-groups/{group_id}/plugins/{plugin_id}")
def update_group_plugin(group_id: str, plugin_id: str, settings: GroupPluginSettings) -> dict:
    if plugin_id not in PLUGINS or not any(item["group_id"] == group_id for item in automation.monitored_groups()):
        raise HTTPException(404, "未找到所选群或插件")
    if plugin_id in builtin_plugins.BUILTINS:
        if plugin_id == "self_intro" and settings.enabled:
            if not settings.model_fields_set.intersection({"assistant_name", "intro_reply"}):
                inherited = builtin_plugins.config(group_id, plugin_id, automation.group_plugins(group_id), store=automation.settings)
                name_value, reply_value = inherited.assistant_name, inherited.intro_reply
            else:
                name_value, reply_value = settings.assistant_name, settings.intro_reply
            name = (name_value or "").strip()
            if not name or name.startswith("@") or not (reply_value or "").strip():
                raise HTTPException(422, "请输入助手名字（无需填写 @）和介绍文案")
        if plugin_id == "group_order" and "admin_ids" in settings.model_fields_set:
            try:
                members = history_source().group_members(group_id)
            except SourceError as exc:
                raise HTTPException(502, str(exc)) from exc
            if set(settings.admin_ids) - members:
                raise HTTPException(422, "管理员必须是当前群成员")
        if not builtin_plugins.save(group_id, plugin_id, settings, store=automation.settings):
            raise HTTPException(404, "未找到监听群")
    else:
        automation.set_group_plugin(group_id, plugin_id, settings.enabled)
    log.info("desktop_group_plugin_changed", group_id=group_id, plugin_id=plugin_id, enabled=settings.enabled)
    return next(item for item in list_group_plugins(group_id) if item["id"] == plugin_id)


@router.get("/history/details")
def browse_details(session_id: str = Query(min_length=1, max_length=256), account_ref: str | None = None) -> dict:
    try:
        source = history_source()
        if account_ref and local_account_id(source) != account_ref:
            raise HTTPException(409, "读取账号已切换，请刷新页面")
        with business_operation("history.details", {"account_ref": local_account_id(source), "session_id": session_id}) as operation:
            details = source.conversation_details([session_id]).get(session_id, {})
            if hasattr(source, "contact_profiles"):
                details.update(next(iter(source.contact_profiles([session_id])), {}))
                add_avatar_links(source, [details])
            operation.result(details)
    except SourceError as exc:
        log.warning("chat_history_read_failed", area="details", error=str(exc))
        raise HTTPException(502, str(exc)) from None
    original = details.get("original_name", "")
    remark = details.get("remark", "")
    log.info("chat_history_read", area="details", count=int(bool(details)))
    if account_ref and current_account_reference() != account_ref:
        raise HTTPException(409, "读取账号已切换，请刷新页面")
    return {
        "id": session_id, "kind": "group" if session_id.endswith("@chatroom") else "private",
        "original_name": original, "remark": remark, "name": remark or original or session_id,
        "wechat_id": details.get("wechat_id", ""), "avatar_url": details.get("avatar_url", ""),
    }


@router.get("/history/conversations")
def browse_conversations(
    q: str = Query("", max_length=100), kind: Literal["all", "private", "group"] = "all",
    offset: int = Query(0, ge=0, le=100000), limit: int = Query(50, ge=1, le=100), account_ref: str | None = None,
) -> dict:
    try:
        source = history_source()
        if account_ref and local_account_id(source) != account_ref:
            raise HTTPException(409, "读取账号已切换，请刷新页面")
        with business_operation("history.conversations", {"account_ref": local_account_id(source), "q": q, "kind": kind,
                                                         "offset": offset, "limit": limit}) as operation:
            result = source.conversations(q=q, kind=kind, offset=offset, limit=limit)
            add_avatar_links(source, result["items"])
            operation.result(result)
    except SourceError as exc:
        log.warning("chat_history_read_failed", area="conversations", error=str(exc))
        raise HTTPException(502, str(exc)) from None
    log.info("chat_history_read", area="conversations", count=len(result["items"]))
    if account_ref and current_account_reference() != account_ref:
        raise HTTPException(409, "读取账号已切换，请刷新页面")
    return result


@router.get("/history/export", response_class=PlainTextResponse)
def export_chat_history(
    start: date, end: date, session_id: str = Query(min_length=1, max_length=256),
) -> PlainTextResponse:
    if end < start:
        raise HTTPException(422, "结束日期不能早于开始日期")
    try:
        transcript = read_transcript(history_source(), session_id, start, end)
    except SourceError as exc:
        log.warning("chat_history_read_failed", area="export", error=str(exc))
        raise HTTPException(502, str(exc)) from None
    return PlainTextResponse(transcript, headers={
        "Content-Disposition": f'attachment; filename="chat-{start}-{end}.txt"',
        "Cache-Control": "no-store",
    })


@router.get("/history/messages")
def browse_messages(
    session_id: str = Query(min_length=1, max_length=256),
    offset: int = Query(0, ge=0, le=100000),
    limit: int = Query(WORKBENCH_MESSAGE_PAGE_SIZE, ge=1, le=WORKBENCH_MESSAGE_PAGE_SIZE),
    response: Response = None, account_ref: str | None = None,
    member_id: str | None = Query(None, min_length=1, max_length=256),
    start_ms: int | None = Query(None, ge=0), end_ms: int | None = Query(None, ge=0),
    cursor: str | None = Query(None, max_length=4096), request: Request = None,
) -> dict:
    if response is not None:
        response.headers["Cache-Control"] = "no-store"
    state = request.state if request is not None else None
    origin = getattr(state, "trace_started_at", None) or perf_counter()
    context = structlog.contextvars.get_contextvars()
    trace_id = getattr(state, "trace_id", None) or context.get("trace_id") or context.get("http_request_id") or uuid4().hex

    @contextmanager
    def measure(step):
        started = perf_counter()
        ok = False
        try:
            yield
            ok = True
        finally:
            now = perf_counter()
            log.info("chat_history_step", trace_id=trace_id, step=step, ok=ok,
                     step_during_ms=round((now - started) * 1000, 2), total_during_ms=round((now - origin) * 1000, 2))

    def verify_query_account():
        with measure("verify_query_account"):
            return current_account_reference()

    token = history_step_timer.set(measure)
    try:
        with measure("account_source"):
            source = history_source()
            actual_ref = local_account_id(source)
        with measure("message_query"):
            if account_ref:
                result = query_history(source, account_ref=account_ref, current_account_ref=actual_ref,
                                       session_id=session_id, member_id=member_id, start_ms=start_ms, end_ms=end_ms,
                                       limit=limit, cursor=cursor, verify_account=verify_query_account,
                                       max_limit=WORKBENCH_MESSAGE_PAGE_SIZE)
            else:
                if any(value is not None for value in (member_id, start_ms, end_ms, cursor)):
                    raise HTTPException(422, "筛选消息时必须指定账号引用")
                result = source.history(session_id, offset=offset, limit=limit)
                result["account_ref"] = actual_ref
        with measure("media"):
            result["warnings"] = attach_message_images(source, result["items"], session_id=session_id)
        with measure("avatar_links"):
            add_avatar_links(source, [message["sender"] for message in result["items"] if message.get("sender")])
        if account_ref:
            with measure("verify_response_account"):
                if current_account_reference() != account_ref:
                    raise HTTPException(409, "读取账号已切换，请刷新页面")
    except HistoryQueryError as exc:
        raise HTTPException(exc.status, str(exc)) from None
    except SourceError as exc:
        log.warning("chat_history_read_failed", area="messages", trace_id=trace_id, error_type=type(exc).__name__)
        raise HTTPException(502, str(exc)) from None
    finally:
        history_step_timer.reset(token)
    log.info("chat_history_read", area="messages", trace_id=trace_id, count=len(result["items"]),
             total_during_ms=round((perf_counter() - origin) * 1000, 2))
    return result


def query_mcp_history(*, account_ref, **filters):
    try:
        source = history_source()
        return query_history(source, account_ref=account_ref, current_account_ref=local_account_id(source),
                             verify_account=current_account_reference, **filters)
    except SourceError as exc:
        raise HistoryQueryError(502, str(exc)) from None


def add_avatar_links(source, people):
    if not hasattr(source, "contact_avatar"):
        return
    account_ref = local_account_id(source)
    for person in people:
        user_id = person.get("id") or person.get("username")
        if user_id and not person.get("avatar_url"):
            person["avatar_url"] = "/api/reader/history/avatar?" + urlencode({"account_ref": account_ref, "member_id": user_id})


def moments_selection(account_ref: str):
    selected = configured_selection()
    if not selected:
        raise HTTPException(409, "请先在「账号与读取」选择要查看朋友圈的账号")
    if account_reference(selected.account, selected.database_path) != account_ref:
        raise HTTPException(409, "读取账号已切换，请刷新朋友圈")
    return selected


def moment_media_variant(source, account_ref, kind, hint, thumbnail, roots=None):
    digest = hint["thumb_md5" if thumbnail else "md5"]
    remote = hint.get("remote_thumb" if thumbnail else "remote")
    asset = local_moment_media(source, "image" if thumbnail else kind, digest, cache_roots=roots) if digest else None
    if not asset and remote:
        asset = cached_cdn_image(profile_path.parent / "wechat-cdn-images", account_ref, remote, thumbnail=thumbnail)
    return asset, remote


def moment_image_ref(hint):
    identity = (hint.get("md5"), hint.get("thumb_md5"), (hint.get("remote") or {}).get("url"),
                (hint.get("remote_thumb") or {}).get("url"))
    return hashlib.sha256(json.dumps(identity, ensure_ascii=False).encode()).hexdigest()[:24]


def attach_moment_media(source, account_ref, item, hints, roots, comment_hints=None):
    params = {"account_ref": account_ref, "post_id": item["id"]}
    for index, (media, hint) in enumerate(zip(item["media"], hints, strict=True)):
        attach_moment_asset(source, media, hint, {**params, "index": index}, roots)
    for (comment, index), hint in (comment_hints or {}).items():
        media = item["comments"][comment]["media"][index]
        attach_moment_asset(source, media, hint, {**params, "comment": comment, "index": index,
                                                  "media_ref": moment_image_ref(hint)}, roots)


def attach_moment_asset(source, media, hint, params, roots):
    route = "/api/reader/moments/media?" + urlencode(params)
    for thumbnail in (False, True):
        asset, remote = moment_media_variant(source, params["account_ref"], media["kind"], hint, thumbnail, roots)
        url = route + ("&thumbnail=1" if thumbnail else "")
        is_poster = thumbnail and media["kind"] == "video"
        if asset:
            media.setdefault("poster_url" if is_poster else "url", url)
            if not thumbnail and media["kind"] == "image":
                break
        elif (is_poster or media["kind"] == "image") and cdn_image_available(remote):
            media.setdefault("load_poster_url" if is_poster else "load_url", url + "&download=1")


@router.get("/moments")
def browse_own_moments(
    response: Response, account_ref: str = Query(min_length=24, max_length=24),
    limit: int = Query(MOMENTS_PAGE_SIZE, ge=1, le=MOMENTS_PAGE_SIZE), cursor: str | None = Query(None, min_length=1, max_length=128),
    target_date: Annotated[date | None, Query(alias="date")] = None,
) -> dict:
    response.headers["Cache-Control"] = "no-store"
    started = perf_counter()
    try:
        source = open_local_account(moments_selection(account_ref), 1)
        rows, next_cursor = list_own_moments(source, limit=limit, cursor=cursor, target_date=target_date)
        read_at = perf_counter()
        log.info("moments_read_step", step="query", step_during_ms=round((read_at - started) * 1000, 2),
                 total_during_ms=round((read_at - started) * 1000, 2), count=len(rows))
        items = []
        skipped = 0
        names = MomentContactNames()
        roots = moment_media_roots(source)
        for row in rows:
            comment_hints = {}
            try:
                item, hints = parse_moment_with_media(str(row["tid"]), row["content"], author=source.owner_username,
                                                      names=names, comment_media_hints=comment_hints)
            except ValueError:
                skipped += 1
                continue
            attach_moment_media(source, account_ref, item, hints, roots, comment_hints)
            items.append(item)
        if names.usernames:
            avatars = moment_avatar_urls(source, account_ref, names.comment_usernames)
            names.apply(moment_contacts(source, names.usernames), avatar_url_for=avatars.get)
        moments_selection(account_ref)
        finished = perf_counter()
        log.info("moments_read_step", step="render", step_during_ms=round((finished - read_at) * 1000, 2),
                 total_during_ms=round((finished - started) * 1000, 2), count=len(items), skipped=skipped)
    except SourceError as exc:
        raise HTTPException(502, str(exc)) from None
    except ValueError:
        raise HTTPException(422, "朋友圈分页位置无效，请刷新后重试") from None
    warnings = [f"本页有 {skipped} 条动态的本地记录无法解析。"] if skipped else []
    return {"items": items, "next_cursor": next_cursor, "warnings": warnings}


@router.get("/moments/media")
def read_own_moment_media(
    account_ref: str = Query(min_length=24, max_length=24),
    post_id: str = Query(pattern=r"^-?[0-9]{1,20}$"), index: int = Query(ge=0), thumbnail: bool = False,
    download: bool = False, comment: int | None = None, media_ref: str | None = None,
):
    try:
        source = open_local_account(moments_selection(account_ref), 1)
        row = get_own_moment(source, post_id)
        if not row:
            raise HTTPException(404, "当前账号没有这条动态")
        comment_hints = {}
        item, hints = parse_moment_with_media(str(row["tid"]), row["content"], author=source.owner_username,
                                              comment_media_hints=comment_hints)
        if comment is None:
            if not 0 <= index < len(hints):
                raise HTTPException(404, "动态中没有这项媒体")
            kind, hint = item["media"][index]["kind"], hints[index]
        else:
            hint = comment_hints.get((comment, index))
            if hint is None or media_ref != moment_image_ref(hint):
                raise HTTPException(409, "评论中的图片已更新，请刷新动态")
            kind = "image"
        asset, remote = moment_media_variant(source, account_ref, kind, hint, thumbnail)
        if not asset and download and (kind == "image" or thumbnail) and cdn_image_available(remote):
            moments_selection(account_ref)
            directory = profile_path.parent / "wechat-cdn-images"
            try:
                asset = fetch_cdn_image(directory, account_ref, remote, thumbnail=thumbnail)
            except CdnImageError:
                if thumbnail or not cdn_image_available(hint.get("remote_thumb")):
                    raise
                moments_selection(account_ref)
                asset = fetch_cdn_image(directory, account_ref, hint["remote_thumb"], thumbnail=True)
        moments_selection(account_ref)
        if not asset:
            raise HTTPException(404, "本机没有可预览的这项媒体")
        path, media_type = asset
        return FileResponse(path, media_type=media_type, headers={"Cache-Control": "private, no-store",
                                                                 "X-Content-Type-Options": "nosniff"})
    except SourceError as exc:
        raise HTTPException(502, str(exc)) from None
    except CdnImageError as exc:
        raise HTTPException(exc.status_code, str(exc)) from None
    except ValueError:
        raise HTTPException(404, "无法读取这项朋友圈媒体") from None


@router.get("/history/avatar")
def workspace_contact_avatar(account_ref: str = Query(min_length=24, max_length=24),
                             member_id: str = Query(min_length=1, max_length=256)):
    try:
        source = history_source()
        if local_account_id(source) != account_ref:
            raise HTTPException(409, "读取账号已切换，请刷新页面")
        avatar = source.contact_avatar(member_id)
    except SourceError as exc:
        raise HTTPException(502, str(exc)) from None
    if current_account_reference() != account_ref:
        raise HTTPException(409, "读取账号已切换，请刷新页面")
    if not avatar:
        raise HTTPException(404, "本机没有此头像")
    data, media_type = avatar
    return Response(data, media_type=media_type, headers={"Cache-Control": "private, max-age=300", "X-Content-Type-Options": "nosniff"})


def export_image_keys(source):
    accounts, selected = local_account_choices()
    if not selected or local_account_id(source) != current_account_reference():
        raise SourceError("读取账号已切换，请重新发起导出")
    catalog = account_catalog()
    keys = load_image_keys(profile_path.parent, selected.account,
                           allow_shared=len(accounts) == 1 and catalog.inventory_complete and len(catalog.items) == 1)
    profile = matching_profile(selected)
    if profile:
        for field in ("image_xor_key", "image_aes_key"):
            keys.setdefault(field, getattr(profile, field).get_secret_value())
    return keys


mount_workspace_exports(router, history_source=lambda: history_source(), local_account_id=local_account_id,
                        list_group_members=workspace_group_members, export_root=profile_path.parent / "exports",
                        local_data=profile_path.parent, image_keys=export_image_keys,
                        moments_source=lambda ref: open_local_account(moments_selection(ref), 1),
                        check_moments_account=lambda ref: moments_selection(ref))


def get_profile():
    try:
        return load_profile()
    except SourceError as exc:
        raise HTTPException(500, str(exc)) from None


def save_local_json(path: Path, data: dict):
    temporary = None
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        with NamedTemporaryFile(dir=path.parent, delete=False, mode="w", encoding="utf-8") as file:
            temporary = Path(file.name)
            file.write(json.dumps(data, ensure_ascii=False, indent=2) + "\n")
        temporary.replace(path)
    except OSError:
        log.warning("reader_profile_save_failed")
        raise HTTPException(500, "无法保存本机配置") from None
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def get_account_selection():
    path = profile_path.with_name("account-selection.json")
    try:
        return ReaderProfile.model_validate_json(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return get_profile()
    except (OSError, ValueError):
        raise HTTPException(500, "无法读取已选择的账号") from None


def save_account_selection(selection: ReaderProfile) -> ReaderProfile:
    if not selection.database_path.strip() or not selection.account.strip():
        raise HTTPException(422, "请填写数据库目录和账号 ID")
    save_local_json(profile_path.with_name("account-selection.json"), selection.model_dump())
    log.info("reader_account_selection_saved")
    return selection
