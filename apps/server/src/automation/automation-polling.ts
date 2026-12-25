import type { UserPluginEvent } from '@wechat-bot/builtin-plugins'
import { ReaderError } from '../shared/input.js'
import { quotedMessageServerId } from '../messages/message-structured.js'

export const POLL_PAGE_SIZE = 50
export const POLL_MAX_PAGES = 100
const MAX_CURSOR_MISSES = 10

interface PollMessage {
  messageId?: string
  timestampMs?: number
  direction?: string
  kind?: string
  text?: string
  sender?: {
    username?: string | null
    group_nickname?: string | null
    original_name?: string | null
    remark?: string | null
  } | null
  mentioned_user_ids?: string[]
  quotes?: readonly { sender: string; text: string }[]
  [quotedMessageServerId]?: string
}

export interface PollSource {
  accountRef: string
  page(groupId: string, offset: number, limit: number): PollMessage[] | Promise<PollMessage[]>
}

export interface PollStorage {
  cursor(key: string): string | null
  saveCursor(key: string, value: string): void
}

export type DispatchIncoming = (event: UserPluginEvent, quotes?: PollMessage['quotes'], quoteServerId?: string) => Promise<void>

function messageIdentity(row: PollMessage) {
  if (!row.messageId) throw new ReaderError(502, '消息源未返回稳定的消息标识')
  return row.messageId
}

function messageEvent(groupId: string, identity: string, row: PollMessage): UserPluginEvent | null {
  if (row.kind !== 'text' && row.kind !== 'quote') return null
  const sender = row.sender?.username
  if (!sender || !row.timestampMs) throw new ReaderError(502, '文本消息缺少发送者或时间戳')
  return {
    version: 1, group_id: groupId, message_id: identity, sender_id: sender,
    author: {
      user_id: sender, group_nickname: row.sender?.group_nickname ?? null,
      username: row.sender?.original_name ?? null, remark: row.sender?.remark ?? null,
    },
    timestamp_ms: row.timestampMs, text: row.text ?? '', mentioned_user_ids: row.mentioned_user_ids ?? [],
  }
}

export class GroupPoller {
  readonly #misses = new Map<string, { checkpoint: string; count: number }>()

  constructor(private readonly store: PollStorage) {}

  async poll(
    source: PollSource, group: string, dispatch: DispatchIncoming,
    options: {
      botId?: string; active: () => boolean; onRead?: (startedAt: number, count: number) => void
      onBotMention?: DispatchIncoming
      onReset?: (previous: string, newest: string) => void
    },
  ): Promise<number> {
    if (!options.active()) return 0
    const key = `${source.accountRef}:${group}`
    const checkpoint = this.store.cursor(key)
    const previous = this.#misses.get(key)
    this.#misses.delete(key)
    if (checkpoint === null) {
      const [latest] = await source.page(group, 0, 1)
      if (options.active()) this.store.saveCursor(key, latest ? messageIdentity(latest) : '')
      return 0
    }

    const startedAt = performance.now()
    const rows = new Map<string, PollMessage>()
    let reachedBoundary = false
    let lastPage: PollMessage[] = []
    for (let offset = 0; offset < POLL_PAGE_SIZE * POLL_MAX_PAGES; offset += POLL_PAGE_SIZE) {
      if (!options.active()) return 0
      lastPage = await source.page(group, offset, POLL_PAGE_SIZE)
      for (const row of lastPage) {
        const id = messageIdentity(row)
        if (id === checkpoint) {
          reachedBoundary = true
          break
        }
        if (!rows.has(id)) rows.set(id, row)
      }
      if (reachedBoundary || lastPage.length < POLL_PAGE_SIZE) break
    }
    if (!options.active()) return 0

    const newest = rows.keys().next().value ?? ''
    if (!reachedBoundary && (checkpoint || lastPage.length === POLL_PAGE_SIZE)) {
      const count = previous?.checkpoint === checkpoint ? previous.count + 1 : 1
      if (count >= MAX_CURSOR_MISSES) {
        this.store.saveCursor(key, newest)
        options.onReset?.(checkpoint, newest)
        return 0
      }
      this.#misses.set(key, { checkpoint, count })
      throw new ReaderError(502, `未找到上次读取位置（连续 ${count}/${MAX_CURSOR_MISSES} 次），已保留游标`)
    }
    if (!rows.size) return 0
    options.onRead?.(startedAt, rows.size)

    const events = [...rows].reverse().flatMap(([id, row]) => {
      if (row.direction !== 'in' && row.direction !== 'out') return []
      // Direction is relative to the reader, which can be a different account from the bot.
      // Only the dedicated mention handler may receive a reader's own messages.
      const mention = options.botId && row.mentioned_user_ids?.includes(options.botId) ? options.onBotMention : undefined
      const handle = mention ?? (row.direction === 'in' ? dispatch : undefined)
      if (!handle) return []
      const event = messageEvent(group, `${source.accountRef}:${id}`, row)
      if (!event || event.sender_id === options.botId) return []
      return [{
        handle, event,
        quotes: row.kind === 'quote' ? row.quotes ?? [] : undefined,
        quoteServerId: row.kind === 'quote' ? row[quotedMessageServerId] : undefined,
      }]
    })
    for (const { handle, event, quotes, quoteServerId } of events) {
      if (!options.active()) return 0
      await handle(event, quotes, quoteServerId)
    }
    if (!options.active()) return 0
    this.store.saveCursor(key, newest)
    return rows.size
  }
}

