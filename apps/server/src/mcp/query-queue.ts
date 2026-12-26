import { setImmediate } from 'node:timers'
import { ReaderError } from '../shared/input.js'

export interface Progress {
  total: number; running: number; queued: number; succeeded: number; failed: number; cancelled: number
  active: number; queueDepth: number; limit: number
}

type Step = (signal: AbortSignal) => Promise<'more' | void>
type Entry = { batch: Batch; step: Step }
type Batch = {
  abort: AbortController
  counts: Pick<Progress, 'total' | 'running' | 'queued' | 'succeeded' | 'failed' | 'cancelled'>
  end: () => void
  error?: unknown
}

/** All batch callers in this service share the same ten slots. Requeue a
 * continuation at the tail so that a long history does not block later work. */
export class QueryQueue {
  private ready: Entry[] = []
  private active = 0
  private scheduled = false
  private readonly limit = 10

  snapshot() {
    return { active: this.active, queueDepth: this.ready.length, limit: this.limit }
  }

  submit(steps: Step[], signal: AbortSignal, completed = 0) {
    signal.throwIfAborted()
    if (this.ready.length + steps.length > 100000) throw new ReaderError(429, '本机排队查询过多，请稍后重试')
    const counts = { total: steps.length + completed, running: 0, queued: steps.length,
      succeeded: completed, failed: 0, cancelled: 0 }
    const abort = new AbortController()
    let resolve!: () => void
    const finished = new Promise<void>(done => { resolve = done })
    const end = () => {
      if (counts.running || counts.queued) return
      signal.removeEventListener('abort', cancel)
      resolve()
    }
    const batch: Batch = { counts, abort, end }
    const cancel = () => {
      abort.abort(signal.reason)
      this.ready = this.ready.filter(row => row.batch !== batch)
      counts.cancelled += counts.queued
      counts.queued = 0
      end()
    }
    signal.addEventListener('abort', cancel, { once: true })
    for (const step of steps) this.ready.push({ batch, step })
    if (!steps.length) end()
    this.pump()
    return {
      progress: () => ({ ...counts, ...this.snapshot() }),
      done: finished.then(() => {
        signal.throwIfAborted()
        if (batch.error) throw batch.error
      }),
    }
  }

  private pump() {
    if (this.scheduled || !this.ready.length || this.active >= this.limit) return
    this.scheduled = true
    setImmediate(() => {
      this.scheduled = false
      while (this.active < this.limit && this.ready.length) void this.run(this.ready.shift()!)
    })
  }

  private async run(entry: Entry) {
    const { batch, step } = entry
    const { counts, abort } = batch
    const signal = abort.signal
    this.active++
    counts.queued--
    counts.running++
    try {
      const next = await step(signal)
      signal.throwIfAborted()
      if (next === 'more') {
        counts.queued++
        this.ready.push(entry)
      } else counts.succeeded++
    } catch (error) {
      if (signal.aborted) counts.cancelled++
      else {
        counts.failed++
        batch.error ??= error
      }
    } finally {
      this.active--
      counts.running--
      batch.end()
      this.pump()
    }
  }
}
