"""Local, user-installed plugins that produce a validated operation list."""

import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path
from ipaddress import ip_address
from tempfile import TemporaryDirectory
from threading import Lock
from typing import Annotated, Literal
from uuid import NAMESPACE_URL, UUID, uuid5

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import FileResponse
from pydantic import BaseModel, ConfigDict, Field, StringConstraints

from .business_logs import business_operation
from .ciphertalk import SourceError
from .reply import MessageEvent

MAX_REPLY = 1024 * 1024
MAX_ATTACHMENT = 32 * 1024 * 1024
PLUGIN_SETTINGS = """CREATE TABLE IF NOT EXISTS workspace_plugin_settings (
    account_ref TEXT, group_id TEXT, plugin_id TEXT, enabled INTEGER NOT NULL, settings TEXT NOT NULL,
    PRIMARY KEY (account_ref, group_id, plugin_id))"""
run_lock = Lock()


class PluginError(SourceError):
    pass


class Contract(BaseModel):
    model_config = ConfigDict(extra="forbid")


PluginId = Annotated[str, StringConstraints(pattern=r"^[a-z][a-z0-9_]{1,63}$")]
ShortText = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=256)]
AccountRef = Annotated[str, StringConstraints(pattern=r"^[a-f0-9]{24}$")]


class Manifest(Contract):
    version: Literal[1]
    id: PluginId
    name: ShortText
    runtime: Literal["python", "node"] = "python"
    entry: ShortText
    triggers: list[ShortText] = Field(min_length=1, max_length=30)
    timeout_seconds: int = Field(default=15, ge=1, le=60)
    settings: dict = Field(default_factory=dict)


class PluginSettings(Contract):
    enabled: bool
    settings: dict = Field(default_factory=dict)


class TextOperation(Contract):
    type: Literal["text"]
    text: str = Field(min_length=1, max_length=20000)


class FileOperation(Contract):
    type: Literal["file"]
    path: ShortText


class Output(Contract):
    operations: list[Annotated[TextOperation | FileOperation, Field(discriminator="type")]] = Field(max_length=20)


def contained_file(root, relative):
    supplied = Path(relative)
    if supplied.is_absolute() or supplied.drive or ".." in supplied.parts:
        raise PluginError("文件引用必须位于当前插件目录内")
    candidate = root / supplied
    if not candidate.is_file() or candidate.resolve() != candidate:
        raise PluginError("未找到普通文件，或文件引用经过链接")
    return candidate


def inventory(path):
    root = path.resolve()
    plugins, issues = {}, []
    for path in sorted(root.glob("*/plugin.json")):
        try:
            if path.resolve() != path or path.stat().st_size > MAX_REPLY:
                raise PluginError("清单必须是本机普通文件")
            manifest = Manifest.model_validate_json(path.read_bytes())
            if manifest.id != path.parent.name:
                raise PluginError("目录名必须与插件 ID 一致")
            contained_file(path.parent, manifest.entry)
            plugins[manifest.id] = (manifest, path.parent)
        except (OSError, ValueError, PluginError) as exc:
            issues.append({"directory": path.parent.name, "error": str(exc)})
    return plugins, issues


def group_settings(store, account_ref, group_id):
    with store.database() as db:
        db.execute(PLUGIN_SETTINGS)
        return {pid: PluginSettings(enabled=bool(enabled), settings=json.loads(raw))
                for pid, enabled, raw in db.execute("SELECT plugin_id,enabled,settings FROM workspace_plugin_settings "
                                                    "WHERE account_ref=? AND group_id=?", (account_ref, group_id))}


def write_settings(store, plugins, account_ref, group_id, plugin_id, settings):
    manifest = plugins[plugin_id][0]
    with store.database() as db:
        db.execute(PLUGIN_SETTINGS)
        db.execute("BEGIN IMMEDIATE")
        if settings.enabled:
            for (other,) in db.execute("SELECT plugin_id FROM workspace_plugin_settings WHERE account_ref=? AND group_id=? AND enabled=1",
                                       (account_ref, group_id)):
                if other != plugin_id and other in plugins and set(manifest.triggers).intersection(plugins[other][0].triggers):
                    raise PluginError(f"触发词与已启用插件 {other} 重复")
        db.execute("INSERT INTO workspace_plugin_settings VALUES (?, ?, ?, ?, ?) "
                   "ON CONFLICT(account_ref,group_id,plugin_id) DO UPDATE SET enabled=excluded.enabled,settings=excluded.settings",
                   (account_ref, group_id, plugin_id, settings.enabled, json.dumps(settings.settings, ensure_ascii=False)))


def run_id(account_ref, event, plugin_id, preview):
    return uuid5(NAMESPACE_URL, json.dumps(["wechat-bot", account_ref, event.group_id, event.message_id, plugin_id, preview])).hex


