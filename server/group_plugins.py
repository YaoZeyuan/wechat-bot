"""Per-group built-in plugin configuration and reply generation."""
import json
from collections import Counter
from datetime import datetime, timedelta, timezone

from pydantic import BaseModel, Field, field_validator

from .reply import MessageEvent
from .plugin import ai_chat
from .plugin import chat_summary
from .ciphertalk import SourceError
from .plugin import self_intro, member_review, group_order, chat_trial
from time import time
from .plugins import PLUGINS
from .config_store import DEFAULT_STORE, encode

BEIJING = timezone(timedelta(hours=8))
RANKINGS = {"daily_activity": "活跃日榜", "total_activity": "活跃总榜", "total_lurkers": "潜水总榜"}
ACTIVITY_STATS = "activity_stats"
BUILTINS = (ACTIVITY_STATS, self_intro.PLUGIN_ID, ai_chat.PLUGIN_ID, chat_summary.PLUGIN_ID, member_review.PLUGIN_ID, group_order.PLUGIN_ID, chat_trial.PLUGIN_ID)


class Settings(BaseModel):
    enabled: bool
    admin_ids: list[str] = Field(default_factory=list)
    history_count: int = Field(default=300, gt=0)
    trial_hours: int = Field(default=1, ge=1, le=24)
    trial_limit: int = Field(default=300, ge=1, le=5000)
    trial_cooldown: int = Field(default=3, ge=1, le=60)
    trial_intro: str = Field(default=chat_trial.DEFAULT_INTRO, max_length=16000)
    trial_summary: str = Field(default=chat_trial.DEFAULT_SUMMARY, max_length=16000)
    trial_judges: str = Field(default="qwen3.7-flash\ndeepseek-v4.1-flash\nqwen3.7-flash", max_length=770)
    trial_warning_hours: int = Field(default=24, ge=1)
    trial_auto_warn: bool = False
    trial_clerk: str = Field(default="qwen3.7-flash", max_length=256)
    trial_prompt: str = Field(default=chat_trial.DEFAULT_RULES, max_length=16000)
    max_chars: int = Field(default=300, gt=0)
    assistant_name: str | None = Field(default=None, max_length=80)
    intro_reply: str | None = Field(default=None, max_length=2500)

    @field_validator("trial_intro", "trial_prompt", "trial_summary", "trial_clerk")
    @classmethod
    def default_trial_prompt(cls, value, info):
        return value if value.strip() else cls.model_fields[info.field_name].default

    @field_validator("trial_judges")
    @classmethod
    def clean_trial_judges(cls, value: str) -> str:
        models = [line.strip() for line in value.splitlines() if line.strip()]
        if len(models) > 3 or any(len(model) > 256 for model in models):
            raise ValueError("最多配置三个法官模型，每个模型 ID 最多 256 字符")
        return "\n".join(models)


class Defaults(Settings):
    enabled: bool = False
    global_enabled: bool = True


def defaults(plugin_id, data=None, *, store=DEFAULT_STORE):
    if data is None:
        data = store.plugin_data()
    return Defaults.model_validate({
        "enabled": PLUGINS[plugin_id]["default_enabled"],
        **data.get("_defaults", {}).get(plugin_id, {}),
    })


def save_defaults(plugin_id, settings, *, store=DEFAULT_STORE):
    with store.database() as db:
        db.execute("INSERT INTO plugin_defaults VALUES (?, ?) ON CONFLICT(plugin_id) "
                   "DO UPDATE SET settings=excluded.settings", (plugin_id, encode(settings.model_dump())))


def ai_routes(group_id, *, store=DEFAULT_STORE):
    return store.plugin_data(group_id)[group_id]["ai_chat_routes"]


def save_ai_route(group_id, route_id, patch, *, store=DEFAULT_STORE):
    with store.database() as db:
        return db.execute("INSERT INTO group_model_routes SELECT ?, ?, ? "
                          "WHERE EXISTS (SELECT 1 FROM monitored_groups WHERE group_id=?) "
                          "ON CONFLICT(group_id,route_id) DO UPDATE SET settings=excluded.settings",
                          (group_id, route_id, patch.model_dump_json(), group_id)).rowcount == 1


def robot_wxid(*, store=DEFAULT_STORE):
    with store.database() as db:
        row = db.execute("SELECT wxid FROM robot_identity WHERE id=1").fetchone()
        return row[0] if row else ""


