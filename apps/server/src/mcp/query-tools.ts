import { MAX_TIMESTAMP } from '../reader/history-query.js'

const reference = { type: 'string', pattern: '^[0-9a-f]{24}$', description: 'currentUser 返回的工作台当前读取账号引用' }
const batch = { type: 'string', pattern: '^[0-9a-f]{32}$' }
const instant = { type: 'integer', minimum: 0, maximum: MAX_TIMESTAMP }
const request = { type: 'string', pattern: '^[A-Za-z0-9_.:-]{1,96}$' }
const session = { type: 'string', minLength: 1, maxLength: 256 }
const query = {
  type: 'object', additionalProperties: false, required: ['id', 'session_id', 'start_ms', 'end_ms'],
  properties: {
    id: request, session_id: session, start_ms: instant, end_ms: instant,
    terms: { type: 'array', maxItems: 10, items: { type: 'string', minLength: 1, maxLength: 100 } },
  },
}
const paging = { type: 'integer', minimum: 0 }
const tools = [
  ['currentUser', '获取工作台当前选中的读取账号引用和昵称。支持已准备好的离线历史记录。', {}, []],
  ['list_my_conversations', '列出工作台当前读取账号可查询的单聊和群聊，返回 id、name 和 kind。', {
    account_ref: reference, cursor: paging,
  }, ['account_ref']],
  ['submit_queries', '批量查询本人发言。每项分别指定会话、毫秒时间范围（左闭右开）、可选的任一短语命中。返回后台批次号和进度。', {
    account_ref: reference, request_id: request, task_id: batch,
    queries: { type: 'array', minItems: 1, maxItems: 5000, items: query },
  }, ['account_ref','request_id','queries']],
  ['get_query_progress', '查看后台批次进展和全局并发、排队数。', {
    account_ref: reference, batch_id: batch,
  }, ['account_ref','batch_id']],
  ['get_query_result', '取回汇总、月份分布和原话样例。传 query_id 后分页取回该项全部命中原话。', {
    account_ref: reference, batch_id: batch, query_id: request, cursor: paging,
  }, ['account_ref','batch_id']],
] as const

export const queryTools = tools.map(([name, description, properties, required]) => ({
  name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
}))
