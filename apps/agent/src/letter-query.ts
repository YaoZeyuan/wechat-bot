import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { mcpClient } from './history.js'
import type { AgentTool } from './contracts.js'

export interface LetterProgress { type: string; label: string; data: unknown }
export type LetterOptions = { base?: string; onProgress?: (event: LetterProgress) => void }
type Query = { id: string; session_id: string; start_ms: number; end_ms: number; terms: string[] }
type Hit = { ref: string; time: number; text: string }

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function queryBinding(raw: unknown) {
  if (!record(raw) || typeof raw.account_ref !== 'string' || typeof raw.task_id !== 'string'
      || typeof raw.start_ms !== 'number' || !Number.isSafeInteger(raw.start_ms)
      || typeof raw.end_ms !== 'number' || !Number.isSafeInteger(raw.end_ms) || raw.start_ms >= raw.end_ms
      || !Array.isArray(raw.sessions)) throw new Error('本轮信件的资料范围无效，请重新预览')
  const sessions = new Map<string, string>()
  for (const item of raw.sessions) {
    if (!record(item) || typeof item.ref !== 'string' || typeof item.id !== 'string'
        || !/^C[0-9a-f]+$/.test(item.ref) || !item.id || sessions.has(item.ref)) throw new Error('本轮会话范围缺失或重复')
    sessions.set(item.ref, item.id)
  }
  return { account: raw.account_ref, task: raw.task_id, start: raw.start_ms, end: raw.end_ms, sessions }
}

type Scope = ReturnType<typeof queryBinding>

// 只接收当次任务中的会话短编号。账号、发起时刻和原微信会话由本机固定。
function bind(args: Record<string, unknown>, scope: Scope): Query[] {
  if (Object.keys(args).some(key => key !== 'queries') || !Array.isArray(args.queries)
      || !args.queries.length || args.queries.length > 5000) throw new Error('请一次提供 1–5000 项查询')
  const names = new Set<string>()
  return args.queries.map(row => {
    if (!record(row) || Object.keys(row).some(k => !['id', 'conversation', 'start_ms', 'end_ms', 'terms'].includes(k))) {
      throw new Error('请只填写编号、会话短编号、时间和检索词')
    }
    const { id, conversation, start_ms = scope.start, end_ms = scope.end, terms = [] } = row
    const session = typeof conversation === 'string' && scope.sessions.get(conversation)
    if (!session) throw new Error('该会话不在本次阅读范围里，请使用输入资料里的 C 编号')
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,48}$/.test(id) || names.has(id)) throw new Error('查询 ID 无效或重复')
    names.add(id)
    if (typeof start_ms !== 'number' || !Number.isSafeInteger(start_ms) || start_ms < scope.start
        || typeof end_ms !== 'number' || !Number.isSafeInteger(end_ms) || end_ms > scope.end || start_ms >= end_ms) {
      throw new Error('查询时间超出本次回顾范围')
    }
    if (!Array.isArray(terms) || terms.length > 10
        || terms.some(t => typeof t !== 'string' || !t.trim() || t.length > 100)) throw new Error('最多填 10 个检索短语，每项 1–100 字')
    return { id, session_id: session, start_ms, end_ms, terms }
  })
}

const tool = {
  name: 'query_my_exchanges',
  description: '通过本机微信工作台 MCP 在本封信允许的会话中并行查找原话。一个会话一项查询，可以同时查多项。自动排队、回报进度、返回有出处的命中预览。返回值为 JSON 文本。',
  parameters: {
    type: 'object', additionalProperties: false, required: ['queries'],
    properties: {
      queries: {
        type: 'array', minItems: 1, maxItems: 5000,
        items: {
          type: 'object', additionalProperties: false, required: ['id', 'conversation'],
          properties: {
            id: { type: 'string', description: '本次调用内唯一的短编号，由字母、数字、下划线或连字符组成，例如 q1。' },
            conversation: { type: 'string', description: '资料里对应的 C 开头会话 ref。' },
            start_ms: { type: 'integer', description: '起点 Unix 毫秒，包含。默认本次回顾起点。' },
            end_ms: { type: 'integer', description: '终点 Unix 毫秒，不含。默认本次回顾终点。' },
            terms: { type: 'array', items: { type: 'string' }, maxItems: 10, description: '用来补查的短语，每个最多 100 字。' },
          },
        },
      },
    },
  },
}

