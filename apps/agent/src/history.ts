import type { AgentTool, Emit, Simulation } from './contracts.js'
import { ModelMessages, type Message } from './model-messages.js'
import { readImage, VerificationContext, type ContextPage } from './verification.js'

const history = 'query_group_history'
const memberHistory = 'query_group_member_history'
const detail = 'query_group_message'
const context = 'query_group_context'
const findMembers = 'find_group_members'
const search = 'search_group_messages'
const summarize = 'summarize_group_messages'
const protocols = ['2025-11-25', '2025-06-18', '2025-03-26']

interface ToolDefinition {
  name: string
  description: string
  inputSchema: { properties: Record<string, unknown>; required: string[] }
}
interface HistoryPage {
  items: Message[]
  has_more: boolean
  next_cursor: string | null
}

function jsonChars(value: unknown) {
  let count = 0
  for (const _ of JSON.stringify(value)) count++
  return count
}

export function mcpClient(base: string, signal: AbortSignal) {
  const endpoint = new URL('/mcp', base)
  if (endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1' || endpoint.username || endpoint.password) {
    throw new Error('工作台 MCP 地址无效')
  }
  let id = 0
  let version = protocols[0]
  async function rpc(method: string, params: object, cancellation: AbortSignal = signal) {
    const requestId = method === 'notifications/initialized' ? undefined : ++id
    const response = await fetch(endpoint, {
      method: 'POST', redirect: 'error',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': version },
      body: JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }),
      signal: AbortSignal.any([signal, cancellation, AbortSignal.timeout(15000)]),
    })
    if (!response.ok) throw new Error(`微信工作台 MCP 返回 HTTP ${response.status}`)
    if (requestId === undefined) return
    const reply = await response.json()
    if (reply.id !== requestId || reply.jsonrpc !== '2.0') throw new Error('MCP 响应标识不匹配')
    if (reply.error) throw new Error(reply.error.message)
    if (reply.result?.isError) throw new Error(reply.result.content?.[0]?.text || 'MCP 查询出错')
    if (!reply.result) throw new Error('工作台 MCP 缺少结果')
    return reply.result
  }
  return {
    async definitions(required: string[] = [history, memberHistory, detail], optional: string[] = [findMembers, search, summarize, context]): Promise<ToolDefinition[]> {
      const hello = await rpc('initialize', {
        protocolVersion: version, capabilities: {}, clientInfo: { name: 'wechat-bot-agent', version: '1.0' },
      })
      if (!protocols.includes(hello.protocolVersion) || !hello.capabilities?.tools) throw new Error('工作台 MCP 版本或能力不匹配')
      version = hello.protocolVersion
      await rpc('notifications/initialized', {})
      const { tools } = await rpc('tools/list', {})
      const existing = required.map(name => {
        const tool = tools?.find((item: ToolDefinition) => item.name === name)
        if (!tool) throw new Error(`工作台缺少工具 ${name}，请更新工作台服务`)
        return tool
      })
      return [...existing, ...optional.flatMap(name => {
        const tool = tools?.find((item: ToolDefinition) => item.name === name)
        return tool ? [tool] : []
      })]
    },
    async call(name: string, args: object, cancellation: AbortSignal) {
      const result = await rpc('tools/call', { name, arguments: args }, cancellation)
      return result.structuredContent ?? JSON.parse(result.content[0].text)
    },
  }
}