def save_robot_wxid(value, *, store=DEFAULT_STORE):
    with store.database() as db:
        db.execute("INSERT INTO robot_identity VALUES (1, ?) ON CONFLICT(id) "
                   "DO UPDATE SET wxid=excluded.wxid", (value.strip(),))


def config(group_id, plugin_id, legacy, data=None, *, store=DEFAULT_STORE):
    if data is None:
        data = store.plugin_data(group_id)
    stored = data.get(group_id, {})
    value = stored.get(plugin_id)
    inherited = defaults(plugin_id, data).model_dump(exclude={"global_enabled", "admin_ids"})
    if plugin_id == group_order.PLUGIN_ID:
        inherited["admin_ids"] = (value or {}).get("admin_ids", [])
    if value is not None and any(key in value for key in ("assistant_name", "intro_reply")):
        inherited.update(assistant_name=value.get("assistant_name"), intro_reply=value.get("intro_reply"))
    if value is not None and plugin_id == chat_trial.PLUGIN_ID:
        inherited.update({field["key"]: value[field["key"]] for field in chat_trial.METADATA["fields"]
                          if field["key"] in value and (
                              field["key"] not in {"trial_intro", "trial_prompt", "trial_summary"}
                              or value[field["key"]].strip()
                          )})
    if value is not None and plugin_id == member_review.PLUGIN_ID:
        inherited.update({key: value[key] for key in ("history_count", "max_chars") if key in value})
    if plugin_id == ACTIVITY_STATS and any(key in stored or key in legacy for key in RANKINGS):
        inherited["enabled"] = any(stored.get(key, {}).get("enabled", legacy.get(key, False)) for key in RANKINGS)
    inherited["enabled"] = (value or {}).get("enabled", legacy.get(plugin_id, inherited["enabled"]))
    return Settings.model_validate(inherited)


def save(group_id, plugin_id, settings, *, store=DEFAULT_STORE):
    fields = {"enabled", *(field["key"] for field in PLUGINS[plugin_id].get("fields", []))}
    if plugin_id == group_order.PLUGIN_ID:
        fields.add("admin_ids")
    with store.database() as db:
        db.execute("BEGIN IMMEDIATE")
        if not db.execute("SELECT 1 FROM monitored_groups WHERE group_id=?", (group_id,)).fetchone():
            return False
        row = db.execute("SELECT settings FROM group_plugin_settings WHERE group_id=? AND plugin_id=?",
                         (group_id, plugin_id)).fetchone()
        current = json.loads(row[0]) if row else {}
        current.update(settings.model_dump(include=fields, exclude_unset=True))
        db.execute("INSERT INTO group_plugin_settings VALUES (?, ?, ?) ON CONFLICT(group_id,plugin_id) "
                   "DO UPDATE SET settings=excluded.settings", (group_id, plugin_id, encode(current)))
        return True


def bot_replies(group_id, start, end):
    from contextlib import closing

    from .sender_jobs import database

    with closing(database()) as conn:
        rows = conn.execute(
            "SELECT payload, result FROM jobs WHERE json_extract(payload, '$.target.id')=? "
            "AND json_type(result, '$.text_sends')='array'", (group_id,),
        ).fetchall()
    replies = []
    for payload, result in rows:
        job = json.loads(payload)
        for index, earliest, latest, *sent_text in json.loads(result)["text_sends"]:
            if latest >= start and earliest <= end:
                text = sent_text[0] if sent_text else job["messages"][index]["text"]
                replies.append((text, earliest - 999, latest + 1000))
    return replies

def daily_activity(source, event: MessageEvent) -> str:
    local = datetime.fromtimestamp(event.timestamp_ms / 1000, BEIJING)
    start = int(local.replace(hour=0, minute=0, second=0, microsecond=0).timestamp() * 1000)
    def daily_rows():
        offset = 0
        while True:
            rows = source.messages(event.group_id, offset=offset, limit=100, order="desc")["items"]
            yield from rows
            if len(rows) < 100 or any(row.get("timestampMs", 0) < start for row in rows):
                break
            offset += len(rows)

    return activity_board(source, event, daily_rows(), start=start, limit=10)


def total_activity(source, event: MessageEvent, *, lurkers=False) -> str:
    from contextlib import closing

    members = source.group_members(event.group_id) if lurkers else None
    with closing(source.iter_messages(event.group_id)) as rows:
        return activity_board(source, event, rows, start=0, limit=20, members=members)


