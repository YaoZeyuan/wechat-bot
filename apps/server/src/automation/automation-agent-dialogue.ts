import { randomBytes } from 'node:crypto'
import type { UserPluginEvent } from '@wechat-bot/builtin-plugins'
import { ReaderError, record } from '../shared/input.js'
import { normalizeSenderText } from '../sender/sender-text.js'

export const agentDialoguePlugin = 'agent_dialogue'
export const automationAgent = Symbol('automationAgent')
export const agentDialogueFallback = '这次没处理成功，请稍后再 @ 我一次。'
const timeoutMs = 190_000

export interface AgentInput {
  accountRef: string
  groupId: string
  memberId: string
  memberName: string
  text: string
  eventId: string
  nowMs: number
  quotedMessageId?: string
  quotedText?: string[]
}

export type RequestAgent = (input: AgentInput, signal: AbortSignal) => Promise<string>
type AgentRequest = AgentInput | { kind: 'year-end-letter'; [key: string]: unknown }
type AgentMessage = { type: 'wechat-bot:agent-request'; id: string; input: AgentRequest }
  | { type: 'wechat-bot:agent-cancel'; id: string }

interface Transport {
  connected?: boolean
  send?(message: AgentMessage, callback: (error: Error | null) => void): boolean
  on(event: 'message' | 'disconnect', listener: (message?: unknown) => void): unknown
  off(event: 'message' | 'disconnect', listener: (message?: unknown) => void): unknown
}

function brokerError() {
  return new ReaderError(502, '未能从 DSH Agent 获取答复')
}

type Report = (event: { type: string; label: string; data: unknown }) => void
export class AgentIpcClient {
  readonly #progress = new Map<string, Report>()
  readonly #pending = new Map<string, (result: unknown) => void>()

  constructor(private readonly transport: Transport) {}

  readonly #receive = (value?: unknown) => {
    if (record(value) && value.type === 'wechat-bot:agent-progress' && typeof value.id === 'string') {
      const event = value.event
      if (record(event) && typeof event.type === 'string' && typeof event.label === 'string') {
        try { this.#progress.get(value.id)?.({ type: event.type, label: event.label, data: event.data }) }
        catch { /* The regular commit will report a storage error. */ }
      }
      return
    }
    if (record(value) && value.type === 'wechat-bot:agent-result' && typeof value.id === 'string') {
      this.#pending.get(value.id)?.(value.reply)
    }
  }

  readonly #disconnect = () => {
    for (const complete of this.#pending.values()) complete(null)
  }

  readonly request = async (input: AgentRequest, cancellation: AbortSignal, progress?: Report) => {
    cancellation.throwIfAborted()
    if (!this.transport.connected || !this.transport.send) throw brokerError()
    const id = randomBytes(16).toString('hex')
    const signal = AbortSignal.any([cancellation, AbortSignal.timeout('kind' in input && input.kind === 'year-end-letter' && input.phase !== 'model' ? 610_000 : timeoutMs)])
    return new Promise<string>((resolve, reject) => {
      const cleanup = () => {
        this.#pending.delete(id)
        this.#progress.delete(id)
        signal.removeEventListener('abort', abort)
        if (!this.#pending.size) {
          this.transport.off('message', this.#receive)
          this.transport.off('disconnect', this.#disconnect)
        }
      }
      const abort = () => {
        cleanup()
        if (this.transport.connected) {
          try { this.transport.send?.({ type: 'wechat-bot:agent-cancel', id }, () => {}) } catch { /* channel closed */ }
        }
        reject(signal.reason)
      }
      if (!this.#pending.size) {
        this.transport.on('message', this.#receive)
        this.transport.on('disconnect', this.#disconnect)
      }
      const complete = (reply: unknown) => {
        if (!this.#pending.has(id)) return
        cleanup()
        if ('kind' in input && input.kind === 'year-end-letter') {
          if (typeof reply === 'string' && reply.length <= 2 * 1024 * 1024) resolve(reply)
          else reject(new ReaderError(502, '来信模型调用中断，请核对 DSH 默认模型和服务状态后继续'))
        } else if (typeof reply !== 'string' || reply.length > 256 * 1024 || !normalizeSenderText(reply).trim()) reject(brokerError())
        else resolve(normalizeSenderText(reply).trim())
      }
      this.#pending.set(id, complete)
      if (progress) this.#progress.set(id, progress)
      signal.addEventListener('abort', abort, { once: true })
      try {
        this.transport.send!({ type: 'wechat-bot:agent-request', id, input }, error => {
          if (error) complete(null)
        })
      } catch {
        complete(null)
      }
    })
  }
}

const client = new AgentIpcClient(process)
export async function requestLetterStep(input: Record<string, unknown>, signal: AbortSignal, progress?: Report) {
  if (!process.env.WECHAT_BOT_DSH_PARENT_PID) throw brokerError()
  return client.request({ ...input, kind: 'year-end-letter' }, signal, progress)
}
export const requestDesktopAgent: RequestAgent = async (input, signal) => {
  if (!process.env.WECHAT_BOT_DSH_PARENT_PID) throw brokerError()
  return client.request(input, signal)
}

export function agentQuestion(text: string, botNames: string[]) {
  const trimmed = text.trim()
  for (const name of [...new Set(botNames)].sort((a, b) => b.length - a.length)) {
    const prefix = '@' + name
    if (!name || !trimmed.startsWith(prefix)) continue
    const remaining = trimmed.slice(prefix.length)
    if (!remaining || /^[\s，,：:]/u.test(remaining)) return remaining.replace(/^[\s，,：:]+/u, '').trim()
  }
  return trimmed === '@' ? '' : trimmed
}

export function authorName(event: UserPluginEvent) {
  const title = event.author?.group_nickname || event.author?.username || event.author?.remark || event.sender_id
  return normalizeSenderText(title).replace(/\s+/gu, ' ').trim().slice(0, 128) || '群友'
}