def attachment_media_type(data, path):
    signatures = ((b"%PDF-", "application/pdf"), (b"\x89PNG\r\n\x1a\n", "image/png"),
                  (b"\xff\xd8\xff", "image/jpeg"), (b"GIF87a", "image/gif"), (b"GIF89a", "image/gif"),
                  (b"PK\x03\x04", "application/zip"))
    for prefix, media_type in signatures:
        if data.startswith(prefix):
            return media_type
    if path.suffix.lower() in {".txt", ".csv", ".md", ".html"}:
        try:
            data.decode("utf-8-sig")
            if b"\0" not in data:
                return "text/plain"
        except UnicodeDecodeError:
            pass
    return "application/octet-stream"


def publish(root, run, manifest, directory, account_ref, event, settings, preview):
    """Publish a complete batch directory atomically and reuse it on retry."""
    root = root.resolve()
    root.mkdir(parents=True, exist_ok=True)
    final = root / run
    if final.is_dir():
        return json.loads(contained_file(final, "result.json").read_text(encoding="utf-8"))
    with TemporaryDirectory(dir=root, prefix="pending-") as staging:
        stage = Path(staging)
        assets = stage / "output"
        assets.mkdir()
        request = {"version": 1, "run_id": run, "account_ref": account_ref, "preview": preview,
                   "event": event.model_dump(mode="json"), "settings": {**manifest.settings, **settings},
                   "output_directory": str(assets)}
        command = [sys.executable] if manifest.runtime == "python" else [shutil.which("node") or "node"]
        try:
            with (stage / "stdout.json").open("w+b") as stdout, (stage / "stderr.log").open("w+b") as stderr:
                process = subprocess.run([*command, str(contained_file(directory, manifest.entry))], cwd=directory,
                                         input=json.dumps(request, ensure_ascii=False).encode(), stdout=stdout, stderr=stderr,
                                         timeout=manifest.timeout_seconds,
                                         creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                                         env={**{key: value for key, value in os.environ.items()
                                                 if key.upper() in {"PATH", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "TMPDIR"}},
                                              "PYTHONIOENCODING": "utf-8"})
                if process.returncode:
                    stderr.seek(0)
                    raise PluginError(f"插件退出码 {process.returncode}：{stderr.read(8192).decode('utf-8', 'replace')}")
                stdout.seek(0)
                output = stdout.read(MAX_REPLY + 1)
        except subprocess.TimeoutExpired:
            raise PluginError(f"插件超时（{manifest.timeout_seconds} 秒）") from None
        except OSError as exc:
            raise PluginError(f"无法启动插件：{exc}") from None
        if len(output) > MAX_REPLY:
            raise PluginError("插件输出超过 1 MiB")
        try:
            operations = Output.model_validate_json(output).operations
        except ValueError:
            raise PluginError("插件 stdout 必须为符合协议的 JSON 对象") from None
        batch = stage / "batch"
        (batch / "resource").mkdir(parents=True)
        tasks = []
        for number, operation in enumerate(operations, 1):
            task = {"version": 1, "batch_id": run, "task_id": uuid5(UUID(run), str(number)).hex,
                    "sequence": number, "account_ref": account_ref, "plugin_id": manifest.id,
                    "source_message_id": event.message_id, "group_id": event.group_id, "type": operation.type}
            if isinstance(operation, TextOperation):
                if not operation.text.strip():
                    raise PluginError("发送文本不能为空")
                task["text"] = operation.text
            else:
                file = contained_file(assets, operation.path)
                if file.stat().st_size > MAX_ATTACHMENT:
                    raise PluginError("单个附件超过 32 MiB")
                name = f"{number:02d}-{file.name}"
                data = file.read_bytes()
                (batch / "resource" / name).write_bytes(data)
                task["attachment"] = {"path": "resource/" + name, "name": file.name, "bytes": len(data),
                                      "sha256": hashlib.sha256(data).hexdigest(),
                                      "media_type": attachment_media_type(data, file)}
            tasks.append(task)
        (batch / "tasks.jsonl").write_text("".join(json.dumps(task, ensure_ascii=False) + "\n" for task in tasks), encoding="utf-8")
        result = {"run_id": run, "account_ref": account_ref, "plugin_id": manifest.id, "group_id": event.group_id,
                  "preview": preview, "matched_trigger": event.text.strip(), "operations": tasks, "path": str(final)}
        (batch / "result.json").write_text(json.dumps(result, ensure_ascii=False), encoding="utf-8")
        try:
            batch.rename(final)
        except OSError:
            if final.is_dir():
                return json.loads(contained_file(final, "result.json").read_text(encoding="utf-8"))
            raise
        return result