// Model-facing parameters omit the fixed account and group. Always bind them again at execution.
export async function prepareHistory(base: string, input: Simulation, now: number, signal: AbortSignal, emit: Emit) {
  const client = mcpClient(base, signal)
  const binding = { account_ref: input.accountRef, group_id: input.groupId }
  const messages = new ModelMessages(input, now)

  async function query<T, Page = HistoryPage>(name: string, args: Record<string, unknown>, cancellation: AbortSignal,
                                              project: (page: Page) => T, automatic = false) {
    const started = Date.now()
    const request = { ...args, ...binding }
    const phase = automatic ? 'context_query' : 'mcp'
    const action = name === context ? '读取引用与周边消息' : '自动读取近期聊天'
    emit({ phase, summary: automatic ? action : '提交给 MCP 的参数', tool: name, details: request })
    try {
      const data = await client.call(name, request, cancellation)
      if (data.account_ref !== input.accountRef) throw new Error('读取账号已变化，请重新选择')
      const durationMs = Date.now() - started
      const result = project(data)
      // Compare the same messages. Context selection may stop before the end of the MCP page.
      const before = automatic && Array.isArray(result) ? data.items.slice(0, result.length) : data
      const summary = name === context ? `原消息前 ${data.before.length} 条、后 ${data.after.length} 条`
        : name === summarize ? '已返回匹配消息的统计' : data.item ? '已取回单条全文' : `查到 ${data.items.length} 条`
      emit({ phase, summary,
        tool: name, durationMs, details: data, comparison: { before: jsonChars(before), after: jsonChars(result) } })
      return result
    } catch (error) {
      emit({ phase: 'error', summary: error instanceof Error ? error.message : 'MCP 查询失败',
        tool: name, durationMs: Date.now() - started })
      throw error
    }
  }

  const definitions = await client.definitions()
  const verification = new VerificationContext(messages)
  const around = (message_id: string, before: number, after: number) => ({ message_id, before, after, end_ms: now })
  let loadEarlier: ((signal: AbortSignal) => Promise<unknown[]>) | undefined
  let image: Awaited<ReturnType<typeof readImage>>
  let quote
  let recent
  if (input.quotedMessageId) {
    const anchor = input.quotedMessageId
    const selected = await query(context, around(anchor, 10, 10), signal, (page: ContextPage) => {
      if (page.item.messageId !== anchor) throw new Error('引用消息已变化，请重新选择')
      const original = messages.format(page.item)
      return {
        quote: { ...original, type: page.item.forwarded?.length ? '合并转发'
          : page.item.type_code === 3 ? 'image' : page.item.kind },
        recent: verification.initial(page.before, page.after),
      }
    }, true)
    recent = selected.recent
    quote = selected.quote
    if (quote.type === 'image') {
      try {
        image = await readImage(base, input, anchor, signal)
      } catch {
        signal.throwIfAborted()
      }
      emit({ phase: 'context', summary: image ? '已读取引用图片' : '未能读取本机图片，请补充文字或原图',
        details: { ref: quote.ref, mediaType: image?.mediaType, bytes: image?.data.length } })
    }
  } else {
    // The skill is not known until the model reads it. Start with the smallest window.
    recent = await query(history, { end_ms: now, limit: 10 }, signal, page => {
      const latest = page.items.slice(0, 10)
      if (page.has_more && page.next_cursor) {
        loadEarlier = async cancellation => query(history, {
          end_ms: now, cursor: page.next_cursor, limit: 100 - latest.length,
        }, cancellation, older => {
          let remaining = 3000 - latest.reduce((n, item) => n + Array.from(item.text).length, 0)
          const rows = []
          for (const row of older.items) {
            if (remaining <= 0) break
            const chars = Array.from(row.text)
            rows.push(messages.format({ ...row, text: chars.slice(0, remaining).join(''),
              text_truncated: row.text_truncated || chars.length > remaining }))
            remaining -= chars.length
          }
          return rows.reverse()
        }, true)
      }
      return verification.initial(latest.reverse())
    }, true)
  }
  emit({ phase: 'context', summary: `自动带入 ${recent.length} 条聊天`, details: { quote, recent } })

  // Keep the automatic context independent of the on-demand recall budget.
  const month = new Date(now)
  month.setMonth(month.getMonth() - 1)
  let recallRemaining = 300_000
  const earliest = new Date(now)
  earliest.setFullYear(earliest.getFullYear() - 1)
  const tools: AgentTool[] = definitions.map(({ name, description, inputSchema }) => {
    const { account_ref, group_id, ...properties } = inputSchema.properties
    if (name === memberHistory) {
      properties.member_id = { type: 'string', description: '提问者的 member_id 或本轮发言人编号，如 @2。' }
    } else if (name === detail) {
      properties.message_id = { type: 'string', description: '填本轮消息的 ref，例如 #17。' }
    } else if (name === context) {
      delete properties.end_ms
      properties.message_id = { type: 'string', description: '填本轮消息 ref，如 #17。截止时间自动绑定到提问前。' }
    } else if (name === search || name === summarize) {
      properties.period = {
        type: 'string', enum: ['all_available', 'last_month'],
        description: 'all_available 为本机全部可读历史；last_month 为上个自然月。与明确起止时间二选一。',
      }
      properties.sender = { type: 'string', description: '本轮可见的发言人编号，例如 @2。' }
      properties.mentioned = { type: 'string', description: '本轮可见的被提及人编号，例如 @2。' }
    }
    return {
      name, description: description.replaceAll('messageId', 'ref'),
      parameters: { ...inputSchema, properties, required: inputSchema.required.filter(key => Object.hasOwn(properties, key)) },
      async execute(args, toolSignal) {
        if ((args.account_ref !== undefined && args.account_ref !== input.accountRef)
          || (args.group_id !== undefined && args.group_id !== input.groupId)) throw new Error('本轮只能查询当前账号和群')
        const params = { ...args }
        if (name === detail) {
          params.message_id = messages.messageId(params.message_id)
          return query(name, params, toolSignal, ({ item }: { item: Message }) => ({ item: messages.format(item) }))
        }
        if (name === context) {
          return query(name, {
            message_id: messages.messageId(params.message_id), end_ms: now, before: params.before, after: params.after,
          }, toolSignal, (page: ContextPage) => ({
            item: messages.format(page.item), before: page.before.map(row => messages.format(row)),
            after: page.after.map(row => messages.format(row)),
          }))
        }
        if (name === findMembers) {
          return query(name, params, toolSignal, (page: {
            items: Array<{ id: string; name: string; group_nickname: string }>; has_more: boolean; complete: boolean
          }) => ({
            items: page.items.map(row => messages.memberCandidate(row.id, row.group_nickname || row.name)),
            has_more: page.has_more, complete: page.complete,
          }))
        }
        if (name === search || name === summarize) {
          const { period } = params
          delete params.period
          if (period != null && (params.start_ms != null || params.end_ms != null)) throw new Error('时间段和起止时间只能选一种')
          if (period === 'last_month') {
            const date = new Date(now)
            params.start_ms = new Date(date.getFullYear(), date.getMonth() - 1, 1).getTime()
            params.end_ms = new Date(date.getFullYear(), date.getMonth(), 1).getTime()
          } else if (period != null && period !== 'all_available') throw new Error('时间段无效')
          params.end_ms ??= now
          if (typeof params.end_ms === 'number' && params.end_ms > now) throw new Error('结束时间不能晚于本轮提问')
          for (const field of ['sender', 'mentioned']) {
            if (typeof params[field] === 'string') params[field] = messages.memberId(params[field])
          }
          if (name === search) {
            return query(name, params, toolSignal, (page: HistoryPage & { coverage: unknown }) => ({
              items: page.items.map(row => messages.format(row)),
              has_more: page.has_more, next_cursor: page.next_cursor, coverage: page.coverage,
            }))
          }
          return query(name, params, toolSignal, (aggregate: {
            total_matches: number; distinct_senders?: number; estimated_body_chars?: number; estimate_sample_count?: number;
            groups?: Array<{ key: string | null; label: string; count: number }>; has_more: boolean; coverage: unknown
          }) => ({
            total_matches: aggregate.total_matches, distinct_senders: aggregate.distinct_senders,
            estimated_body_chars: aggregate.estimated_body_chars, estimate_sample_count: aggregate.estimate_sample_count,
            has_more: aggregate.has_more, coverage: aggregate.coverage,
            groups: aggregate.groups?.map(row => params.group_by === 'sender' && row.key
              ? { ...messages.memberCandidate(row.key, row.label), count: row.count }
              : { label: row.label, count: row.count }),
          }))
        }
        const member = name === memberHistory && typeof params.member_id === 'string'
          ? messages.memberId(params.member_id) : undefined
        if (member) params.member_id = member
        const ordinary = params.start_ms == null && params.end_ms == null
          && params.full_text !== true && params.preview_chars == null
        if (ordinary && !recallRemaining) throw new Error('本轮普通记忆已读满 30 万字，请明确指定查询范围')
        if (params.start_ms == null) params.start_ms = ordinary ? month.getTime() : earliest.getTime()
        if (params.end_ms == null) params.end_ms = now
        if (typeof params.start_ms === 'number' && params.start_ms < earliest.getTime()) throw new Error('最多回看最近一年')
        if (typeof params.end_ms === 'number' && params.end_ms > now) throw new Error('结束时间不能晚于本轮提问')
        return query(name, params, toolSignal, page => {
          const items = []
          for (const item of page.items) {
            if (ordinary && !recallRemaining) break
            let preview = item
            if (ordinary) {
              const chars = Array.from(item.text)
              if (chars.length > recallRemaining) {
                preview = { ...item, text: chars.slice(0, recallRemaining).join(''), text_truncated: true }
              }
              recallRemaining = Math.max(0, recallRemaining - chars.length)
            }
            items.push(messages.format(preview, member))
          }
          const exhausted = ordinary && !recallRemaining
          return {
            member: member ? messages.member(member, page.items[0]) : undefined,
            items, has_more: !exhausted && page.has_more, next_cursor: exhausted ? null : page.next_cursor,
          }
        })
      },
    }
  })
  tools.push(verification.tool((anchor, count, cancellation) =>
    query(context, around(anchor, count, 0), cancellation, (page: ContextPage) => page.before)))
  return { recent, quote, image, loadEarlier, tools, canVerifyMessage: verification.canRead }
}
