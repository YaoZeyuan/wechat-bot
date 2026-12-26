import { fork, type ChildProcess } from 'node:child_process'
import { availableParallelism, freemem } from 'node:os'
import type { ReaderState } from '../reader/reader-state.js'
import { ReaderError, record } from '../shared/input.js'
import type { LetterMaterial } from './material.js'
import type { Scope } from './store.js'

type Accounts = Pick<ReaderState, 'workerCredentials'>
type Page = Awaited<ReturnType<LetterMaterial['batch']>>
type Grant = ReturnType<Accounts['workerCredentials']>
type Request = {
  id: number; sessionId: string; cursor?: string; signal: AbortSignal
  resolve: (value: Page) => void; reject: (error: unknown) => void
  abort: () => void; timer?: NodeJS.Timeout
}
type Slot = {
  child: ChildProcess; done: Promise<void>; current?: Request
  initialized: boolean; affinity: Set<string>
}
type Options = { workers?: number; spawn?: () => ChildProcess; timeoutMs?: number }

function launch() {
  // The panel grant and the host's service control channel belong to the
  // workspace process. A material reader needs just a private pipe to it.
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => !/^WECHAT_BOT_/i.test(name) && name.toUpperCase() !== 'NODE_OPTIONS'))
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1'
  return fork(new URL('./scan-worker.js', import.meta.url), ['--letter-scan'], {
    execArgv: [], env, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    serialization: 'advanced',
  })
}

// One instance belongs to one private run. It never opens the job store.
// A smaller process count than the scheduler's in-flight limit avoids opening
// ten copies of the same collection of local message shards on modest PCs.
export class LetterScanPool {
  private readonly slots = new Set<Slot>()
  private readonly retiring = new Set<Promise<void>>()
  private readonly queue: Request[] = []
  private readonly limit: number
  private readonly timeoutMs: number
  private readonly spawn: () => ChildProcess
  private binding?: { account: string; scope: Scope; ids: Set<string>; grant: Grant }
  private number = 0
  private closing?: Promise<void>

  constructor(private readonly readers: Accounts, options: Options = {}) {
    const capacity = Math.min(availableParallelism() - 1, Math.floor(freemem() / (768 * 1024 ** 2)))
    this.limit = Math.max(1, Math.min(4, Math.floor(options.workers ?? capacity) || 1))
    this.timeoutMs = options.timeoutMs ?? 90_000
    this.spawn = options.spawn ?? launch
  }

  private check() {
    const { account, grant } = this.binding!
    const current = this.readers.workerCredentials(account)
    if (current.account !== grant.account || current.databasePath !== grant.databasePath
        || current.manifestPath !== grant.manifestPath) {
      throw new ReaderError(409, '读取资料已变化，请核对当前账号后继续')
    }
  }

  async page(reader: { accountRef: string }, scope: Scope, sessionId: string, cursor: string | undefined, signal: AbortSignal) {
    signal.throwIfAborted()
    if (this.closing) throw new ReaderError(409, '来信阅读已结束')
    const account = reader.accountRef
    if (!this.binding) {
      const grant = this.readers.workerCredentials(account)
      const snapshot = structuredClone(scope)
      this.binding = { account, grant, scope: snapshot, ids: new Set(snapshot.sessions.map(s => s.id)) }
    }
    const bound = this.binding
    if (account !== bound.account || scope.taskId !== bound.scope.taskId
        || scope.start !== bound.scope.start || scope.end !== bound.scope.end || !bound.ids.has(sessionId)) {
      throw new ReaderError(403, '当前账号、时段或会话超出本次来信范围')
    }
    return new Promise<Page>((resolve, reject) => {
      const job: Request = {
        id: ++this.number, sessionId, cursor, signal, resolve, reject,
        abort: () => {
          const index = this.queue.indexOf(job)
          if (index >= 0) this.queue.splice(index, 1)
          const active = [...this.slots].find(slot => slot.current === job)
          // Reads are synchronous in the child. End its process on cancellation
          // so a late page cannot be handed to the next request.
          if (active) this.stop(active, signal.reason)
          else reject(signal.reason)
        },
      }
      signal.addEventListener('abort', job.abort, { once: true })
      this.queue.push(job)
      this.schedule()
    })
  }

  private create() {
    const child = this.spawn()
    const done = new Promise<void>(resolve => child.once('close', () => resolve()))
    const slot: Slot = { child, done, initialized: false, affinity: new Set() }
    this.slots.add(slot)
    const lost = () => this.stop(slot, new ReaderError(503, '来信读取进程已中断，可从已保存位置继续'))
    child.once('error', lost)
    child.once('disconnect', lost)
    child.once('close', lost)
    child.on('message', input => {
      const job = slot.current
      if (!job || !record(input) || input.type !== 'wechat-bot:letter-page' || input.id !== job.id) return
      try {
        this.check()
        if (typeof input.error === 'string') throw new ReaderError(502, input.error)
        const page = input.page as Page
        if (!page || !Array.isArray(page.items) || page.items.some(row => row.sessionId !== job.sessionId)) {
          throw new ReaderError(502, '来信读取结果与请求会话不一致')
        }
        if (page.next) {
          slot.affinity.add(job.sessionId)
          if (slot.affinity.size > 8) slot.affinity.delete(slot.affinity.values().next().value!)
        }
        job.resolve(page)
      } catch (error) { job.reject(error) }
      this.clear(slot)
      this.schedule()
    })
    return slot
  }

  private clear(slot: Slot) {
    const job = slot.current
    if (!job) return
    clearTimeout(job.timer)
    job.signal.removeEventListener('abort', job.abort)
    slot.current = undefined
  }

  private stop(slot: Slot, error: unknown) {
    if (!this.slots.delete(slot)) return
    slot.current?.reject(error)
    this.clear(slot)
    this.retiring.add(slot.done)
    void slot.done.then(() => this.retiring.delete(slot.done))
    if (slot.child.exitCode == null && slot.child.signalCode == null) slot.child.kill()
    this.schedule()
  }

  private schedule() {
    while (this.queue.length && !this.closing) {
      const job = this.queue[0]!
      const available = [...this.slots].filter(slot => !slot.current)
      let slot = available.find(worker => worker.affinity.has(job.sessionId)) ?? available[0]
      if (!slot && this.slots.size >= this.limit) return
      this.queue.shift()
      try {
        job.signal.throwIfAborted()
        this.check()
        slot ??= this.create()
      } catch (error) {
        job.signal.removeEventListener('abort', job.abort)
        job.reject(error)
        continue
      }
      const worker = slot
      worker.current = job
      worker.affinity.delete(job.sessionId)
      const fail = () => {
        if (worker.current === job) this.stop(worker, new ReaderError(503, '来信分批读取中断或超时，可从已保存位置继续'))
      }
      job.timer = setTimeout(fail, this.timeoutMs)
      const { scope, account, grant } = this.binding!
      const setup = worker.initialized ? undefined : { scope, account, grant }
      worker.initialized = true
      try {
        worker.child.send({ type: 'wechat-bot:letter-read', id: job.id, sessionId: job.sessionId, cursor: job.cursor, setup },
          error => { if (error) fail() })
      } catch { fail() }
    }
  }

  close() {
    if (this.closing) return this.closing
    const slots = [...this.slots]
    this.closing = Promise.all([...this.retiring, ...slots.map(slot => slot.done)]).then(() => {})
    const error = new ReaderError(409, '来信阅读已结束')
    for (const job of this.queue.splice(0)) {
      job.signal.removeEventListener('abort', job.abort)
      job.reject(error)
    }
    for (const slot of slots) this.stop(slot, error)
    return this.closing
  }
}
