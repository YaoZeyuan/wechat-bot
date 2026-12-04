---
description: 查询两项本机只读 MCP 工具的参数、分页、返回值、报错与客户端配置。
---

# 群聊历史 MCP 参考

工作台向本机客户端提供两项只读工具。用 `query_group_history` 读指定群的发言，用 `query_group_member_history` 只读其中某位成员的发言。两者共享时间、分页和返回格式。第一次接入可以先[用合成群聊跑通一次查询](./agent-tools)。

## 连接地址

默认服务地址是 `http://127.0.0.1:8000/mcp`，传输方式为 Streamable HTTP。请求使用 `POST`、`Content-Type: application/json` 和 JSON-RPC 2.0，每个响应直接返回 JSON。用浏览器地址栏打开会发出 `GET` 并得到 HTTP `405`。

通过 DSH 使用时，先在「微信工作台」面板启动服务。如果更改了监听端口，将面板显示的本机地址加上 `/mcp`。同一 DSH 配置里的群聊 Agent 插件会自动使用工作台当前端口。

| 客户端动作 | 请求方法 | 返回 |
| --- | --- | --- |
| 协商协议 | `initialize` | `protocolVersion`、`capabilities` 和 `serverInfo` |
| 确认初始化 | `notifications/initialized`，省略 `id` | HTTP `202`，空响应体 |
| 获取工具定义 | `tools/list` | 每项工具的 `name`、`description`、`inputSchema` 和 `outputSchema` |
| 执行查询 | `tools/call`，在 `params` 中提供 `name` 和 `arguments` | 查询结果或工具错误 |
| 检查连接 | `ping` | 空对象 |

在初始化后的请求中，用 `MCP-Protocol-Version` 请求头传回协商结果。当前服务支持 `2025-11-25`、`2025-06-18`、`2025-03-26`。客户端须与工作台在同一台电脑上运行。

## 工具与参数

| `arguments` 字段 | JSON 类型 | 约定 |
| --- | --- | --- |
| `account_ref` | string，必填 | 当前选中账号的引用，24 位小写十六进制 |
| `group_id` | string，必填 | 完整群 ID，长 10–256 字符，以 `@chatroom` 结尾 |
| `member_id` | string，成员工具必填 | 成员内部 ID，长 1–256 字符。调用全群工具时省略 |
| `start_ms` | integer，可选 | 起点，包含该毫秒 |
| `end_ms` | integer，可选 | 终点，排除该毫秒。与起点同时提供时必须更晚 |
| `limit` | integer，可选 | 每页 1–100 条，默认 50 条 |
| `cursor` | string，可选 | 下一页传上一次的 `next_cursor`，最多 256 字符 |

时间使用 Unix 毫秒整数，范围为 `0` 至 `253402300799999`。例如查北京时间 2026 年 12 月 1 日，取当天 00:00 为起点，12 月 2 日 00:00 为终点，即可包含全天。整数请传 JSON 数字，额外字段会导致参数校验失败。

### 获取账号、群和成员 ID {#获取账号、群和成员-id}

在工作台选中可读账号。以下 HTTP 路径与 `/mcp` 共用后端端口。

| 要取的值 | HTTP 请求 | 读哪个字段 |
| --- | --- | --- |
| 当前账号引用 | `GET /api/reader/local-accounts` | `selected.account_ref` |
| 群 ID | `GET /api/reader/history/conversations?kind=group&account_ref=…` | `items[].id`。会话很多时，可用 `q` 按名称搜索，或用 `offset`、`limit` 翻页 |
| 成员 ID | `GET /api/reader/monitored-groups/{group_id}/members?account_ref=…` | 返回的数组中每一项的 `id` |

如果两名成员昵称相同，要按内部 ID 查询。对于已经退群的成员，可以从旧发言的 `sender.username` 取 ID。

## 返回值与分页

成功时读取 `result.structuredContent`。只处理文本的客户端也可从 `result.content[0].text` 得到同一页的 JSON 字符串。

| 字段 | 含义 |
| --- | --- |
| `account_ref` | 本次实际查询的账号引用 |
| `items` | 按群内消息位置从新到旧排列的消息数组。空数组表示当前范围没有记录 |
| `has_more` | `true` 表示还有更早的消息 |
| `next_cursor` | `has_more` 为 `true` 时返回下一页游标，末页为 `null` |

每条消息都有 `messageId`、`timestampMs`、`sender`、`text`、`kind`、`type_code` 和 `message_label`。读取普通文本可直接取 `text`。处理图片、引用等消息时，再看类型标签与附加结构。`message_label`、`sender.username` 和 `sender.display_name` 可能为 `null`。

例如 `message_0:7` 表示消息分库与库内编号。引用发言时，同时保留账号、群和这个 ID。同一秒可以有多条不同发言，下一页应使用服务端返回的游标，并沿用账号、群、成员和起止时间。要改查另一位成员或另一天，请从首页重新查询。

## 错误怎么读

先看 HTTP 状态，再看响应最外层的 `error`，最后看 `result.isError`。工具执行失败时 HTTP 可以是 `200`。

| 在哪里看到错误 | 含义与处理 |
| --- | --- |
| HTTP `400` / `403` | `400` 表示请求头里的协议版本不受支持。`403` 请检查客户端地址、Host 和浏览器 Origin 是否指向本机回环地址 |
| HTTP `413` / `415` | 请求体上限为 64 KiB，内容类型须为 `application/json` |
| 顶层 `error.code`、`error.message` | 检查 JSON、JSON-RPC 方法和工具名。例如未知工具名返回 `-32602` |
| `result.isError` 为 `true` | 在 `result.content[0].text` 读取具体原因。`409` 表示账号切换或游标条件变化，应重新取账号引用或从首页开始。`422` 检查参数。`502` 回工作台确认本次读取是否成功 |

要追查一次具体查询，可在运行日志里找 `history.query` 或 `history.member_query`。[查看运行日志](./runtime-observability)

## DeepSeek Harness 接入 {#deepseek-harness-接入}

在已安装 DeepSeek Harness（DSH）的电脑上，先启动工作台后端，再将下面的内容保存为 `wechat-history.cordis.yml`。若使用教程里的合成群聊，把端口改为 `8149`。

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

```powershell
dsh web --patch ./wechat-history.cordis.yml
```

客户端完成工具发现后，你会看到 `mcp__wechat-history__query_group_history` 和 `mcp__wechat-history__query_group_member_history`。把实际账号引用、群 ID 和问题一起交给客户端，即可检查它选择了哪个工具，以及回复引用了哪条消息。