def activity_board(source, event, rows, *, start, limit, members=None):
    counts = Counter(dict.fromkeys(members, 0)) if members is not None else Counter()
    automated = bot_replies(event.group_id, start, event.timestamp_ms)
    group_names = source.group_nicknames(event.group_id) if hasattr(source, "group_nicknames") else {}
    for row in rows:
        stamp = row.get("timestampMs", 0)
        sender = row.get("sender") or {}
        username = sender.get("username")
        code = int(row.get("type_code") or 0) & 0xFFFFFFFF
        if not username or not start <= stamp <= event.timestamp_ms or code in {10000, 10002}:
            continue
        if members is not None and username not in members:
            continue
        if row.get("direction") == "out" and row.get("kind") == "text":
            match = next((i for i, (text, earliest, latest) in enumerate(automated)
                          if row.get("text") == text and earliest <= stamp <= latest), None)
            if match is not None:
                automated.pop(match)
                continue
        counts[username] += 1
        if sender.get("group_nickname"):
            group_names.setdefault(username, sender["group_nickname"])
    direction = 1 if members is not None else -1
    top = sorted(counts, key=lambda user: (direction * counts[user], user))[:limit]
    if not top:
        return "今天还没有可统计的发言。" if limit == 10 else "本群没有可统计的发言。"
    details = source.conversation_details(top)
    lines = []
    for index, user in enumerate(top, 1):
        name = details.get(user, {}).get("original_name") or user
        nickname = group_names.get(user) or name
        display = nickname if nickname == name else f"{nickname}-{name}"
        lines.append(f"{index}. {display}-{counts[user]}条")
    return "\n".join(lines)


