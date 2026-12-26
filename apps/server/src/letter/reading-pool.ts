import { setTimeout as delay } from 'node:timers/promises'
import { ReaderError } from '../shared/input.js'

export const maxReaders = 10

export type ReadingProgress = {
  total: number; completed: number; active: number; queued: number; failed: number
  limit: number; max: number; retryAfterMs?: number
}

export class RateLimit extends Error {
  constructor(readonly retryAfterMs?: number) {
    super('模型服务正在限流')
  }
}

type Turn = (batch: number, signal: AbortSignal, slowDown: (retryAfterMs?: number) => void) => Promise<void>
type Pending = { batch: number; attempts: number }

/** A per-letter sliding window. The workbench only has one active letter.
 * MCP lookups have their own shared queue and never own a model slot. */
export class ReadingPool {
  private limit: number
  private completed: number
  private waiting: Pending[]
  private active = 0
  private failed = 0
  private blockedUntil = 0
  private successes = 0
  private readonly total: number
  private readonly ceiling: number

  constructor(numbers: number[], completed: number,
      ceiling = maxReaders, private readonly now = () => performance.now(),
      private readonly wait = (ms: number, signal: AbortSignal) => delay(ms, undefined, { signal })) {
    this.total = completed + numbers.length
    this.completed = completed
    this.waiting = numbers.map(batch => ({ batch, attempts: 0 }))
    this.ceiling = Number.isFinite(ceiling) ? Math.min(maxReaders, Math.max(1, Math.floor(ceiling))) : maxReaders
    this.limit = this.ceiling
  }

  snapshot(): ReadingProgress {
    const remaining = Math.ceil(this.blockedUntil - this.now())
    return { total: this.total, completed: this.completed, queued: this.waiting.length, active: this.active,
      failed: this.failed, limit: this.limit, max: this.ceiling,
      ...(remaining > 0 && this.waiting.length ? { retryAfterMs: remaining } : {}) }
  }

  private backoff(retryAfterMs?: number) {
    const now = this.now()
    // Treat several reports from the same burst as a single congestion event.
    if (now >= this.blockedUntil) this.limit = Math.max(1, Math.floor(this.limit / 2))
    this.successes = 0
    const wait = retryAfterMs && Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? retryAfterMs : 2000
    this.blockedUntil = Math.max(this.blockedUntil, now + wait)
  }

  async run(signal: AbortSignal, turn: Turn, update: (progress: ReadingProgress) => void) {
    const running = new Set<Promise<void>>()
    let failure: unknown
    const runOne = async (entry: Pending) => {
      this.active++
      entry.attempts++
      const begin = this.now()
      let reported = false
      const slowDown = (wait?: number) => {
        if (signal.aborted) return
        reported = true
        this.backoff(wait)
        update(this.snapshot())
      }
      try {
        update(this.snapshot())
        await turn(entry.batch, signal, slowDown)
        this.completed++
        if (this.limit < this.ceiling && !reported && begin >= this.blockedUntil && ++this.successes >= this.limit) {
          this.limit++
          this.successes = 0
        }
      } catch (error) {
        if (signal.aborted) return
        const limited = error instanceof RateLimit
        const timeout = error instanceof Error && error.name === 'TimeoutError'
        if (limited && !reported) slowDown(error.retryAfterMs ?? 2000 * 2 ** (entry.attempts - 1))
        if ((limited || timeout) && entry.attempts < 3) this.waiting.push(entry)
        else {
          this.failed++
          failure ??= limited || timeout
            ? new ReaderError(limited ? 429 : 504, '第 ' + entry.batch + ' 批连续三次' +
              (limited ? '遇到模型限流' : '模型请求超时') + '，已保存其他批次，继续时会补读')
            : error
        }
      } finally {
        this.active--
      }
    }
    try {
      while (running.size || this.waiting.length) {
        signal.throwIfAborted()
        const remaining = Math.ceil(this.blockedUntil - this.now())
        if (remaining > 0 && this.waiting.length) {
          update(this.snapshot())
          await this.wait(remaining, signal)
          continue
        }
        while (this.waiting.length && this.active < this.limit && this.now() >= this.blockedUntil) {
          signal.throwIfAborted()
          const action = runOne(this.waiting.shift()!).finally(() => running.delete(action))
          running.add(action)
        }
        if (running.size) await Promise.race(running)
      }
      signal.throwIfAborted()
      update(this.snapshot())
      if (failure) throw failure
    } finally {
      // Never let a cancelled turn write after a resume has taken ownership.
      await Promise.allSettled(running)
    }
  }
}
