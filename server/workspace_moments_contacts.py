"""Resolve the contact IDs actually present on one page of the owner's timeline."""

import json
from urllib.parse import urlencode, urlsplit

from .account_profile import MAX_AVATAR_BYTES
from .ciphertalk import SourceError
from .wechat_media_urls import wechat_avatar_url


MOMENT_AVATAR_HOSTS = frozenset({"wx.qlogo.cn", "mmbiz.qpic.cn", "wework.qpic.cn",
                                "thirdwx.qlogo.cn", "shp.qpic.cn"})


def moment_export_avatar_url(value):
    url = wechat_avatar_url(value)
    if url and url.isascii() and not any(char.isspace() for char in url):
        parts = urlsplit(url)
        if parts.netloc.lower() in MOMENT_AVATAR_HOSTS and not parts.fragment:
            return url
    return ""


def moment_avatar_urls(source, account_ref, usernames):
    path = source.root / "head_image" / "head_image.db"
    if not usernames or not path.is_file():
        return {}
    try:
        with source.open(path) as db:
            rows = db.execute(
                "SELECT DISTINCT username FROM head_image "
                "WHERE username COLLATE BINARY IN (SELECT value FROM json_each(?)) "
                "AND typeof(image_buffer) = 'blob' AND length(image_buffer) BETWEEN 1 AND ?",
                (json.dumps(sorted(set(usernames)), ensure_ascii=False), MAX_AVATAR_BYTES),
            ).fetchall()
    except SourceError:
        return {}
    return {name: "/api/reader/history/avatar?" + urlencode({"account_ref": account_ref, "member_id": name})
            for (name,) in rows}


def moment_contacts(source, usernames, *, include_avatars=False):
    """Map each supplied username or unambiguous WeChat alias to local contact fields."""
    wanted = {name for name in usernames if isinstance(name, str) and name.strip()}
    if not wanted:
        return {}
    try:
        with source.open(source.root / "contact" / "contact.db") as db:
            columns = {row[1].lower() for row in db.execute("PRAGMA table_info(contact)")}
            if "username" not in columns:
                return {}
            requested = ["remark", "nick_name", "alias"]
            if include_avatars:
                requested += ["small_head_url", "big_head_url"]
            fields = [name if name in columns else "NULL" for name in requested]
            conditions = ["username COLLATE BINARY IN (SELECT value FROM wanted)"]
            if "alias" in columns:
                conditions.append("alias COLLATE BINARY IN (SELECT value FROM wanted)")
            # One bound JSON array works for pages with more than SQLite's variable limit.
            # Keep contact IDs and remarks out of the business query logger.
            sql = ("WITH wanted AS (SELECT value FROM json_each(?)) "
                   f"SELECT username, {', '.join(fields)} FROM contact WHERE " + " OR ".join(conditions))
            rows = db.execute(sql, (json.dumps(sorted(wanted), ensure_ascii=False),)).fetchall()
    except SourceError:
        # Historical SNS names still allow reading the timeline without contact.db.
        return {}

    exact = {}
    by_alias = {}
    for username, remark, nickname, alias, *avatar_urls in rows:
        fields = {key: value.strip() if isinstance(value, str) else ""
                  for key, value in (("remark", remark), ("nickname", nickname), ("alias", alias))}
        for raw_url in avatar_urls:
            url = moment_export_avatar_url(raw_url)
            if url:
                fields["avatar_url"] = url
                break
        if username in wanted:
            exact[username] = fields
        if alias in wanted:
            by_alias[alias] = None if alias in by_alias else fields
    return {**{key: fields for key, fields in by_alias.items() if fields is not None}, **exact}