function counters(progress: unknown) {
  if (!record(progress)) throw new Error('微信工作台缺少批次进度')
  const { total, queued = 0, running = 0, succeeded = 0, failed = 0, cancelled = 0, active = 0, queueDepth = 0, limit = 0 } = progress
  for (const number of [total, queued, running, succeeded, failed, cancelled, active, queueDepth, limit]) {
    if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 0) throw new Error('微信工作台批次进度无效')
  }
  return { total: Number(total), queued: Number(queued), running: Number(running), succeeded: Number(succeeded),
    failed: Number(failed), cancelled: Number(cancelled), active: Number(active), queueDepth: Number(queueDepth), limit: Number(limit) }
}

export function letterQuery(raw: unknown, options: LetterOptions, parent: AbortSignal, sources: Map<string, Hit>): AgentTool | undefined {
  if (!options.base || !raw) return
  const scope = queryBinding(raw)
  const client = mcpClient(options.base, parent)
  let ready: Promise<unknown> | undefined
  async function runBatch(queries: Query[], signal: AbortSignal) {
    const account = await client.call('currentUser', {}, signal)
    if (account.account_ref !== scope.account) throw new Error('读取账号已经切换，请恢复写信时所选的账号')
    const submitted = await client.call('submit_queries', {
      account_ref: scope.account, task_id: scope.task, request_id: randomUUID().replaceAll('-', ''), queries,
    }, signal)
    if (typeof submitted.batch_id !== 'string' || !submitted.batch_id) throw new Error('微信工作台未返回批次编号')
    const binding = { account_ref: scope.account, batch_id: submitted.batch_id }
    let previous = ''
    let progress = counters(submitted.progress)
    while (true) {
      signal.throwIfAborted()
      const done = progress.succeeded + progress.failed + progress.cancelled
      const marker = JSON.stringify(progress)
      if (previous !== marker) {
        options.onProgress?.({ type: 'mcp_progress', label: '微信检索 · 已完成 ' + done + ' / ' + progress.total, data: progress })
        previous = marker
      }
      if (done >= progress.total && !progress.queued && !progress.running) break
      await delay(500, undefined, { signal })
      progress = counters((await client.call('get_query_progress', binding, signal)).progress)
    }

    // Keep real service IDs on the host. Bound PTC output before it enters history.
    const ids = new Set(queries.map(q => q.id))
    const results = []
    let cursor = 0
    let chars = 0
    let truncated = false
    do {
      const page = await client.call('get_query_result', cursor ? { ...binding, cursor } : binding, signal)
      if (!Array.isArray(page.results)) throw new Error('微信工作台查询结果异常')
      for (const row of page.results) {
        if (!ids.has(row.id)) throw new Error('微信检索返回了当前批次外的编号')
        const items = []
        for (const item of row.items ?? []) {
          if (!record(item) || typeof item.ref !== 'string' || !/^M[0-9a-f]{14}$/.test(item.ref)
              || typeof item.time !== 'number' || item.time < scope.start || item.time >= scope.end
              || typeof item.text !== 'string') continue
          const hit = { ref: item.ref, time: item.time, text: item.text.slice(0, 500) }
          if (chars + hit.text.length > 9000) { truncated = true; break }
          chars += hit.text.length
          items.push(hit)
        }
        const result = { id: row.id, status: row.status, total: row.total, months: row.months, items }
        results.push(result)
        chars += JSON.stringify({ ...result, items: [] }).length
        if (chars >= 9000) { truncated = true; break }
      }
      if (truncated || page.next_cursor == null) break
      if (!Number.isSafeInteger(page.next_cursor) || page.next_cursor <= cursor) throw new Error('检索结果页没有向前推进')
      cursor = page.next_cursor
    } while (cursor < 5000)
    for (const row of results) {
      for (const hit of row.items) sources.set(hit.ref, hit)
    }
    return { progress, results, truncated }
  }

  return {
    ...tool,
    async execute(args, cancellation) {
      const signal = AbortSignal.any([parent, cancellation])
      signal.throwIfAborted()
      const queries = bind(args, scope)
      ready ??= client.definitions(['currentUser', 'submit_queries', 'get_query_progress', 'get_query_result'], [])
        .catch(error => { ready = undefined; throw error })
      await ready
      try {
        return await runBatch(queries, signal)
      } catch (error) {
        signal.throwIfAborted()
        // A restarted workbench loses its transient batch IDs. Recheck the account before resubmitting once.
        if (!(error instanceof Error) || !error.message.startsWith('404 ')) throw error
        options.onProgress?.({ type: 'mcp_retry', label: '检索批次已失效，重新核对账号并提交', data: { total: queries.length } })
        return runBatch(queries, signal)
      }
    },
  }
}
