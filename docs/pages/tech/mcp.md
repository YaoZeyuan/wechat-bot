---
description: 用 Node.js 从本机微信工作台查询群聊和成员发言，了解 MCP 工具发现、参数、游标分页及错误处理。
---

# MCP 接入指南

先在 DSH 中[启动服务](../guide/getting-started)，确认「聊天记录」能打开目标群。要用 Apifox 手动查询，请到 [MCP 工具参考](./mcp-tools) 复制请求。要在插件里接入，可以直接运行下方的 Node.js 示例。

| 工具 | 用途 |
| --- | --- |
| [`query_group_history`](./mcp-tools#query_group_history) | 查询一个群的发言 |
| [`query_group_member_history`](./mcp-tools#query_group_member_history) | 只查询该群中指定成员的发言 |
| [`query_group_message`](./mcp-tools#query_group_message) | 按历史查询中的消息 ID 读取单条全文 |
| [`query_group_context`](./mcp-tools#query_group_context) | 以群内一条消息为中心查看原文和周边讨论 |
| [`find_group_members`](./mcp-tools#find_group_members) | 查本群的成员候选 |
| [`search_group_messages`](./mcp-tools#search_group_messages) | 按关键词、类型和时间找消息 |
| [`summarize_group_messages`](./mcp-tools#summarize_group_messages) | 查消息总数和分组计数 |

这些工具只读本机群聊数据。插件应由用户指定账号、群和用途。若要把消息交给外部模型处理，请先征得授权，将发送的内容限制在任务所需范围内。

## 确定服务地址

默认地址为 `http://127.0.0.1:8000/mcp`。如果端口发生变化，使用「服务控制」显示的实际端口。与工作台运行在同一个 DSH 实例的插件，可以在宿主端读取当前服务状态。

```js
const state = ctx.get('wechatWorkbench')?.status()
if (state?.status !== 'running' || !state.url) {
  throw new Error('请先在 DSH 的微信工作台启动本机服务')
}
const endpoint = new URL('/mcp', state.url)
```

工作台重启后应重新检查地址。仓库里的 `packages/group-chat/src/debug.ts` 展示了如何根据地址选择客户端，`packages/group-chat/src/mcp.ts` 提供了带超时和响应校验的实现。

## 运行一个最小客户端 {#example}

把下面的代码保存为 `history.mjs`，用 Node.js 24 在工作台所在的电脑上运行。只需内置的 `fetch`。示例在终端显示群名、内部 ID 或消息元数据，省略聊天正文。

```js
const [input, memberId] = process.argv.slice(2)
if (!input) throw new Error('请提供群名关键词或完整群 ID')
const port = Number(process.env.WECHAT_BOT_PORT || 8000)
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('请填写工作台实际监听的端口')
}
const base = 'http://127.0.0.1:' + port

async function request(path, options) {
  const res = await fetch(base + path, {
    ...options, redirect: 'error', signal: AbortSignal.timeout(12000)
  })
  if (!res.ok) throw new Error('HTTP ' + res.status)
  if (res.status !== 202) return res.json()
}

const headers = {
  'Content-Type': 'application/json',
  Accept: 'application/json, text/event-stream'
}
let sequence = 0
async function rpc(method, params = {}) {
  const id = method === 'notifications/initialized' ? undefined : ++sequence
  const reply = await request('/mcp', {
    method: 'POST', headers,
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params })
  })
  if (id === undefined) return
  if (reply.jsonrpc !== '2.0' || reply.id !== id) throw new Error('响应 ID 不匹配')
  if (reply.error) throw new Error(reply.error.message)
  if (reply.result.isError) throw new Error(reply.result.content[0].text)
  return reply.result
}

const init = await rpc('initialize', {
  protocolVersion: '2025-11-25',
  capabilities: {},
  clientInfo: { name: 'history-demo', version: '0.0.1' }
})
headers['MCP-Protocol-Version'] = init.protocolVersion
await rpc('notifications/initialized')
const { tools } = await rpc('tools/list')
const { selected } = await request('/api/reader/local-accounts')
const account_ref = selected?.account_ref
if (!account_ref) throw new Error('请在工作台选择可读账号')

if (!input.endsWith('@chatroom')) {
  const query = new URLSearchParams({ kind: 'group', account_ref, q: input })
  const { items } = await request('/api/reader/history/conversations?' + query)
  console.table(items, ['name', 'id'])
} else {
  const name = memberId ? 'query_group_member_history' : 'query_group_history'
  if (!tools.some(t => t.name === name)) throw new Error('工具未注册')
  const args = { account_ref, group_id: input, limit: 5 }
  if (memberId) args.member_id = memberId
  const result = await rpc('tools/call', { name, arguments: args })
  const page = result.structuredContent
  if (page.account_ref !== account_ref) throw new Error('账号不匹配')
  console.table(page.items, ['messageId', 'timestampMs', 'kind'])
  console.log('还有更早的消息', page.has_more)
}
```

在 PowerShell 里先按关键词找群，再用查到的群 ID 查询。下面的群和成员 ID 均为示例值，请替换成本机实际值。如果工作台使用其他端口，例如 `8123`，可先执行 `$env:WECHAT_BOT_PORT = '8123'`。

```powershell
node history.mjs "测试群"
node history.mjs "test-room@chatroom"
node history.mjs "test-room@chatroom" "fixture-member"
```

第一条命令列出匹配的群。第二条最多显示最近五条消息的编号、时间和类型。第三条只看指定成员的发言。业务代码可在 `page.items` 中读取具体内容。

## 请求与参数 {#arguments}

MCP 入口使用 HTTP `POST /mcp`、`Content-Type: application/json` 和 JSON-RPC 2.0。发送 `initialize` 后，将协商的版本写入 `MCP-Protocol-Version` 请求头。服务支持 `2025-11-25`、`2025-06-18` 和 `2025-03-26`。初始化通知 `notifications/initialized` 省略 `id`，服务返回 HTTP `202` 和空响应体。其余请求使用整数或字符串 ID。

`tools/list` 返回工具的 `inputSchema` 和 `outputSchema`。发送 `tools/call` 时，`params.name` 填工具名，`params.arguments` 按[各工具的参数表](./mcp-tools)构造。服务会拒绝多余的字段。

**已有客户端升级时请检查正文长度。** 两个历史工具的 `text` 现在默认每条预览 100 字。需要完整正文的调用方请传 `full_text: true`，同时省略 `preview_chars`。只需展开一条时，保留同一账号和群，把列表的 `messageId` 传给 `query_group_message` 的 `message_id`。

### 群和成员 ID 从哪里来

下列辅助查询使用本机 HTTP 接口，和 `/mcp` 共用端口。将 ID 放入路径时用 `encodeURIComponent` 编码，查询参数用 `URLSearchParams` 构造。

| 请求 | 读取字段 |
| --- | --- |
| `GET /api/reader/local-accounts` | `selected.account_ref` |
| `GET /api/reader/history/conversations?kind=group&account_ref=…` | `items[].id`。支持 `q` 搜索，按 `offset` 和 `limit` 翻页 |
| `GET /api/reader/monitored-groups/{group_id}/members?account_ref=…` | 返回数组，每个成员的 `id` 用于 `member_id` |

昵称可能重复或改变。查询过去的发言时，也可以使用消息里的 `sender.username`，前提是该字段有值。

## 响应与分页

成功时读取 `result.structuredContent`。只接收文本的客户端可解析 `result.content[0].text`，得到相同数据。历史工具返回 `items` 数组，单条查询返回 `item` 对象。下例节选一页合成结果，保留输出协议要求的字段。

```json
{
  "account_ref": "0123456789abcdef01234567",
  "items": [
    {
      "messageId": "message_0:2",
      "timestampMs": 1710000002000,
      "sender": { "username": "fixture-member", "display_name": "示例成员" },
      "kind": "text",
      "type_code": 1,
      "message_label": null,
      "text": "明天上午十点开会",
      "text_truncated": false
    }
  ],
  "has_more": false,
  "next_cursor": null
}
```

- `items` 从新到旧排列。空数组表示该范围内没有可返回的记录。`sender.username`、`sender.display_name` 和 `message_label` 可能为 `null`。
- `has_more` 为 `true` 表示还有更早的消息。末页的 `next_cursor` 为 `null`。
- 切换账号、群、成员或时间范围时，清空游标重新查询。分页位置由服务端计算，详见[跨分库分页](./implementation#pagination)。

要再读一页，把下面的代码放在上例 `else` 分支的最后一行、右花括号之前。

```js
if (page.has_more) {
  const older = await rpc('tools/call', {
    name,
    arguments: { ...args, cursor: page.next_cursor }
  })
  console.table(older.structuredContent.items, ['messageId', 'timestampMs', 'kind'])
}
```

## 错误处理 {#errors}

即使 HTTP 返回 `200`，仍需检查响应顶层的 `error` 和 `result.isError`。排查具体请求时，可从响应头取 `X-Trace-ID`，在「运行日志」里查找对应的 `mcp.<工具名>` 记录。

| 错误位置 | 处理方式 |
| --- | --- |
| HTTP `400`、`403` | 检查协议版本，以及客户端、Host 和 Origin 是否指向本机回环地址 |
| HTTP `405`、`413`、`415` | 使用 POST 发送 JSON，请求体最多 64 KiB。直接在浏览器地址栏打开会发送 GET |
| `error.code` | `-32601` 表示方法未知，`-32602` 请检查参数对象或工具名 |
| `result.isError` | 从 `result.content[0].text` 读取原因。`404` 核对群和消息 ID，`409` 需核对账号和游标，`422` 检查输入与账号准备状态，`502` 回工作台验证本机读取情况 |
