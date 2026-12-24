import type { AgentTool, Emit, Simulation } from './contracts.js'

const history = 'query_group_history'
const memberHistory = 'query_group_member_history'
const detail = 'query_group_message'
const protocols = ['2025-11-25', '2025-06-18', '2025-03-26']

interface ToolDefinition {
  name: string
  description: string
  inputSchema: { properties: Record<string, unknown>; required: string[] }
}
interface Message {
  messageId: string
  text: string
  text_truncated: boolean
  timestampMs: number
  [key: string]: unknown
}

function mcpClient(base: string, signal: AbortSignal) {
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
    async definitions(): Promise<ToolDefinition[]> {
      const hello = await rpc('initialize', {
        protocolVersion: version, capabilities: {}, clientInfo: { name: 'wechat-bot-agent', version: '1.0' },
      })
      if (!protocols.includes(hello.protocolVersion) || !hello.capabilities?.tools) throw new Error('工作台 MCP 版本或能力不匹配')
      version = hello.protocolVersion
      await rpc('notifications/initialized', {})
      const { tools } = await rpc('tools/list', {})
      return [history, memberHistory, detail].map(name => {
        const tool = tools?.find((item: ToolDefinition) => item.name === name)
        if (!tool) throw new Error(`工作台缺少工具 ${name}，请更新工作台服务`)
        return tool
      })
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
  const ids = new Map<string, string>()
  function numbered(item: Message) {
    if (!ids.has(item.messageId)) ids.set(item.messageId, '#' + (ids.size + 1))
    return { ref: ids.get(item.messageId), ...item }
  }

  async function query(name: string, args: Record<string, unknown>, cancellation: AbortSignal, automatic = false) {
    const started = Date.now()
    const request = { ...args, ...binding }
    const phase = automatic ? 'context_query' : 'mcp'
    emit({ phase, summary: automatic ? '自动读取近期聊天' : '提交给 MCP 的参数', tool: name, details: request })
    try {
      const data = await client.call(name, request, cancellation)
      if (data.account_ref !== input.accountRef) throw new Error('读取账号已变化，请重新选择')
      emit({ phase, summary: data.item ? '已取回单条全文' : `查到 ${data.items.length} 条`,
        tool: name, durationMs: Date.now() - started, details: automatic ? undefined : data })
      return data
    } catch (error) {
      emit({ phase: 'error', summary: error instanceof Error ? error.message : 'MCP 查询失败',
        tool: name, durationMs: Date.now() - started })
      throw error
    }
  }

  const definitions = await client.definitions()
  const recent: Message[] = []
  let remaining = 3000
  const page = await query(history, { end_ms: now, limit: 100 }, signal, true)
  for (const item of page.items as Message[]) {
    if (!remaining || recent.length >= 100) break
    const characters = Array.from(item.text)
    const count = Math.min(remaining, 100, characters.length)
    recent.push(numbered({ ...item, text: characters.slice(0, count).join(''),
      text_truncated: item.text_truncated || count < characters.length }))
    remaining -= count
  }
  recent.reverse()
  emit({ phase: 'context', summary: `自动带入 ${recent.length} 条聊天，共 ${3000 - remaining} 字`, details: recent })

  // Keep the automatic context independent of the on-demand recall budget.
  const month = new Date(now)
  month.setMonth(month.getMonth() - 1)
  let recallRemaining = 300_000
  const earliest = new Date(now)
  earliest.setFullYear(earliest.getFullYear() - 1)
  const tools: AgentTool[] = definitions.map(({ name, description, inputSchema }) => {
    const { account_ref, group_id, ...properties } = inputSchema.properties
    if (name === detail) {
      properties.message_id = { type: 'string', description: '填写本轮列表的 messageId 或 #序号，例如 #17。' }
    }
    return {
      name, description,
      parameters: { ...inputSchema, properties, required: inputSchema.required.filter(key => !(key in binding)) },
      async execute(args, toolSignal) {
        if ((args.account_ref !== undefined && args.account_ref !== input.accountRef)
          || (args.group_id !== undefined && args.group_id !== input.groupId)) throw new Error('本轮只能查询当前账号和群')
        const params = { ...args }
        if (name === detail) {
          const id = params.message_id
          if (typeof id !== 'string') throw new Error('请给出 message_id')
          const messageId = id.startsWith('#') ? [...ids].find(([, ref]) => ref === id)?.[0] : id
          if (!messageId || !ids.has(messageId)) throw new Error('请使用本轮查询或近期聊天中的消息 ID 或序号')
          params.message_id = messageId
          const data = await query(name, params, toolSignal)
          return { item: numbered(data.item) }
        }
        const ordinary = params.start_ms == null && params.end_ms == null
          && params.full_text !== true && params.preview_chars == null
        if (ordinary && !recallRemaining) throw new Error('本轮普通记忆已读满 30 万字，请明确指定查询范围')
        if (params.start_ms == null) params.start_ms = ordinary ? month.getTime() : earliest.getTime()
        if (params.end_ms == null) params.end_ms = now
        if (typeof params.start_ms === 'number' && params.start_ms < earliest.getTime()) throw new Error('最多回看最近一年')
        if (typeof params.end_ms === 'number' && params.end_ms > now) throw new Error('结束时间不能晚于本轮提问')
        const data = await query(name, params, toolSignal)
        const items = []
        for (const item of data.items as Message[]) {
          if (ordinary) {
            if (!recallRemaining) break
            const chars = Array.from(item.text)
            if (chars.length > recallRemaining) {
              item.text = chars.slice(0, recallRemaining).join('')
              item.text_truncated = true
            }
            recallRemaining = Math.max(0, recallRemaining - chars.length)
          }
          items.push(numbered(item))
        }
        const exhausted = ordinary && !recallRemaining
        return { items, has_more: !exhausted && data.has_more, next_cursor: exhausted ? null : data.next_cursor }
      },
    }
  })
  return { recent, tools }
}
