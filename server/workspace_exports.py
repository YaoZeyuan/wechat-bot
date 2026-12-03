"""Run account-bound, offline workbench exports in bounded background jobs."""

import calendar
import csv
import hashlib
import io
import re
from base64 import b64encode
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager, nullcontext
from contextvars import copy_context
from datetime import date, datetime, time, timedelta
from html import escape
from itertools import groupby, islice
from pathlib import Path
from tempfile import TemporaryDirectory
from time import monotonic, perf_counter, sleep
from typing import Literal
from unicodedata import normalize
from urllib.parse import quote
from uuid import uuid4
from zipfile import BadZipFile, ZIP_DEFLATED, ZipFile

from fastapi import HTTPException, Query, Response
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field
from structlog.contextvars import get_contextvars

from .account_profile import MAX_AVATAR_BYTES, read_contact_profile
from .business_logs import business_operation
from .chat_transcript import BEIJING, transcript_message_lines
from .ciphertalk import SourceError
from .history_images import load_image_keys
from .sqlcipher_reader import EXPORT_MESSAGE_BATCH_SIZE, SqlCipherReader
from .text_emojis import copy_text_emoji_assets, format_text_emoji_html
from .workspace_export_activity import ACTIVITY_STYLES, render_activity_card
from .workspace_export_cards import CARD_STYLES, render_message_card
from .workspace_export_media import IMAGE_EXTENSIONS, export_local_media, export_media_source
from .workspace_export_navigation import (ARCHIVE_NAVIGATION_SCRIPT, ARCHIVE_NAVIGATION_STYLES,
                                          DATE_NAVIGATION_STYLES, render_date_navigation)
from .workspace_export_pages import PAGE_NAME_RE, OfflineHtmlPages, inert_json
from .workspace_export_preview import IMAGE_PREVIEW_HTML, IMAGE_PREVIEW_SCRIPT, IMAGE_PREVIEW_STYLES
from .workspace_export_store import ExportJobStore, ExportQueueFull
from .workspace_export_virtual import OFFLINE_VIRTUAL_SCRIPT, OFFLINE_VIRTUAL_STYLES
from .workspace_moments_export_format import MOMENTS_PAGE_NAME_RE, write_moments_export
from .workspace_moments_assets import iter_moments_resources

SQLITE_EXPORT_BATCH_SIZE = 100_000
EXPORT_WRITE_BATCH_SIZE = EXPORT_MESSAGE_BATCH_SIZE
EXPORT_TEXT_BUFFER_CHAR_LIMIT = 256 * 1024
EXPORT_PROGRESS_INTERVAL_SECONDS = 1.0
EXPORT_CANCEL_INTERVAL_SECONDS = 0.25
EXPORT_COPY_CHUNK_SIZE = 1024 * 1024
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
EXPORT_STYLES = """
* { box-sizing: border-box; }
html { color: #202124; background: #e7ece9; font: 16px/1.55 system-ui, "Microsoft YaHei", sans-serif; }
body { max-width: 72rem; min-height: 100vh; margin: 0 auto; background: #f9f9f9; }
.chat-title { position: sticky; top: 0; z-index: 2; border-bottom: 1px solid #e9e9e9; background: #fafafa; }
h1, main, footer { margin: 0; padding-inline: clamp(14px, 2.1vw, 30px); }
h1 { padding-block: 13px; font-size: 18px; font-weight: 550; overflow-wrap: anywhere; }
main { padding-block: 8px 12px; }
.time-marker, .system, footer { color: #71757c; text-align: center; font-size: 13px; }
.time-marker { margin: 18px 0; font-variant-numeric: tabular-nums; }
.message { display: flex; align-items: flex-start; gap: 12px; margin-block: 16px; }
.outgoing { flex-direction: row-reverse; }
.avatar { display: grid; width: 40px; height: 40px; flex: 0 0 auto; place-items: center; object-fit: cover;
  border-radius: 6px; color: #365e4b; background: #d9e9dd; font-size: 17px; font-weight: 600; }
.tone-1 { color: #72513b; background: #eee0d4; } .tone-2 { color: #3f6176; background: #dfe9ef; }
.tone-3 { color: #63516d; background: #e9e1ec; }
.message-content { display: flex; flex-direction: column; align-items: flex-start; max-width: min(70%, 42rem);
  min-width: 0; overflow-wrap: anywhere; }
.outgoing .message-content { align-items: flex-end; }
.sender-name { margin: -2px 0 3px; color: #686c70; font-size: 12px; }
.bubble { --fill: #ededee; position: relative; margin: 0; padding: 8px 13px; max-width: 100%;
  background: var(--fill); color: #191c1a; border-radius: 7px; white-space: pre-wrap; }
.outgoing .bubble { --fill: #95ec69; }
.bubble::before { content: ""; position: absolute; top: 13px; left: -4px; width: 9px; height: 9px;
  transform: rotate(45deg); background: var(--fill); }
.outgoing .bubble::before { left: auto; right: -4px; }
.text-emoji { display: inline-block; width: 1.25em; height: 1.25em; vertical-align: -.22em; object-fit: contain; }
.bubble.link-card { --fill: #eef1ef; width: 19.25rem; max-width: 100%; height: 160px; padding: 10px 12px 7px; white-space: normal; }
.outgoing .link-card { --fill: #eef1ef; }
.shared-link { display: grid; height: 100%; gap: 4px;
  grid-template-columns: minmax(0, 1fr); grid-template-rows: auto minmax(0, 1fr) auto; }
.link-title, .link-description { display: -webkit-box; overflow: hidden; -webkit-box-orient: vertical; }
.link-title { font-size: 16px; font-weight: 400; color: #202126; line-height: 1.4; -webkit-line-clamp: 2; }
.link-summary { grid-row: 2; display: flex; align-items: flex-start; gap: 10px; min-width: 0; overflow: hidden; }
.link-description { flex: 1; min-width: 0; color: #757780; font-size: 14px; line-height: 1.35;
  white-space: pre-line; -webkit-line-clamp: 3; }
.link-summary img { flex: none; width: 58px; height: 58px; object-fit: cover; border-radius: 4px; margin-inline-start: auto; }
.link-footer { grid-row: 3; display: flex; align-items: center; gap: 8px; min-width: 0; }
.link-source { display: flex; align-items: center; gap: 5px; flex: 0 1 auto; min-width: 0; max-width: 45%;
  color: #757780; font-size: 13px; line-height: 1.4; }
.link-source svg { width: 15px; height: 15px; flex: none; }
.link-source .link-source-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.link-source-mark { display: grid; place-items: center; flex: 0 0 16px; height: 16px; border-radius: 4px;
  background: #ffe4e6; color: #a32743; font-size: 10px; font-weight: 650; }
.link-visit { margin-inline-start: auto; padding: 3px 7px; border: 1px solid #c5d5cc; border-radius: 5px;
  background: #f7faf8; color: #21664e; font-size: 12px; line-height: 1.4; text-decoration: none; white-space: nowrap; }
.link-visit:hover { background: #e0eee6; }
.media-preview { display: block; max-width: min(100%, 19rem); }
.media-preview img { display: block; width: auto; height: auto; max-width: 100%; max-height: 21rem; border-radius: 4px; }
.outgoing .media-preview img { margin-inline-start: auto; }
.media-preview.emoji { max-width: min(100%, 11rem); }
.media-preview.emoji img { max-height: 11rem; border-radius: 0; }
.media-caption, .media-missing, blockquote { margin: 5px 0 0; color: #63686d; font-size: 13px; white-space: pre-wrap; }
blockquote { max-width: 100%; padding-inline-start: 8px; border-inline-start: 2px solid #d5d7da; }
.outgoing blockquote { padding-inline: 0 8px; border-inline-start: 0; border-inline-end: 2px solid #d5d7da; }
.forwarded-item { margin-top: 7px; padding: 4px 8px; border-inline-start: 2px solid #bdcadf; background: #526a9110; font-size: 12px; }
.forwarded-item small { display: block; color: #53637b; }
.forwarded-item p { margin: 0; }
.forwarded-item.depth-2 { margin-inline-start: 12px; }
.system { max-width: 42rem; margin: 18px auto; padding-inline: 8px; white-space: pre-wrap; overflow-wrap: anywhere; }
footer { padding-block: 12px 24px; }
a:focus-visible { outline: 2px solid #237055; outline-offset: 3px; }
@media (max-width: 600px) {
  .message { gap: 9px; } .avatar { width: 34px; height: 34px; }
  .message-content { max-width: calc(100% - 58px); } .bubble { padding: 7px 11px; }
}
"""

