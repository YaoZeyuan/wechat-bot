"""Run account-bound, offline workbench exports in bounded background jobs."""

import calendar
import csv
import io
import re
import shutil
from concurrent.futures import ThreadPoolExecutor
from contextvars import copy_context
from datetime import date, datetime, time, timedelta
from html import escape
from itertools import islice
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Lock
from typing import Literal
from unicodedata import normalize
from urllib.parse import quote
from uuid import uuid4

from fastapi import HTTPException, Query, Response
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

from .account_profile import read_contact_profile
from .business_logs import business_operation
from .chat_transcript import BEIJING, transcript_message_lines
from .ciphertalk import SourceError
from .history_images import load_image_keys
from .workspace_export_media import export_local_media

SQLITE_EXPORT_BATCH_SIZE = 100_000
EXPORT_WRITE_BATCH_SIZE = 250
CSV_HEADERS = ("内部 ID", "显示名", "联系人备注", "微信昵称", "微信号")
CSV_FIELDS = ("id", "name", "remark", "original_name", "wechat_id")
CONTACT_CSV_COLUMNS = (
    ("性别", "gender"), ("地区", "region"), ("电话", "phone"), ("描述", "description"),
    ("个性签名", "signature"), ("共同群聊（本机）", "common_group_count"), ("来源", "source"),
    ("添加时间", "added_at"), ("头像地址", "avatar_url"),
)
FILENAME_REPLACEMENTS = str.maketrans({
    **dict(zip('<>:"/\\|?*', '＜＞：＂／＼｜？＊', strict=True)),
    **{chr(code): chr(0x2400 + code) for code in range(32)},
    "\x7f": "␡",
})
EXPORT_STYLES = """html{font:15px/1.6 system-ui,sans-serif;background:#f5f7fa;color:#223}
body{max-width:54rem;margin:2rem auto;padding:0 1rem}h1{overflow-wrap:anywhere}
article{background:white;border:1px solid #dde3ec;border-radius:.6rem;padding:.9rem 1rem;margin:.7rem 0;overflow-wrap:anywhere}
article header{color:#4d5b70;font-weight:600}p{white-space:pre-wrap}img{max-width:min(100%,40rem);max-height:34rem;border-radius:.4rem}
aside{color:#635341}a{color:#134e9c}"""


class ChatExportRequest(BaseModel):
    account_ref: str = Field(min_length=24, max_length=24, pattern=r"^[0-9a-f]+$")
    session_id: str = Field(min_length=1, max_length=256)
    format: Literal["txt", "html"]
    range: Literal["day", "week", "month", "quarter", "all", "custom"]
    start: date | None = None
    end: date | None = None


def _months_before(day, months):
    year, month = divmod(day.year * 12 + day.month - 1 - months, 12)
    return date(year, month + 1, min(day.day, calendar.monthrange(year, month + 1)[1]))


def _date_start(day):
    return int(datetime.combine(day, time.min, BEIJING).timestamp())


def export_range(request, now):
    """Resolve an inclusive Beijing calendar range and cap it at the launch instant."""
    today = now.astimezone(BEIJING).date()
    if request.range == "all":
        start, end = None, today
    elif request.range == "custom":
        start, end = request.start, request.end
        if start is None or end is None or start > end:
            raise HTTPException(422, "请填写有效日期，结束日期不能早于开始日期")
    elif request.range in {"day", "week"}:
        days = 0 if request.range == "day" else 6
        start, end = today - timedelta(days=days), today
    else:
        start, end = _months_before(today, 1 if request.range == "month" else 3), today
    if request.range != "custom" and (request.start is not None or request.end is not None):
        raise HTTPException(422, "起止日期只用于自选范围")
    cutoff = int(now.timestamp()) + 1
    scope = f"北京时间 {start.isoformat()} 至 {end.isoformat()}" if start else "本机可读的全部聊天记录"
    return (_date_start(start) if start else None, min(_date_start(end) + 86400, cutoff), scope)


def _csv_text(value):
    text = "" if value is None else str(value)
    # Spreadsheet apps may interpret an initial operator as a formula even in a quoted CSV field.
    if text.startswith(("\t", "\r", "\n")) or text.lstrip().startswith(("=", "+", "-", "@")):
        return "'" + text
    return text


