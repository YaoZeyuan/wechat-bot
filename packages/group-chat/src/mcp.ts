import type { GroupBinding, HistoryQuery, ImageData, MemberSummary } from './contracts.js'
import { errorDetails } from './contracts.js'

const protocolVersions = new Set(['2025-11-25', '2025-06-18', '2025-03-26'])
const requestTimeoutMs = 12_000
type ReaderBinding = Pick<GroupBinding, 'accountRef' | 'groupId'>

export interface RawHistoryMessage {
  messageId: string
  timestampMs: number
  text?: string
  kind?: string
  role?: string
  type_code?: number
  sender?: { username?: string | null; display_name?: string | null }
  link?: { title?: string }
}

interface RawHistoryPage {
  items: RawHistoryMessage[]
  account_ref: string
  has_more: boolean
  next_cursor: string | null
}

interface RpcResult {
  protocolVersion?: string
  capabilities?: { tools?: unknown }
  tools?: Array<{ name: string }>
  isError?: boolean
  content?: Array<{ type: string; text?: string }>
  structuredContent?: RawHistoryPage
}

interface RpcEnvelope {
  jsonrpc?: string
  id?: number
  error?: { message?: string }
  result?: RpcResult
}

export class ReaderError extends Error {
  readonly status: number

  constructor(message: string, status = 502) {
    super(message)
    this.name = 'ReaderError'
    this.status = status
  }
}

export function readerUrl(value: string): URL {
  const url = new URL(value)
  if (!['http:', 'https:'].includes(url.protocol)
    || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    || url.username || url.password || url.search || url.hash
    || url.pathname !== '/') {
    throw new Error('工作台地址应为本机回环服务的根地址')
  }
  return url
}

export class HistoryClient {
  readonly #base: URL
  readonly #fetch: typeof fetch
  #ready?: Promise<string>
  #nextRequestId = 0

  constructor(baseUrl: string, fetchImpl: typeof fetch = globalThis.fetch) {
    this.#base = readerUrl(baseUrl)
    this.#fetch = fetchImpl
  }