LINK_SOURCE_ICON = (
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" '
    'stroke-linejoin="round" aria-hidden="true"><path d="M12 5C9 3 5 3 2 4v15c3-1 7-1 10 1 '
    '3-2 7-2 10-1V4c-3-1-7-1-10 1Zm0 0v15"/></svg>'
)
HTML_MESSAGE_STYLES = EXPORT_STYLES + CARD_STYLES + ACTIVITY_STYLES + IMAGE_PREVIEW_STYLES + DATE_NAVIGATION_STYLES
VIRTUAL_EXPORT_SCRIPT = OFFLINE_VIRTUAL_SCRIPT + IMAGE_PREVIEW_SCRIPT


def _script_digest(script):
    return b64encode(hashlib.sha256(script.encode("utf-8")).digest()).decode("ascii")


VIRTUAL_EXPORT_SCRIPT_HASH = _script_digest(VIRTUAL_EXPORT_SCRIPT)
ARCHIVE_NAVIGATION_SCRIPT_HASH = _script_digest(ARCHIVE_NAVIGATION_SCRIPT)


class ChatExportRequest(BaseModel):
    account_ref: str = Field(min_length=24, max_length=24, pattern=r"^[0-9a-f]+$")
    session_id: str = Field(min_length=1, max_length=256)
    format: Literal["txt", "html"]
    range: Literal["day", "week", "month", "quarter", "all", "custom"]
    start: date | None = None
    end: date | None = None


class MomentsExportRequest(BaseModel):
    account_ref: str = Field(pattern=r"^[0-9a-f]{24}$")
    format: Literal["markdown", "html"]
    range: Literal["all", "year", "halfyear", "month", "custom"] = "all"
    start: date | None = None
    end: date | None = None


class _ExportCancelled(Exception):
    pass


class _ExportCancellation:
    def __init__(self, jobs, job_id):
        self.jobs = jobs
        self.job_id = job_id
        self.next_check = 0.0
        self.requested = False

    def check(self, *, force=False):
        now = monotonic()
        if not self.requested and (force or now >= self.next_check):
            self.requested = self.jobs.cancel_requested(self.job_id)
            self.next_check = now + EXPORT_CANCEL_INTERVAL_SECONDS
        if self.requested:
            raise _ExportCancelled()

    def sqlite_progress(self):
        try:
            self.check()
        except _ExportCancelled:
            return 1
        return 0

    @contextmanager
    def open_database(self, opener, path):
        self.check()
        with opener(path) as db:
            db.set_progress_handler(self.sqlite_progress, 10_000)
            try:
                yield db
            finally:
                db.set_progress_handler(None, 0)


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
        months = {"month": 1, "quarter": 3, "halfyear": 6, "year": 12}
        start, end = _months_before(today, months[request.range]), today
    if request.range != "custom" and (request.start is not None or request.end is not None):
        raise HTTPException(422, "起止日期只用于自选范围")
    cutoff = int(now.timestamp()) + 1
    scope = f"北京时间 {start.isoformat()} 至 {end.isoformat()}" if start else "本机可读的全部聊天记录"
    if start is None and isinstance(request, MomentsExportRequest):
        scope = "本机可读的全部本人动态"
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