def dispatch(source, automation, event, *, quotes=None):
    from uuid import NAMESPACE_URL, uuid5

    from fastapi import HTTPException

    from .sender_jobs import Job, append_step, get_job, queue_job, run, save

    legacy = automation.group_plugins(event.group_id)
    data = automation.settings.plugin_data(event.group_id)
    enabled = {
        plugin_id: config(event.group_id, plugin_id, legacy, data)
        for plugin_id in BUILTINS if defaults(plugin_id, data).global_enabled
    }
    trial_settings = enabled.get(chat_trial.PLUGIN_ID)
    if quotes is None and event.text.strip() == "审判" and trial_settings and trial_settings.enabled:
        from .plugin.chat_trial.dispatch import dispatch as dispatch_trial

        dispatch_trial(source, event, trial_settings)
        return
    replies = []
    summary = None
    if quotes is None and chat_summary.PLUGIN_ID in enabled and enabled[chat_summary.PLUGIN_ID].enabled:
        try:
            summary = chat_summary.command(event.text, event.timestamp_ms)
        except ValueError:
            replies.append((chat_summary.PLUGIN_ID, "日期无效，请使用 YYYYMMDD 格式，例如 梳理20261111。"))
        if summary and isinstance(summary[0], int) and summary[0] < 50:
            replies.append((chat_summary.PLUGIN_ID, "最小梳理50条，请检查后重试"))
            summary = None
        if summary:
            replies.append((chat_summary.PLUGIN_ID, ""))
    if quotes is None and self_intro.PLUGIN_ID in enabled:
        intro = enabled[self_intro.PLUGIN_ID]
        if intro.enabled and intro.intro_reply and self_intro.match(event.text, (intro.assistant_name or "").strip()):
            replies.append((self_intro.PLUGIN_ID, intro.intro_reply))
    for behavior, keyword in RANKINGS.items():
        if quotes is not None or event.text != keyword or ACTIVITY_STATS not in enabled or not enabled[ACTIVITY_STATS].enabled:
            continue
        if behavior == "daily_activity":
            text = daily_activity(source, event)
        else:
            try:
                text = total_activity(source, event, lurkers=behavior == "total_lurkers")
            except SourceError as exc:
                text = f"{keyword}暂不可用：{exc}"
        replies.append((ACTIVITY_STATS, text))
    overrides = data.get(event.group_id, {}).get("ai_chat_routes", {})
    question = ai_chat.trigger(event.text, overrides=overrides) if ai_chat.PLUGIN_ID in enabled and enabled[ai_chat.PLUGIN_ID].enabled else None
    if question:
        replies.append((ai_chat.PLUGIN_ID, ""))
    review_settings = enabled.get(member_review.PLUGIN_ID)
    review = member_review.command(event) if quotes is None and review_settings and review_settings.enabled else None
    if review:
        replies.append((member_review.PLUGIN_ID, ""))
    order_settings = enabled.get(group_order.PLUGIN_ID)
    if quotes is None and order_settings and order_settings.enabled and group_order.matches(event.text):
        replies.append((group_order.PLUGIN_ID, ""))
    if not replies:
        return
    contacts = source.conversation_details([event.group_id])
    details = contacts.get(event.group_id, {})
    name = details.get("remark") or details.get("original_name") or event.group_id
    for plugin_id, text in replies:
        job_key = next(key for key, keyword in RANKINGS.items() if keyword == event.text) if plugin_id == ACTIVITY_STATS else plugin_id
        request_id = uuid5(NAMESPACE_URL, f"wechat-bot:{event.group_id}:{event.message_id}:{job_key}")
        if plugin_id in {ai_chat.PLUGIN_ID, chat_summary.PLUGIN_ID, member_review.PLUGIN_ID, group_order.PLUGIN_ID}:
            try:
                get_job(request_id)
            except HTTPException as exc:
                if exc.status_code != 404:
                    raise
            else:
                continue
        if plugin_id == ai_chat.PLUGIN_ID and question:
            try:
                author = event.author
                name_hint = (author.remark or author.username or author.group_nickname or "") if author else ""
                prompt = ai_chat.format_question(question[1], name_hint, quotes or [])
                text = ai_chat.answer(question[0], prompt, request_id=str(request_id), overrides=overrides)
            except ai_chat.ChatError as exc:
                text = f"AI 问答暂不可用：{exc}"
        if plugin_id == group_order.PLUGIN_ID:
            text = group_order.handle(source, event, order_settings.admin_ids, time())
            if text is None:
                continue
        messages = [{"type": "text", "text": text}]
        if plugin_id == member_review.PLUGIN_ID:
            try:
                message = member_review.reply(source, event, str(request_id), review, review_settings)
            except (ai_chat.ChatError, SourceError) as exc:
                job = Job(version=1, request_id=request_id, mode="send",
                          target={"kind": "group", "id": event.group_id, "name": name},
                          messages=[{"type": "text", "text": "群友评价生成失败"}])
                result, inserted = queue_job(job.model_copy(update={"trigger_text": event.text}), strict=False, source=plugin_id)
                if inserted:
                    result.update(status="failed", items=["failed"], steps=[f"群友评价失败：{exc}"])
                    save(str(request_id), result)
                continue
            if message is None:
                continue
            messages = [message]
        if plugin_id == chat_summary.PLUGIN_ID and summary:
            job = Job(version=1, request_id=request_id, mode="send",
                      target={"kind": "group", "id": event.group_id, "name": name},
                      messages=[{"type": "file", "asset_id": request_id}])
            result, inserted = queue_job(job.model_copy(update={"trigger_text": event.text}), strict=False, source=plugin_id)
            if not inserted:
                continue
            result["status"] = "running"

            def progress(message):
                append_step(result, message)
                save(str(request_id), result)

            scope = f"最近 {summary[0]} 条" if isinstance(summary[0], int) else f"{summary[0]} 的"
            progress(f"开始梳理{scope}聊天记录")
            try:
                chat_summary.make_report(source, event, request_id, *summary, progress=progress)
            except (OSError, RuntimeError, ValueError, SourceError, chat_summary.subprocess.SubprocessError) as exc:
                chat_summary.log.warning("chat_summary_failed", msg="聊天梳理失败",
                                         request_id=str(request_id), error_type=type(exc).__name__)
                reason = str(exc) if isinstance(exc, (ai_chat.ChatError, SourceError)) else "无法生成或准备 PDF，请查看 Server 日志"
                result.update(status="failed", items=["failed"])
                progress(f"聊天梳理失败：{reason}")
            else:
                run(job, result)
            continue
        job = Job(
            version=1, request_id=request_id,
            mode="send", target={"kind": "group", "id": event.group_id, "name": name},
            messages=messages,
        )
        result, inserted = queue_job(job.model_copy(update={"trigger_text": event.text}), strict=False, source=plugin_id)
        if inserted:
            run(job, result)
