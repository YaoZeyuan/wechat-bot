"""Read WeChat 4 Windows databases directly using SQLCipher."""

import base64
import binascii
import hashlib
import heapq
import os
import re
import xml.etree.ElementTree as ET
from contextlib import ExitStack, closing, contextmanager, nullcontext
from contextvars import ContextVar
from datetime import datetime
from functools import cached_property, lru_cache
from itertools import islice
from pathlib import Path
from urllib.parse import urlsplit

from .business_logs import BEIJING, DEFAULT_SQL_LOG_BATCH_SIZE, execute_business_sql, iter_sql_rows
from .ciphertalk import SourceError
from .database_keys import DatabaseKeys
from .message_connection_pool import MessageConnectionPool
from .wechat_media_urls import COVER_HOSTS, wechat_avatar_url, wechat_cover_url, wechat_image_url, wechat_music_cover_url


MAX_XML_SIZE = 1024 * 1024
EXPORT_SQL_LOG_BATCH_SIZE = 2000
EXPORT_MESSAGE_BATCH_SIZE = 10_000
_message_connections = MessageConnectionPool()
history_step_timer = ContextVar("history_step_timer", default=nullcontext)


def start_message_connection_pool():
    _message_connections.start()


def close_message_connection_pool():
    _message_connections.close()


CONTACT_SERVICE_IDS = (
    "brandsessionholder", "filehelper", "floatbottle", "fmessage", "helper_entry", "medianote",
    "newsapp", "notification_messages", "qmessage", "qqmail", "weixin", "weixinreminder",
)
STARRED_CONTACT_FLAG = 0x40
CONTACT_GENDERS = {1: "男", 2: "女"}
EARLIEST_CONTACT_TIMESTAMP = datetime(2011, 1, 1, tzinfo=BEIJING).timestamp()
LOCATION_SHARE_TYPE = (-1879048186) & 0xFFFFFFFF
LEGACY_GROUP_NOTICE_TYPE = 570425393
STRUCTURED_MESSAGE_FIELDS = (
    "mini_program", "channel_post", "profile_card", "video_card",
    "location_card", "transfer_card", "gift_card", "music_card",
)
NATIVE_MESSAGE_SUMMARIES = {
    34: ("voice", "语音消息"),
    42: ("contact_card", "服务号名片"),
    43: ("video", "视频"),
    48: ("location", "位置"),
    50: ("call", "通话"),
    66: ("contact_card", "个人名片"),
    LOCATION_SHARE_TYPE: ("location_share", "位置共享"),
}
APP_MESSAGE_LABELS = {
    "1": "文本", "3": "音乐", "4": "网页链接", "5": "网页链接", "6": "文件",
    "8": "自定义表情", "19": "合并转发的聊天记录", "33": "小程序", "36": "小程序",
    "50": "视频号名片", "51": "视频号卡片", "53": "视频", "57": "引用消息", "62": "拍一拍",
    "87": "群公告", "115": "微信礼物", "2000": "转账", "2001": "微信红包",
}
NATIVE_FALLBACK_LABELS = {
    **{code: label for code, (_, label) in NATIVE_MESSAGE_SUMMARIES.items()},
    3: "图片", 42: "名片", 47: "表情", 10000: "系统消息", 10002: "系统消息",
}


def unknown_message_label(type_id=None):
    return "其他消息" if type_id is None else f"其他消息 · 类型 ID {type_id}"


def fallback_message_label(type_code):
    if not isinstance(type_code, int):
        return unknown_message_label()
    primary_type, subtype = type_code & 0xFFFFFFFF, (type_code >> 32) & 0xFFFFFFFF
    if primary_type == 49 and subtype:
        return APP_MESSAGE_LABELS.get(str(subtype)) or unknown_message_label(f"49 / {subtype}")
    return NATIVE_FALLBACK_LABELS.get(primary_type) or unknown_message_label(type_code)


def message_xml(content):
    """Read bounded XML carrying message fields."""
    if not isinstance(content, str) or len(content) > MAX_XML_SIZE:
        return None
    content = content.strip().lstrip("\ufeff").lstrip()
    if not content.startswith("<") or re.search(r"<!\s*(?:DOCTYPE|ENTITY)\b", content, re.I):
        return None
    content = re.sub(r"^(<msg>\s*)<\?xml\s+[^?]*\?>", r"\1", content, count=1)
    try:
        return ET.fromstring(content)
    except (ET.ParseError, ValueError):
        return None


def system_template_text(template):
    plain = (template.findtext("plain") or "").strip()
    pattern = (template.findtext("template") or "").strip()
    # A short notification preview can omit the participants listed in the full join notice.
    lists_participants = bool(re.search(r"群聊(?:参与人|成员)|群成员", pattern))
    if plain and not lists_participants:
        return plain
    values = {}
    omitted_names = False
    for link in template.findall("link_list/link"):
        key = link.get("name")
        if not key or f"${key}$" not in pattern:
            continue
        names = [node.text.strip() for node in link.findall(".//nickname") if node.text and node.text.strip()]
        omitted_names = omitted_names or any(name not in plain for name in names)
        values[key] = "、".join(names) or (link.findtext("plain") or link.findtext("title") or "").strip()
    if plain and (not omitted_names or any(not values.get(key) for key in re.findall(r"\$([\w-]+)\$", pattern))):
        return plain
    return re.sub(r"\$([\w-]+)\$", lambda match: values.get(match[1]) or "…", pattern)


def group_template_notice(content, *, require_members):
    if not isinstance(content, str) or "<sysmsg" not in content:
        return None
    root = message_xml(re.sub(r"^[^\s:]+@chatroom:\r?\n", "", content))
    if root is not None and root.tag == "msg" and root.find("appmsg") is None:
        root = root.find("sysmsg")
    if root is None or root.tag != "sysmsg" or root.get("type") != "sysmsgtemplate":
        return None
    template = root.find("sysmsgtemplate/content_template")
    if template is None or (require_members and template.find("link_list/link/memberlist") is None):
        return None
    text = system_template_text(template)
    if not text.replace("…", "").strip():
        return None
    return {"label": "系统消息", "title": text, "is_system_notice": True}


def summary_fields(*values):
    """Keep readable fields only, preserving their display order."""
    parts = ((value or "").strip()[:300] for value in values)
    return "\n".join(dict.fromkeys(part for part in parts if part))


def video_duration(root):
    if root is None:
        return ""
    video = root if root.tag == "videomsg" else root.find(".//videomsg")
    playlength = video.get("playlength", "").strip() if video is not None else ""
    if not re.fullmatch(r"[0-9]{1,10}", playlength) or not (seconds := int(playlength)):
        return ""
    minutes, seconds = divmod(seconds, 60)
    return f"{minutes:02d}:{seconds:02d}"


def location_share_ended(text):
    return bool(re.fullmatch(r"位置共享(?:已经|已)结束[。！!]?", text))