def _portable_filename(names, suffix):
    # Windows checks device names before the first dot (including COM¹ and CONOUT$).
    if re.match(r"^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³]) *(?:\.|$)", names[0], re.I):
        names[0] = "＿" + names[0]
    available = 255 - _filename_bytes(suffix) - (len(names) - 1)
    # Reuse space left by short components and preserve the complete suffix.
    for index in range(len(names) - 1, -1, -1):
        earlier = sum(_filename_bytes(name) for name in names[:index])
        limit = max(available // (index + 1), available - earlier)
        names[index] = _truncate_filename_part(names[index], limit)
        available -= _filename_bytes(names[index])
    return "-".join(names) + suffix


def _roster_filename(source, group_id, count):
    owner = read_contact_profile(source, include_avatar=False).get("nickname") or source.account
    names = [_filename_part(owner, "当前账号")]
    if group_id:
        try:
            group_name = source.conversation_details([group_id]).get(group_id, {}).get("original_name", "")
        except SourceError:
            group_name = ""
        names.extend((_filename_part(group_name, "群聊"), _filename_part(group_id, "群")))
    export_name = "成员导出" if group_id else "联系人"
    suffix = f"-{export_name}-共{count}人-导出时间-{datetime.now(BEIJING).date().isoformat()}.csv"
    return _portable_filename(names, suffix)


def _chat_names(source, session_id, fallback_title=""):
    contacts = source.conversation_details(list(dict.fromkeys([session_id, source.account])))
    contact = contacts.get(session_id, {})
    original = contact.get("original_name")
    title = contact.get("remark") or original or fallback_title or session_id
    owner = contacts.get(source.account, {}).get("original_name")
    if not owner:
        owner = read_contact_profile(source, include_avatar=False).get("nickname") or source.account
    return {"session_name": title, "export_session_name": original or title, "export_account_name": owner}


_SCOPE_DATES = re.compile(r"北京时间 (\d{4}-\d{2}-\d{2}) 至 (\d{4}-\d{2}-\d{2})")


def _legacy_moments_start(path, fallback):
    """Recover a historical all-time job's first publication day from its artifact."""
    if path.suffix == ".md":
        marker = re.compile(rb"^## (\d{4}-\d{2}-\d{2}) \d{2}:\d{2} ")
        with path.open("rb") as stream:
            first = min((match[1] for line in stream if (match := marker.match(line))), default=None)
    else:
        # Only the catalog is needed. The complete timeline can be several gigabytes.
        marker = re.compile(rb'<a href="moments-[0-9]{4}-[0-9]+\.html">(\d{4}-\d{2}-\d{2})')
        try:
            with ZipFile(path) as archive, archive.open("index.html") as stream:
                first = min((day for line in stream for day in marker.findall(line)), default=None)
        except (BadZipFile, KeyError):
            first = None
    return first.decode("ascii") if first else fallback


def _moments_filename_period(job):
    scope = _SCOPE_DATES.fullmatch(job.get("scope") or "")
    if scope:
        return "~".join(scope.groups())
    submitted = datetime.fromisoformat(job["created_at"]).astimezone(BEIJING).date().isoformat()
    return f"{job['first_post_day']}~{submitted}"


def _chat_filename(job):
    created = datetime.fromisoformat(job["created_at"]).astimezone(BEIJING)
    if job.get("kind") == "moments":
        period = _moments_filename_period(job)
    elif scope := _SCOPE_DATES.fullmatch(job["scope"]):
        start, end = scope.groups()
        period = start if start == end else f"{start}至{end}"
    else:
        period = "全部记录"
    extension = {"txt": "txt", "markdown": "md", "html": "zip"}[job["format"]]
    suffix = f"-共{job['count']}条-{period}-导出时间-{created:%Y-%m-%d_%H-%M-%S-%f}.{extension}"
    return _portable_filename([_filename_part(job["export_account_name"], "当前账号"),
                               _filename_part(job["export_session_name"], "会话")], suffix)


def _download_headers(filename, fallback):
    disposition = f'attachment; filename="{fallback}"; filename*=UTF-8\'\'{quote(filename, safe="")}'
    return {"Content-Disposition": disposition, "Cache-Control": "no-store"}


def _offline_avatar(source, username, folder, cache):
    if not username or not hasattr(source, "contact_avatar"):
        return ""
    if username in cache:
        return cache[username]
    relative = ""
    try:
        avatar = source.contact_avatar(username)
    except (SourceError, OSError):
        avatar = None
    if avatar:
        data, media_type = avatar
        suffix = IMAGE_EXTENSIONS.get(media_type)
        if suffix and 0 < len(data) <= MAX_AVATAR_BYTES:
            stem = hashlib.sha256(username.encode()).hexdigest()
            relative = f"resource/avatar/{stem}{suffix}"
            path = folder / relative
            path.parent.mkdir(exist_ok=True)
            path.write_bytes(data)
    cache[username] = relative
    return relative


def _render_html_row(stream, row, media, *, source, folder, avatars, group, previous_stamp, text_emojis=None, stamp=None):
    relative, _, kind = media
    if stamp is None:
        stamp = datetime.fromtimestamp(row["timestampMs"] / 1000, BEIJING)
    new_day = previous_stamp is None or previous_stamp.date() != stamp.date()
    if new_day or stamp - previous_stamp >= timedelta(minutes=5):
        label = stamp.strftime("%Y-%m-%d %H:%M" if new_day else "%H:%M")
        anchor = f' id="day-{stamp.date().isoformat()}"' if new_day else ""
        stream.write(f'<p class="time-marker"{anchor}><time datetime="{stamp.isoformat()}">{label}</time></p>\n')
    native = (row.get("type_code") or 0) & 0xFFFFFFFF
    notice = row.get("is_system_notice")
    if notice is None:
        notice = native in {10000, 10002} or (native != 47 and row.get("kind") != "emoji"
                                              and row.get("message_label") in {"系统消息", "拍一拍"})
    identifier = escape(row["messageId"], quote=True)
    if notice:
        text = row.get("text") or row.get("message_label") or "系统消息"
        stream.write(f'<article id="{identifier}" class="system" aria-label="系统消息" title="{stamp:%Y-%m-%d %H:%M:%S}">{escape(text)}</article>\n')
        return stamp

    sender = row.get("sender") or {}
    username = sender.get("username")
    direction = row.get("direction")
    outgoing = direction == "out" if direction in {"out", "in"} else bool(username and username == source.account)
    author = sender.get("display_name") or ("我" if outgoing else username or "未知发送者")
    username = username or (source.account if outgoing else None)
    avatar = _offline_avatar(source, username, folder, avatars)
    role = "outgoing" if outgoing else "incoming"
    stream.write(f'<article id="{identifier}" class="message {role}" aria-label="{escape(author)}" title="{stamp:%Y-%m-%d %H:%M:%S}">')
    if avatar:
        stream.write(f'<img class="avatar" src="{avatar}" alt="" loading="lazy">')
    else:
        tone = sum(map(ord, username or author)) % 4
        initial = escape((author.strip() or "微")[0])
        stream.write(f'<span class="avatar tone-{tone}" aria-hidden="true">{initial}</span>')
    stream.write('<div class="message-content">')
    if group and not outgoing:
        stream.write(f'<span class="sender-name">{escape(author)}</span>')
    _render_html_content(stream, row, relative, kind, native, text_emojis or {})
    stream.write("</div></article>\n")
    return stamp


def _render_html_content(stream, row, relative, kind, native, text_emojis):
    quotes = row.get("quotes") or []
    cover = relative if kind == "image" else None
    link = row.get("link")
    if filename := row.get("file_name"):
        stream.write(f'<p class="bubble" aria-label="文件附件">{escape(filename)}</p>')
    elif link and SqlCipherReader.is_web_url(link.get("url") or ""):
        _render_html_link(stream, link, cover)
    elif row.get("kind") == "text" or not (
        render_message_card(stream, row, cover, native) or render_activity_card(stream, row, cover)
    ):
        _render_html_bubble(stream, row, relative, kind, native, quotes, text_emojis)
    for quote_item in quotes[:3]:
        speaker = quote_item.get("sender")
        prefix = escape(speaker + "：") if speaker else ""
        quote_text = format_text_emoji_html(quote_item.get("text") or "", text_emojis)
        stream.write(f'<blockquote>{prefix}{quote_text}</blockquote>')


def _render_html_link(stream, link, cover):
    url = link["url"]
    title = (link.get("title") or "").strip()
    if SqlCipherReader.is_web_url(title.removeprefix("<").removesuffix(">")):
        title = ""
    description = "\n".join(
        line for line in (link.get("description") or "").splitlines()
        if not SqlCipherReader.is_web_url(line.strip().removeprefix("<").removesuffix(">"))
    ).strip()
    source = SqlCipherReader.web_share_source(url, link.get("source") or "")
    stream.write(f'<div class="bubble link-card"><div class="shared-link"><strong class="link-title">{escape(title or "网页链接")}</strong>')
    if description or cover:
        stream.write('<div class="link-summary">')
        if description:
            stream.write(f'<span class="link-description">{escape(description)}</span>')
        if cover:
            stream.write(f'<img src="{escape(cover)}" alt="" loading="lazy">')
        stream.write('</div>')
    stream.write('<div class="link-footer">')
    if source:
        source_text = escape(source)
        marker = '<span class="link-source-mark" aria-hidden="true">书</span>' if source == "小红书" else LINK_SOURCE_ICON
        stream.write(f'<small class="link-source">{marker}<span class="link-source-name" '
                     f'title="{source_text}">{source_text}</span></small>')
    address = escape(url)
    stream.write(f'<a class="link-visit" href="{address}" target="_blank" '
                 'rel="noopener noreferrer">点击访问</a></div></div></div>')


def _render_html_bubble(stream, row, relative, kind, native, quotes, text_emojis):
    forwarded = row.get("forwarded") or []
    if row.get("kind") == "quote":
        text = row.get("text") or ("" if quotes else "[引用内容不可用]")
    elif row.get("kind") == "text" and row.get("message_label") is None and not forwarded:
        text = row.get("text") or "（空白文本）"
    else:
        transcript_row = {**row, "quotes": [], "forwarded": []} if quotes or forwarded else row
        text = "\n".join(transcript_message_lines(transcript_row)[2:]).rstrip()
    bare_media = relative and (native in {3, 47} or row.get("kind") == "emoji")
    if (text or forwarded) and not bare_media:
        if forwarded:
            stream.write(f'<div class="bubble">{format_text_emoji_html(text, text_emojis)}')
            for entry in forwarded:
                depth = " depth-2" if entry.get("depth") == 2 else ""
                heading = " · ".join(filter(None, (entry.get("sender"), entry.get("time"))))
                stream.write(f'<div class="forwarded-item{depth}">')
                if heading:
                    stream.write(f'<small>{escape(heading)}</small>')
                stream.write(f'<p>{format_text_emoji_html(entry.get("text") or "", text_emojis)}</p>')
                for quote_item in entry.get("quotes") or []:
                    speaker = quote_item.get("sender")
                    prefix = escape(speaker + "：") if speaker else ""
                    value = format_text_emoji_html(quote_item.get("text") or "", text_emojis)
                    stream.write(f'<blockquote>{prefix}{value}</blockquote>')
                stream.write('</div>')
            stream.write('</div>')
        else:
            stream.write(f'<p class="bubble">{format_text_emoji_html(text, text_emojis)}</p>')
    if relative:
        emoji = native == 47 or row.get("kind") == "emoji"
        label = row.get("message_label") if emoji else "聊天图片"
        stream.write(f'<button type="button" class="media-preview{" emoji" if emoji else ""}" aria-haspopup="dialog">'
                     f'<img loading="lazy" src="{escape(relative)}" alt="{escape(label or "表情")}"></button>')
        if emoji and label and label not in {"自定义表情", "表情"}:
            stream.write(f'<span class="media-caption">[{escape(label)}]</span>')
    elif kind and not relative:
        stream.write(f'<small class="media-missing">{escape(kind)}</small>')


def _write_html_start(stream, title, styles, script_hash):
    stream.write('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">'
                 '<meta name="viewport" content="width=device-width,initial-scale=1">'
                 '<meta http-equiv="Content-Security-Policy" '
                 f'content="default-src \'none\'; img-src \'self\' file:; script-src \'sha256-{script_hash}\'; '
                 'style-src \'unsafe-inline\'; base-uri \'none\'">'
                 f'<title>{escape(title)}</title><style>{styles}</style></head><body>'
                 f'<header class="chat-title"><h1>{escape(title)}</h1>{render_date_navigation()}</header>')


def _write_archive_pager(stream, directory, previous, following):
    if directory:
        stream.write('<nav class="archive-pagination" aria-label="聊天导出分页">')
        for name, label in ((previous, "上一页"), (directory, "日期目录"), (following, "下一页")):
            if name:
                stream.write(f'<a href="{escape(name)}">{label}</a>')
        stream.write('</nav>')


def _write_virtual_page(stream, *, title, scope, page, rows, days, previous, following, directory):
    styles = HTML_MESSAGE_STYLES + ARCHIVE_NAVIGATION_STYLES + OFFLINE_VIRTUAL_STYLES
    _write_html_start(stream, title, styles, VIRTUAL_EXPORT_SCRIPT_HASH)
    _write_archive_pager(stream, directory, previous, following)
    stream.write('<main id="chat-virtual" aria-label="聊天记录">')
    if not page.count:
        stream.write('<p>本次导出没有消息。</p>')
    stream.write('</main><noscript><p>请启用 JavaScript 阅读此离线聊天记录。</p></noscript>')
    _write_archive_pager(stream, directory, previous, following)
    page_scope = f"北京时间 {page.first_day} 至 {page.last_day}" if directory else scope
    stream.write(f'<footer>{escape(page_scope)} · {page.count:,} 条</footer>{IMAGE_PREVIEW_HTML}')
    stream.write('<script id="chat-export-config" type="application/json">{"visibleMessages":500}</script>\n'
                 '<script id="chat-page-data" type="application/json">{"rows":[')
    stream.write(','.join(rows))
    stream.write('],"days":' + inert_json(days) + '}</script>\n')
    stream.write(f'<script>{VIRTUAL_EXPORT_SCRIPT}</script></body></html>\n')


def _write_archive_catalog(stream, *, title, scope, pages, days, count):
    _write_html_start(stream, title, EXPORT_STYLES + DATE_NAVIGATION_STYLES + ARCHIVE_NAVIGATION_STYLES,
                      ARCHIVE_NAVIGATION_SCRIPT_HASH)
    latest = escape(pages[-1].name)
    stream.write(f'<main class="archive-directory" aria-label="聊天日期目录">'
                 f'<p>{escape(scope)} · {count:,} 条 · {len(pages):,} 页</p>'
                 f'<p><a href="{latest}#latest">打开最新消息</a></p>')
    for month, month_pages in groupby(pages, key=lambda page: page.month):
        stream.write(f'<section><h2>{escape(month)}</h2><ul>')
        for page in month_pages:
            name = escape(page.name)
            period = page.first_day if page.first_day == page.last_day else f'{page.first_day} 至 {page.last_day}'
            stream.write(f'<li><a href="{name}">{escape(period)} · 第 {page.number} 页</a>'
                         f'<span>{page.count:,} 条</span></li>')
        stream.write('</ul></section>')
    stream.write('</main><script id="chat-archive-dates" type="application/json">' + inert_json(days) + '</script>')
    stream.write(f'<script>{ARCHIVE_NAVIGATION_SCRIPT}</script></body></html>\n')


def write_chat_export(source, request, bounds, folder, *, title, local_data, on_total, notify, check_account,
                      record=None, image_keys=None, cancellation=None):
    start, end, scope = bounds
    session = request.session_id
    is_html = request.format == "html"
    final_name = "chat.txt"
    count, missing = 0, 0
    last_notified = -1
    last_progress_at = monotonic()
    keys = {}
    avatars = {}
    text_emojis = {}
    pages = None
    group = session.endswith("@chatroom")
    if is_html:
        pages = OfflineHtmlPages(folder, title=title, scope=scope,
                                 write_page=_write_virtual_page, write_catalog=_write_archive_catalog)
        (folder / "resource" / "img").mkdir(parents=True, exist_ok=True)
        text_emojis = copy_text_emoji_assets(folder, local_data)
        try:
            keys = image_keys(source) if image_keys else load_image_keys(local_data, source.account, allow_shared=False)
        except SourceError:
            pass
    partial = folder / ".body"
    check_cancel = cancellation.check if cancellation else _continue_export
    media_context = export_media_source(source, check_cancel=check_cancel) if is_html else nullcontext(source)
    with media_context as media_source:
        if cancellation:
            open_options = {"open_database": lambda path: cancellation.open_database(media_source.open, path)}
        else:
            open_options = {"open_database": media_source.open} if is_html else {}
        rows = source.iter_messages_in_range(
            session, start_seconds=start, end_seconds=end, batch_size=SQLITE_EXPORT_BATCH_SIZE,
            on_total=on_total, **open_options,
        )
        with closing(rows), (nullcontext() if pages else partial.open("w", encoding="utf-8", newline="\n")) as body:
            class TextBuffer:
                # Bound rendered text independently of row count. A single long
                # message bypasses the buffer rather than duplicating it here.
                def __init__(self):
                    self.parts = []
                    self.characters = 0

                def write(self, text):
                    length = len(text)
                    if self.characters + length >= EXPORT_TEXT_BUFFER_CHAR_LIMIT:
                        self.flush()
                    if length >= EXPORT_TEXT_BUFFER_CHAR_LIMIT:
                        body.write(text)
                    else:
                        self.parts.append(text)
                        self.characters += length
                    return length

                def flush(self):
                    if self.parts:
                        body.write("".join(self.parts))
                        self.parts.clear()
                        self.characters = 0

            rendered = TextBuffer() if not pages else None
            reading_started = perf_counter()
            while batch := list(islice(rows, EXPORT_WRITE_BATCH_SIZE)):
                read_time = perf_counter() - reading_started
                check_cancel()
                check_account()
                metadata_started = perf_counter()
                if is_html:
                    media_source.prepare_batch(session, batch)
                log_started = perf_counter()
                metadata_time = log_started - metadata_started
                if record:
                    record("rows", batch)
                render_started = perf_counter()
                log_time = render_started - log_started
                media_time = 0.0
                media_records, missing_records = [], []
                try:
                    for row in batch:
                        check_cancel()
                        if pages:
                            media_started = perf_counter()
                            try:
                                media = export_local_media(media_source, session, row, folder, local_data=local_data, image_keys=keys)
                            except (SourceError, OSError):
                                media = (None, 0, "本机媒体读取失败")
                            media_time += perf_counter() - media_started
                            if record and media[0]:
                                media_records.append({"message_id": row["messageId"], "relative_path": media[0], "bytes": media[1]})
                            elif record and media[2]:
                                missing_records.append({"message_id": row["messageId"], "reason": media[2]})
                            missing += int(bool(media[2] and not media[0]))
                            stamp = datetime.fromtimestamp(row["timestampMs"] / 1000, BEIJING)

                            def render_fragment(previous_stamp):
                                fragment = io.StringIO()
                                _render_html_row(fragment, row, media, source=source, folder=folder, avatars=avatars,
                                                 group=group, previous_stamp=previous_stamp, text_emojis=text_emojis, stamp=stamp)
                                return fragment.getvalue()

                            pages.append(stamp, render_fragment)
                        else:
                            rendered.write("\n".join(transcript_message_lines(row)) + "\n")
                        count += 1
                        now = monotonic()
                        if last_notified < 0 or now - last_progress_at >= EXPORT_PROGRESS_INTERVAL_SECONDS:
                            if rendered:
                                rendered.flush()
                            notify(count, missing)
                            last_notified, last_progress_at = count, monotonic()
                finally:
                    media_log_started = perf_counter()
                    # Each record call is a persistent business-log transaction;
                    # retain every media result without one transaction per row.
                    if record and media_records:
                        record("media", media_records)
                    if record and missing_records:
                        record("media_missing", missing_records)
                    media_log_time = perf_counter() - media_log_started
                    log_time += media_log_time
                if rendered:
                    rendered.flush()
                if record:
                    render_time = perf_counter() - render_started - media_time - media_log_time
                    record("batch", {"rows": len(batch), "written": count,
                                     "read_and_decode_ms": round(read_time * 1000),
                                     "media_metadata_ms": round(metadata_time * 1000),
                                     "media_files_ms": round(media_time * 1000),
                                     "render_and_write_ms": round(max(0, render_time) * 1000),
                                     "data_log_ms": round(log_time * 1000)})
                reading_started = perf_counter()
            if count != last_notified:
                notify(count, missing)
    check_cancel()
    if pages:
        final_name = pages.finish()
    else:
        with (folder / final_name).open("w", encoding="utf-8", newline="\n") as stream, partial.open("r", encoding="utf-8") as body:
            stream.write(f"# {title}\n\n{scope} · {count} 条\n\n")
            _copy_export_contents(body, stream, check_cancel)
        partial.unlink()
    check_account()
    return final_name, count, missing


def _continue_export():
    pass


def _copy_export_contents(source, target, check_cancel):
    while chunk := source.read(EXPORT_COPY_CHUNK_SIZE):
        check_cancel()
        target.write(chunk)


@contextmanager
def _persist_image_progress(save, record=None):
    """Publish phase changes immediately and coalesce image completions into polling snapshots."""
    latest = saved = None
    saved_at = 0.0
    started = step_started = monotonic()
    previous_step = None

    def report(snapshot):
        nonlocal latest, saved, saved_at, previous_step, step_started
        now = monotonic()
        step = snapshot["phase"]
        if step == "scanning":
            step = "read_posts" if snapshot.get("checked") is None else "check_image_cache"
        step_changed = step != previous_step
        if step_changed:
            if previous_step is not None and record:
                record(previous_step, {
                    "step_during_ms": round((now - step_started) * 1000),
                    "total_during_ms": round((now - started) * 1000),
                    "posts": snapshot.get("scanned_posts"), "images": snapshot.get("total"),
                })
            previous_step, step_started = step, now
        latest = dict(snapshot)
        if latest != saved and (step_changed
                                or bool(latest.get("retrying")) != bool(saved.get("retrying"))
                                or now - saved_at >= EXPORT_PROGRESS_INTERVAL_SECONDS):
            save(latest)
            saved, saved_at = latest, now

    try:
        yield report
    finally:
        if latest is not None and latest != saved:
            save(latest)


def _write_html_zip(folder, target, *, check_cancel=None, moments=False):
    """Archive the entry page, any split reading pages, and shared media."""
    folder = folder.resolve()
    with ZipFile(target, "x", compression=ZIP_DEFLATED, compresslevel=1, strict_timestamps=False) as archive:
        def write(file, name):
            if check_cancel is None or file.is_dir():
                if check_cancel is not None:
                    check_cancel()
                archive.write(file, name)
                return
            check_cancel()
            with file.open("rb") as source, archive.open(name, "w", force_zip64=True) as destination:
                _copy_export_contents(source, destination, check_cancel)

        def write_page(page):
            if page.resolve() != page:
                raise OSError("HTML 页面已移走")
            if not page.is_file():
                raise FileNotFoundError("HTML 页面已移走")
            write(page, page.name)

        write_page(folder / "index.html")
        if moments:
            write_page(folder / "total.html")
            for page in sorted(folder.glob("moments-*.html")):
                if MOMENTS_PAGE_NAME_RE.fullmatch(page.name):
                    write_page(page)
            for asset in iter_moments_resources(folder):
                if asset.resolve() != asset or not asset.is_file():
                    raise OSError("朋友圈导出资源已移走")
                write(asset, asset.relative_to(folder).as_posix())
            return
        for page in sorted(folder.glob("chat-*.html")):
            if PAGE_NAME_RE.fullmatch(page.name):
                write_page(page)
        for part in ("img", "file", "avatar", "text-emoji"):
            directory = folder / "resource" / part
            if part != "img" and not directory.exists():
                continue
            if directory.resolve() != directory:
                raise OSError("导出资源目录已移走")
            write(directory, f"resource/{part}/")
            for asset in directory.iterdir():
                asset_notice = part == "text-emoji" and asset.name == "README.txt"
                if not asset_notice and not re.fullmatch(r"[0-9a-f]{64}\.[a-z0-9]+", asset.name):
                    continue
                if asset.resolve() != asset or not asset.is_file():
                    raise OSError("导出资源已移走")
                write(asset, asset.relative_to(folder).as_posix())


class WorkbenchExports:
    def __init__(self, history_source, local_account_id, members, output, local_data, image_keys,
                 moments_source=None, check_moments_account=None):
        self.history_source = history_source
        self.moments_source = moments_source
        self.check_moments_account = check_moments_account or self.account
        self.local_account_id = local_account_id
        self.members = members
        self.output = output
        self.local_data = local_data
        self.image_keys = image_keys
        self.running = ThreadPoolExecutor(max_workers=1, thread_name_prefix="workspace-export")
        self.jobs = ExportJobStore(
            output, Path(local_data) / "logs/business",
            lambda params, at: export_range(ChatExportRequest.model_validate(params), at)[2],
        )

    def account(self, expected, *, moments=False):
        try:
            source = self.moments_source(expected) if moments and self.moments_source else self.history_source()
        except SourceError as exc:
            raise HTTPException(502, str(exc)) from None
        if self.local_account_id(source) != expected:
            raise HTTPException(409, "读取账号已切换，请重新选择会话")
        return source

    def job(self, job_id, account_ref):
        self.account(account_ref)
        job = self.jobs.get(job_id, account_ref)
        if job is None:
            raise HTTPException(404, "未找到这次导出")
        return job

    def list_jobs(self, account_ref):
        self.account(account_ref)
        return self.jobs.for_account(account_ref)

    def cancel(self, job_id, account_ref):
        self.account(account_ref)
        job = self.jobs.request_cancel(job_id, account_ref)
        if job is None:
            raise HTTPException(404, "未找到这次导出")
        return job

    def update(self, job_id, **fields):
        self.jobs.update(job_id, **fields)

    def submit(self, request):
        now = datetime.now(BEIJING)
        bounds = export_range(request, now)
        moments = isinstance(request, MomentsExportRequest)
        source = self.account(request.account_ref, moments=moments)
        job_id = uuid4().hex
        queued = {
            "id": job_id, "account_ref": request.account_ref, "format": request.format,
            "kind": "moments" if moments else "chat",
            "session_id": "" if moments else request.session_id,
            "session_name": "我的朋友圈" if moments else request.session_id,
            "scope": bounds[2], "created_at": now.isoformat(),
            "status": "queued", "count": 0, "total_count": None, "missing_media": 0,
        }
        if moments and request.format == "html":
            queued["missing_media_unit"] = "image"
        if request_id := get_contextvars().get("http_request_id"):
            queued["request_id"] = request_id
        try:
            lease = self.jobs.create(queued)
        except ExportQueueFull:
            raise HTTPException(429, "已有多个导出任务，完成后请重试") from None
        try:
            future = self.running.submit(copy_context().run, self.run, job_id, source, request, bounds, now)
        except RuntimeError:
            self.jobs.release(job_id, lease)
            self.update(job_id, status="failed", error="服务正在停止，请重新导出。")
            raise HTTPException(503, "服务正在停止，请重新导出。") from None
        future.add_done_callback(lambda _: self.jobs.release(job_id, lease))
        return queued

    def run(self, job_id, source, request, bounds, now):
        try:
            operation = "moments.export" if isinstance(request, MomentsExportRequest) else "history.export"
            with business_operation(operation, {"job_id": job_id, **request.model_dump(mode="json")}) as op:
                if not self.jobs.start(job_id, run_id=op.run_id):
                    op.result({"job_id": job_id, "status": "cancelled"})
                    return
                try:
                    result = self.generate(job_id, source, request, bounds, now, op.record)
                except Exception:
                    if not self.jobs.finish_cancel(job_id):
                        raise
                    result = {"job_id": job_id, "status": "cancelled"}
                op.result(result)
        except Exception as exc:
            detail = exc.detail if isinstance(exc, HTTPException) else str(exc)
            self.update(job_id, status="failed", error=detail or "导出失败")

    def generate(self, job_id, source, request, bounds, now, record):
        cancellation = _ExportCancellation(self.jobs, job_id)
        cancellation.check(force=True)
        moments = isinstance(request, MomentsExportRequest)
        verify_account = self.check_moments_account if moments else self.account

        def check_account():
            verify_account(request.account_ref)

        check_account()
        if moments:
            owner = read_contact_profile(source, include_avatar=False).get("nickname") or source.account
            names = {"session_name": "我的朋友圈", "export_session_name": "朋友圈", "export_account_name": owner}
        else:
            names = _chat_names(source, request.session_id)
        self.update(job_id, **names)
        self.output.mkdir(parents=True, exist_ok=True)
        final = self.output.resolve() / f"{now:%Y%m%d}-{job_id}"
        with TemporaryDirectory(prefix=f".workspace-export-{job_id}-", dir=self.output) as temp:
            folder = Path(temp) / "export"
            folder.mkdir()
            progress = {
                "on_total": lambda total: self.update(job_id, total_count=total),
                "notify": lambda count, missing: self.update(job_id, count=count, missing_media=missing),
                "check_account": check_account, "cancellation": cancellation,
            }
            if moments:
                if request.range == "all":
                    progress["on_first_day"] = lambda day: self.update(job_id, first_post_day=(day or now.date()).isoformat())
                reports = (_persist_image_progress(lambda data: self.update(job_id, image_progress=data), record)
                           if request.format == "html" else nullcontext(None))
                with reports as report:
                    count, missing = write_moments_export(source, request, bounds, folder,
                                                          title=names["export_account_name"], local_data=self.local_data,
                                                          on_image_progress=report, **progress)
                name = "moments.md" if request.format == "markdown" else "index.html"
            else:
                name, count, missing = write_chat_export(
                    source, request, bounds, folder, title=names["session_name"],
                    local_data=self.local_data, record=record, image_keys=self.image_keys, **progress,
                )
            ready = folder
            if request.format == "html":
                ready = Path(temp) / "bundle"
                ready.mkdir()
                name = "wechat-moments.zip" if moments else "wechat-chat.zip"
                archive_started = perf_counter()
                _write_html_zip(folder, ready / name, check_cancel=cancellation.check, moments=moments)
                record("archive", {"duration_ms": round((perf_counter() - archive_started) * 1000)})
            check_account()
            size = (ready / name).stat().st_size
            path = str(final / name)
            result = {"count": count, "missing_media": missing, "path": path}
            if moments:
                result["total_count"] = count
            # Windows may deny renaming the whole staging directory even when
            # its completed artifact can be moved. Publish just the single file.
            final.mkdir()
            try:
                for attempt in range(4):
                    try:
                        if not self.jobs.publish(job_id, lambda: (ready / name).rename(path), **result):
                            raise _ExportCancelled()
                        break
                    except PermissionError as exc:
                        if getattr(exc, "winerror", None) not in {5, 32, 33} or attempt == 3:
                            raise
                        sleep(0.25 * (attempt + 1))
            finally:
                if not (final / name).exists():
                    final.rmdir()
        return {"job_id": job_id, "count": count, "missing_media": missing, "path": path, "bytes": size}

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
        return Response(result, media_type="text/csv; charset=utf-8",
                        headers=_download_headers(filename, fallback))


def mount_workspace_exports(router, *, history_source, local_account_id, list_group_members, export_root, local_data,
                            image_keys=None, moments_source=None, check_moments_account=None):
    service = WorkbenchExports(history_source, local_account_id, list_group_members, export_root, local_data,
                               image_keys, moments_source, check_moments_account)

    def job_response(job):
        return {**job, "trace_id": job.get("request_id"),
                "can_cancel": job["status"] in {"queued", "running"}}

    @router.post("/exports/chat", status_code=202)
    def submit_export(request: ChatExportRequest, response: Response):
        response.headers["Cache-Control"] = "no-store"
        return job_response(service.submit(request))

    @router.post("/exports/moments", status_code=202)
    def submit_moments_export(request: MomentsExportRequest, response: Response):
        response.headers["Cache-Control"] = "no-store"
        return job_response(service.submit(request))

    @router.get("/exports/chat")
    def list_exports(response: Response, account_ref: str = Query(pattern=r"^[0-9a-f]{24}$")):
        response.headers["Cache-Control"] = "no-store"
        return [job_response(job) for job in service.list_jobs(account_ref)]

    @router.get("/exports/chat/{job_id}")
    def export_status(job_id: str, response: Response, account_ref: str = Query(pattern=r"^[0-9a-f]{24}$")):
        response.headers["Cache-Control"] = "no-store"
        return job_response(service.job(job_id, account_ref))

    @router.post("/exports/chat/{job_id}/cancel")
    def cancel_export(job_id: str, response: Response, account_ref: str = Query(pattern=r"^[0-9a-f]{24}$")):
        response.headers["Cache-Control"] = "no-store"
        return job_response(service.cancel(job_id, account_ref))

    def completed_file(job_id, account_ref, format):
        job = service.job(job_id, account_ref)
        label = {"txt": "TXT", "markdown": "Markdown", "html": "HTML"}[format]
        if job["status"] != "completed" or job["format"] != format:
            raise HTTPException(409, f"{label} 尚未生成")
        path = Path(job["path"])
        if not path.is_file() or not path.is_relative_to(service.output.resolve()) or path.resolve() != path:
            raise HTTPException(404, f"导出的 {label} 已移走")
        extension = {"txt": "txt", "markdown": "md", "html": "zip"}[format]
        moments = job.get("kind") == "moments"
        if moments and not _SCOPE_DATES.fullmatch(job.get("scope") or "") and not job.get("first_post_day"):
            day = datetime.fromisoformat(job["created_at"]).astimezone(BEIJING).date().isoformat()
            job["first_post_day"] = _legacy_moments_start(path, day)
            service.update(job_id, first_post_day=job["first_post_day"])
        if moments and ("export_account_name" not in job or "export_session_name" not in job):
            source = service.account(account_ref, moments=True)
            owner = job.get("export_account_name") or read_contact_profile(source, include_avatar=False).get("nickname") or source.account
            names = {"export_account_name": owner, "export_session_name": "朋友圈"}
            service.update(job_id, **names)
            job.update(names)
        elif "export_account_name" not in job and job.get("session_id"):
            # Historical jobs have no name snapshot. Resolve it on the first
            # download, after account verification, and reuse it for re-downloads.
            source = service.account(account_ref)
            try:
                names = _chat_names(source, job["session_id"], job.get("session_name", ""))
            except SourceError:
                names = {"export_account_name": source.account,
                         "export_session_name": job.get("session_name") or job["session_id"]}
            service.update(job_id, **names)
            job = {**job, **names}
        fallback = f"wechat-moments-{_moments_filename_period(job)}.{extension}" if moments else f"wechat-chat.{extension}"
        filename = _chat_filename(job) if "export_account_name" in job else fallback
        return path, _download_headers(filename, fallback)

    @router.get("/exports/chat/{job_id}/txt")
    def download_export(job_id: str, account_ref: str = Query(pattern=r"^[0-9a-f]{24}$")):
        path, headers = completed_file(job_id, account_ref, "txt")
        return FileResponse(path, media_type="text/plain; charset=utf-8", headers=headers)

    @router.get("/exports/chat/{job_id}/md")
    def download_moments_markdown(job_id: str, account_ref: str = Query(pattern=r"^[0-9a-f]{24}$")):
        path, headers = completed_file(job_id, account_ref, "markdown")
        return FileResponse(path, media_type="text/markdown; charset=utf-8", headers=headers)

    @router.get("/exports/chat/{job_id}/zip")
    def download_html_zip(job_id: str, account_ref: str = Query(pattern=r"^[0-9a-f]{24}$")):
        path, headers = completed_file(job_id, account_ref, "html")
        if path.name == "index.html" and path.parent.parent == service.output.resolve():
            # Old jobs published a directory. Keep the original and cache its ZIP only after it closes.
            cached = path.with_name("wechat-chat.zip")
            if not cached.exists():
                with TemporaryDirectory(prefix=".workspace-export-", dir=service.output) as temp:
                    archive = Path(temp) / cached.name
                    try:
                        _write_html_zip(path.parent, archive)
                    except FileNotFoundError:
                        raise HTTPException(404, "旧导出的页面或资源目录已移走") from None
                    service.account(account_ref)
                    try:
                        archive.replace(cached)
                    except PermissionError:
                        # Another worker may already be serving the completed archive on Windows.
                        if not cached.is_file():
                            raise
            path = cached
        if path.suffix != ".zip" or not path.is_file() or path.resolve() != path:
            raise HTTPException(404, "导出的 ZIP 已移走")
        return FileResponse(path, media_type="application/zip", headers=headers)

    @router.get("/exports/contacts")
    def export_contacts(account_ref: str = Query(pattern=r"^[0-9a-f]{24}$")):
        return service.roster(account_ref)

    @router.get("/exports/group-members")
    def export_members(group_id: str = Query(min_length=1, max_length=256, pattern=r"^.+@chatroom$"),
                       account_ref: str = Query(pattern=r"^[0-9a-f]{24}$")):
        return service.roster(account_ref, group_id)
