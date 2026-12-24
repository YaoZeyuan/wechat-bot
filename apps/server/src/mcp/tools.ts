import { MAX_CURSOR, MAX_TIMESTAMP, MCP_PAGE_SIZE } from '../reader/history-query.js'
import { messageGroups, messageKinds } from './group-insights.js'

const timestamp = { anyOf: [{ type: 'integer', minimum: 0, maximum: MAX_TIMESTAMP }, { type: 'null' }], default: null }
const groupParameters = {
  account_ref: { type: 'string', pattern: '^[0-9a-f]{24}$', description: '当前选中账号的引用，24 位小写十六进制。' },
  group_id: { type: 'string', minLength: 10, maxLength: 256, pattern: '@chatroom$', description: '群 ID，以 @chatroom 结尾。' },
}
export const DEFAULT_PREVIEW = 100
const parameters = {
  ...groupParameters,
  start_ms: { ...timestamp, description: '起点，Unix 毫秒，包含。' },
  end_ms: { ...timestamp, description: '终点，Unix 毫秒，不包含。' },
  limit: { type: 'integer', minimum: 1, maximum: MCP_PAGE_SIZE, default: 50, description: '每页条数，默认 50。' },
  cursor: { anyOf: [{ type: 'string', minLength: 1, maxLength: MAX_CURSOR }, { type: 'null' }], default: null, description: '下一页原样传回 next_cursor。' },
  preview_chars: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER, default: DEFAULT_PREVIEW, description: '每条 text 预览的 Unicode 码点数，默认 100。' },
  full_text: { type: 'boolean', default: false, description: '设为 true 时整页返回完整正文，请省略 preview_chars。' },
}
const optionalText = { type: ['string', 'null'] }
const itemSchema = {
  type: 'object',
  required: ['messageId', 'timestampMs', 'sender', 'text', 'text_truncated', 'message_label', 'type_code', 'kind'],
  properties: {
    messageId: { type: 'string' }, timestampMs: { type: 'integer' }, text: { type: 'string' },
    text_truncated: { type: 'boolean', description: '本次预览是否截短了 text。' },
    message_label: optionalText, type_code: { type: 'integer' }, kind: { type: 'string' },
    sender: {
      type: 'object', required: ['username', 'display_name'],
      properties: { username: optionalText, display_name: optionalText },
    },
  },
}
const outputSchema = {
  type: 'object',
  required: ['account_ref', 'items', 'has_more', 'next_cursor'],
  properties: {
    account_ref: { type: 'string' }, has_more: { type: 'boolean' }, next_cursor: optionalText,
    items: { type: 'array', items: itemSchema },
  },
}
const annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
const historyTools = [
  { name: 'query_group_history', description: '按群和可选时间范围读取历史消息，按最新页优先返回。', member: false },
  { name: 'query_group_member_history', description: '按内部成员 ID 读取指定群内的历史发言，按最新页优先返回。', member: true },
].map(({ name, description, member }) => ({
  name, description: description + ` 默认每条预览 ${DEFAULT_PREVIEW} 字，可按 messageId 调用 query_group_message 读取全文。`, inputSchema: {
    type: 'object', additionalProperties: false, required: member ? ['account_ref', 'group_id', 'member_id'] : ['account_ref', 'group_id'],
    properties: member ? { ...parameters, member_id: { type: 'string', minLength: 1, maxLength: 256, description: '群内成员的内部 ID。' } } : parameters,
  },
  outputSchema, annotations,
}))
export const messageIdPattern = /^((?:biz_)?message_\d{1,10}):(0|-?[1-9]\d{0,18})$/
const messageParameters = {
  ...groupParameters,
  message_id: { type: 'string', pattern: messageIdPattern.source, description: '原样填写历史列表中的 messageId。' },
}
const optionalNumber = { type: ['integer', 'null'] }
const insightParameters = {
  ...groupParameters,
  start_ms: parameters.start_ms,
  end_ms: parameters.end_ms,
  sender: { type: 'string', minLength: 1, maxLength: 256, description: '发言者的内部成员 ID。' },
  mentioned: { type: 'string', minLength: 1, maxLength: 256, description: '被这条消息 @ 的成员 ID。' },
  kinds: { type: 'array', minItems: 1, maxItems: messageKinds.length, items: { type: 'string', enum: messageKinds },
    description: '匹配其中任意消息类型。system 表示本群系统通知。' },
  keywords: { type: 'array', minItems: 1, maxItems: 8, items: { type: 'string', minLength: 1, maxLength: 100 },
    description: '在解码的正文、引用和合并转发内容中匹配。' },
  match: { type: 'string', enum: ['all', 'any'], default: 'all', description: '全部或任一关键词命中。' },
}
const scopeRequired = ['account_ref', 'group_id']
const insightLimit = { ...parameters.limit, default: 10, description: '最多返回多少项，默认 10。' }
const coverageSchema = {
  type: 'object',
  required: ['start_ms', 'end_ms', 'first_scanned_ms', 'last_scanned_ms', 'scanned_count', 'complete'],
  properties: {
    start_ms: optionalNumber, end_ms: optionalNumber,
    first_scanned_ms: optionalNumber, last_scanned_ms: optionalNumber,
    scanned_count: { type: 'integer' }, complete: { type: 'boolean' },
    stop_reason: { type: 'string', enum: ['page_limit', 'scan_limit', 'time_limit'] },
  },
  description: '请求时间范围、本次扫描实际覆盖的时间和候选数量。complete 表示该查询从本次起点查到末尾。直接计数时无需逐条扫描，实际时间和候选数字段不表示匹配总数。',
}
export const tools = [...historyTools, {
  name: 'query_group_message', description: '按同一账号和群的历史查询结果中的 messageId 读取单条完整消息。',
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['account_ref', 'group_id', 'message_id'],
    properties: messageParameters,
  },
  outputSchema: {
    type: 'object', required: ['account_ref', 'item'],
    properties: { account_ref: { type: 'string' }, item: itemSchema },
  },
  annotations,
}, {
  name: 'query_group_context', description: '按本群原消息读取全文及其前后消息预览。前后各自从旧到新，合计最多 100 条，不含原消息。',
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['account_ref', 'group_id', 'message_id', 'end_ms'],
    properties: {
      ...messageParameters,
      before: { type: 'integer', minimum: 0, maximum: 100, default: 10, description: '原消息前的条数。' },
      after: { type: 'integer', minimum: 0, maximum: 10, default: 10, description: '原消息后的条数。' },
      end_ms: { type: 'integer', minimum: 0, maximum: MAX_TIMESTAMP, description: '提问时刻，Unix 毫秒，不包含。' },
    },
  },
  outputSchema: {
    type: 'object', required: ['account_ref', 'item', 'before', 'after'],
    properties: {
      account_ref: { type: 'string' }, item: itemSchema,
      before: { type: 'array', items: itemSchema }, after: { type: 'array', items: itemSchema },
    },
  },
  annotations,
}, {
  name: 'find_group_members', description: '按本群的昵称、名称查找成员，保留同名候选。只查询本机的当前群成员名单。',
  inputSchema: {
    type: 'object', additionalProperties: false, required: [...scopeRequired, 'query'],
    properties: { ...groupParameters,
      query: { type: 'string', minLength: 1, maxLength: 100, description: '成员昵称或群昵称。' },
      limit: insightLimit,
    },
  },
  outputSchema: {
    type: 'object', required: ['account_ref', 'items', 'has_more', 'complete'],
    properties: {
      account_ref: { type: 'string' }, has_more: { type: 'boolean' }, complete: { type: 'boolean' },
      items: { type: 'array', items: { type: 'object', required: ['id', 'name', 'group_nickname'],
        properties: { id: { type: 'string' }, name: { type: 'string' }, group_nickname: { type: 'string' } } } },
    },
  },
  annotations,
}, {
  name: 'search_group_messages', description: '按关键词、类型、发言人、被提及者与时间组合搜索本群历史，返回有限的命中片段。',
  inputSchema: {
    type: 'object', additionalProperties: false, required: scopeRequired,
    properties: { ...insightParameters, limit: insightLimit, cursor: parameters.cursor,
      order: { type: 'string', enum: ['newest', 'oldest'], default: 'newest', description: '按会话历史顺序，从新或从旧向下读。' },
    },
  },
  outputSchema: {
    ...outputSchema,
    required: [...outputSchema.required, 'coverage'],
    properties: { ...outputSchema.properties, coverage: coverageSchema },
  },
  annotations,
}, {
  name: 'summarize_group_messages', description: '按与消息搜索相同的条件统计。可以只查总数，也可按发言人、类型或日期分组。',
  inputSchema: {
    type: 'object', additionalProperties: false, required: scopeRequired,
    properties: { ...insightParameters, limit: insightLimit,
      group_by: { type: 'string', enum: messageGroups, description: '省略时只统计总数。按日期分组时采用北京时间。' },
      estimate_chars: { type: 'boolean', default: false, description: '同时抽样估计匹配消息的正文长度。' },
    },
  },
  outputSchema: {
    type: 'object', required: ['account_ref', 'total_matches', 'has_more', 'coverage'],
    properties: {
      account_ref: { type: 'string' }, total_matches: { type: 'integer' }, distinct_senders: { type: 'integer' },
      coverage: coverageSchema, has_more: { type: 'boolean', description: '统计分组是否还有未返回的项。' },
      groups: { type: 'array', items: { type: 'object', required: ['key', 'label', 'count'],
        properties: { key: optionalText, label: { type: 'string' }, count: { type: 'integer' } } } },
      estimated_body_chars: { type: 'integer' }, estimate_sample_count: { type: 'integer' },
    },
  },
  annotations,
}]