def contacts_csv(rows, group_id=None):
    result = io.StringIO(newline="")
    writer = csv.writer(result, quoting=csv.QUOTE_ALL)
    extra_headers = ("标签", "星标") + tuple(header for header, _ in CONTACT_CSV_COLUMNS)
    writer.writerow(CSV_HEADERS + (("群 ID", "群昵称") if group_id is not None else extra_headers))
    for row in rows:
        values = tuple(row.get(key) for key in CSV_FIELDS)
        if group_id is not None:
            values += group_id, row.get("group_nickname")
        else:
            favorite = row.get("favorite")
            values += ("、".join(row.get("labels") or ()), "" if favorite is None else "是" if favorite else "否")
            values += tuple(row.get(key) for _, key in CONTACT_CSV_COLUMNS)
        writer.writerow(_csv_text(value) for value in values)
    return result.getvalue().encode("utf-8-sig")


def _filename_part(value, fallback):
    return str(value or "").translate(FILENAME_REPLACEMENTS).strip(" .") or fallback


def _filename_bytes(value):
    # Count decomposed Unicode as well, so the name fits on filesystems that normalize it.
    return max(len(value.encode("utf-8")), len(normalize("NFD", value).encode("utf-8")))


def _truncate_filename_part(value, limit):
    used = 0
    for index, char in enumerate(value):
        used += _filename_bytes(char)
        if used > limit:
            return value[:index].rstrip(" .")
    return value


