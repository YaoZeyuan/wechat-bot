---
description: 用 Node.js 接入微信工作台的 MCP 工具。核对工作台读取账号，查询群历史，跨单聊和群聊批量检索本人发言，跟踪队列并按页取回原话。
---

# MCP 接入指南

先在 DSH 中[启动工作台服务并选择可读的本机账号](../guide/getting-started)。工作台能够读取的本机记录可离线查询，无需保持电脑微信登录。运行 [Node.js 示例](#example)可以测试客户端接入，也可以在 [MCP 工具参考](./mcp-tools)复制完整请求手动调试。

查群里不同成员说过什么，使用下表七项群聊工具。跨单聊和群聊查**当前账号本人**的发言，使用[批量查询](#batch)。

| 工具 | 用途 |
| --- | --- |
| [`query_group_history`](./mcp-tools#query_group_history) | 查询一个群的发言 |
| [`query_group_member_history`](./mcp-tools#query_group_member_history) | 只查询该群中指定成员的发言 |
| [`query_group_message`](./mcp-tools#query_group_message) | 按历史查询中的消息 ID 读取单条全文 |
| [`query_group_context`](./mcp-tools#query_group_context) | 以群内一条消息为中心查看原文和周边讨论 |
| [`find_group_members`](./mcp-tools#find_group_members) | 查本群的成员候选 |
| [`search_group_messages`](./mcp-tools#search_group_messages) | 按关键词、类型和时间找消息 |
| [`summarize_group_messages`](./mcp-tools#summarize_group_messages) | 查消息总数和分组计数 |

| 账号与批量查询工具 | 用途 |
| --- | --- |
| [`currentUser`](./mcp-tools#currentUser) | 传入空对象，取得工作台当前读取账号的引用和昵称 |
| [`list_my_conversations`](./mcp-tools#list_my_conversations) | 列出该账号可查询的单聊和群聊 |
| [`submit_queries`](./mcp-tools#submit_queries) | 批量提交按会话、时段和短语筛选的本人发言查询 |
| [`get_query_progress`](./mcp-tools#get_query_progress) | 查看本批进展与本机全部查询的并发、排队数量 |
| [`get_query_result`](./mcp-tools#get_query_result) | 分页取回各项统计与样例，或某一项的原话明细 |

::: warning 本机访问范围
服务只监听本机回环地址，核对连接来源、Host 和请求携带的 Origin。本机程序连接公开 MCP 无需插件令牌。MCP 只允许查询工作台当前选中的可读账号。除 `currentUser` 外，所有工具都要传入该账号的 `account_ref`。传入其他账号的引用会收到工具错误 `409`。需要切换账号时，请在工作台「账号与读取」中操作，再调用 `currentUser`。

接入程序可以查询本人在单聊和群聊里发过的内容。请让用户指定会话、日期和用途。若要把消息交给外部模型处理，请先征得授权，限制发送范围。查询可独立运行，无需开启群监听或连接发送手机。
:::

## 外部插件与工作台 Agent 的区别 {#scope}

外部插件以本机 `/mcp` 的 `tools/list` 为准。批量查询可以检索单聊中本人发出的内容。查看对方答复可以在工作台打开[聊天记录](../guide/history)。[岁末来信](../guide/year-end-letter)的发起、续写和信稿查看仅开放给工作台本人页面。公开 MCP 的调用范围限于查询，禁止执行任意 SQL 和发送微信消息。

下表以**群内提问**为例。若参考 Agent 调试日志编写请求，请查看「提交给 MCP 的参数」和工具原始返回值。

| 项目 | 外部插件调用 `/mcp` | 工作台 Agent 内部 |
| --- | --- | --- |
| 账号、群 | 七项群工具每次传 `account_ref` 和 `group_id` | 由运行时绑定到本轮账号和群 |
| 消息、成员 | 使用 `messageId` 和成员内部 ID | 模型可用本轮短编号，如 `#17`、`@2` |
| 时间 | 传 Unix 毫秒。省略可选的起止时间即可查询本机可读历史 | 运行时按技能限制范围，搜索和统计还可把 `period` 换算成时间参数 |
| 可用工具 | 以上两表的十二项 | 群内按技能开放工具，如 `read_skill`、`query_verification_context`、`read_query_result` 或 DSH 的 `web_search`、`web_fetch` |

例如，外部插件要补查引用前文，调用 [`query_group_context`](./mcp-tools#query_group_context) 并传入原消息 ID 和截止时间。直接把模型的 `#17` 或 `period` 发给 MCP 会导致参数校验失败。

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
const identity = await rpc('tools/call', { name: 'currentUser', arguments: {} })
const { account_ref } = identity.structuredContent
if (!account_ref) throw new Error('请在工作台选择可读取的账号')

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

`tools/list` 返回每个工具的 `inputSchema`，七项群聊工具还声明了 `outputSchema`。发送 `tools/call` 时，`params.name` 填工具名，`params.arguments` 按[各工具的参数表](./mcp-tools)构造。服务会拒绝多余的字段。

**已有客户端升级时请检查正文长度。** 两个历史工具的 `text` 现在默认每条预览 100 字。需要完整正文的调用方请传 `full_text: true`，同时省略 `preview_chars`。只需展开一条时，保留同一账号和群，把列表的 `messageId` 传给 `query_group_message` 的 `message_id`。

### 群和成员 ID 从哪里来

下列辅助查询使用本机 HTTP 接口，和 `/mcp` 共用端口。将 ID 放入路径时用 `encodeURIComponent` 编码，查询参数用 `URLSearchParams` 构造。

| 请求 | 读取字段 |
| --- | --- |
| `GET /api/reader/local-accounts` | `selected.account_ref` 表示工作台的读取选择。调用 MCP 时用 `currentUser` 获取当前引用 |
| `GET /api/reader/history/conversations?kind=group&account_ref=…` | `items[].id`。支持 `q` 搜索，按 `offset` 和 `limit` 翻页 |
| `GET /api/reader/monitored-groups/{group_id}/members?account_ref=…` | 返回数组，每个成员的 `id` 用于 `member_id` |

只知道群昵称时，可以直接调用 [`find_group_members`](./mcp-tools#find_group_members)，将核对过的 `items[].id` 用作成员历史的 `member_id`，或用作搜索和统计的 `sender`、`mentioned`。昵称可能重复或改变。查询过去的发言时，也可以使用消息里的 `sender.username`，前提是该字段有值。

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

- 两个历史工具的 `items` 从新到旧排列，默认为 50 条，每页最多 100 条。空数组表示该范围内没有可返回的记录。`sender.username`、`sender.display_name` 和 `message_label` 可能为 `null`。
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

## 先查总数，再核对一条通知 {#search-example}

例如要查「小林是谁邀请入群的」，可先统计群里的相关系统通知，再检查一条原文和前后发言。将最小客户端中 `else` 分支里的代码替换为下方片段，用群 ID 运行。把「小林」换成通知里可能出现的名称。

```js
const scope = { account_ref, group_id: input }
async function call(name, args) {
  if (!tools.some(t => t.name === name)) throw new Error('工具未注册 ' + name)
  const result = await rpc('tools/call', { name, arguments: { ...args, ...scope } })
  const data = result.structuredContent
  if (data.account_ref !== account_ref) throw new Error('账号不匹配')
  return data
}

const filters = { kinds: ['system'], keywords: ['小林', '邀请'], end_ms: Date.now() }
const stats = await call('summarize_group_messages', filters)
console.log(stats.coverage.complete ? '总命中数' : '已扫描部分的命中数', stats.total_matches)

let cursor = null
for (let i = 0; i < 3; i++) {
  const page = await call('search_group_messages', { ...filters, cursor, limit: 1 })
  cursor = page.next_cursor
  const hit = page.items[0]
  if (hit) {
    const context = await call('query_group_context', {
      message_id: hit.messageId, end_ms: filters.end_ms, before: 3, after: 3
    })
    console.table([...context.before, context.item, ...context.after],
      ['messageId', 'timestampMs', 'kind', 'text_truncated'])
    break
  }
  if (!cursor) break
}
if (cursor) console.log('仍有候选未查完，可沿用同一组条件继续搜索')
```

示例限制为最多三次搜索，只打印消息元数据。原通知全文在 `context.item.text`，核对其中的邀请方和被邀请方后再下结论。关键词命中不能证明成员身份。若群昵称变过、通知未保留或正文缺失，可按时间段只筛 `system`，说明能查到的范围。

搜索的 `next_cursor` 表示下一批待检查的位置，即使本页 `items` 为空也可能有下一页。统计不接受游标，请根据 [`coverage.complete` 和 `has_more`](./mcp-tools#summarize_group_messages) 分别判断统计是否完成、分组是否显示完全。

## 一次查多个会话里的本人发言 {#batch}

下面查本人在单聊和群聊中提过的「改期」或「延期」。先运行[最小客户端](#example)找到协议初始化的部分。保留 `const { account_ref } = identity.structuredContent` 和紧随其后的账号检查，把下面的代码接在它后面，替换原来的群历史分支。

首次运行时只需给脚本传一个会话名关键词。它会逐页找出同名候选。核对范围后再传会话 ID，单聊和群聊都可以选。示例取北京时间 2024 年 3 月的记录，默认只打印编号、状态和计数。

```js
async function batchCall(name, input) {
  const { structuredContent } = await rpc('tools/call', {
    name, arguments: { account_ref, ...input }
  })
  return structuredContent
}

async function* pages(name, args) {
  let cursor = 0
  while (true) {
    const page = await batchCall(name, { ...args, cursor })
    yield page
    if (page.next_cursor == null) break
    if (!Number.isSafeInteger(page.next_cursor) || page.next_cursor <= cursor) {
      throw new Error('分页位置无效')
    }
    cursor = page.next_cursor
  }
}

const sessionIds = process.argv.slice(3)
if (!sessionIds.length) {
  for await (const page of pages('list_my_conversations', {})) {
    console.table(page.items.filter(s => s.name.includes(input)), ['kind', 'id', 'name'])
  }
} else {
  const queries = sessionIds.map((session_id, i) => ({
    id: 'q' + i, session_id, start_ms: 1709222400000, end_ms: 1711900800000,
    terms: ['改期', '延期']
  }))
  const request_id = process.env.REQUEST_ID || crypto.randomUUID()
  console.log('本次请求号', request_id)
  const { batch_id } = await batchCall('submit_queries', { request_id, queries })
  console.log('后台批次号', batch_id)
  for (;;) {
    const { progress } = await batchCall('get_query_progress', { batch_id })
    console.log('本批及全局进度', progress)
    if (!progress.queued && !progress.running) break
    await new Promise(resolve => setTimeout(resolve, 2000))
  }
  for await (const page of pages('get_query_result', { batch_id })) {
    console.table(page.results, ['id', 'status', 'total', 'unknown', 'placeholders', 'error'])
  }
  for await (const page of pages('get_query_result', { batch_id, query_id: 'q0' })) {
    console.table(page.results[0].items, ['ref', 'time'])
  }
}
```

把脚本另存为 `batch.mjs`。先列出会话名中含「测试」的候选，再把后两个参数换成核对过的会话 ID。第一个参数在第二次运行时只为兼容示例开头的参数检查。

```powershell
node batch.mjs "测试"
node batch.mjs "测试" "fixture-friend" "test-room@chatroom"
```

提交和轮询返回 `batch_id` 与 `progress`。在批次仍可读取时，原样重发相同内容和 `request_id` 即可取回同一批次。脚本可用 PowerShell 的 `$env:REQUEST_ID` 指定之前打印的请求号。检查每个子查询的 `status`，保存成功结果。若有失败项，修复后只把失败项放进新请求，换一个 `request_id` 提交。

批量查询的队列、进度和结果只保存在本机服务内存中。服务重启或切换读取账号后，旧的 `batch_id` 失效。用 `currentUser` 核对账号后，若查旧批次收到 `404`，请重新提交查询，改用新返回的批次编号。

已结束的批次闲置 30 分钟后清理。缓存上限为 **128 MiB**，空间不足时优先回收已结束且最久未访问的批次。需要保存时请及时分页取回结果。完整请求体、每页限制和统计口径见[批量查询工具参考](./mcp-tools#submit_queries)。

## 错误处理 {#errors}

即使 HTTP 返回 `200`，仍需检查响应顶层的 `error` 和 `result.isError`。排查原有群聊工具时，可从响应头取 `X-Trace-ID`，在「运行日志」里查找对应的 `mcp.<工具名>` 记录。批量查询另请保留 `request_id` 和 `batch_id`，核对每个子查询的 `status` 和 `error`。

| 错误位置 | 处理方式 |
| --- | --- |
| HTTP `400`、`403` | 检查协议版本，以及客户端、Host 和 Origin 是否指向本机回环地址 |
| HTTP `405`、`413`、`415` | 使用 POST 发送 JSON，`/mcp` 请求体最多 2 MiB。直接在浏览器地址栏打开会发送 GET |
| `error.code` | `-32601` 表示方法未知，`-32602` 请检查参数对象或工具名 |
| `result.isError` | 从 `result.content[0].text` 读取原因。`404` 核对群和消息 ID，`409` 需核对账号和游标，`422` 检查输入与账号准备状态，`502` 回工作台验证本机读取情况 |
| 批次 `409` | 先核对 `currentUser`。批次还在执行时继续查进度。若同一 `request_id` 已用于其他内容，换一个新编号提交新查询 |
| 批次 `404`、`403` | 核对原账号、`batch_id` 和 `query_id`。批次已失效时重新提交。核对会话是否来自当前账号，限定在来信范围内的查询还要核对时间和原任务 |
| 批次 `429` | 排队过多时稍后重试。若提示缓存容量不足，缩短时间段、减少会话数或增加筛选短语，分批读取 |
