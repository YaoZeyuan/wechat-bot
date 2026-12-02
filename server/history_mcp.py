"""Local Streamable HTTP endpoint for read-only history tools."""

import json
import re
from ipaddress import ip_address
from typing import Annotated

from fastapi import APIRouter, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from .ciphertalk import SourceError
from .history_query import HistoryQueryError, MAX_CURSOR_LENGTH, MAX_LIMIT, MAX_TIMESTAMP_MS


PROTOCOL_VERSIONS = ("2025-11-25", "2025-06-18", "2025-03-26")
MAX_REQUEST_BYTES = 64 * 1024
LOCAL_AUTHORITY = r"(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]{1,5})?"
Timestamp = Annotated[int, Field(ge=0, le=MAX_TIMESTAMP_MS)]


class GroupHistory(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    account_ref: str = Field(pattern=r"^[0-9a-f]{24}$", description="工作台当前读取账号的引用。")
    group_id: str = Field(min_length=10, max_length=256, pattern=r"@chatroom$",
                          description="会话的群 ID。")
    start_ms: Timestamp | None = Field(default=None, description="起点，Unix 毫秒，包含。")
    end_ms: Timestamp | None = Field(default=None, description="终点，Unix 毫秒，不包含。")
    limit: int = Field(default=50, ge=1, le=MAX_LIMIT, description="每页条数，默认 50。")
    cursor: str | None = Field(default=None, min_length=1, max_length=MAX_CURSOR_LENGTH,
                               description="上一页的 next_cursor。首次查询省略。")


class MemberHistory(GroupHistory):
    member_id: str = Field(min_length=1, max_length=256,
                           description="发言人的内部 ID。可查询已经退群的历史发言人。")


class Sender(BaseModel):
    username: str | None
    display_name: str | None


class HistoryMessage(BaseModel):
    model_config = ConfigDict(extra="allow")

    messageId: str = Field(description="稳定的来源消息 ID。")
    timestampMs: int
    sender: Sender
    text: str
    message_label: str | None
    type_code: int
    kind: str


class HistoryPage(BaseModel):
    account_ref: str
    items: list[HistoryMessage]
    has_more: bool
    next_cursor: str | None


TOOL_MODELS = {
    "query_group_history": (GroupHistory, "按群和可选时间范围读取历史消息，按最新页优先返回。"),
    "query_group_member_history": (MemberHistory, "按内部成员 ID 读取指定群内的历史发言，按最新页优先返回。"),
}


def history_tool_descriptions():
    return [{
        "name": name, "description": description,
        "inputSchema": model.model_json_schema(), "outputSchema": HistoryPage.model_json_schema(),
        "annotations": {"readOnlyHint": True, "destructiveHint": False, "openWorldHint": False},
    } for name, (model, description) in TOOL_MODELS.items()]


def _rpc(request_id, *, result=None, code=None, message=None):
    payload = {"jsonrpc": "2.0", "id": request_id}
    if code is None:
        payload["result"] = result
    else:
        payload["error"] = {"code": code, "message": message}
    return JSONResponse(payload, headers={"Cache-Control": "no-store"})


def _check_peer(request):
    # The dev server binds loopback. Also reject browser DNS rebinding and nonlocal origins.
    try:
        local_client = request.client and ip_address(request.client.host).is_loopback
    except ValueError:
        local_client = False
    origin = request.headers.get("origin")
    host = request.headers.get("host", "")
    if (not local_client or not re.fullmatch(LOCAL_AUTHORITY, host, re.I)
            or origin is not None and not re.fullmatch(r"https?://" + LOCAL_AUTHORITY, origin, re.I)):
        raise HTTPException(403, "MCP 仅接受本机回环请求")


def _tool_error(exc):
    status = getattr(exc, "status", getattr(exc, "status_code", None))
    message = getattr(exc, "detail", str(exc))
    return {"isError": True, "content": [{"type": "text", "text": f"{status} {message}" if status else str(message)}]}


async def _call_tool(query, params):
    name = params.get("name")
    if not isinstance(name, str) or name not in TOOL_MODELS:
        return None
    model, _ = TOOL_MODELS[name]
    try:
        values = model.model_validate(params.get("arguments", {})).model_dump()
    except ValidationError as exc:
        invalid = "、".join(".".join(str(field) for field in error["loc"]) or "arguments"
                            for error in exc.errors())
        raise HistoryQueryError(422, f"参数不符合工具输入约束：{invalid}") from None
    values["session_id"] = values.pop("group_id")
    page = await run_in_threadpool(query, **values)
    HistoryPage.model_validate(page)
    return {
        "content": [{"type": "text", "text": json.dumps(page, ensure_ascii=False)}],
        "structuredContent": page,
    }


def history_mcp_router(query):
    router = APIRouter(tags=["local history MCP"])

    @router.get("/mcp", include_in_schema=False)
    def mcp_events(request: Request):
        _check_peer(request)
        return Response(status_code=405, headers={"Allow": "POST", "Cache-Control": "no-store"})

    @router.post("/mcp")
    async def mcp(request: Request):
        _check_peer(request)
        protocol = request.headers.get("mcp-protocol-version")
        if protocol is not None and protocol not in PROTOCOL_VERSIONS:
            raise HTTPException(400, "MCP-Protocol-Version 不受支持")
        if request.headers.get("content-type", "").split(";")[0].lower() != "application/json":
            raise HTTPException(415, "MCP 请求需要 application/json")
        body = bytearray()
        async for chunk in request.stream():
            body.extend(chunk)
            if len(body) > MAX_REQUEST_BYTES:
                raise HTTPException(413, "MCP 请求超出大小限制")
        try:
            request_data = json.loads(body)
        except (ValueError, UnicodeError, RecursionError):
            return _rpc(None, code=-32700, message="JSON 解析失败")
        if (not isinstance(request_data, dict) or request_data.get("jsonrpc") != "2.0"
                or not isinstance(request_data.get("method"), str)):
            return _rpc(None, code=-32600, message="无效的 JSON-RPC 请求")
        request_id = request_data.get("id")
        if "id" not in request_data:
            return Response(status_code=202, headers={"Cache-Control": "no-store"})
        if type(request_id) not in (str, int):
            return _rpc(None, code=-32600, message="无效的请求 ID")
        method = request_data["method"]
        params = request_data.get("params", {})
        if not isinstance(params, dict):
            return _rpc(request_id, code=-32602, message="params 必须是对象")
        if method == "initialize":
            preferred_version = params.get("protocolVersion")
            return _rpc(request_id, result={
                "protocolVersion": preferred_version if preferred_version in PROTOCOL_VERSIONS else PROTOCOL_VERSIONS[0],
                "capabilities": {"tools": {"listChanged": False}},
                "serverInfo": {"name": "wechat-bot-history", "version": "1.0"},
            })
        if method == "ping":
            return _rpc(request_id, result={})
        if method == "tools/list":
            return _rpc(request_id, result={"tools": history_tool_descriptions()})
        if method == "tools/call":
            try:
                result = await _call_tool(query, params)
            except (HistoryQueryError, SourceError, HTTPException) as exc:
                return _rpc(request_id, result=_tool_error(exc))
            except ValidationError:
                return _rpc(request_id, code=-32603, message="历史查询结果不符合工具输出约束")
            if result is None:
                return _rpc(request_id, code=-32602, message="未知的工具名称")
            return _rpc(request_id, result=result)
        return _rpc(request_id, code=-32601, message="未知的 MCP 方法")

    return router
