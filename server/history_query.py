"""Bounded account-scoped history queries shared by the workbench and MCP."""

import base64
import binascii
import hashlib
import json
import re
from dataclasses import dataclass

from .business_logs import business_operation
from .ciphertalk import SourceError


MAX_LIMIT = 100
MAX_TIMESTAMP_MS = 253_402_300_799_999
MAX_CURSOR_LENGTH = 256


@dataclass
class HistoryQueryError(Exception):
    status: int
    message: str

    def __str__(self):
        return self.message


def _cursor_context(parameters):
    encoded = json.dumps(parameters, ensure_ascii=False, separators=(",", ":")).encode()
    return hashlib.sha256(encoded).hexdigest()


def _encode_cursor(scope, position):
    encoded = json.dumps([scope, *position], separators=(",", ":")).encode()
    return base64.urlsafe_b64encode(encoded).decode().rstrip("=")


def _decode_cursor(cursor, scope):
    if not 1 <= len(cursor) <= MAX_CURSOR_LENGTH or not re.fullmatch(r"[A-Za-z0-9_-]+", cursor):
        raise HistoryQueryError(422, "分页游标格式无效")
    try:
        decoded = base64.urlsafe_b64decode(cursor + "=" * (-len(cursor) % 4))
        previous_scope, ordering, local_id, shard = json.loads(decoded)
    except (UnicodeError, ValueError, TypeError, binascii.Error):
        raise HistoryQueryError(422, "分页游标格式无效") from None
    if (not all(type(value) is int and -(2**63) <= value < 2**63 for value in (ordering, local_id))
            or not isinstance(shard, str) or not re.fullmatch(r"message_\d+", shard)):
        raise HistoryQueryError(422, "分页游标格式无效")
    if previous_scope != scope:
        raise HistoryQueryError(409, "账号、会话或查询条件已变化，请重新查询")
    return ordering, local_id, shard


def query_history(source, *, account_ref, current_account_ref, session_id, member_id=None,
                  start_ms=None, end_ms=None, limit=50, cursor=None, verify_account=None, max_limit=MAX_LIMIT):
    """Return a newest-first page of visible messages; timestamps use a half-open range."""
    parameters = {
        "account_ref": account_ref, "session_id": session_id, "member_id": member_id,
        "start_ms": start_ms, "end_ms": end_ms, "limit": limit, "cursor": cursor,
    }
    with business_operation("history.member_query" if member_id else "history.query", parameters) as operation:
        if current_account_ref != account_ref:
            raise HistoryQueryError(409, "当前读取账号已切换，请重新获取账号引用")
        if not 1 <= len(session_id) <= 256:
            raise HistoryQueryError(422, "会话 ID 无效")
        if member_id is not None and (not session_id.endswith("@chatroom") or not 1 <= len(member_id) <= 256):
            raise HistoryQueryError(422, "成员查询需要提供群 ID 和成员 ID")
        if type(limit) is not int or not 1 <= limit <= max_limit:
            raise HistoryQueryError(422, f"每页条数必须在 1 到 {max_limit} 之间")
        for value in (start_ms, end_ms):
            if value is not None and (type(value) is not int or not 0 <= value <= MAX_TIMESTAMP_MS):
                raise HistoryQueryError(422, "起止时间必须为有效的 Unix 毫秒整数")
        if start_ms is not None and end_ms is not None and start_ms >= end_ms:
            raise HistoryQueryError(422, "结束时间必须晚于开始时间")
        scope = _cursor_context((account_ref, session_id, member_id, start_ms, end_ms))
        before = _decode_cursor(cursor, scope) if cursor is not None else None
        # SQLite's message times are seconds. Ceil both bounds to keep [start_ms, end_ms).
        time_range = tuple((value + 999) // 1000 if value is not None else None for value in (start_ms, end_ms))
        try:
            result = source.history(
                session_id, time_range=time_range, member_id=member_id, limit=limit,
                before=before, include_position=True,
            )
        except SourceError as exc:
            raise HistoryQueryError(502, str(exc)) from None
        if verify_account is not None and verify_account() != account_ref:
            raise HistoryQueryError(409, "当前读取账号已切换，请重新获取账号引用")
        last_position = None
        for item in result["items"]:
            last_position = item.pop("_position")
        result["account_ref"] = account_ref
        result["next_cursor"] = _encode_cursor(scope, last_position) if result["has_more"] else None
        operation.result(result)
        return result
