"""Display information for one candidate's own WeChat account."""

import base64
import re
from urllib.parse import urlsplit

from .ciphertalk import SourceError
from .history_images import _image_format
from .sqlcipher_reader import SqlCipherReader


MAX_AVATAR_BYTES = 1024 * 1024


def avatar_data_url(data: bytes) -> str:
    if not isinstance(data, bytes) or not 0 < len(data) <= MAX_AVATAR_BYTES:
        return ""
    media_type = _image_format(data)
    if not media_type:
        return ""
    return f"data:{media_type};base64,{base64.b64encode(data).decode('ascii')}"


def wechat_avatar_url(value: object) -> str:
    if not isinstance(value, str) or len(value) > 4096:
        return ""
    if "\\" in value or any(ord(char) < 32 or ord(char) == 127 for char in value):
        return ""
    try:
        parts = urlsplit(value.strip())
        if (parts.scheme not in ("http", "https") or parts.username is not None
                or parts.port is not None or not parts.hostname):
            return ""
        if not any(parts.hostname == host or parts.hostname.endswith("." + host)
                   for host in ("qlogo.cn", "qpic.cn")):
            return ""
        return parts._replace(scheme="https").geturl()
    except ValueError:
        return ""


def _owner_contact(source: SqlCipherReader) -> dict:
    try:
        with source.open(source.root / "contact" / "contact.db") as db:
            columns = {row["name"] for row in db.execute("PRAGMA table_info(contact)")}
            if "username" not in columns:
                return {}
            fields = [name for name in ("username", "alias", "nick_name", "small_head_url", "big_head_url")
                      if name in columns]
            select = f"SELECT {', '.join(fields)} FROM contact WHERE username COLLATE BINARY = ?"
            rows = db.execute(select + " LIMIT 2", (source.account,)).fetchall()
            if rows:
                return dict(rows[0]) if len(rows) == 1 else {}

            # Windows may name the account directory <custom WeChat ID>_<four hex digits>.
            folder = source.root.parent.name
            if (source.root.name.casefold() != "db_storage" or folder != source.account
                    or folder.startswith("wxid_")):
                return {}
            match = re.fullmatch(r"(.+)_[0-9a-fA-F]{4}", folder)
            if not match:
                return {}
            params = [match.group(1)]
            if "alias" in columns:
                select += " OR alias COLLATE BINARY = ?"
                params.append(match.group(1))
            rows = db.execute(select + " LIMIT 2", params).fetchall()
            if len(rows) == 1 and rows[0]["username"]:
                return dict(rows[0])
    except SourceError:
        pass
    return {}


def read_contact_profile(source: SqlCipherReader) -> dict[str, str]:
    profile = {}
    contact = _owner_contact(source)

    nickname = contact.get("nick_name")
    if isinstance(nickname, str) and nickname.strip():
        profile["nickname"] = nickname.strip()
    wechat_id = contact.get("alias")
    if isinstance(wechat_id, str) and wechat_id.strip():
        profile["wechat_id"] = wechat_id.strip()
    avatar = wechat_avatar_url(contact.get("small_head_url")) or wechat_avatar_url(contact.get("big_head_url"))
    try:
        with source.open(source.root / "head_image" / "head_image.db") as db:
            row = db.execute("SELECT image_buffer FROM head_image WHERE username COLLATE BINARY = ? "
                             "AND typeof(image_buffer) = 'blob' AND length(image_buffer) BETWEEN 1 AND ? LIMIT 1",
                             (contact.get("username", source.account), MAX_AVATAR_BYTES)).fetchone()
            if row is not None:
                avatar = avatar_data_url(row["image_buffer"]) or avatar
    except SourceError:
        pass
    if avatar:
        profile["avatar_url"] = avatar
    return profile
