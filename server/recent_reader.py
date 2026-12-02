"""Read the most recent messages across an account's local message shards."""

import hashlib
import heapq
import re
from itertools import chain

from .business_logs import business_operation, execute_business_sql
from .ciphertalk import SourceError
from .sqlcipher_reader import STRUCTURED_MESSAGE_FIELDS, SqlCipherReader


def _match_sessions(usernames, wanted):
    matches = {}
    for (name,) in usernames:
        if isinstance(name, str):
            digest = hashlib.md5(name.encode(), usedforsecurity=False).hexdigest()
            if digest in wanted:
                matches[digest] = name
                if len(matches) == len(wanted):
                    break
    return matches


def _shard_messages(source, path, limit):
    shard = path.stem
    shard_number = int(shard.rsplit("_", 1)[1])
    with source.open(path) as db:
        db.execute("BEGIN")
        tables = [row[0] for row in db.execute(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name GLOB 'Msg_*'"
        ) if re.fullmatch(r"Msg_[0-9a-fA-F]{32}", row[0])]
        columns = {}

        def candidates():
            # Keep only positions while comparing tables; fetch message bodies for the winners.
            for table in tables:
                fields = {row[1] for row in db.execute(f'PRAGMA table_info("{table}")')}
                columns[table] = fields
                sequence = "sort_seq" if "sort_seq" in fields else "create_time"
                for stamp, seq, local_id in execute_business_sql(db, f"""
                    SELECT create_time, {sequence}, local_id FROM "{table}"
                    ORDER BY create_time DESC, {sequence} DESC, local_id DESC LIMIT ?
                """, (limit,)):
                    yield (stamp, seq, shard_number, local_id, table)

        winners = heapq.nlargest(limit, candidates())
        if not winners:
            return []
        has_names = db.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='Name2Id' COLLATE NOCASE"
        ).fetchone()
        wanted = {position[-1][4:].lower() for position in winners}
        sessions = _match_sessions(execute_business_sql(db, "SELECT user_name FROM Name2Id"), wanted) if has_names else {}
        messages = []
        for position in winners:
            _, _, _, local_id, table = position
            fields = columns[table]
            content = "m.message_content"
            if "compress_content" in fields:
                content = "CASE WHEN length(m.message_content)>0 THEN m.message_content ELSE m.compress_content END"
            join = "LEFT JOIN Name2Id n ON n.rowid=m.real_sender_id" if has_names and "real_sender_id" in fields else ""
            sender = "n.user_name" if join else "NULL"
            msg_source = "m.source" if "source" in fields else "NULL"
            row = execute_business_sql(db, f"""
                SELECT m.local_id, m.local_type, m.create_time, {content} AS message_content,
                       {sender} AS user_name, {msg_source} AS message_source
                FROM "{table}" m {join} WHERE m.local_id=? LIMIT 1
            """, (local_id,), record_columns=("local_id", "local_type", "create_time", "user_name")).fetchone()
            if row is None:
                continue
            message = source.message(row, shard)
            digest = table[4:].lower()
            item = {
                "session_id": sessions.get(digest, ""), "session_hash": digest,
                "source_message_id": message["messageId"], "timestamp_ms": message["timestampMs"],
                "sender": message["sender"]["username"] or "", "text": message["text"],
                "direction": message["direction"],
                "type_code": message["type_code"],
                "message_label": message["message_label"],
                "is_system_notice": message["is_system_notice"],
                "kind": "image" if row["local_type"] & 0xFFFFFFFF == 3 else message["kind"],
            }
            for key in STRUCTURED_MESSAGE_FIELDS:
                if key in message:
                    item[key] = message[key]
            messages.append((position, item))
        return messages


def recent_messages(source: SqlCipherReader, limit: int) -> tuple[list[dict], list[str]]:
    with business_operation("history.recent", {"account": source.account, "limit": limit}) as op:
        items, warnings = _recent_messages(source, limit)
        op.result({"count": len(items), "items": items, "warnings": warnings})
        return items, warnings


def _recent_messages(source, limit):
    if not 1 <= limit <= 100:
        raise SourceError("最近消息条数必须在 1 至 100 之间")
    shards = sorted(path for path in (source.root / "message").glob("message_*.db")
                    if re.fullmatch(r"message_\d+\.db", path.name))
    if not shards:
        raise SourceError("未找到微信消息分库")
    best = []
    warnings = []
    readable = 0
    for path in shards:
        try:
            incoming = _shard_messages(source, path, limit)
        except SourceError as exc:
            warnings.append(f"{path.name}：{exc}")
            continue
        readable += 1
        best = heapq.nlargest(limit, chain(best, incoming), key=lambda item: item[0])
    if not readable:
        raise SourceError("没有可读的消息分库。" + "；".join(warnings))

    items = [item for _, item in best]
    session_names = {item["session_hash"]: item["session_id"] for item in items if item["session_id"]}
    missing = {item["session_hash"] for item in items} - session_names.keys()
    for relative, statement in (
        ("session/session.db", "SELECT username FROM SessionTable"),
        ("contact/contact.db", "SELECT username FROM contact"),
    ):
        path = source.root / relative
        if not missing or not path.is_file():
            continue
        try:
            with source.open(path) as db:
                matches = _match_sessions(execute_business_sql(db, statement), missing)
        except SourceError:
            continue
        session_names.update(matches)
        missing.difference_update(matches)
    for item in items:
        item["session_id"] = session_names.get(item["session_hash"], "")
    if missing:
        warnings.append("部分会话未匹配到会话 ID，已保留会话哈希与来源消息 ID。")
    return items, warnings