def execute(local_data, plugin, account_ref, event, settings, *, preview):
    manifest, directory = plugin
    identity = run_id(account_ref, event, manifest.id, preview)
    with business_operation("plugin.preview" if preview else "plugin.run", {
        "run_id": identity, "account_ref": account_ref, "plugin_id": manifest.id, "event": event.model_dump(mode="json"),
    }) as operation:
        if event.text.strip() not in manifest.triggers:
            result = {"run_id": identity, "matched_trigger": None, "operations": [], "preview": preview}
        else:
            runs = local_data / ("plugin-previews" if preview else "plugin-runs")
            with run_lock:
                result = publish(runs, identity, manifest, directory, account_ref, event, settings, preview)
        operation.result(result)
        return result


def dispatch_matching(local_data, store, account_ref, event):
    plugins, _ = inventory(local_data / "plugins")
    if not plugins:
        return
    with business_operation("plugin.match", {"account_ref": account_ref, "event": event.model_dump(mode="json")}) as operation:
        settings = group_settings(store, account_ref, event.group_id)
        matches = [(item, settings[pid]) for pid, item in plugins.items()
                   if pid in settings and settings[pid].enabled and event.text.strip() in item[0].triggers]
        if len(matches) > 1:
            raise PluginError("多个已启用插件匹配同一个触发词，请修正插件配置")
        result = [execute(local_data, plugin, account_ref, event, config.settings, preview=False)["run_id"]
                  for plugin, config in matches]
        operation.result({"batches": result})


class Preview(Contract):
    account_ref: AccountRef
    text: str = Field(min_length=1, max_length=4000)
    preview_id: UUID


def require_local(request: Request):
    authority = r"(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]{1,5})?"
    origin = request.headers.get("origin")
    try:
        loopback = request.client and ip_address(request.client.host).is_loopback
    except ValueError:
        loopback = False
    if (not loopback or not re.fullmatch(authority, request.headers.get("host", ""), re.I)
            or origin and not re.fullmatch(r"https?://" + authority, origin, re.I)):
        raise HTTPException(403, "用户插件仅接受本机回环请求")


def workspace_plugin_router(local_data, store, current_account):
    router = APIRouter(prefix="/api/reader/user-plugins", dependencies=[Depends(require_local)])

    def require_account(account_ref):
        if current_account() != account_ref:
            raise HTTPException(409, "读取账号已切换，请刷新页面")

    def find(plugin_id):
        plugins, _ = inventory(local_data / "plugins")
        if plugin_id not in plugins:
            raise HTTPException(404, "插件未安装或清单无效")
        return plugins

    @router.get("")
    def list_plugins(account_ref: AccountRef, group_id: ShortText):
        require_account(account_ref)
        plugins, issues = inventory(local_data / "plugins")
        settings = group_settings(store, account_ref, group_id)
        return {"directory": str(local_data / "plugins"), "issues": issues, "items": [
            {**plugin[0].model_dump(), "enabled": settings[pid].enabled if pid in settings else False,
             "settings": {**plugin[0].settings, **(settings[pid].settings if pid in settings else {})}}
            for pid, plugin in plugins.items()]}

    @router.put("/{plugin_id}")
    def configure(plugin_id: PluginId, account_ref: AccountRef, group_id: ShortText, settings: PluginSettings):
        require_account(account_ref)
        try:
            write_settings(store, find(plugin_id), account_ref, group_id, plugin_id, settings)
        except PluginError as exc:
            raise HTTPException(422, str(exc)) from None
        return settings

    @router.post("/{plugin_id}/preview")
    def preview(plugin_id: PluginId, group_id: ShortText, payload: Preview):
        from time import time

        require_account(payload.account_ref)
        plugin = find(plugin_id)[plugin_id]
        settings = group_settings(store, payload.account_ref, group_id).get(plugin_id, PluginSettings(enabled=False))
        event = MessageEvent(group_id=group_id, sender_id="preview", message_id=f"preview:{payload.preview_id}:{hashlib.sha256(payload.text.encode()).hexdigest()}",
                             timestamp_ms=int(time() * 1000), text=payload.text)
        try:
            result = execute(local_data, plugin, payload.account_ref, event, settings.settings, preview=True)
        except PluginError as exc:
            raise HTTPException(422, str(exc)) from None
        require_account(payload.account_ref)
        return result

    @router.get("/preview-runs/{identity}/{path:path}")
    def download(identity: UUID, path: str, account_ref: AccountRef):
        require_account(account_ref)
        base = (local_data / "plugin-previews").resolve() / identity.hex
        try:
            batch = json.loads(contained_file(base, "result.json").read_text(encoding="utf-8"))
            if batch["account_ref"] != account_ref:
                raise HTTPException(404, "未找到预览任务")
            attachment = next((item["attachment"] for item in batch["operations"]
                               if item["type"] == "file" and item["attachment"]["path"] == path), None)
            if path != "tasks.jsonl" and attachment is None:
                raise HTTPException(404, "未找到附件")
            file = contained_file(base, path)
        except PluginError:
            raise HTTPException(404, "预览结果已不存在") from None
        return FileResponse(file, filename=attachment["name"] if attachment else "tasks.jsonl",
                            headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"})

    return router
