"""Read the selected account's published Moments and locally verified media."""

import hashlib
import json
import re
from contextlib import contextmanager
from datetime import date
from functools import lru_cache
from itertools import chain, groupby, islice

from .account_profile import custom_folder_alias
from .ciphertalk import SourceError
from .local_accounts import account_reference
from .workspace_moments_content import moment_created_at, native_moment_time_header, parse_moment


MOMENTS_PAGE_SIZE = 200
MOMENTS_EXPORT_BATCH_SIZE = 1000
_EPOCH_DAY = date(1970, 1, 1)


@contextmanager
def _own_timeline(source):
    path = source.root / "sns" / "sns.db"
    if not path.is_file():
        raise SourceError("当前账号目录中没有朋友圈数据库 sns/sns.db")
    owner = source.owner_username
    if not owner or (custom_folder_alias(source.account) and owner == source.account):
        raise SourceError("无法从当前账号的联系人库确认本人的微信 ID")
    with source.open(path) as db:
        columns = {row[1].lower() for row in db.execute("PRAGMA table_info(SnsTimeLine)")}
        if not {"tid", "user_name", "content"} <= columns:
            raise SourceError("当前版本的朋友圈数据库缺少已发布动态所需字段")
        ignored = db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='SnsIgnoredDataItem' "
                             "COLLATE NOCASE").fetchone()
        sql = " FROM SnsTimeLine AS t WHERE t.user_name COLLATE BINARY = ?"
        if ignored:
            sql += " AND NOT EXISTS (SELECT 1 FROM SnsIgnoredDataItem AS i WHERE i.tid = t.tid)"
        yield db, sql, owner


def _signed_tid(value):
    if not isinstance(value, str) or not re.fullmatch(r"-?[0-9]{1,20}", value):
        raise ValueError("朋友圈动态编号无效")
    tid = int(value)
    if not -(1 << 63) <= tid < (1 << 64):
        raise ValueError("朋友圈动态编号无效")
    return tid - (1 << 64) if tid >= (1 << 63) else tid


def _row(row):
    # The native table stores uint64 timestamps/IDs as signed SQLite INTEGERs.
    # Keep the exact identifier as a string across the JavaScript boundary.
    return {"tid": str(row[0]), "content": row[1]}


def _bodies(db, positions):
    ids = [tid for tid, stamp in positions]
    # One JSON parameter also works on SQLite builds limited to 999 bindings.
    return dict(db.execute("SELECT tid, content FROM SnsTimeLine WHERE tid IN "
                           "(SELECT value FROM json_each(?))", (json.dumps(ids),)))


def _visible_rows(db, positions, owner, limit):
    """Validate candidate bodies in batches without reading one DB row per post."""
    positions = iter(positions)
    found = []
    while len(found) < limit:
        batch = list(islice(positions, limit - len(found)))
        if not batch:
            break
        bodies = _bodies(db, batch)
        for tid, stamp in batch:
            content = bodies[tid]
            try:
                post = parse_moment(str(tid), content, author=owner)
            except ValueError:
                continue
            if post["created_at"] == stamp:
                found.append((tid, content, stamp))
    return found


def _published_positions(db, where, owner, predicate, params):
    # Timestamps are embedded in the XML. Sort only metadata, then read
    # candidate bodies within the same snapshot to skip unrenderable records.
    db.create_function("moment_created_at", 1, moment_created_at, deterministic=True)
    db.create_function("native_moment_time_header", 1, native_moment_time_header, deterministic=True)
    db.execute("BEGIN")
    return db.execute(f"""
        WITH published(tid, stamp) AS MATERIALIZED (
            SELECT t.tid, coalesce(native_moment_time_header(substr(t.content, 1, 1024)),
                                   moment_created_at(t.content)) {where}
        )
        SELECT s.tid, s.stamp FROM published AS s WHERE {predicate}
        ORDER BY s.stamp DESC, (s.tid < 0) DESC, s.tid DESC
    """, [owner, *params])


def iter_own_moment_batches(source, start_seconds, end_seconds, *, include_undated, check_cancel):
    """Read a single ordered snapshot. HTML finishes this scan before any download."""
    conditions = ["s.stamp > 0"]
    params = []
    for operator, boundary in ((">=", start_seconds), ("<", end_seconds)):
        if boundary is not None:
            conditions.append(f"s.stamp {operator} ?")
            params.append(boundary)
    predicate = " AND ".join(conditions)
    if include_undated:
        predicate += " OR s.stamp = 0"
    with _own_timeline(source) as (db, where, owner):
        positions = _published_positions(db, where, owner, predicate, params)
        while True:
            check_cancel()
            batch = positions.fetchmany(MOMENTS_EXPORT_BATCH_SIZE)
            if not batch:
                return
            bodies = _bodies(db, batch)
            yield owner, [(tid, stamp, bodies[tid]) for tid, stamp in batch]


