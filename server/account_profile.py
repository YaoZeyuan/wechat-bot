"""Display information for one candidate's own WeChat account."""

import base64
import re

from .ciphertalk import SourceError
from .history_images import _image_format
from .sqlcipher_reader import SqlCipherReader
from .wechat_media_urls import wechat_avatar_url


MAX_AVATAR_BYTES = 1024 * 1024


def avatar_data_url(data: bytes) -> str:
    if not isinstance(data, bytes) or not 0 < len(data) <= MAX_AVATAR_BYTES:
        return ""
    media_type = _image_format(data)
    if not media_type:
        return ""
    return f"data:{media_type};base64,{base64.b64encode(data).decode('ascii')}"


def custom_folder_alias(folder: str) -> str | None:
    if folder.startswith("wxid_"):
        return None
    match = re.fullmatch(r"(.+)_[0-9a-fA-F]{4}", folder)
    return match.group(1) if match else None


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
            if source.root.name.casefold() != "db_storage" or folder != source.account:
                return {}
            alias = custom_folder_alias(folder)
            if alias is None:
                return {}
            params = [alias]
            if "alias" in columns:
                select += " OR alias COLLATE BINARY = ?"
                params.append(alias)
            rows = db.execute(select + " LIMIT 2", params).fetchall()
            if len(rows) == 1 and rows[0]["username"]:
                return dict(rows[0])
    except SourceError:
        pass
    return {}


def read_contact_profile(source: SqlCipherReader, *, include_avatar=True) -> dict[str, str]:
    profile = {}
    contact = _owner_contact(source)

    nickname = contact.get("nick_name")
    if isinstance(nickname, str) and nickname.strip():
        profile["nickname"] = nickname.strip()
    wechat_id = contact.get("alias")
    if isinstance(wechat_id, str) and wechat_id.strip():
        profile["wechat_id"] = wechat_id.strip()
    if not include_avatar:
        return profile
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
