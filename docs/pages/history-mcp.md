# 通过 MCP 查询本地群聊历史

工作台后端提供 Streamable HTTP 地址 `http://127.0.0.1:8000/mcp`。本机 DeepSeek Harness 和其他 MCP 客户端可以发现两项只读工具。先在工作台选定可读取的账号，再把工具请求绑定到该账号。

客户端通过 `POST` 发送 JSON-RPC 请求。该端点以 JSON 返回响应，支持 `initialize`、`tools/list`、`tools/call` 和 `ping`。[MCP Streamable HTTP 传输](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports)

可以先用合成账号运行 HTTP 调用，依次核对工具列表、结构化结果和下一页游标。[Agent 接入与合成群聊验证](./agent-tools#用合成群聊验证调用)

## 获取账号、群和成员 ID

- `GET /api/reader/local-accounts` 返回当前选择的 `selected.account_ref`。它标记这一份本机账号库。
- `GET /api/reader/history/conversations?kind=group` 返回群的 `items[].id`。
- `GET /api/reader/monitored-groups/{group_id}/members` 返回当前成员的 `id`。要查已退群成员，可以从已找到的历史消息获取 `sender.username`。

以上路径使用当前后端端口。初始化和查询需从同一台电脑的回环地址访问。

## 工具与参数

| 工具 | 必填参数 | 用途 |
| --- | --- | --- |
| `query_group_history` | `account_ref`、`group_id` | 查询指定群聊的历史消息。 |
| `query_group_member_history` | `account_ref`、`group_id`、`member_id` | 查询指定成员在指定群内的历史发言。用成员内部 ID 区分同名发言者。 |

两项工具都可以传 `start_ms`、`end_ms`、`limit` 和 `cursor`。时间为 Unix 毫秒，包含起点，排除终点。页大小默认 50，最多 100。首次省略 `cursor`，后续把 `next_cursor` 传回并沿用账号、群、成员和时间条件。

工具在 `structuredContent` 中返回 `account_ref`、`items`、`has_more` 和 `next_cursor`。消息含 `messageId`、`timestampMs`、`sender.username`、`sender.display_name`、`text`、`message_label` 和 `type_code`。消息按会话内位置从新到旧返回，同秒消息仍能用各自的 `messageId` 区分。查不到记录时 `items` 为空数组。最后一页的 `next_cursor` 为 `null`。

工具参数错误、读取失败或账号切换会通过 `isError` 和文字结果返回。切换账号后重新获取 `account_ref` 并从第一页查询。

## DeepSeek Harness 接入

把以下内容放入 DSH 的配置补丁，例如 `wechat-history.cordis.yml`，再运行 `dsh web --patch ./wechat-history.cordis.yml`。

```yaml
- insert:
    - id: wechat-history
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: wechat-history
        transport: streamable-http
        url: http://127.0.0.1:8000/mcp
        headers: {}
```

连接后使用 `mcp__wechat-history__query_group_history` 和 `mcp__wechat-history__query_group_member_history`。群内查某人发言的输入示例使用合成 ID，请按上面的接口取得实际 ID。

```json
{
  "account_ref": "000000000000000000000000",
  "group_id": "fixture-room@chatroom",
  "member_id": "fixture-member",
  "limit": 20
}
```

本地注册、输入校验和结构化结果可用回归测试核对。测试使用临时合成 SQLite 分库，经 FastAPI 验证 `initialize`、`tools/list`、`tools/call`、同秒分页、空结果和错误状态。

```powershell
.\.venv\Scripts\python.exe -m unittest tests.test_history_query_mcp
```