def _dated_page(db, where, owner, scope, day, before, limit):
    predicate = "s.stamp > 0"
    params = []
    if before:
        stamp, tid = before
        predicate += " AND (s.stamp, (s.tid < 0), s.tid) < (?, ?, ?)"
        params = [stamp, int(tid < 0), tid]
    positions = _published_positions(db, where, owner, predicate, params)
    if before:
        # The cursor pins the last returned timestamp and tie-breaking ID.
        # A newly published nearer day must not change a continuation.
        rows = _visible_rows(db, positions, owner, limit + 1)
    else:
        requested_day = (day - _EPOCH_DAY).days
        # Shift UTC by eight hours before comparing natural days. Day groups
        # retain the publication ordering of the query, newest first.
        groups = {key: list(items) for key, items in groupby(positions, lambda row: (row[1] + 8 * 3600) // 86400)}
        rows = []
        for candidate in sorted(groups, key=lambda key: (abs(key - requested_day), key)):
            rows = _visible_rows(db, groups[candidate], owner, limit + 1)
            if rows:
                older_positions = chain.from_iterable(positions for key, positions in groups.items() if key < candidate)
                rows.extend(_visible_rows(db, older_positions, owner, limit + 1 - len(rows)))
                break
    next_cursor = None
    if len(rows) > limit:
        tid, _, stamp = rows[limit - 1]
        next_cursor = f"{scope}.day.{day.isoformat()}.{stamp}.{tid}"
    return [_row(row) for row in rows[:limit]], next_cursor


def list_own_moments(source, *, limit=MOMENTS_PAGE_SIZE, cursor=None, target_date=None):
    if type(limit) is not int or not 1 <= limit <= MOMENTS_PAGE_SIZE:
        raise ValueError(f"朋友圈每页数量须为 1 至 {MOMENTS_PAGE_SIZE}")
    scope = account_reference(source.account, source.root)
    before = None
    date_position = None
    if cursor is not None:
        prefix, separator, value = cursor.partition(".")
        if prefix != scope or not separator:
            raise ValueError("朋友圈分页位置无效或读取账号已切换，请刷新")
        if value.startswith("day."):
            _, saved_date, stamp, last_tid = value.split(".")
            day = date.fromisoformat(saved_date)
            if (target_date and target_date != day) or not re.fullmatch("[1-9][0-9]{0,10}", stamp):
                raise ValueError("朋友圈日期或分页位置已更改，请重新定位")
            target_date = day
            date_position = int(stamp), _signed_tid(last_tid)
        else:
            if target_date is not None:
                raise ValueError("日期定位需要与所选日期对应的分页位置")
            before = _signed_tid(value)
    with _own_timeline(source) as (db, where, owner):
        if target_date is not None:
            return _dated_page(db, where, owner, scope, target_date, date_position, limit)
        sql = "SELECT t.tid, t.content" + where
        params = [owner]
        if before is not None:
            # All negative SQL integers represent uint64s newer than any
            # non-negative integer. Keyset pagination also survives new posts.
            sql += " AND (t.tid < ? OR t.tid >= 0)" if before < 0 else " AND t.tid >= 0 AND t.tid < ?"
            params.append(before)
        sql += " ORDER BY (t.tid < 0) DESC, t.tid DESC LIMIT ?"
        rows = db.execute(sql, (*params, limit + 1)).fetchall()
    items = [_row(row) for row in rows[:limit]]
    next_cursor = f"{scope}.{items[-1]['tid']}" if len(rows) > limit else None
    return items, next_cursor


def get_own_moment(source, tid):
    signed = _signed_tid(tid)
    with _own_timeline(source) as (db, where, owner):
        row = db.execute("SELECT t.tid, t.content" + where + " AND t.tid = ?", (owner, signed)).fetchone()
    return _row(row) if row else None


def moment_media_roots(source):
    """Enumerate only the account's month directories, never scan media files."""
    cache = source.root.parent / "cache"
    try:
        if not cache.is_dir() or cache != cache.resolve():
            return ()
        roots = (month / "Sns" for month in cache.iterdir()
                 if re.fullmatch(r"[0-9]{4}-(?:0[1-9]|1[0-2])", month.name))
        return tuple(path for path in roots if path.is_dir() and path == path.resolve())
    except OSError:
        return ()


@lru_cache(maxsize=256)
def _verified_type(path, digest, identity):
    # Cache by file identity and metadata, including changes during a write.
    with path.open("rb") as stream:
        head = stream.read(16)
        if head.startswith(b"\xff\xd8\xff"):
            media_type = "image/jpeg"
        elif head.startswith(b"\x89PNG\r\n\x1a\n"):
            media_type = "image/png"
        elif head.startswith((b"GIF87a", b"GIF89a")):
            media_type = "image/gif"
        elif head[:4] == b"RIFF" and head[8:12] == b"WEBP":
            media_type = "image/webp"
        elif head[4:8] == b"ftyp" and head[8:12] in {b"isom", b"iso2", b"avc1", b"mp41", b"mp42", b"M4V "}:
            media_type = "video/mp4"
        else:
            return None
        checksum = hashlib.md5(usedforsecurity=False)
        checksum.update(head)
        while chunk := stream.read(1024 * 1024):
            checksum.update(chunk)
        if checksum.hexdigest() != digest:
            return None
    stat = path.stat()
    return media_type if identity == (stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns) else None


def local_moment_media(source, kind, digest, *, cache_roots=None):
    """Return only an ordinary cached file matching the owned post's explicit MD5."""
    if kind not in {"image", "video"} or not isinstance(digest, str) or not re.fullmatch("[a-f0-9]{32}", digest):
        return None
    roots = moment_media_roots(source) if cache_roots is None else cache_roots
    cache = source.root.parent / "cache"
    directory = "Video" if kind == "video" else "Img"
    filenames = (digest[2:], digest[2:] + ".tmp") if kind == "video" else (digest[2:],)
    for root in roots:
        if root.parent.parent != cache or root.name != "Sns":
            continue
        for name in filenames:
            path = root / directory / digest[:2] / name
            try:
                if not path.is_file() or path != path.resolve():
                    continue
                stat = path.stat()
                identity = stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns
                mime = _verified_type(path, digest, identity)
                if mime and mime.startswith(kind + "/"):
                    return path, mime
            except OSError:
                continue
    return None