def _roster_filename(source, group_id, count):
    owner = read_contact_profile(source, include_avatar=False).get("nickname") or source.account
    names = [_filename_part(owner, "当前账号")]
    # A nickname such as CON.txt would begin with a reserved Windows device name.
    if re.match(r"^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³]) *\.", names[0], re.I):
        names[0] = "＿" + names[0]
    if group_id:
        try:
            group_name = source.conversation_details([group_id]).get(group_id, {}).get("original_name", "")
        except SourceError:
            group_name = ""
        names.extend((_filename_part(group_name, "群聊"), _filename_part(group_id, "群")))
    export_name = "成员导出" if group_id else "联系人"
    suffix = f"-{export_name}-共{count}人-导出时间-{datetime.now(BEIJING).date().isoformat()}.csv"
    available = 255 - _filename_bytes(suffix) - (len(names) - 1)
    # Reuse space left by short components and preserve the complete suffix.
    for index in range(len(names) - 1, -1, -1):
        earlier = sum(_filename_bytes(name) for name in names[:index])
        limit = max(available // (index + 1), available - earlier)
        names[index] = _truncate_filename_part(names[index], limit)
        available -= _filename_bytes(names[index])
    return "-".join(names) + suffix


def _render_html_row(stream, row, lines, media):
    relative, _, kind = media
    stream.write(f'<article id="{escape(row["messageId"], quote=True)}"><header>{escape(lines[0].removeprefix("### "))}</header>')
    stream.write(f'<p>{escape(chr(10).join(lines[2:]).rstrip())}</p>')
    if relative and kind == "file":
        stream.write(f'<a download="{escape(row["file_name"], quote=True)}" href="{relative}">{escape(row["file_name"])}</a>')
    elif relative:
        stream.write(f'<a href="{relative}"><img loading="lazy" src="{relative}" alt="聊天媒体"></a>')
    elif kind:
        stream.write(f"<aside>{escape(kind)}</aside>")
    stream.write("</article>\n")


def _write_export_header(stream, title, scope, count, format):
    if format == "txt":
        stream.write(f"# {title}\n\n{scope} · {count} 条\n\n")
        return
    stream.write('<!doctype html><html lang="zh-CN"><meta charset="utf-8">'
                 '<meta name="viewport" content="width=device-width,initial-scale=1">'
                 '<meta http-equiv="Content-Security-Policy" '
                 'content="default-src \'none\'; img-src \'self\' file:; style-src \'unsafe-inline\'; base-uri \'none\'">'
                 f'<title>{escape(title)}</title><style>{EXPORT_STYLES}</style>'
                 f'<main><h1>{escape(title)}</h1><p>{escape(scope)} · {count} 条</p>\n')


def write_chat_export(source, request, bounds, folder, *, title, local_data, on_total, notify, check_account,
                      record=None, image_keys=None):
    start, end, scope = bounds
    session = request.session_id
    is_html = request.format == "html"
    final_name = "index.html" if is_html else "chat.txt"
    count, missing = 0, 0
    keys = {}
    if is_html:
        for part in ("img", "file"):
            (folder / "resource" / part).mkdir(parents=True, exist_ok=True)
        try:
            keys = image_keys(source) if image_keys else load_image_keys(local_data, source.account, allow_shared=False)
        except SourceError:
            pass
    partial = folder / ".body"
    rows = source.iter_messages_in_range(
        session, start_seconds=start, end_seconds=end, batch_size=SQLITE_EXPORT_BATCH_SIZE, on_total=on_total,
    )
    try:
        with partial.open("w", encoding="utf-8", newline="\n") as body:
            while batch := list(islice(rows, EXPORT_WRITE_BATCH_SIZE)):
                check_account()
                if record:
                    record("rows", batch)
                for row in batch:
                    lines = transcript_message_lines(row)
                    if is_html:
                        try:
                            media = export_local_media(source, session, row, folder, local_data=local_data, image_keys=keys)
                        except (SourceError, OSError):
                            media = (None, 0, "本机媒体读取失败")
                        if record and media[0]:
                            record("media", {"message_id": row["messageId"], "relative_path": media[0], "bytes": media[1]})
                        elif record and media[2]:
                            record("media_missing", {"message_id": row["messageId"], "reason": media[2]})
                        missing += int(bool(media[2] and not media[0]))
                        _render_html_row(body, row, lines, media)
                    else:
                        body.write("\n".join(lines) + "\n")
                    count += 1
                    if count % 25 == 0:
                        notify(count, missing)
                if count % 25:
                    notify(count, missing)
    finally:
        rows.close()
    with (folder / final_name).open("w", encoding="utf-8", newline="\n") as stream, partial.open("r", encoding="utf-8") as body:
        _write_export_header(stream, title, scope, count, request.format)
        shutil.copyfileobj(body, stream)
        if is_html:
            stream.write("</main></html>\n")
    partial.unlink()
    check_account()
    return final_name, count, missing


class WorkbenchExports:
    def __init__(self, history_source, local_account_id, members, output, local_data, image_keys):
        self.history_source = history_source
        self.local_account_id = local_account_id
        self.members = members
        self.output = output
        self.local_data = local_data
        self.image_keys = image_keys
        self.lock = Lock()
        self.running = ThreadPoolExecutor(max_workers=1, thread_name_prefix="workspace-export")
        self.jobs = {}

    def account(self, expected):
        try:
            source = self.history_source()
        except SourceError as exc:
            raise HTTPException(502, str(exc)) from None
        if self.local_account_id(source) != expected:
            raise HTTPException(409, "读取账号已切换，请重新选择会话")
        return source

    def job(self, job_id, account_ref):
        self.account(account_ref)
        with self.lock:
            job = self.jobs.get(job_id)
            if not job or job["account_ref"] != account_ref:
                raise HTTPException(404, "未找到这次导出")
            return job.copy()

    def list_jobs(self, account_ref):
        self.account(account_ref)
        with self.lock:
            return [job.copy() for job in reversed(self.jobs.values()) if job["account_ref"] == account_ref]

    def update(self, job_id, **fields):
        with self.lock:
            self.jobs[job_id].update(fields)

    def submit(self, request):
        now = datetime.now(BEIJING)
        bounds = export_range(request, now)
        source = self.account(request.account_ref)
        job_id = uuid4().hex
        with self.lock:
            open_jobs = sum(job["status"] in {"queued", "running"} for job in self.jobs.values())
            if open_jobs >= 8:
                raise HTTPException(429, "已有多个导出任务，完成后请重试")
            if len(self.jobs) >= 256:
                for old_id, job in tuple(self.jobs.items()):
                    if job["status"] in {"completed", "failed"}:
                        del self.jobs[old_id]
                        break
            queued = {
                "id": job_id, "account_ref": request.account_ref, "format": request.format,
                "session_id": request.session_id, "session_name": request.session_id,
                "scope": bounds[2], "created_at": now.isoformat(),
                "status": "queued", "count": 0, "total_count": None, "missing_media": 0,
            }
            self.jobs[job_id] = queued.copy()
            self.running.submit(copy_context().run, self.run, job_id, source, request, bounds, now)
        return queued

    def run(self, job_id, source, request, bounds, now):
        self.update(job_id, status="running")
        try:
            with business_operation("history.export", request.model_dump(mode="json")) as op:
                self.account(request.account_ref)
                details = source.conversation_details([request.session_id]).get(request.session_id, {})
                title = details.get("remark") or details.get("original_name") or request.session_id
                self.update(job_id, session_name=title)
                self.output.mkdir(parents=True, exist_ok=True)
                final = self.output / f"{now:%Y%m%d}-{job_id}"
                with TemporaryDirectory(prefix=".workspace-export-", dir=self.output) as temp:
                    folder = Path(temp) / "export"
                    folder.mkdir()
                    name, count, missing = write_chat_export(
                        source, request, bounds, folder, title=title, local_data=self.local_data, record=op.record,
                        image_keys=self.image_keys, on_total=lambda total: self.update(job_id, total_count=total),
                        notify=lambda count, missing: self.update(job_id, count=count, missing_media=missing),
                        check_account=lambda: self.account(request.account_ref),
                    )
                    folder.rename(final)
                path = (final / name).resolve()
                op.result({"job_id": job_id, "count": count, "missing_media": missing,
                           "path": str(path), "bytes": path.stat().st_size})
                self.update(job_id, status="completed", count=count, missing_media=missing, path=str(path))
        except Exception as exc:
            detail = exc.detail if isinstance(exc, HTTPException) else str(exc)
            self.update(job_id, status="failed", error=detail or "导出失败")

    def roster(self, account_ref, group_id=None):
        with business_operation("history.export_members" if group_id else "history.export_contacts",
                                {"account_ref": account_ref, "group_id": group_id}) as op:
            source = self.account(account_ref)
            try:
                rows = self.members(source, group_id) if group_id else list(source.export_contact_profiles())
            except SourceError as exc:
                raise HTTPException(502, str(exc)) from None
            result = contacts_csv(rows, group_id)
            filename = _roster_filename(source, group_id, len(rows))
            self.account(account_ref)
            items = rows if group_id else [
                {field: row.get(field) for field in (*CSV_FIELDS, "group_nickname", "avatar_url")} for row in rows
            ]
            op.result({"count": len(rows), "bytes": len(result), "filename": filename, "items": items})
        fallback = "wechat-members.csv" if group_id else "wechat-contacts.csv"
        disposition = f'attachment; filename="{fallback}"; filename*=UTF-8\'\'{quote(filename, safe="")}'
        return Response(result, media_type="text/csv; charset=utf-8",
                        headers={"Content-Disposition": disposition, "Cache-Control": "no-store"})


def mount_workspace_exports(router, *, history_source, local_account_id, list_group_members, export_root, local_data, image_keys=None):
    service = WorkbenchExports(history_source, local_account_id, list_group_members, export_root, local_data, image_keys)

    @router.post("/exports/chat", status_code=202)
    def submit_export(request: ChatExportRequest, response: Response):
        response.headers["Cache-Control"] = "no-store"
        return service.submit(request)

    @router.get("/exports/chat")
    def list_exports(response: Response, account_ref: str = Query(pattern=r"^[0-9a-f]{24}$")):
        response.headers["Cache-Control"] = "no-store"
        return service.list_jobs(account_ref)

    @router.get("/exports/chat/{job_id}")
    def export_status(job_id: str, response: Response, account_ref: str = Query(pattern=r"^[0-9a-f]{24}$")):
        response.headers["Cache-Control"] = "no-store"
        return service.job(job_id, account_ref)

    @router.get("/exports/chat/{job_id}/txt")
    def download_export(job_id: str, account_ref: str = Query(pattern=r"^[0-9a-f]{24}$")):
        job = service.job(job_id, account_ref)
        if job["status"] != "completed" or job["format"] != "txt":
            raise HTTPException(409, "TXT 尚未生成")
        path = Path(job["path"])
        if not path.is_file() or not path.is_relative_to(service.output.resolve()) or path.resolve() != path:
            raise HTTPException(404, "导出的 TXT 已移走")
        return FileResponse(path, filename="wechat-chat.txt", media_type="text/plain; charset=utf-8",
                            headers={"Cache-Control": "no-store"})

    @router.get("/exports/contacts")
    def export_contacts(account_ref: str = Query(pattern=r"^[0-9a-f]{24}$")):
        return service.roster(account_ref)

    @router.get("/exports/group-members")
    def export_members(group_id: str = Query(min_length=1, max_length=256, pattern=r"^.+@chatroom$"),
                       account_ref: str = Query(pattern=r"^[0-9a-f]{24}$")):
        return service.roster(account_ref, group_id)
