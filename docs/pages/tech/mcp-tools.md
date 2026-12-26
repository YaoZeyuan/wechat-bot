---
description: 在 Apifox 里试调微信工作台的十二项 MCP 工具。核对读取账号、跨单聊和群聊查本人发言、查进度与原话，按群找成员、消息和上下文。
---

# MCP 工具参考

| 想解决的问题 | 选择工具 | 返回内容 |
| --- | --- | --- |
| 工作台当前选中了哪个读取账号？ | [核对账号](#currentUser) | 当前账号引用和昵称 |
| 要查的单聊和群聊分别叫什么？ | [列出我的会话](#list_my_conversations) | 可查询会话的 ID、名称和类型 |
| 我在哪些会话谈过改期？ | [提交一批查询](#submit_queries) | 批次编号、查询进度 |
| 这一批还要等多久？ | [查看进度](#get_query_progress) | 本批完成数、执行数、排队数和本机服务的查询负载 |
| 每月提过几次？我当时的原话是什么？ | [取汇总或明细](#get_query_result) | 每项统计和样例，或一个子查询的分页明细 |
| 聚餐时间是大家怎么商量出来的？ | [查群消息](#query_group_history) | 群内各人的发言，保留对话顺序 |
| 一位群友昨天提过哪些具体安排？ | [查成员发言](#query_group_member_history) | 这个人在本群的发言 |
| 预览末尾还有什么要求？ | [读单条全文](#query_group_message) | 一条消息的正文、发言人、时间和类型 |
| 这句话前后在讨论什么？ | [查消息前后文](#query_group_context) | 原消息全文、前文和后文预览 |
| 群里叫小林的是哪位？ | [查找群成员](#find_group_members) | 匹配的本群成员候选 |
| 本群的系统通知有哪些？ | [搜消息](#search_group_messages) | 类型和关键词匹配的消息片段 |
| 上个月谁发的网页最多？ | [统计消息](#summarize_group_messages) | 命中总数、分组计数和扫描范围 |

## 在 Apifox 中试调 {#apifox}

1. [启动微信工作台服务](../guide/getting-started)，确认目标群有聊天记录。按[账号、群和成员 ID 的获取方法](./mcp#arguments)准备实际值。
2. 在 Apifox 中新建 HTTP 请求，选择 `POST`，地址填 `http://127.0.0.1:8000/mcp`。端口以工作台「服务控制」显示的值为准。请求体选择 JSON，设置 `Content-Type: application/json`。
3. 首次连接按下方示例分别发送 `initialize` 和 `notifications/initialized`。从初始化响应读取 `result.protocolVersion`，在后续请求头 `MCP-Protocol-Version` 中填入该值。下列示例使用 `2025-11-25`。
4. 复制对应工具的完整请求体，替换虚构的 ID 和时间范围。也可以在已连接的 MCP 客户端中选中工具，只粘贴 `params.arguments` 内的对象。示例返回均节选自合成的 `result.structuredContent`，仅展示与查询有关的字段。

::: details 展开初始化和工具发现的请求体
第一步，发送初始化请求。

```json
{
  "jsonrpc": "2.0",
  "id": "init",
  "method": "initialize",
  "params": {
    "protocolVersion": "2025-11-25",
    "capabilities": {},
    "clientInfo": { "name": "apifox-demo", "version": "1.0" }
  }
}
```

第二步，带上协商好的版本，发送不带 `id` 的通知。收到 HTTP `202` 和空响应体即可继续。

```json
{ "jsonrpc": "2.0", "method": "notifications/initialized", "params": {} }
```

第三步，确认 `result.tools` 中包含准备调用的工具。

```json
{ "jsonrpc": "2.0", "id": "list", "method": "tools/list", "params": {} }
```
:::

在工作台「账号与读取」选择能读取本机记录的账号。MCP 只查询这个账号，无需电脑微信保持登录。先调用 `currentUser`，把返回的 `account_ref` 传给其他工具。下方各时间范围均使用 Unix 毫秒，包含起点、排除终点。示例 ID 为虚构值。实际调用时从上一步的 `result.structuredContent` 取值替换。

## 核对工作台读取账号 {#currentUser}

**`currentUser`** 使用空参数对象。开始查询或在工作台切换读取账号后，先调用一次。

```json
{
  "jsonrpc": "2.0",
  "id": "me",
  "method": "tools/call",
  "params": { "name": "currentUser", "arguments": {} }
}
```

示例结果中的 `nickname` 便于核对。后续调用用 24 位小写十六进制的 `account_ref`。

```json
{ "account_ref": "0123456789abcdef01234567", "nickname": "小夏" }
```

本机程序无需额外令牌。若 `account_ref` 与工作台当前读取账号不一致，工具会返回 `409`。请检查响应中的 `result.isError` 和 `result.content[0].text`，在「账号与读取」核对账号后重新调用 `currentUser`。切换读取账号后旧批次失效，需要重新提交。[本机连接与账号范围](./mcp#scope)也适用于七项群聊工具。

## 列出我的会话 {#list_my_conversations}

**`list_my_conversations`** 要求 `account_ref`。可选的整数 `cursor` 从 0 起，每页最多 500 个本机会话。下一页把 `next_cursor` 原样传给 `cursor`，返回中省略该字段时结束。

```json
{
  "jsonrpc": "2.0",
  "id": "rooms",
  "method": "tools/call",
  "params": {
    "name": "list_my_conversations",
    "arguments": { "account_ref": "0123456789abcdef01234567", "cursor": 0 }
  }
}
```

单聊的 `kind` 是 `private`，群聊是 `group`。把选定的 `items[].id` 原样用作下一个工具的 `session_id`。会话目录按本机记录生成，具体时段里有没有本人发言要看查询结果。

```json
{
  "account_ref": "0123456789abcdef01234567",
  "items": [
    { "id": "fixture-friend", "name": "小林", "kind": "private" },
    { "id": "test-room@chatroom", "name": "测试群", "kind": "group" }
  ]
}
```

## 批量查询本人发言 {#submit_queries}

**`submit_queries`** 接收多项条件，每项查询一个会话。以下请求查询本人在北京时间 2024 年 3 月提到「改期」或「延期」的发言。开始和结束时间为 `[start_ms, end_ms)`，范围可按项单独填写。

```json
{
  "jsonrpc": "2.0",
  "id": "submit",
  "method": "tools/call",
  "params": {
    "name": "submit_queries",
    "arguments": {
      "account_ref": "0123456789abcdef01234567",
      "request_id": "fixture.march.01",
      "queries": [
        {
          "id": "q0", "session_id": "fixture-friend",
          "start_ms": 1709222400000, "end_ms": 1711900800000,
          "terms": ["改期", "延期"]
        },
        {
          "id": "q1", "session_id": "test-room@chatroom",
          "start_ms": 1709222400000, "end_ms": 1711900800000,
          "terms": ["改期", "延期"]
        }
      ]
    }
  }
}
```

| 字段 | 必填性 | 用法 |
| --- | --- | --- |
| `account_ref` | 必填 | 沿用本轮 `currentUser` 的值 |
| `request_id` | 必填 | 调用方指定。批次仍可读取时，同一账号用相同编号和查询内容重发会得到同一个批次。若同一编号对应的内容不同，返回 `409` |
| `queries` | 必填 | 每批 1 至 5,000 项。`/mcp` 整个 HTTP 请求体最多 **2 MiB**，过大时拆分请求，各用新的编号 |
| `queries[].id` | 必填 | 批内唯一。它和 `request_id` 均为 1 至 96 位，可用英文字母、数字、点、短横线、下划线、冒号 |
| `queries[].session_id` | 必填 | 取自会话列表。按同一会话拆时间段时，每项都要有单独的查询编号 |
| `queries[].start_ms`、`queries[].end_ms` | 必填 | 非负整数毫秒，结束必须晚于开始 |
| `queries[].terms` | 可选 | 最多 10 个短语，每个 1 至 100 字符。忽略大小写，正文包含任意一项即命中。省略或传空数组会查范围内本人的全部可读发言 |
| `task_id` | 可选 | 一般客户端省略。传入有效的来信范围编号时，查询限定在对应账号、获准会话和时间内的本机材料。范围失效时返回 `403` |

提交返回 `batch_id` 和 `progress`，结构与下一节一致。保留服务返回的 32 位小写十六进制 `batch_id` 供后续读取。JSON-RPC 顶层 `id` 用于配对单次请求和响应。

### 批次编号能用多久

查询队列、进度和结果只在本机服务内存中保存。服务重启或切换读取账号后，旧批次失效。已完成的批次闲置 30 分钟后清理。缓存上限为 128 MiB，容量不足时优先回收已完成且最久未访问的批次。

如果读取进度或结果时收到「批次已失效」的 `404`，重新调用 `currentUser` 核对账号，确认会话范围后用原查询条件重新提交。用新返回的 `batch_id` 从第一页开始读取。

## 查看批次进度 {#get_query_progress}

**`get_query_progress`** 要求 `account_ref` 和 `batch_id`。上一步提交后就能查。建议每隔几秒轮询一次。

```json
{
  "jsonrpc": "2.0",
  "id": "progress",
  "method": "tools/call",
  "params": {
    "name": "get_query_progress",
    "arguments": {
      "account_ref": "0123456789abcdef01234567",
      "batch_id": "0123456789abcdef0123456789abcdef"
    }
  }
}
```

假设本次两项查询里已有一项完成，另一项在排队。还有其他本机程序在查询，全局共排了八项。

```json
{
  "batch_id": "0123456789abcdef0123456789abcdef",
  "progress": {
    "total": 2, "succeeded": 1, "running": 0, "queued": 1, "failed": 0, "cancelled": 0,
    "active": 10, "queueDepth": 8, "limit": 10
  }
}
```

- **本批**　`total` 是子查询总数，等于 `queued`、`running`、`succeeded`、`failed`、`cancelled` 之和。子查询内部会分页，一项查完才计入成功。检查进度本身不占查询名额。
- **本机服务**　所有调用方共用 `limit` 个并发名额，当前上限为 10。`active` 是本机正在执行的查询数，`queueDepth` 是所有调用方的排队总数，已包含本批排队的部分。

看到本批 `running` 和 `queued` 都为零即可取结果。本机其他程序可能仍在排队。若收到「查询仍在执行」的 `409`，稍候再查本批进度。

## 取汇总和明细 {#get_query_result}

**`get_query_result`** 要求 `account_ref` 和 `batch_id`。按需添加 `query_id` 和 `cursor`。同一工具有两种翻页方式。

| 传入条件 | `results` 返回什么 | 每页上限 |
| --- | --- | --- |
| 省略 `query_id` | 按提交顺序返回子查询汇总，每项最多 4 条样例，每条正文截取开头 300 个 UTF-16 代码单元 | 100 项子查询 |
| 传 `query_id` | 只返回该项，在 `results[0].items` 中逐页取原话，省去样例的正文截取 | 500 条命中记录 |

两种方式首次均可省略 `cursor` 或传 `0`。收到数字 `next_cursor` 时，在同一模式下传回 `cursor`。汇总和单项明细各自从头开始翻，切换到另一项时也要重置游标。返回内容较长时一页可能更短，以 `next_cursor` 是否存在为准。

**先看汇总**

```json
{
  "jsonrpc": "2.0",
  "id": "summary",
  "method": "tools/call",
  "params": {
    "name": "get_query_result",
    "arguments": {
      "account_ref": "0123456789abcdef01234567",
      "batch_id": "0123456789abcdef0123456789abcdef"
    }
  }
}
```

合成结果中，单聊和群聊各找到一条。表内 `id` 对应提交时的子查询编号。

```json
{
  "batch_id": "0123456789abcdef0123456789abcdef",
  "progress": {
    "total": 2, "succeeded": 2, "running": 0, "queued": 0, "failed": 0, "cancelled": 0,
    "active": 0, "queueDepth": 0, "limit": 10
  },
  "results": [
    {
      "id": "q0", "status": "completed", "total": 1, "months": { "2024-03": 1 },
      "unknown": 0, "placeholders": 0, "scanned": 16,
      "items": [{ "ref": "M00000000000001", "time": 1710000000000, "text": "可以改期，我周六有空。" }]
    },
    {
      "id": "q1", "status": "completed", "total": 1, "months": { "2024-03": 1 },
      "unknown": 0, "placeholders": 0, "scanned": 20,
      "items": [{ "ref": "M00000000000002", "time": 1710000300000, "text": "我也同意延期。" }]
    }
  ]
}
```

**再读 `q0` 的原话**

```json
{
  "jsonrpc": "2.0",
  "id": "detail",
  "method": "tools/call",
  "params": {
    "name": "get_query_result",
    "arguments": {
      "account_ref": "0123456789abcdef01234567",
      "batch_id": "0123456789abcdef0123456789abcdef",
      "query_id": "q0", "cursor": 0
    }
  }
}
```

| 返回字段 | 统计口径 |
| --- | --- |
| `status`、`error` | 先确认每项是 `completed`。失败的子查询可能已有部分材料，查看错误原因，单独重提失败项 |
| `total`、`months` | 该项的本人命中消息数和按本地年月的计数。重叠时段可能反复命中同一条，跨项相加前要先核对范围 |
| `items[].ref`、`time`、`text` | 命中片段的引用编号、Unix 毫秒和文字。长消息可能分段，明细条数与原消息计数可能不同。用时间和原话回到工作台核对 |
| `unknown`、`placeholders` | 读取时不能确定作者的记录数、确认本人发出但缺可读正文的记录数。两者都不算本人原话命中 |
| `scanned` | 本项检查过的候选数。即使加了短语筛选，扫描量也可能大于命中量 |

七项群聊工具都要传 `account_ref` 和 `group_id`。以下参数表和可展开的输入与返回结构来自群聊工具定义。若用 Agent 日志对照，请先区分[公开参数与模型内部编号](./mcp#scope)。

::: tip 已有接入方如何继续读取完整正文
两个历史工具现在默认每条预览 **100 个 Unicode 码点**。若原客户端假定每条都是全文，请显式传 `"full_text": true` 并省略 `preview_chars`。只需核对某一句时，先看 `text_truncated`，为 `true` 时按该条的 `messageId` 取全文。预览仅截取 `text`，工作台的聊天记录页仍按原规则显示正文。
:::

## 查群消息 {#query_group_history}

<!-- mcp-reference: query_group_history -->

要弄清「明天十点」指哪场活动，先读当时同群其他人的发言。只关心某个人时，改用[成员历史](#query_group_member_history)。

下面查询一小时内的群消息。时间区间包含 `start_ms`，排除 `end_ms`。示例把预览缩到 6 字，便于观察截断标记。

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": {
    "name": "query_group_history",
    "arguments": {
      "account_ref": "0123456789abcdef01234567",
      "group_id": "test-room@chatroom",
      "start_ms": 1710000000000,
      "end_ms": 1710003600000,
      "preview_chars": 6,
      "limit": 2
    }
  }
}
```

合成返回中，最新一条只显示了开头。复制它的 `messageId` 可以[查看后半句](#query_group_message)。

```json
{
  "account_ref": "0123456789abcdef01234567",
  "items": [
    {
      "messageId": "message_0:2",
      "timestampMs": 1710000002000,
      "sender": { "username": "fixture-member", "display_name": "小林" },
      "kind": "text", "type_code": 1, "message_label": null,
      "text": "明天上午十点",
      "text_truncated": true
    },
    {
      "messageId": "message_0:1",
      "timestampMs": 1710000001000,
      "sender": { "username": "fixture-host", "display_name": "小齐" },
      "kind": "text", "type_code": 1, "message_label": null,
      "text": "聚餐几点？",
      "text_truncated": false
    }
  ],
  "has_more": false,
  "next_cursor": null
}
```

**继续查更早的记录**　当 `has_more` 为 `true`，把 `next_cursor` 原样填到下一次请求的 `cursor`。调整预览长度或改为全文不会移动分页位置。切换账号、群、成员或时间范围后，清空游标从头查询。若收到 `409`，先核对这几项。若收到 `422`，检查毫秒单位、起止顺序，以及是否在请求全文时又指定了预览长度。

## 查成员发言 {#query_group_member_history}

<!-- mcp-reference: query_group_member_history -->

想了解小林过去一周在本群提出了哪些安排时，用这个工具。想了解其他人是否接受了安排时，改查[同一时段的群消息](#query_group_history)。

示例查询七天内最近五条发言，每条最多预览 40 字。试调时换成该成员实际发过消息的时间段。

```json
{
  "jsonrpc": "2.0",
  "id": 2,
  "method": "tools/call",
  "params": {
    "name": "query_group_member_history",
    "arguments": {
      "account_ref": "0123456789abcdef01234567",
      "group_id": "test-room@chatroom",
      "member_id": "fixture-member",
      "start_ms": 1710000000000,
      "end_ms": 1710604800000,
      "limit": 5,
      "preview_chars": 40
    }
  }
}
```

合成返回中，小林这条发言短于 40 字。核对 `sender.username` 可确认发言人。

```json
{
  "account_ref": "0123456789abcdef01234567",
  "items": [
    {
      "messageId": "message_0:2",
      "timestampMs": 1710000002000,
      "sender": { "username": "fixture-member", "display_name": "小林" },
      "kind": "text", "type_code": 1, "message_label": null,
      "text": "明天上午十点集合，聚餐定在中午十二点。",
      "text_truncated": false
    }
  ],
  "has_more": false,
  "next_cursor": null
}
```

**结果为空**　`items: []` 表示查询范围内没有找到发言。先核对成员内部 ID 和毫秒时间，再放宽日期范围。使用群昵称可能漏查。缺少 `member_id` 会返回 `422`。成员查询的游标只能用于同一账号、群、成员和时间范围。

## 读单条全文 {#query_group_message}

<!-- mcp-reference: query_group_message -->

当一条预览只写到「明天上午十点」时，用这项工具核对完整安排。若整页都要读全文，在历史工具传 `full_text: true` 就能一次取回。

示例使用第一份结果里的 `messageId`，传参时字段名改为 `message_id`。必须沿用原来的账号和群，其他群可能有同号消息。

```json
{
  "jsonrpc": "2.0",
  "id": 3,
  "method": "tools/call",
  "params": {
    "name": "query_group_message",
    "arguments": {
      "account_ref": "0123456789abcdef01234567",
      "group_id": "test-room@chatroom",
      "message_id": "message_0:2"
    }
  }
}
```

合成返回中的 `item` 是单个对象。十点是集合时间，聚餐时间在后半句。

```json
{
  "account_ref": "0123456789abcdef01234567",
  "item": {
    "messageId": "message_0:2",
    "timestampMs": 1710000002000,
    "sender": { "username": "fixture-member", "display_name": "小林" },
    "kind": "text", "type_code": 1, "message_label": null,
    "text": "明天上午十点集合，聚餐定在中午十二点。",
    "text_truncated": false
  }
}
```

**未找到消息**　若 `result.isError` 为 `true` 且 `result.content[0].text` 显示 `404 当前群未找到这条消息`，请回到原群的历史列表核对 `messageId`。收到 `422` 时，检查是否传了额外的分页字段、是否保留完整的分库名前缀和编号。图片、语音等沿用工作台已有的类型与文字说明。

## 查消息前后文 {#query_group_context}

<!-- mcp-reference: query_group_context -->

把群历史返回的 `messageId` 填进 `message_id`，把提问时间填进 `end_ms`。以下示例查看原消息前后各 10 条，排除提问时刻及之后的消息。

```json
{
  "jsonrpc": "2.0",
  "id": 4,
  "method": "tools/call",
  "params": {
    "name": "query_group_context",
    "arguments": {
      "account_ref": "0123456789abcdef01234567",
      "group_id": "test-room@chatroom",
      "message_id": "message_0:2",
      "end_ms": 1710001000000,
      "before": 10,
      "after": 10
    }
  }
}
```

按 `before` → `item` → `after` 拼接即可还原讨论顺序。下例省略部分字段。群里在截止时间前没有后续发言，因此 `after` 为空。

```json
{
  "before": [{ "messageId": "message_0:1", "text": "聚餐几点？" }],
  "item": { "messageId": "message_0:2", "text": "明天上午十点集合，聚餐定在中午十二点。" },
  "after": []
}
```

- `item` 返回原消息全文。若原消息时间等于或晚于必填的 `end_ms`，会返回 `404`，请先核对截止时间。
- `before` 和 `after` 各自从旧到新，默认各取 10 条，周边正文固定预览前 100 字。前后合计最多 100 条，后文最多 10 条，原消息单独计算。要读前 100 条，请同时指定 `"before": 100, "after": 0`。
- 此工具不接受 `cursor`、`start_ms` 或预览选项。要继续向前读，可把 `before` 第一条的 `messageId` 作为新的 `message_id`，将 `after` 设为 0，并沿用同一账号、群和截止时间。

## 查找群成员 {#find_group_members}

<!-- mcp-reference: find_group_members -->

只知道昵称时，先查本机的当前群成员名单。查询会在群昵称、原昵称和显示名称里查找包含这段文字的候选，忽略大小写，完整匹配排在前面。

```json
{
  "jsonrpc": "2.0",
  "id": 5,
  "method": "tools/call",
  "params": {
    "name": "find_group_members",
    "arguments": {
      "account_ref": "0123456789abcdef01234567",
      "group_id": "test-room@chatroom",
      "query": "小林"
    }
  }
}
```

同名成员会分别返回。下例中应先核对具体是哪一位，再把相应的 `id` 传给[成员历史](#query_group_member_history)的 `member_id`。

```json
{
  "items": [
    { "id": "fixture-member", "name": "小林", "group_nickname": "小林" },
    { "id": "fixture-other", "name": "小林", "group_nickname": "" }
  ],
  "has_more": false,
  "complete": true
}
```

`complete: false` 表示本机缺少完整的当前名单，不能据此判断某人是否在群。`has_more: true` 表示候选数超过 `limit`，可缩小名称范围或将 `limit` 从默认 10 调高到最多 100。此工具不支持游标。查询已退群成员的历史发言时，可从过去的群消息核对 `sender.username`。

## 搜索和统计的筛选条件 {#filters}

[`search_group_messages`](#search_group_messages) 和 [`summarize_group_messages`](#summarize_group_messages) 使用相同的筛选规则。不同条件同时生效，未指定的条件不限制结果。要查全部类型或不限定关键词，请省略对应字段，空数组会返回 `422`。

| 条件 | 用法 |
| --- | --- |
| `start_ms`、`end_ms` | 都可省略。两者都传时，结束时间必须晚于开始时间 |
| `sender`、`mentioned` | 前者是发言人的内部 ID，后者是被微信实际 @ 的成员 ID。查文字中出现的名字请用 `keywords` |
| `keywords`、`match` | 1–8 个非空关键词，每个最多 100 个字符，忽略大小写做子串匹配。`all` 要求同一条消息中全部命中，`any` 只需命中一个 |
| `kinds` | 传 1–19 个下列类型值，匹配任意一个即可 |

| 消息类别 | `kinds` 可用值 |
| --- | --- |
| 文字、引用、合并转发、系统通知 | `text`、`quote`、`forwarded`、`system` |
| 图片、语音、视频、表情、文件 | `image`、`voice`、`video`、`emoji`、`file` |
| 网页、名片、小程序、视频号 | `link`、`contact_card`、`mini_program`、`channel_post` |
| 位置、共享位置、通话、红包、转账、其他 | `location`、`location_share`、`call`、`red_packet`、`transfer`、`other` |

关键词查找解码后的正文、文件名、链接和文章信息、引用及合并转发文字。同一条消息里的不同字段可以分别命中多个关键词，统计时仍只算一条。工具只检查本机已解析出的文字，不会打开外部网页或识别图片中的文字。

## 搜消息 {#search_group_messages}

<!-- mcp-reference: search_group_messages -->

以下示例从新到旧查看提到「小林」的系统通知。若要找最早的记录，可加 `"order": "oldest"`。省略关键词可按类型浏览。更多组合见[筛选条件](#filters)。

```json
{
  "jsonrpc": "2.0",
  "id": 6,
  "method": "tools/call",
  "params": {
    "name": "search_group_messages",
    "arguments": {
      "account_ref": "0123456789abcdef01234567",
      "group_id": "test-room@chatroom",
      "kinds": ["system"],
      "keywords": ["小林"],
      "end_ms": 1710001000000,
      "limit": 10
    }
  }
}
```

下例检查了三条候选，其中一条命中。系统通知的 `sender.username` 为空，邀请关系需要根据通知原文核对。

```json
{
  "items": [{
    "messageId": "message_0:0",
    "timestampMs": 1709999999000,
    "kind": "system",
    "text": "小齐邀请小林加入了群聊",
    "text_truncated": false,
    "missing_body": false
  }],
  "has_more": false,
  "next_cursor": null,
  "coverage": {
    "start_ms": null, "end_ms": 1710001000000,
    "first_scanned_ms": 1709999980000, "last_scanned_ms": 1709999999000,
    "scanned_count": 3, "complete": true
  }
}
```

- **核对原文**　片段最多 200 个 Unicode 码点，可能来自引用或转发内容。`text_truncated` 为真时请按 `messageId` [展开单条](#query_group_message)或[查前后文](#query_group_context)。若系统通知显示 `missing_body: true`，本机缺少正文。
- **继续搜索**　默认按 `newest` 从新到旧，每页默认 10 条，最多 100 条。只要 `next_cursor` 有值，即使本页 `items` 为空也可以继续。将它原样传入 `cursor`，保持账号、群、排序和[筛选条件](#filters)不变。建议首轮就固定 `end_ms`。
- **判断进度**　`coverage.complete` 为真表示从本页起点已查到末尾。`start_ms`、`end_ms` 是请求范围，`first_scanned_ms`、`last_scanned_ms` 是本次扫描候选中的最早和最晚时间。`scanned_count` 记录检查的候选条数，命中数看 `items.length`。
- **判断停止原因**　`coverage.stop_reason` 为 `page_limit` 表示已达到本页返回条数，`scan_limit` 表示已检查 4,000 条候选，`time_limit` 表示达到约 8 秒的扫描时限。后两种情况下，剩余范围可能还有命中。

## 统计消息 {#summarize_group_messages}

<!-- mcp-reference: summarize_group_messages -->

沿用[搜索的筛选条件](#filters)，省略 `group_by` 就能查总数。以下示例按发言人统计北京时间 2024 年 3 月的网页消息，最多列出五组。

```json
{
  "jsonrpc": "2.0",
  "id": 7,
  "method": "tools/call",
  "params": {
    "name": "summarize_group_messages",
    "arguments": {
      "account_ref": "0123456789abcdef01234567",
      "group_id": "test-room@chatroom",
      "kinds": ["link"],
      "start_ms": 1709222400000,
      "end_ms": 1711900800000,
      "group_by": "sender",
      "limit": 5
    }
  }
}
```

下例共命中七条网页消息，两位成员分别发布五条和两条。

```json
{
  "total_matches": 7,
  "distinct_senders": 2,
  "groups": [
    { "key": "fixture-member", "label": "小林", "count": 5 },
    { "key": "fixture-host", "label": "小齐", "count": 2 }
  ],
  "has_more": false,
  "coverage": { "scanned_count": 12, "complete": true }
}
```

| 想核对的内容 | 如何读返回值 |
| --- | --- |
| 匹配消息有几条 | 读取 `total_matches`。仅限定群和时间查总数时，服务直接计数，`scanned_count` 为 0，省略 `distinct_senders` |
| 谁发得最多 | `group_by: "sender"` 按条数降序排列，`key` 为成员 ID。系统和未知发言人分别分组，`key` 均为 `null`，不计入可识别的发言人数 `distinct_senders` |
| 哪类消息多、哪天发了多少 | `group_by: "kind"` 按条数降序，`group_by: "day"` 按北京时间日期升序 |
| 分组是否列完 | `has_more: true` 表示尚有分组未显示。`limit` 默认 10，最多 100，只影响显示的组数。统计不接受 `cursor` 或 `order` |
| 全部范围是否查完 | 先看 `coverage.complete`。除直接计数外，每次从新到旧最多检查 50,000 条候选，扫描时限约 8 秒。若未完成，计数和排名只代表已扫部分 |
| 正文大约有多长 | 传 `estimate_chars: true`，按最先命中的最多 64 条估算 `estimated_body_chars`。`estimate_sample_count` 是样本数。估算值按 Unicode 码点计算，实际阅读量要看调用方取回了哪些正文 |

若扫描未完成，可将原范围拆成互不重叠的时间段，逐段确认 `coverage.complete: true` 后累加 `total_matches`。同一个人可能在多个时间段发言，不能直接相加 `distinct_senders`。若要合并各段分组，还要确保每段 `has_more: false`。

## 检查预览边界 {#preview}

在测试群里选同一成员发出的 99、100、101 字三条文本消息。分别用两个历史工具传相同账号、群和时间范围，仅在成员查询中加 `member_id`。对照三条消息的 ID 和顺序，再将 `limit` 设为 1，逐页比较同一工具在不同预览长度下的游标。

| 每次请求的选项 | 三条消息返回的正文长度 | 三条消息的 `text_truncated` |
| --- | --- | --- |
| 省略预览选项 | 99、100、100 | `false`、`false`、`true` |
| `"preview_chars": 40` | 40、40、40 | `true`、`true`、`true` |
| `"full_text": true` | 99、100、101 | 全为 `false` |

把第三条的 ID 交给单条工具，核对 `item.text` 与全文模式中同一条的 `text` 一致。长度按 Unicode 码点计算，单个 🙂 占一个码点。组合表情可能包含多个码点。`text_truncated` 只反映本次 MCP 预览对已解析正文做的截取。

更多排错步骤见[错误处理](./mcp#errors)，编程接入可使用 [Node.js 客户端](./mcp#example)。
