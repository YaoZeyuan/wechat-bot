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
| 半年里谁发的网页最多？ | [统计消息](#summarize_group_messages) | 命中总数、分组计数和扫描范围 |

## 在 Apifox 中试调 {#apifox}

1. [启动微信工作台服务](../guide/getting-started)，确认目标群有聊天记录。按[账号、群和成员 ID 的获取方法](./mcp#arguments)准备实际值。
2. 在 Apifox 中新建 HTTP 请求，选择 `POST`，地址填 `http://127.0.0.1:8000/mcp`。端口以工作台「服务控制」显示的值为准。请求体选择 JSON，设置 `Content-Type: application/json`。
3. 首次连接按[接入指南](./mcp#example)发送 `initialize` 和 `notifications/initialized`，把协商的版本填入请求头 `MCP-Protocol-Version`。下列示例使用 `2025-11-25`。
4. 复制对应工具的完整请求体，替换虚构的 ID 和时间范围。也可以在已连接的 MCP 客户端中选中工具，只粘贴 `params.arguments` 内的对象。示例返回均节选自合成的 `result.structuredContent`，仅展示与查询有关的字段。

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

返回的 `item` 是原消息全文，`before` 和 `after` 分别按从旧到新的顺序排列，周边正文默认预览前 100 字。原消息单独计算，前后条数之和最多 100，后文最多 10 条。想再向前读时，可用 `before` 第一条的消息 ID 作为下一次的起点，将 `after` 设为 0，并沿用同一账号、群和截止时刻。

## 查找群成员 {#find_group_members}

<!-- mcp-reference: find_group_members -->

以下 JSON 是 `tools/call` 的 `params`。换成本机已选账号和目标群。结果保留同名候选，优先返回全名匹配项。若 `complete: false`，群成员名单在本机不完整，不能根据空结果判断其是否在群。

```json
{
  "name": "find_group_members",
  "arguments": {
    "account_ref": "0123456789abcdef01234567",
    "group_id": "test-room@chatroom",
    "query": "小林"
  }
}
```

## 搜消息 {#search_group_messages}

<!-- mcp-reference: search_group_messages -->

将 `kinds` 设为 `["system"]` 可以查本地留存的系统通知。下面示例从新到旧查看提到「小林」的通知。省略关键词可按类型浏览。几种类型之间任一匹配即可，时间、发言人、被 @ 的人等不同条件同时生效。正文、网页卡片和转发文字在解码后匹配。

```json
{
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
```

- 每条返回命中处附近的片段，最长 200 个 Unicode 码点。按 `messageId` 可以继续查原文。
- `coverage.complete` 表示已扫到当前查询末尾。每次最多处理 4,000 个候选，也有约 8 秒的扫描时间限制。即使本页没有命中，只要还有 `next_cursor`，就可以沿用同一组条件继续查。
- `coverage.start_ms`、`end_ms` 表示请求范围，`first_scanned_ms`、`last_scanned_ms` 表示本次考察候选的时间跨度。省略请求起点可以查到本机最早的数据。为保持翻页截止时间一致，建议显式传 `end_ms`。

## 统计消息 {#summarize_group_messages}

<!-- mcp-reference: summarize_group_messages -->

统计支持相同的筛选条件。省略 `group_by` 时返回匹配消息总数。指定 `group_by` 时，`groups` 可按发言人、消息类型或北京时间日期分组。以下示例统计指定时间内每名成员发布的网页消息，返回前五组。

```json
{
  "name": "summarize_group_messages",
  "arguments": {
    "account_ref": "0123456789abcdef01234567",
    "group_id": "test-room@chatroom",
    "kinds": ["link"],
    "start_ms": 1709251200000,
    "end_ms": 1711929600000,
    "group_by": "sender",
    "limit": 5
  }
}
```

- 一条消息计一次。分组列表受 `limit` 限制，`total_matches` 仍计入本次扫描全部命中。统计中的 `has_more` 表示还有未显示的分组，`coverage.complete` 表示扫描完整性。
- 仅按时间查总数时，直接在本群消息分片计数，无需扫描原文。其他统计每次最多扫描 50,000 条候选，也有约 8 秒的扫描时间限制。若 `coverage.complete: false`，总数和各组计数仅包含本次已查部分。可以缩小时间或筛选范围再查。
- 传 `estimate_chars: true` 可附带正文长度估计。`estimate_sample_count` 记录参与估算的命中条数。工具不会为估算向模型传正文。

## 检查预览边界 {#preview}

在测试群里选同一成员发出的 99、100、101 字三条文本消息。分别用两个历史工具传相同账号、群和时间范围，仅在成员查询中加 `member_id`。对照三条消息的 ID 和顺序，再将 `limit` 设为 1，逐页比较同一工具在不同预览长度下的游标。

| 每次请求的选项 | 三条消息返回的正文长度 | 三条消息的 `text_truncated` |
| --- | --- | --- |
| 省略预览选项 | 99、100、100 | `false`、`false`、`true` |
| `"preview_chars": 40` | 40、40、40 | `true`、`true`、`true` |
| `"full_text": true` | 99、100、101 | 全为 `false` |

把第三条的 ID 交给单条工具，核对 `item.text` 与全文模式中同一条的 `text` 一致。长度按 Unicode 码点计算，单个 🙂 占一个码点。组合表情可能包含多个码点。`text_truncated` 只反映本次 MCP 预览对已解析正文做的截取。

更多排错步骤见[错误处理](./mcp#errors)，编程接入可使用 [Node.js 客户端](./mcp#example)。