def profile_card_fields(name, subtitle="", avatar_url=""):
    card = {"name": name}
    if subtitle and subtitle != name:
        card["subtitle"] = subtitle
    if avatar_url:
        card["avatar_url"] = avatar_url
    return card


def protobuf_values(data: bytes):
    """Read varint and length-delimited fields from local WeChat records."""
    index = 0

    def varint():
        nonlocal index
        result = 0
        for shift in range(0, 70, 7):
            if index == len(data):
                break
            byte = data[index]
            index += 1
            result |= (byte & 127) << shift
            if byte < 128:
                return result
        raise ValueError("invalid varint")

    while index < len(data):
        tag = varint()
        wire = tag & 7
        if wire == 0:
            yield tag >> 3, varint()
            continue
        if wire == 2:
            size = varint()
        elif wire in (1, 5):
            size = 8 if wire == 1 else 4
        else:
            raise ValueError("unsupported protobuf wire type")
        end = index + size
        if end > len(data):
            raise ValueError("truncated protobuf field")
        if wire == 2:
            yield tag >> 3, data[index:end]
        index = end


def protobuf_strings(data: bytes):
    for field, value in protobuf_values(data):
        if isinstance(value, bytes):
            yield field, value


def contact_profile(username, row, group_nickname=""):
    row = dict(row) if row is not None else {}
    remark = (row.get("remark") or "").strip()
    group_nickname = group_nickname.strip()
    nickname = (row.get("nick_name") or "").strip()
    return {
        "id": username, "name": remark or group_nickname or nickname or username,
        "remark": remark, "group_nickname": group_nickname, "original_name": nickname,
        "wechat_id": (row.get("alias") or "").strip(),
        "avatar_url": wechat_avatar_url(row.get("small_head_url")) or wechat_avatar_url(row.get("big_head_url")),
    }


def contact_phones(entries):
    phones = []
    try:
        for field, entry in protobuf_strings(entries):
            if field == 2:
                for key, value in protobuf_strings(entry):
                    if key == 1 and re.fullmatch(rb"\+?(?:[(). -]*[0-9]){3,20}[(). -]*", value.strip()):
                        phones.append(value.decode("ascii").strip())
    except ValueError:
        pass
    return "、".join(dict.fromkeys(phones))


def contact_added_date(value):
    if not isinstance(value, int):
        return ""
    seconds = value / 1000 if value >= 10**12 else value
    if not EARLIEST_CONTACT_TIMESTAMP <= seconds <= datetime.now(BEIJING).timestamp():
        return ""
    return datetime.fromtimestamp(seconds, BEIJING).date().isoformat()


def contact_export_details(row, names):
    extra = {}
    try:
        if isinstance(row["extra_buffer"], bytes):
            extra.update(protobuf_values(row["extra_buffer"]))
    except ValueError:
        pass

    def text(field):
        value = extra.get(field, b"")
        if isinstance(value, bytes):
            try:
                return value.decode("utf-8").strip()
            except UnicodeError:
                pass
        return ""

    # Windows extra_buffer stores signature and region in fields 4–7, phone records in 14,
    # comma-separated contact label IDs in 30, and an addition timestamp in 41.
    label_ids = text(30).rstrip(",")
    labels = []
    if re.fullmatch(r"[0-9]+(?:,[0-9]+)*", label_ids):
        labels = list(dict.fromkeys(names[label_id] for label_id in label_ids.split(",") if label_id in names))
    phone_entries = extra.get(14)
    phone = str(row["phone"] or "").strip()
    if not phone and isinstance(phone_entries, bytes):
        phone = contact_phones(phone_entries)
    return {
        "labels": labels,
        "gender": CONTACT_GENDERS.get(extra.get(2), ""),
        "region": " ".join(dict.fromkeys(value for key in (5, 6, 7) if (value := text(key)))),
        "phone": phone,
        "description": str(row["description"] or "").strip(),
        "signature": text(4),
        "source": str(row["source"] or "").strip(),
        "added_at": row["added_at"] or contact_added_date(extra.get(41)),
        "favorite": bool(row["flag"] & STARRED_CONTACT_FLAG) if isinstance(row["flag"], int) else None,
    }


def emoji_caption(value: str) -> tuple[str, str]:
    """Return the zh_cn caption and a fallback (plain text or the default locale)."""
    value = value.strip()
    plain = ("", value[:300])
    if not value.startswith("C") or not value.isascii():
        return plain
    # A locale table starts with an embedded message containing a string field.
    # Check its header so short, ordinary labels that also look like Base64 survive.
    encoded = "".join(value.split())
    head = encoded[:16]
    try:
        prefix = base64.b64decode(head + "=" * (-len(head) % 4), validate=True)
    except binascii.Error:
        return plain
    if not re.match(rb"\x0a[\x80-\xff]*[\x00-\x7f][\x0a\x12]", prefix):
        return plain

    captions = {}
    try:
        data = base64.b64decode(encoded + "=" * (-len(encoded) % 4), validate=True)
        for field, entry in protobuf_strings(data):
            if field == 1:
                parts = dict(protobuf_strings(entry))
                locale = parts.get(1, b"").lower().replace(b"-", b"_")
                if locale in (b"zh_cn", b"default"):
                    caption = parts.get(2, b"").decode("utf-8").strip()
                    if caption:
                        captions.setdefault(locale, caption[:300])
    except ValueError:
        return "", ""
    return captions.get(b"zh_cn", ""), captions.get(b"default", "")