  async #response(path: string, options?: RequestInit, signal?: AbortSignal): Promise<Response> {
    try {
      return await this.#fetch(new URL(path, this.#base), {
        ...options,
        redirect: 'error',
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)])
          : AbortSignal.timeout(requestTimeoutMs),
      })
    } catch (error) {
      if (signal?.aborted) throw signal.reason
      if (errorDetails(error).name === 'TimeoutError') throw new ReaderError('工作台查询超时', 504)
      throw new ReaderError('无法连接本机工作台')
    }
  }

  async #json<T>(path: string, options?: RequestInit, signal?: AbortSignal): Promise<T> {
    const response = await this.#response(path, options, signal)
    if (!response.ok) {
      const body = await response.json().catch(() => null) as { detail?: unknown } | null
      throw new ReaderError(typeof body?.detail === 'string' ? body.detail : `工作台返回 HTTP ${response.status}`, response.status)
    }
    const body = await response.json().catch(() => null)
    if (body === null) throw new ReaderError('工作台返回的数据无法解析')
    return body as T
  }

  async #rpc(method: string, params: Record<string, unknown>, version?: string, signal?: AbortSignal): Promise<RpcResult> {
    const id = ++this.#nextRequestId
    const body: { jsonrpc: string; method: string; params: Record<string, unknown>; id?: number } = { jsonrpc: '2.0', method, params }
    if (method !== 'notifications/initialized') body.id = id
    const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }
    if (version) headers['MCP-Protocol-Version'] = version
    const options = { method: 'POST', headers, body: JSON.stringify(body) }
    if (method === 'notifications/initialized') {
      const response = await this.#response('/mcp', options, signal)
      if (response.status !== 202) throw new ReaderError(`MCP 初始化确认返回 HTTP ${response.status}`, response.status)
      return {}
    }
    const payload = await this.#json<RpcEnvelope>('/mcp', options, signal)
    if (payload.jsonrpc !== '2.0' || payload.id !== id) throw new ReaderError('MCP 返回的消息标识不匹配')
    if (payload.error) throw new ReaderError(payload.error.message || 'MCP 调用失败')
    if (!payload.result || typeof payload.result !== 'object') throw new ReaderError('MCP 响应缺少结果')
    return payload.result
  }

  #initialize() {
    this.#ready ??= (async () => {
      const response = await this.#rpc('initialize', {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'wechat-dsh-group-chat', version: '0.1.0' },
      })
      const version = response.protocolVersion
      if (!version || !protocolVersions.has(version) || !response.capabilities?.tools) {
        throw new ReaderError('工作台未协商出可用的历史 MCP 工具')
      }
      await this.#rpc('notifications/initialized', {}, version)
      return version
    })().catch(error => {
      this.#ready = undefined
      throw error
    })
    return this.#ready
  }

  async tools(signal?: AbortSignal): Promise<Array<{ name: string }>> {
    const version = await this.#initialize()
    const { tools } = await this.#rpc('tools/list', {}, version, signal)
    if (!Array.isArray(tools)) throw new ReaderError('MCP 响应缺少工具列表')
    return tools
  }

  async groups(query: string, signal?: AbortSignal): Promise<Array<{ id: string; name: string; accountRef: string }>> {
    const { selected } = await this.#json<{ selected?: { account_ref?: string } }>('/api/reader/local-accounts', undefined, signal)
    const accountRef = selected?.account_ref
    if (!accountRef) return []
    const parameters = new URLSearchParams({ kind: 'group', account_ref: accountRef, q: query, limit: '100', offset: '0' })
    const data = await this.#json<{ items: Array<{ id: string; name: string }> }>(`/api/reader/history/conversations?${parameters}`, undefined, signal)
    if (!Array.isArray(data.items)) throw new ReaderError('工作台返回的群列表格式无效')
    return data.items.map(({ id, name }) => ({ id, name, accountRef }))
  }

  async members({ accountRef, groupId }: ReaderBinding, signal?: AbortSignal): Promise<MemberSummary[]> {
    const parameters = new URLSearchParams({ account_ref: accountRef })
    const rows = await this.#json<MemberSummary[]>(`/api/reader/monitored-groups/${encodeURIComponent(groupId)}/members?${parameters}`, undefined, signal)
    if (!Array.isArray(rows)) throw new ReaderError('工作台返回的成员列表格式无效')
    return rows.map(({ id, name }) => ({ id, name }))
  }

  async history({ accountRef, groupId, memberId, startMs, endMs, cursor, limit }: ReaderBinding & HistoryQuery, signal?: AbortSignal): Promise<RawHistoryPage> {
    const version = await this.#initialize()
    const result = await this.#rpc('tools/call', {
      name: memberId ? 'query_group_member_history' : 'query_group_history',
      arguments: {
        account_ref: accountRef, group_id: groupId, member_id: memberId,
        start_ms: startMs, end_ms: endMs, cursor, limit, full_text: true,
      },
    }, version, signal)
    if (result.isError) {
      const message = result.content?.find(item => item.type === 'text')?.text || '历史 MCP 工具调用失败'
      throw new ReaderError(message, Number(/^([45][0-9]{2})\b/.exec(message)?.[1]) || 502)
    }
    let page = result.structuredContent
    if (!page && typeof result.content?.[0]?.text === 'string') {
      try { page = JSON.parse(result.content[0].text) as RawHistoryPage } catch { /* validated below */ }
    }
    if (!page || !Array.isArray(page.items) || page.account_ref !== accountRef
      || typeof page.has_more !== 'boolean' || (page.has_more && !page.next_cursor)) {
      throw new ReaderError('历史 MCP 返回了无效的分页数据')
    }
    return page
  }

  async image({ accountRef, groupId }: ReaderBinding, messageId: string, signal?: AbortSignal): Promise<ImageData | null> {
    const parameters = new URLSearchParams({ account_ref: accountRef, session_id: groupId, message_id: messageId })
    const response = await this.#response(`/api/reader/recent/image?${parameters}`, undefined, signal)
    if (response.status === 404 || response.status === 422) return null
    if (!response.ok) throw new ReaderError(`本机取图返回 HTTP ${response.status}`, response.status)
    const mimeType = response.headers.get('Content-Type')?.split(';')[0]
    if (!mimeType?.startsWith('image/')) return null
    const data = Buffer.from(await response.arrayBuffer()).toString('base64')
    return data ? { mimeType, data } : null
  }
}
