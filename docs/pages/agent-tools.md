# 在本机 Agent 中调用工作台工具

本机后端默认监听 `http://127.0.0.1:8000`。Agent 可以通过 MCP 读取群聊历史，通过工作台 HTTP 接口查找账号、群和成员，通过用户插件预览生成文字、附件和操作清单。各入口均可在手机离线时验证。服务启动方式见[快速开始](./getting-started)。

| 要做的事 | 本机入口 |
| --- | --- |
| 查某群或某位成员的历史发言 | Streamable HTTP `POST /mcp` |
| 查当前读取账号、群和成员 ID | `/api/reader` 下的 HTTP 接口 |
| 预览指定插件的操作、报告和附件 | `POST /api/reader/user-plugins/{plugin_id}/preview` |

## 获取账号、群和成员 ID

1. 在工作台选中一个可读取的账号，调用 `GET /api/reader/local-accounts` 取 `selected.account_ref`。它是 24 位小写十六进制账号引用。
2. 调用 `GET /api/reader/history/conversations?kind=group&account_ref=<账号引用>`，取目标群的 `items[].id`。会话多时可通过 `offset` 和 `limit` 翻页。
3. 调用 `GET /api/reader/monitored-groups/{group_id}/members?account_ref=<账号引用>`，取成员条目的 `id`。已退群成员可从历史消息的 `sender.username` 获得。

群 ID 使用 `@chatroom` 结尾的完整值。成员查询使用内部 ID，可以区分同名成员。工作台切换账号后，重新获取这些 ID 并从第一页查询。

## MCP 工具调用

MCP 只接受本机回环连接。直接调用后端的 `/mcp`，默认端口为 8000。使用 `Content-Type: application/json` 发送 JSON-RPC 2.0 请求。客户端先调用 `initialize`，发送 `notifications/initialized`，再使用协商好的 `MCP-Protocol-Version` 请求头。当前接受 `2025-11-25`、`2025-06-18` 和 `2025-03-26`。通过 `tools/list` 获取工具的输入和输出结构，通过 `tools/call` 提交 `name` 和 `arguments`。后端直接以 JSON 响应，通知返回 HTTP 202。

| 工具 | 必填参数 | 查询范围 |
| --- | --- | --- |
| `query_group_history` | `account_ref`、`group_id` | 该账号的指定群聊 |
| `query_group_member_history` | `account_ref`、`group_id`、`member_id` | 该账号指定群聊内的一名成员 |

两项工具都支持 `start_ms`、`end_ms`、`limit` 和 `cursor`。时间使用 Unix 毫秒整数，包含起点，排除终点。页大小默认为 50，可设为 1–100。首页省略 `cursor`，下一页使用上一次返回的 `next_cursor`，沿用账号、群、成员和时间条件。

调用成功时读取 `result.structuredContent`。它包含 `account_ref`、`items`、`has_more` 和 `next_cursor`。`result.content[0].text` 也包含同一页的 JSON 字符串。每条消息含 `messageId`、`timestampMs`、`sender.username`、`sender.display_name`、`text`、`message_label`、`type_code` 和 `kind`，部分消息还附有引用等结构化字段。结果从新到旧排列，末页的 `next_cursor` 为 `null`。

引用发言时，保存 `account_ref`、`group_id` 和 `messageId`。`messageId` 形如 `message_0:7`，包含消息分库和库内编号，同一秒的多条消息仍可区分。分页游标应原样传回服务端。

工具执行失败时，HTTP 仍可返回 `200`。调用方可用 `result.isError` 判断失败，并从 `result.content[0].text` 读取原因。

| 返回结果 | 调用方处理 |
| --- | --- |
| `structuredContent.items` 为空数组 | 查询成功，该范围没有可读记录 |
| `result.isError: true`，提示 `409` | 读取账号或查询条件变动。重新获取账号引用，用当前条件从首页查询 |
| `result.isError: true`，提示 `422` | 核对字段类型、时间边界、页大小和游标 |
| `result.isError: true`，提示 `502` | 核对工作台的账号可读状态及错误详情 |
| 顶层 `error` | 核对 JSON-RPC 请求、方法与工具名 |
| HTTP `400`、`403`、`413`、`415` | 分别核对协议版本、是否从本机回环访问、请求体是否超过 64 KiB、请求内容类型 |

