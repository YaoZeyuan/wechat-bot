import type { AgentTool, Simulation } from './contracts.js'
import type { Message, ModelMessages } from './model-messages.js'

export interface ContextPage {
  item: Message
  before: Message[]
  after: Message[]
}

// The model cannot supply an anchor, a cursor, or a larger page size.
export class VerificationContext {
  private readonly seen = new Set<string>()
  private first?: string
  private exhausted = false
  private pending = false

  constructor(private readonly messages: ModelMessages) {}

  private include(row: Message) {
    const formatted = this.messages.format(row)
    if (this.seen.has(formatted.ref)) throw new Error('聊天记录发生变化，请重新运行查证')
    this.seen.add(formatted.ref)
    return formatted
  }

  canRead = (ref: unknown) => typeof ref === 'string' && this.seen.has(ref)

  initial(before: Message[], after: Message[] = []) {
    this.first = before[0]?.messageId
    this.exhausted = before.length < 10
    return [...before, ...after].reverse().map(row => this.include(row)).reverse()
  }

  tool(load: (anchor: string, count: number, signal: AbortSignal) => Promise<Message[]>): AgentTool {
    return {
      name: 'query_verification_context',
      description: '查证时仅在指代不清时补看更早的群聊，每次至多 20 条。周边合计上限 100 条，已读内容不会重复返回。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async (_args, signal) => {
        if (this.pending) throw new Error('正在补读上一批上下文，请先查看返回内容')
        const count = Math.min(20, 100 - this.seen.size)
        if (!this.first || this.exhausted || !count) return { items: [], has_more: false }
        this.pending = true
        try {
          const rows = await load(this.first, count, signal)
          if (rows.length > count) throw new Error('上下文条数超出本轮范围')
          const items = rows.map(row => this.include(row))
          this.first = rows[0]?.messageId
          this.exhausted = rows.length < count || this.seen.size >= 100
          return { items, has_more: !this.exhausted }
        } finally {
          this.pending = false
        }
      },
    }
  }
}

export async function readImage(base: string, input: Simulation, messageId: string, signal: AbortSignal) {
  const url = new URL('/api/reader/recent/image', base)
  url.search = new URLSearchParams({
    account_ref: input.accountRef, session_id: input.groupId, message_id: messageId,
  }).toString()
  const response = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]), redirect: 'error' })
  const mediaType = response.headers.get('content-type')?.split(';')[0]
  const limit = 10 * 1024 * 1024
  if (!response.ok || !mediaType || !/^image\/(png|jpeg|gif|webp)$/.test(mediaType)
    || Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel()
    return
  }
  const data = Buffer.from(await response.arrayBuffer())
  if (data.length && data.length <= limit) return { data, mediaType }
}