class SqlCipherReader:
    @classmethod
    def from_key_manifest(cls, path: Path, account: str, manifest: Path):
        return cls(path, None, account, database_keys=DatabaseKeys.load(manifest))

    def __init__(self, path: Path, key_hex: str | None, account: str, *, database_keys: DatabaseKeys | None = None):
        if database_keys is None and not re.fullmatch("[0-9a-fA-F]{64}", key_hex or ""):
            raise SourceError("需要 64 位十六进制微信数据库密钥")
        path = path.resolve()
        self.root = path / "db_storage" if (path / "db_storage").is_dir() else path
        self.key = bytes.fromhex(key_hex) if key_hex is not None else None
        self.database_keys = database_keys
        self.account = account

    @cached_property
    def owner_username(self):
        # A Windows account folder can use the public WeChat ID plus a suffix.
        # Name2Id stores the contact username, which may differ from both.
        from .account_profile import custom_folder_alias, _owner_contact

        if custom_folder_alias(self.account) is None:
            return self.account
        return _owner_contact(self).get("username") or self.account

    @lru_cache(maxsize=64)
    def derive_key(self, salt: bytes) -> str:
        return hashlib.pbkdf2_hmac("sha512", self.key, salt, 256000, 32).hex()

    @contextmanager
    def open(self, path: Path):
        try:
            from sqlcipher3 import dbapi2
        except ImportError:
            raise SourceError("请安装 SQLCipher Python 依赖") from None
        try:
            path = path.resolve()
            if not path.is_relative_to(self.root):
                raise SourceError("数据库文件不属于当前账号目录")
            shard = path.parent == self.root / "message" and re.fullmatch(r"message_[0-9]+\.db", path.name)
            with path.open("rb") as stream:
                salt = stream.read(16)
                identity = os.fstat(stream.fileno()) if shard else None
            stored_key = self.database_keys.key_for(path.relative_to(self.root), salt) if self.database_keys is not None else None

            def connect(pooled):
                key = stored_key if stored_key is not None else self.derive_key(salt)
                db = dbapi2.connect(path.as_uri() + "?mode=ro", uri=True, check_same_thread=not pooled)
                try:
                    db.row_factory = dbapi2.Row
                    db.execute("PRAGMA cipher_log_level=NONE")
                    db.execute(f"""PRAGMA key = "x'{key}'" """)
                    db.execute("PRAGMA cipher_compatibility=4")
                    db.execute("PRAGMA query_only=ON")
                except BaseException:
                    db.close()
                    raise
                return db

            if identity is not None and identity.st_ino:
                credential = stored_key.encode("ascii") if stored_key is not None else self.key
                version = (self.account, identity.st_dev, identity.st_ino, salt, hashlib.sha256(credential).digest())
                manager = _message_connections.open(path, version, connect)
            else:
                manager = closing(connect(False))
            with manager as db:
                if identity is not None and identity.st_ino and not os.path.samestat(identity, path.stat()):
                    raise SourceError("数据库文件在打开时已替换，请重新读取")
                yield db
        except (OSError, dbapi2.Error):
            raise SourceError(f"无法只读查询 {path.name}，请检查路径、密钥和数据库版本") from None

    def sessions(self, *, q="", limit=50):
        with self.open(self.root / "contact" / "contact.db") as db:
            rows = execute_business_sql(db, """
                SELECT username, remark, nick_name,
                       COALESCE(NULLIF(remark,''), NULLIF(nick_name,''), username) AS title
                FROM contact WHERE username LIKE '%@chatroom'
            """).fetchall()
        matches = [row for row in rows if any(q.casefold() in (row[field] or "").casefold()
                                             for field in ("remark", "nick_name", "username"))]
        matches.sort(key=lambda row: (row["title"], row["nick_name"] or "", row["username"]))
        return {
            "items": [
                {"sessionId": row["username"], "displayName": row["title"], "kind": "group",
                 "original_name": row["nick_name"] or "", "remark": row["remark"] or ""}
                for row in matches[:limit]
            ],
            "hasMore": len(matches) > limit,
        }

    def conversation_details(self, session_ids: list[str]) -> dict:
        if not session_ids:
            return {}
        placeholders = ",".join("?" for _ in session_ids)
        with self.open(self.root / "contact" / "contact.db") as db:
            rows = execute_business_sql(db,
                f"SELECT username, remark, nick_name FROM contact WHERE username IN ({placeholders})",
                session_ids,
            ).fetchall()
        return {row["username"]: {
            "original_name": row["nick_name"] or "", "remark": row["remark"] or "",
        } for row in rows}

    def group_members(self, group_id: str) -> set[str]:
        with self.open(self.root / "contact" / "contact.db") as db:
            if not db.execute("SELECT 1 FROM chat_room WHERE username=?", (group_id,)).fetchone():
                raise SourceError("本地数据库中没有该群的当前成员名单")
            rows = execute_business_sql(db, """
                SELECT c.username
                FROM chat_room r JOIN chatroom_member m ON m.room_id = r.id
                LEFT JOIN contact c ON c.id = m.member_id
                WHERE r.username = ?
            """, (group_id,)).fetchall()
        if not rows or any(not row["username"] for row in rows):
            raise SourceError("本地数据库中的当前群成员名单不完整")
        return {row["username"] for row in rows}

    def group_nicknames(self, group_id: str) -> dict[str, str]:
        with self.open(self.root / "contact" / "contact.db") as db:
            if not db.execute("SELECT 1 FROM sqlite_master WHERE name='chat_room'").fetchone():
                return {}
            columns = {row[1] for row in db.execute("PRAGMA table_info(chat_room)")}
            if not {"username", "ext_buffer"} <= columns:
                return {}
            row = execute_business_sql(db, "SELECT ext_buffer FROM chat_room WHERE username=?", (group_id,)).fetchone()
        if not row or not isinstance(row[0], bytes):
            return {}

        names = {}
        try:
            for field, member in protobuf_strings(row[0]):
                if field != 1:
                    continue
                values = dict(protobuf_strings(member))
                username = values.get(1, b"").decode("utf-8")
                nickname = values.get(2, b"").decode("utf-8")
                if username and nickname:
                    names[username] = nickname
        except (ValueError, UnicodeError):
            return {}
        return names

    def contact_profiles(self, ids=None, *, group_id=None, group_names=None):
        """Return known contact fields and preserve an explicit list of historical sender IDs."""
        ids = sorted(set(ids)) if ids is not None else None
        if ids == []:
            return
        if group_names is None:
            group_names = self.group_nicknames(group_id) if group_id else {}
        with self.open(self.root / "contact" / "contact.db") as db:
            columns = {row[1] for row in db.execute("PRAGMA table_info(contact)")}
            fields = [name if name in columns else f"NULL AS {name}" for name in (
                "remark", "nick_name", "alias", "small_head_url", "big_head_url",
            )]
            query = f"SELECT username, {', '.join(fields)} FROM contact"

            if ids is None:
                where = " WHERE username <> '' AND username NOT LIKE '%@chatroom'"
                if "local_type" in columns:
                    where += " AND local_type = 1"
                for row in execute_business_sql(db, query + where + " ORDER BY username"):
                    yield contact_profile(row["username"], row, group_names.get(row["username"], ""))
                return
            for offset in range(0, len(ids), 500):
                batch = ids[offset:offset + 500]
                placeholders = ", ".join("?" for _ in batch)
                by_id = {row["username"]: row for row in execute_business_sql(
                    db, query + f" WHERE username COLLATE BINARY IN ({placeholders})", batch,
                )}
                for username in batch:
                    yield contact_profile(username, by_id.get(username), group_names.get(username, ""))

    def export_contact_profiles(self):
        """Export details from the local address book for saved personal contacts."""
        from .account_profile import _owner_contact

        with self.open(self.root / "contact" / "contact.db") as db:
            columns = {row[1] for row in db.execute("PRAGMA table_info(contact)")}
            fields = [name if name in columns else f"NULL AS {name}" for name in (
                "id", "remark", "nick_name", "alias", "small_head_url", "big_head_url", "extra_buffer",
                "description", "flag",
            )]
            for alias, candidates in (
                ("phone", ("phone", "phone_number", "mobile")),
                ("source", ("friend_source", "add_source", "source")),
                ("added_at", ("friend_added_at", "added_at", "add_time")),
            ):
                name = next((name for name in candidates if name in columns), "NULL")
                fields.append(f"{name} AS {alias}")
            if "local_type" in columns:
                is_friend = "c.local_type = 1"
            elif "flag" in columns:
                is_friend = "(c.flag & 1) = 1"
            else:
                raise SourceError("联系人库缺少个人联系人类型标志，无法筛选通讯录")
            owner = _owner_contact(self).get("username")
            excluded = (*CONTACT_SERVICE_IDS, self.account.casefold(), (owner or "").casefold())
            placeholders = ", ".join("?" for _ in excluded)
            filters = [is_friend, "trim(c.username) <> ''", "instr(c.username, '@') = 0",
                       "lower(substr(c.username, 1, 3)) <> 'gh_'", "lower(substr(c.username, 1, 5)) <> 'fake_'",
                       f"lower(c.username) NOT IN ({placeholders})"]
            for field in ("delete_flag", "verify_flag"):
                if field in columns:
                    filters.append(f"COALESCE(c.{field}, 0) = 0")
            if "username" in {row[1] for row in db.execute("PRAGMA table_info(biz_info)")}:
                filters.append("NOT EXISTS (SELECT 1 FROM biz_info AS b WHERE b.username = c.username)")
            names = {}
            if {"label_id_", "label_name_"} <= {row[1] for row in db.execute("PRAGMA table_info(contact_label)")}:
                names = {str(label_id): name for label_id, name in execute_business_sql(
                    db, "SELECT label_id_, label_name_ FROM contact_label WHERE trim(label_name_) <> ''",
                )}
            common_groups = self.contact_common_groups(db, owner) if owner and "id" in columns else {}
            query = f"SELECT c.username, {', '.join(fields)} FROM contact AS c WHERE " + " AND ".join(filters)
            for row in execute_business_sql(db, query + " ORDER BY c.username", excluded, record_columns=(
                "username", "remark", "nick_name", "alias",
            )):
                result = contact_profile(row["username"], row)
                result.update(contact_export_details(row, names))
                result["common_group_count"] = common_groups.get(row["id"], 0) if common_groups else None
                yield result

    @staticmethod
    def contact_common_groups(db, owner):
        if not {"room_id", "member_id"} <= {row[1] for row in db.execute("PRAGMA table_info(chatroom_member)")}:
            return {}
        if "id" not in {row[1] for row in db.execute("PRAGMA table_info(chat_room)")}:
            return {}
        return dict(db.execute("""
            WITH own_rooms AS (
                SELECT DISTINCT room.id
                FROM chat_room AS room
                JOIN chatroom_member AS own ON own.room_id = room.id
                JOIN contact AS c ON c.id = own.member_id
                WHERE c.username COLLATE BINARY = ?
            )
            SELECT member.member_id, COUNT(DISTINCT member.room_id)
            FROM own_rooms JOIN chatroom_member AS member ON member.room_id = own_rooms.id
            GROUP BY member.member_id
        """, (owner,)))

    def group_member_profiles(self, group_id: str):
        profiles = self.contact_profiles(self.group_members(group_id), group_id=group_id)
        return sorted(profiles, key=lambda member: (member["name"].casefold(), member["id"]))

    def contact_avatar(self, username):
        from .account_profile import MAX_AVATAR_BYTES
        from .history_images import _image_format

        path = self.root / "head_image" / "head_image.db"
        if not path.is_file():
            return None
        try:
            with self.open(path) as db:
                row = db.execute(
                    "SELECT image_buffer FROM head_image WHERE username COLLATE BINARY = ? "
                    "AND typeof(image_buffer) = 'blob' AND length(image_buffer) BETWEEN 1 AND ? LIMIT 1",
                    (username, MAX_AVATAR_BYTES),
                ).fetchone()
        except SourceError:
            return None
        media_type = _image_format(row["image_buffer"]) if row is not None else None
        return (row["image_buffer"], media_type) if media_type else None

    def conversations(self, *, q: str, kind: str, offset: int, limit: int):
        matches = []
        skipped = 0
        search = q.casefold()
        with self.open(self.root / "session" / "session.db") as db:
            sessions = execute_business_sql(db, """
                SELECT username, last_timestamp FROM SessionTable
                WHERE username <> '' AND substr(username, 1, 3) <> 'gh_'
                  AND username <> 'brandsessionholder'
                  AND (? = 'all' OR (username LIKE '%@chatroom') = (? = 'group'))
                ORDER BY sort_timestamp DESC, username
            """, (kind, kind))
            while rows := sessions.fetchmany(100):
                contacts = {profile["id"]: profile for profile in self.contact_profiles([row["username"] for row in rows])}
                for row in rows:
                    username = row["username"]
                    details = contacts.get(username, {})
                    original = details.get("original_name", "")
                    remark = details.get("remark", "")
                    if not any(search in value.casefold() for value in (username, original, remark)):
                        continue
                    if skipped < offset:
                        skipped += 1
                        continue
                    if len(matches) == limit:
                        return {"items": matches, "has_more": True}
                    matches.append({
                        "id": username, "name": remark or original or username,
                        "kind": "group" if username.endswith("@chatroom") else "private",
                        "timestamp_ms": (row["last_timestamp"] or 0) * 1000,
                        "avatar_url": details.get("avatar_url", ""),
                    })
        return {"items": matches, "has_more": False}

    def history(self, session_id: str, *, offset: int = 0, limit: int = 50,
                time_range=None, member_id=None, before=None, include_position=False):
        measure = history_step_timer.get()
        with measure("shard_query_decode"), closing(self.iter_messages(
            session_id, limit=offset + limit + 1, time_range=time_range,
            member_id=member_id, before=before, include_position=include_position,
        )) as rows:
            items = list(islice(rows, offset, offset + limit + 1))
        has_more = len(items) > limit
        items = items[:limit]
        with measure("sender_profiles"):
            self.populate_sender_names(items, group_id=session_id if session_id.endswith("@chatroom") else None)
        return {"items": items, "has_more": has_more}

    def populate_sender_names(self, items, *, include_remarks=True, group_id=None):
        ids = sorted({item["sender"]["username"] for item in items if item["sender"]["username"]})
        try:
            profiles = {profile["id"]: profile for profile in self.contact_profiles(ids, group_id=group_id)}
        except SourceError:
            profiles = {}
        self._apply_sender_names(items, profiles, include_remarks=include_remarks)

    @staticmethod
    def _apply_sender_names(items, profiles, *, include_remarks):
        for item in items:
            sender = item["sender"]
            profile = profiles.get(sender["username"], {})
            sender["display_name"] = (
                profile.get("name", sender["username"]) if include_remarks
                else profile.get("group_nickname") or profile.get("original_name") or None
            )
            if profile and include_remarks:
                sender.update({key: value for key, value in profile.items() if key not in ("id", "name")})

    def messages_in_range(self, session_id: str, *, start_seconds: int, end_seconds: int):
        """Read every stored row in the half-open time range, oldest first."""
        items = list(self.iter_messages(session_id, time_range=(start_seconds, end_seconds)))
        items.reverse()
        items.sort(key=lambda item: item["timestampMs"])
        self.populate_sender_names(items, include_remarks=False,
                                   group_id=session_id if session_id.endswith("@chatroom") else None)
        return items

    def iter_messages_in_range(self, session_id: str, *, start_seconds=None, end_seconds=None, batch_size=250,
                               on_total=None, open_database=None):
        """Stream oldest first and optionally report the total from the same read snapshots."""
        if batch_size < 1:
            raise ValueError("batch_size must be positive")
        group_id = session_id if session_id.endswith("@chatroom") else None
        profiles = {}
        group_names = None
        # Sender enrichment needs decoded messages, which are larger than the SQLite rows.
        sender_batch_size = min(batch_size, EXPORT_MESSAGE_BATCH_SIZE)
        with closing(self.iter_messages(
            session_id, time_range=(start_seconds, end_seconds), oldest_first=True,
            read_batch_size=batch_size, on_total=on_total, log_batch_size=EXPORT_SQL_LOG_BATCH_SIZE,
            open_database=open_database,
        )) as rows:
            while batch := list(islice(rows, sender_batch_size)):
                missing = {name for item in batch if (name := item["sender"]["username"]) and name not in profiles}
                if missing:
                    try:
                        if group_names is None:
                            group_names = self.group_nicknames(group_id) if group_id else {}
                        # contact_profiles also yields a fallback profile for an unknown historical sender.
                        found = self.contact_profiles(missing, group_names=group_names)
                        profiles.update({profile["id"]: profile for profile in found})
                    except SourceError:
                        # Keep cached profiles; unresolved senders can be retried in a later batch.
                        pass
                self._apply_sender_names(batch, profiles, include_remarks=True)
                yield from batch

    def messages(self, session_id: str, *, offset=0, limit=1, **filters):
        with closing(self.iter_messages(session_id, limit=offset + limit)) as rows:
            return {"items": list(islice(rows, offset, offset + limit))}

    def iter_messages(self, session_id: str, *, limit=-1, time_range=None, member_id=None,
                      before=None, oldest_first=False, include_position=False, read_batch_size=None, on_total=None,
                      log_batch_size=DEFAULT_SQL_LOG_BATCH_SIZE, open_database=None):
        table = "Msg_" + hashlib.md5(session_id.encode(), usedforsecurity=False).hexdigest()
        shards = sorted((self.root / "message").glob("message_*.db"))
        shards = [path for path in shards if re.fullmatch(r"message_\d+\.db", path.name)]
        if not shards:
            raise SourceError("未找到微信消息分库")
        def tagged_rows(cursor, shard, batch_size):
            rows = cursor if batch_size is None else iter_sql_rows(cursor, batch_size, log_batch_size=log_batch_size)
            for row in rows:
                yield row, shard

        with ExitStack() as stack:
            queries = []
            lookup_dbs = []
            total = 0
            direction = "ASC" if oldest_first else "DESC"
            clauses, parameters = [], []
            if time_range is not None:
                start, end = time_range
                if start is not None:
                    clauses.append("m.create_time >= ?")
                    parameters.append(start)
                if end is not None:
                    clauses.append("m.create_time < ?")
                    parameters.append(end)
            open_shard = open_database or self.open
            for path in shards:
                db = stack.enter_context(open_shard(path))
                if (oldest_first or on_total is not None) and not db.in_transaction:
                    db.execute("BEGIN")
                    stack.callback(db.rollback)
                if not db.execute("SELECT 1 FROM sqlite_master WHERE name=?", (table,)).fetchone():
                    continue
                columns = {column[1] for column in db.execute(f'PRAGMA table_info("{table}")')}
                has_senders = "real_sender_id" in columns and db.execute(
                    "SELECT 1 FROM sqlite_master WHERE name='Name2Id' COLLATE NOCASE",
                ).fetchone()
                if member_id is not None and not has_senders:
                    continue
                join = "LEFT JOIN Name2Id AS n ON n.rowid=m.real_sender_id" if has_senders else ""
                sender = "n.user_name" if has_senders else "NULL"
                sequence = "m.sort_seq" if "sort_seq" in columns else "m.create_time"
                source_column = "m.source" if "source" in columns else "NULL"
                filters, bindings = list(clauses), list(parameters)
                if member_id is not None:
                    filters.append("m.real_sender_id IN (SELECT rowid FROM Name2Id WHERE user_name COLLATE BINARY = ?)")
                    bindings.append(member_id)
                if before is not None:
                    order, local_id, shard = before
                    operator = "<=" if path.stem < shard else "<"
                    filters.append(f"({sequence}, m.local_id) {operator} (?, ?)")
                    bindings.extend((order, local_id))
                where = "WHERE " + " AND ".join(filters) if filters else ""
                by_time = "m.create_time ASC, " if oldest_first else ""
                content = "m.message_content"
                if "compress_content" in columns:
                    content = "CASE WHEN length(m.message_content) > 0 THEN m.message_content ELSE m.compress_content END"
                if "server_id" in columns:
                    lookup_dbs.append((db, content, sender, join))
                if on_total is not None:
                    count = execute_business_sql(
                        db, f'SELECT COUNT(*) AS count FROM "{table}" AS m {where}', bindings,
                    ).fetchone()[0]
                    total += min(count, limit) if limit >= 0 else count
                sql = f"""
                    SELECT m.local_id, {sequence} AS sort_seq, m.create_time, m.local_type,
                           {content} AS message_content, {sender} AS user_name, {source_column} AS message_source
                    FROM "{table}" AS m {join}
                    {where}
                    ORDER BY {by_time}{sequence} {direction}, m.local_id {direction} LIMIT ?
                """
                queries.append((db, sql, (*bindings, limit), path.stem))

            if on_total is not None:
                on_total(total)
            # The merge keeps one buffer per shard alive. Share the requested read size across them.
            shard_batch_size = None if read_batch_size is None else max(1, read_batch_size // max(1, len(queries)))
            streams = []
            for db, sql, bindings, shard in queries:
                cursor = execute_business_sql(
                    db, sql, bindings, record_columns=("local_id", "sort_seq", "create_time", "local_type", "user_name"),
                )
                streams.append(tagged_rows(cursor, shard, shard_batch_size))

            def position(pair):
                row, shard = pair
                order = (row["sort_seq"], row["local_id"], shard)
                return (row["create_time"], *order) if oldest_first else order

            merged = heapq.merge(
                *streams, key=position, reverse=not oldest_first,
            )
            def lookup_quote(server_id):
                if not server_id.isascii() or not server_id.isdecimal() or len(server_id) > 19:
                    return None
                for db, content, sender, join in lookup_dbs:
                    original = execute_business_sql(db, f"""
                        SELECT {content} AS message_content, {sender} AS user_name
                        FROM "{table}" AS m {join}
                        WHERE m.server_id=? LIMIT 1
                    """, (server_id,), record_columns=("user_name",)).fetchone()
                    if original is not None:
                        return self.decode_content(original["message_content"], original["user_name"], 49)
                return None

            for row, shard in merged:
                item = self.message(row, shard, lookup_quote)
                if include_position:
                    item["_position"] = position((row, shard))
                yield item

    @staticmethod
    def decode_content(content, sender, type_code):
        is_summary = type_code in NATIVE_MESSAGE_SUMMARIES or type_code in (49, LEGACY_GROUP_NOTICE_TYPE)
        if (is_summary or type_code in (1, 47, 10000, 10002)) and isinstance(content, bytes):
            if is_summary and len(content) > MAX_XML_SIZE:
                return ""
            if content.startswith(bytes.fromhex("28b52ffd")):
                import zstandard

                try:
                    if is_summary and zstandard.frame_content_size(content) > MAX_XML_SIZE:
                        return ""
                    content = zstandard.ZstdDecompressor().decompress(content, max_output_size=MAX_XML_SIZE)
                except zstandard.ZstdError:
                    if type_code == 1:
                        raise SourceError("无法解压微信文本消息") from None
                    content = b""
            content = content.decode("utf-8", errors="replace")
        if isinstance(content, str) and sender and content.startswith(sender + ":\n"):
            content = content[len(sender) + 2:]
        return content

    def message(self, row, shard, lookup_quote=None):
        sender = row["user_name"]
        raw_type = row["local_type"]
        type_code = raw_type & 0xFFFFFFFF
        content = self.decode_content(row["message_content"], sender, type_code)
        card = self.app_card(content, lookup_quote) if type_code == 49 and isinstance(content, str) else None
        if type_code in (10000, 10002):
            card = {"label": "系统消息", "title": self.system_message(content)}
            if location_share_ended(card["title"]):
                card["kind"] = "location_share"
        elif type_code in NATIVE_MESSAGE_SUMMARIES:
            card = self.native_message_summary(type_code, content)
        elif card is None and type_code in (49, LEGACY_GROUP_NOTICE_TYPE):
            card = group_template_notice(content, require_members=type_code == 49)
        emoji = self.emoji_attributes(content) if type_code == 47 else None
        link = card if card and card.get("url") else None
        quote = card if card and "quotes" in card else None
        summary = card if card and "label" in card else None
        kind = {1: "text", 47: "emoji"}.get(type_code, "other")
        if quote:
            kind = "quote"
        elif link:
            kind = "link"
        elif summary:
            kind = summary.get("kind", kind)
        if type_code == 47:
            label = self.emoji_label(emoji)
        elif summary:
            label = summary["label"]
        elif card is None and kind == "other" and type_code != 3:
            label = fallback_message_label(raw_type)
        else:
            label = None
        message = {
            "messageId": f'{shard}:{row["local_id"]}',
            "timestampMs": row["create_time"] * 1000,
            "direction": "out" if sender and sender == self.owner_username else "in",
            "kind": kind,
            "type_code": raw_type,
            "sender": {"username": sender},
            "mentioned_user_ids": self.mentioned_user_ids(row["message_source"]) if type_code in (1, 49) else [],
            "text": quote["title"] if quote else summary["title"] if summary else content if type_code == 1 and isinstance(content, str) else "",
            "link": link,
            "file_name": card["title"] if card and not link and not quote and not summary else None,
            "message_label": label,
            "is_system_notice": (
                type_code in (10000, 10002)
                or bool(card and card.get("is_system_notice"))
                or bool(type_code == 49 and card and card.get("label") == "拍一拍")
            ),
            "forwarded": summary.get("forwarded", []) if summary else [],
            "quotes": quote["quotes"] if quote else [],
        }
        if summary:
            for key in STRUCTURED_MESSAGE_FIELDS:
                if key in summary:
                    message[key] = summary[key]
        return message

    @staticmethod
    def native_message_summary(type_code, content):
        kind, label = NATIVE_MESSAGE_SUMMARIES[type_code]
        title = ""
        root = message_xml(content)
        if kind == "voice" and root is not None:
            voice = root if root.tag == "voicemsg" else root.find(".//voicemsg")
            duration = voice.get("voicelength", "").strip() if voice is not None else ""
            if re.fullmatch(r"[0-9]{1,10}(?:\.[0-9]{1,3})?", duration) and (milliseconds := float(duration)) > 0:
                tenths = int((milliseconds + 50) // 100)
                seconds = f"{tenths / 10:.1f}".removesuffix(".0")
                label = f"语音消息:{seconds}秒"
        elif kind == "video":
            duration = video_duration(root)
            video_card = {"duration": duration} if duration else {}
            return {"kind": kind, "label": f"{label}: {duration}" if duration else label,
                    "title": title, "video_card": video_card}
        elif kind == "contact_card":
            contact = root if root is None or root.tag == "msg" else root.find(".//msg")
            profile_card = {"name": ""}
            if contact is not None:
                if (contact.get("username") or "").strip().startswith("gh_"):
                    label = "公众号名片"
                nickname = summary_fields(contact.get("nickname"))
                alias = summary_fields(contact.get("alias"))
                avatar_url = (wechat_avatar_url(contact.get("bigheadimgurl"))
                              or wechat_avatar_url(contact.get("smallheadimgurl")))
                profile_card = profile_card_fields(nickname or alias, alias, avatar_url)
            title = summary_fields(profile_card["name"], profile_card.get("subtitle"))
            return {"kind": kind, "label": label, "title": title, "profile_card": profile_card}
        elif kind == "location":
            location = root if root is None or root.tag == "location" else root.find(".//location")
            name = summary_fields(location.get("poiname")) if location is not None else ""
            address = summary_fields(location.get("label")) if location is not None else ""
            return {"kind": kind, "label": label, "title": summary_fields(name, address),
                    "location_card": {"name": name, "address": address}}
        elif kind == "location_share":
            if root is not None:
                plain_text = root.text if root.tag in {"msg", "plain", "text"} and not len(root) else ""
                title = summary_fields(plain_text or SqlCipherReader.system_message(content))
            elif isinstance(content, str) and len(content) <= 300:
                title = summary_fields(content)
            ended = location_share_ended(title)
            if not ended and not re.fullmatch(r"[^<>\r\n]{0,80}发起(?:了)?位置共享[。！!]?", title):
                title = ""
            return {"kind": kind, "label": label, "title": title, "is_system_notice": ended}
        elif kind == "call":
            if root is not None:
                if (root.findtext(".//room_type") or "").strip() == "0":
                    label = "视频通话"
                title = summary_fields(root.text if root.tag == "msg" and not len(root) else root.findtext(".//msg"))
            elif isinstance(content, str) and len(content) <= 300 and "<" not in content and ">" not in content:
                title = summary_fields(content)
        return {"kind": kind, "label": label, "title": title}

    @classmethod
    def emoji_attributes(cls, content):
        """Parse private resource metadata; callers must not include this in history JSON."""
        content = cls.decode_content(content, None, 47)
        if not isinstance(content, str) or len(content) > 1024 * 1024 or "<" not in content:
            return {}
        text = content[content.index("<"):].strip()
        if "<!DOCTYPE" in text.upper() or "<!ENTITY" in text.upper():
            return {}
        try:
            root = ET.fromstring(text)
        except (ET.ParseError, ValueError):
            return {}
        node = root if root.tag == "emoji" else root.find(".//emoji")
        if node is None:
            return {}
        attributes = dict(node.attrib)
        # Older clients may store the caption as a sibling rather than an attribute.
        for field in ("desc", "attachedtext"):
            attributes[field] = (attributes.get(field) or node.findtext(field)
                                 or root.findtext(".//" + field) or "").strip()
        return attributes

    @staticmethod
    def emoji_label(attributes):
        if not attributes or not attributes.get("productid", "").strip():
            return "自定义表情"
        desc_cn, desc_fallback = emoji_caption(attributes.get("desc", ""))
        attached_cn, attached_fallback = emoji_caption(attributes.get("attachedtext", ""))
        return desc_cn or attached_cn or desc_fallback or attached_fallback or "商店表情"

    @classmethod
    def mentioned_user_ids(cls, source):
        source = cls.decode_content(source, None, 49)
        if not isinstance(source, str) or not source.strip():
            return []
        try:
            root = ET.fromstring(source.strip())
        except ET.ParseError:
            return []
        targets = root.findtext("atuserlist") or ""
        return [target.strip() for target in targets.split(",") if target.strip()]

    @staticmethod
    def system_message(content):
        if not isinstance(content, str):
            return ""
        text = re.sub(r"^[^\s:]+@chatroom:\r?\n", "", content).strip()
        if not text.startswith("<"):
            return text
        try:
            root = ET.fromstring(text)
        except ET.ParseError:
            return ""
        if root.get("type") == "revokemsg":
            notice = (root.findtext("./revokemsg/replacemsg") or root.findtext("./revokemsg/content") or "").strip()
            return notice if "撤回" in notice and not notice.startswith("<") else "撤回了一条消息"
        template = root.find(".//content_template")
        if template is not None:
            return system_template_text(template)
        for path in (".//replacemsg", ".//plain", ".//text"):
            value = (root.findtext(path) or "").strip()
            if value:
                return value
        return ""

    @staticmethod
    def app_element(content: str):
        root = message_xml(content)
        if root is None:
            return None
        return root if root.tag == "appmsg" else root.find("appmsg")

    @staticmethod
    def red_packet_greeting(packet):
        if packet is not None:
            for field in ("receivertitle", "sendertitle"):
                greeting = (packet.findtext(".//" + field) or "").strip()
                if greeting:
                    return greeting
        return ""

    @staticmethod
    def quote_lines(app, lookup_quote=None, *, first_tag="refermsg"):
        labels = {"3": "图片", "34": "语音", "43": "视频", "47": "动画表情", "42": "名片", "48": "位置"}
        lines = []
        seen = set()
        for depth in range(3):
            refer = app.find(first_tag if depth == 0 else "refermsg")
            if refer is None:
                break
            server_id = (refer.findtext("svrid") or "").strip()
            if server_id and server_id != "0":
                if server_id in seen:
                    break
                seen.add(server_id)
            sender = (refer.findtext("displayname") or "").strip()
            if sender.startswith("wxid_"):
                sender = ""
            kind = (refer.findtext("type") or "").strip()
            body = refer.find("content")
            raw = (body.text or "").strip() if body is not None else ""
            nested = None
            if kind in {"49", "57", "2001"}:
                if body is not None:
                    nested = body.find("appmsg")
                    if nested is None:
                        nested = body.find("msg/appmsg")
                if nested is None and raw.startswith("<"):
                    try:
                        nested = SqlCipherReader.app_element(raw)
                    except ET.ParseError:
                        pass
                nested_kind = (nested.findtext("type") or "").strip() if nested is not None else ""
                nested_refer = nested.find("refermsg") if nested_kind == "57" else None
                if (depth < 2 and lookup_quote and server_id and server_id != "0"
                        and (kind == "57" or nested_kind == "57")
                        and (nested_refer is None or not len(nested_refer))):
                    original = lookup_quote(server_id)
                    if original:
                        try:
                            restored = SqlCipherReader.app_element(original)
                            if restored is not None and (restored.findtext("type") or "").strip() == "57":
                                nested = restored
                        except ET.ParseError:
                            pass
                if kind == "2001" or nested_kind == "2001":
                    packet = nested if nested is not None else body
                    greeting = SqlCipherReader.red_packet_greeting(packet)
                    raw = f"[红包] {greeting}" if greeting else "[红包]"
                else:
                    raw = (nested.findtext("title") or "").strip() if nested is not None else ""
                    if kind == "49" and not raw and nested_kind != "57":
                        raw = "[链接]"
            label = labels.get(kind)
            lines.append({"sender": sender, "text": f"[{label}]" if label else raw or refer.findtext("referdesc") or "[引用消息]"})
            if depth == 2 or nested is None or (nested.findtext("type") or "").strip() != "57":
                break
            next_refer = nested.find("refermsg")
            if next_refer is None or not len(next_refer):
                break
            app = nested
        return lines

    @staticmethod
    def forwarded_items(container, depth=1):
        if container is None:
            return []
        root = container.find("recordinfo")
        if root is None:
            raw = (container.text or "").strip()
            try:
                root = ET.fromstring(raw) if raw else container
            except ET.ParseError:
                return []
        labels = {"2": "图片", "3": "语音", "4": "视频", "5": "链接", "6": "位置", "7": "音乐",
                  "8": "文件", "10": "名片", "15": "表情", "34": "语音", "43": "视频", "47": "表情"}
        items = []
        for item in root.findall("datalist/dataitem"):
            kind = item.get("datatype", "").strip()
            type_id = int(kind) if re.fullmatch(r"-?[0-9]{1,10}", kind) else None
            kind = str(type_id) if type_id is not None else ""
            title = (item.findtext("datatitle") or "").strip()
            description = (item.findtext("datadesc") or "").strip()
            nested = item.find("recordxml")
            if nested is None:
                nested = item.find("recorditem")
            is_forward = kind == "17" or nested is not None
            if is_forward:
                label = "聊天记录" if depth == 2 else "合并转发的聊天记录"
            else:
                label = labels.get(kind) or unknown_message_label(type_id)
            body = (description or title or "（空白文本）") if kind == "1" and not is_forward else f"[{label}]"
            if not is_forward and kind != "1" and (title or description):
                body += " " + "\n".join(filter(None, (title, description)))
            url = (item.findtext("link") or "").strip()
            if kind == "5" and SqlCipherReader.is_web_url(url):
                body += f"\n<{url}>"
            items.append({
                "depth": depth, "sender": (item.findtext("sourcename") or "").strip(),
                "time": (item.findtext("sourcetime") or "").strip(), "text": body,
                "quotes": SqlCipherReader.quote_lines(item, first_tag="refermsgitem"),
            })
            if is_forward and depth < 2:
                items.extend(SqlCipherReader.forwarded_items(nested, depth + 1))
        return items

    @staticmethod
    def app_card(content: str, lookup_quote=None):
        try:
            root = message_xml(content)
            app = root if root is None or root.tag == "appmsg" else root.find("appmsg")
            if app is None:
                return None
            kind = (app.findtext("type") or "").strip()
            if re.fullmatch(r"-?[0-9]{1,10}", kind):
                kind = str(int(kind))
            else:
                return None
            if kind not in APP_MESSAGE_LABELS:
                return {"label": unknown_message_label(f"49 / {kind}"), "title": ""}
            label = APP_MESSAGE_LABELS[kind]
            if kind in {"33", "36"}:
                title = (app.findtext("title") or "").strip()[:300]
                name = ((app.findtext("sourcedisplayname") or "").strip()
                        or (app.findtext("weappinfo/nickname") or "").strip())[:120]
                return {"kind": "mini_program", "label": label, "title": title,
                        "mini_program": {"name": name, "title": title}}
            if kind == "2001":
                return {"kind": "red_packet", "label": label,
                        "title": SqlCipherReader.red_packet_greeting(app.find("wcpayinfo"))}
            if kind == "2000":
                amount = summary_fields(app.findtext("wcpayinfo/feedesc"))
                note = summary_fields(app.findtext("wcpayinfo/pay_memo"))
                transfer_card = {"amount": amount, "note": note}
                heading = summary_fields(app.findtext("title"))
                if "转账" in heading and heading not in {amount, note, "转账", "微信转账"}:
                    transfer_card["title"] = heading
                return {"kind": "transfer", "label": label,
                        "title": summary_fields(amount, note), "transfer_card": transfer_card}
            if kind == "3":
                title = summary_fields(app.findtext("title"))
                artist = summary_fields(app.findtext("des"))
                source = (summary_fields(app.findtext("appname"))
                          or summary_fields(root.findtext("appinfo/appname"))
                          or summary_fields(app.findtext("sourcedisplayname")))
                cover = wechat_music_cover_url(app.findtext("songalbumurl"))
                music_card = {"title": title, "artist": artist}
                if source:
                    music_card["source"] = source
                if cover:
                    music_card["cover_url"] = cover
                return {"label": label, "title": summary_fields(title, artist), "music_card": music_card}
            if kind == "87":
                return {"label": label, "title": summary_fields(app.findtext("textannouncement"))}
            if kind == "115":
                title = summary_fields(app.findtext("skutitle"))
                description = summary_fields(app.findtext("wishmessage"))
                return {"label": label, "title": summary_fields(title, description),
                        "gift_card": {"title": title, "description": description}}
            if kind == "57":
                return {"title": (app.findtext("title") or "").strip(), "quotes": SqlCipherReader.quote_lines(app, lookup_quote)}
            if kind == "51":
                title = summary_fields(app.findtext("finderFeed/desc")) or summary_fields(app.findtext("title"))
                author = summary_fields(app.findtext("finderFeed/nickname"))
                post = {"title": title, "author": author}
                for media in app.findall("finderFeed/mediaList/media"):
                    cover = wechat_cover_url(media.findtext("coverUrl"))
                    thumbnail = wechat_cover_url(media.findtext("thumbUrl"))
                    if cover:
                        post["cover_url"] = cover
                    if thumbnail and thumbnail != cover:
                        post["thumbnail_url"] = thumbnail
                    if cover or thumbnail:
                        break
                return {"kind": "channel_post", "label": label, "title": title or author, "channel_post": post}
            if kind == "50":
                nickname = summary_fields(app.findtext("findernamecard/nickname"))
                account = summary_fields(app.findtext("findernamecard/username"))
                subtitle = (summary_fields(app.findtext("findernamecard/auth_job"))
                            or summary_fields(app.findtext("findernamecard/desc"))
                            or summary_fields(app.findtext("findernamecard/signature")))
                name = nickname or summary_fields(app.findtext("title"))
                if name == account or name.lower().endswith("@finder"):
                    name = ""
                avatar_url = (wechat_avatar_url(app.findtext("findernamecard/avatar"))
                              or wechat_avatar_url(app.findtext("findernamecard/headUrl")))
                profile_card = profile_card_fields(name, subtitle, avatar_url)
                if (app.findtext("findernamecard/auth_icon") or "").strip() == "1":
                    profile_card["verified"] = True
                title = " · ".join(filter(None, (name, profile_card.get("subtitle"))))
                return {"kind": "contact_card", "label": label, "title": title, "profile_card": profile_card}
            if kind == "53":
                duration = video_duration(app)
                cover_url = wechat_cover_url(app.findtext("thumburl"))
                video_card = {}
                if duration:
                    video_card["duration"] = duration
                if cover_url:
                    video_card["cover_url"] = cover_url
                return {"label": label, "title": (app.findtext("title") or "").strip(), "video_card": video_card}
            if kind in {"1", "8", "19", "62"}:
                title = (app.findtext("title") or "").strip()
                return {"label": "" if kind == "1" else label, "title": title,
                        "forwarded": SqlCipherReader.forwarded_items(app.find("recorditem")) if kind == "19" else []}
            title = (app.findtext("title") or "").strip()[:300]
            if kind == "6":
                return {"title": title} if title else {"label": label, "title": ""}
            if kind not in {"4", "5"}:
                return None
            url = (app.findtext("url") or "").strip()
            if not SqlCipherReader.is_web_url(url):
                return {"label": label, "title": title}
            cover = (app.findtext(".//coverpicimageurl") or "").strip()
            if not SqlCipherReader.is_web_url(cover):
                cover = next((valid for tag in ("thumburl", "appattach/thumburl", "appattach/cdnthumburl", "cdnthumburl")
                              if (valid := wechat_image_url(app.findtext(tag), COVER_HOSTS + ("xhscdn.com",)))), "")
            source = (app.findtext("sourcedisplayname") or app.findtext("appname")
                      or root.findtext("appinfo/appname") or "").strip()
            thumbnail_digest = (app.findtext("appattach/cdnthumbmd5") or app.findtext("cdnthumbmd5") or "").strip()
            return {
                "url": url, "title": title,
                "description": (app.findtext("des") or "").strip()[:600],
                "source": SqlCipherReader.web_share_source(url, source)[:120],
                "cover": cover,
                "has_local_thumbnail": bool(re.fullmatch(r"[a-fA-F0-9]{32}", thumbnail_digest)),
            }
        except (ET.ParseError, ValueError):
            return None

    @staticmethod
    def web_share_source(url: str, source: str) -> str:
        hostname = urlsplit(url).hostname or ""
        if any(hostname == domain or hostname.endswith("." + domain) for domain in ("xiaohongshu.com", "xhslink.com")):
            return "小红书"
        return source or hostname

    @staticmethod
    def is_web_url(url: str) -> bool:
        try:
            parts = urlsplit(url)
            return parts.scheme in {"http", "https"} and bool(parts.hostname) and not any(
                char.isspace() or ord(char) < 32 for char in url
            )
        except ValueError:
            return False