当前 MCP 工具范围是群聊历史查询。按单条消息 ID 查其前后文、违规和警告历史、向微信发送消息都需要单独接入。DeepSeek Harness 配置见[通过 MCP 查询本地群聊历史](./history-mcp#deepseek-harness-接入)。

## 接入审判 Agent

1. 从触发消息或预览配置确定本次审判的 `account_ref` 和 `group_id`。调用层将它们绑定到本次运行，并在执行历史查询前填入工具参数。
2. 用 `tools/list` 获取参数结构，把 `query_group_history` 和 `query_group_member_history` 注册给模型。模型根据线索选择工具、时间范围、成员 ID 和分页参数。
3. 用 `tools/call` 执行查询。把 `result.structuredContent` 作为工具结果交给模型的下一轮请求。查询失败时，将工具的错误交回调用层处理。
4. 判词引用发言时保留查询结果中的 `messageId`。程序可在本次运行取得的同一账号、同一群的资料中核对该 ID，再附到报告上。

插件预览的 `event.message_id` 标识触发事件，操作清单里的 `source_message_id` 引用该标识。`run_id` 是生成结果的批次 ID，对应 JSONL 中的 `batch_id`。

## 用合成群聊验证调用

在项目根目录启动只含合成数据的测试后端。示例使用独立端口 8149。

```powershell
.\.venv\Scripts\python.exe -c "import uvicorn; from tests.workspace_53_fixture import create_app; uvicorn.run(create_app(serve_frontend=False), host='127.0.0.1', port=8149)"
```

在另一终端运行。示例发现工具，获取合成账号引用，然后查询 `fixture@chatroom` 的最新一条发言。

```powershell
$backend = 'http://127.0.0.1:8149'
$protocol = '2025-11-25'
$headers = @{ Accept = 'application/json, text/event-stream' }

function Invoke-LocalMcp([hashtable] $request) {
    Invoke-RestMethod -Method Post -Uri "$backend/mcp" -Headers $headers `
        -ContentType 'application/json' -Body ($request | ConvertTo-Json -Depth 8)
}

$init = Invoke-LocalMcp @{
    jsonrpc = '2.0'
    id = 1
    method = 'initialize'
    params = @{
        protocolVersion = $protocol
        capabilities = @{}
        clientInfo = @{ name = 'local-smoke-test'; version = '1.0' }
    }
}
$headers['MCP-Protocol-Version'] = $init.result.protocolVersion
Invoke-LocalMcp @{ jsonrpc = '2.0'; method = 'notifications/initialized' } | Out-Null
$catalog = Invoke-LocalMcp @{ jsonrpc = '2.0'; id = 2; method = 'tools/list' }
$catalog.result.tools.name

$account = (Invoke-RestMethod "$backend/api/reader/local-accounts").selected.account_ref
$arguments = @{ account_ref = $account; group_id = 'fixture@chatroom'; limit = 1 }
$reply = Invoke-LocalMcp @{
    jsonrpc = '2.0'
    id = 3
    method = 'tools/call'
    params = @{ name = 'query_group_history'; arguments = $arguments }
}
if ($reply.error -or $reply.result.isError) { throw ($reply | ConvertTo-Json -Depth 8) }
$page = $reply.result.structuredContent
$page | ConvertTo-Json -Depth 8
```

工具列表应出现两项历史查询。首页应返回合成消息 `message_0:7`，正文是「生成回执」，且 `has_more` 为 `true`。将 `$page.next_cursor` 作为 `$arguments.cursor` 发出下一次请求，应得到更早一条，消息 ID 与首页不同。要验证成员查询，另起查询，使用 `query_group_member_history` 并传入 `member_id = 'two'`。

## 用 HTTP 预览插件输出

调用本机 `POST /api/reader/user-plugins/{plugin_id}/preview?group_id=<群ID>`，JSON 请求体提供 `account_ref`、触发文本 `text` 和本次预览的 UUID `preview_id`。合成后端已安装 `example_receipt`，可以用前面的 `$backend` 和 `$account` 执行这条预览。

```powershell
$previewBody = @{
    account_ref = $account
    text = '生成回执'
    preview_id = [guid]::NewGuid().ToString()
} | ConvertTo-Json
$preview = Invoke-RestMethod -Method Post `
    -Uri "$backend/api/reader/user-plugins/example_receipt/preview?group_id=fixture%40chatroom" `
    -ContentType 'application/json; charset=utf-8' -Body $previewBody
$preview.operations
```

触发匹配时，预览返回 `run_id`、`matched_trigger` 和有序 `operations`。示例返回一条文字和一份回执附件。用 `GET /api/reader/user-plugins/preview-runs/{run_id}/tasks.jsonl?account_ref=<账号引用>` 下载操作清单。附件以 `operations[].attachment.path` 替换路径中的 `tasks.jsonl`。触发词未命中时 `matched_trigger` 为 `null` 且 `operations` 为空。

预览会执行插件并写入本机预览目录。生成的操作可用于人工核对，正式发送由 Sender 处理。真实工作台的插件安装、配置和标准输入输出协议见[用户插件协议和示例](./workspace-plugins)。
