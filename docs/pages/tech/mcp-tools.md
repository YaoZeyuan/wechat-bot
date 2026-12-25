---
description: 在 Apifox 里试调微信工作台的只读 MCP 工具。查找成员、筛选和统计群消息、展开单条全文，附请求、响应、参数与排错示例。
---

# MCP 工具参考

| 想解决的问题 | 选择工具 | 返回内容 |
| --- | --- | --- |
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

每项工具都要传当前读取账号的 `account_ref` 和一个群的 `group_id`。时间使用 Unix 毫秒，包含起点、排除终点。各节的参数表与可展开的输入、返回结构来自服务端的工具定义。若用 Agent 日志对照，请先区分[公开参数与模型内部编号](./mcp#scope)。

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