interface MonitorStatus {
  enabled: boolean
  interval_seconds: number
  running: boolean
  error: string | null
  last_success_at: string | null
}

type PollCycle = (active: () => boolean, signal: AbortSignal) => Promise<boolean>

export class PollingScheduler {
  #timer?: NodeJS.Timeout
  #inflight?: Promise<void>
  #cancellation?: AbortController
  #generation = 0
  #status: MonitorStatus = { enabled: false, interval_seconds: 5, running: false, error: null, last_success_at: null }

  constructor(private readonly cycle: PollCycle) {}

  status(): MonitorStatus { return { ...this.#status } }

  configure(enabled: boolean, interval = this.#status.interval_seconds): MonitorStatus {
    if (!Number.isInteger(interval) || interval < 1 || interval > 100) {
      throw new ReaderError(422, '监听间隔必须是 1 至 100 秒的整数')
    }
    if (enabled !== this.#status.enabled) {
      this.#generation++
      this.#status.error = null
      if (!enabled) this.#cancellation?.abort()
      if (enabled) this.#status.last_success_at = null
    }
    this.#status.enabled = enabled
    this.#status.interval_seconds = interval
    if (this.#timer) clearTimeout(this.#timer)
    this.#timer = undefined
    if (enabled && !this.#inflight) this.#queue(0)
    return this.status()
  }

  async stop(): Promise<void> {
    this.configure(false)
    await this.#inflight
  }

  #queue(delay: number) {
    this.#timer = setTimeout(() => {
      this.#timer = undefined
      if (!this.#status.enabled || this.#inflight) return
      const generation = this.#generation
      const cancellation = new AbortController()
      this.#cancellation = cancellation
      const active = () => this.#status.enabled && generation === this.#generation
      this.#status.running = true
      this.#inflight = this.#run(active, cancellation.signal).finally(() => {
        this.#status.running = false
        this.#inflight = undefined
        this.#cancellation = undefined
        if (this.#status.enabled) this.#queue(active() ? this.#status.interval_seconds * 1_000 : 0)
      })
    }, delay)
  }

  async #run(active: () => boolean, signal: AbortSignal) {
    try {
      const succeeded = await this.cycle(active, signal)
      if (active()) {
        this.#status.error = null
        if (succeeded) this.#status.last_success_at = new Date().toISOString()
      }
    } catch (error) {
      if (active()) this.#status.error = error instanceof ReaderError ? error.message : '监听读取失败'
    }
  }
}
