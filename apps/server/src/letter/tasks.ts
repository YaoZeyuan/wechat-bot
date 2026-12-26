import { randomBytes } from 'node:crypto'
import { setImmediate as yieldToServer } from 'node:timers/promises'
import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common'
import { requestLetterStep } from '../automation/automation-agent-dialogue.js'
import { ReaderState } from '../reader/reader-state.js'
import { serverSettings, type ServerSettings } from '../shared/server-settings.js'
import { boundedInt, boundedText, record, ReaderError } from '../shared/input.js'
import { LetterMaterial, type LetterMessage } from './material.js'
import { LetterStore, type Job, type Scope } from './store.js'
import { LetterWriter, present, type Ask } from './writer.js'
import { QueryService } from '../mcp/query-service.js'
import { QueryQueue, type Progress } from '../mcp/query-queue.js'
import { LetterScanPool } from './scan-pool.js'

type Reader = ReturnType<ReaderState['selected']>
type View = { account: string; year: number; scope: Scope; model: string }
type Active = { account: string; id: string; abort: AbortController; done: Promise<void>; progress?: () => Progress; lookup?: Progress; reading?: () => NonNullable<Job['summary']['reading']>; elapsed: () => number }
type Library = {
  sessions(reader: Reader): Scope['sessions']
  create(reader: Reader, scope: Scope): Pick<LetterMaterial, 'batch' | 'context'>
}
const library: Library = { sessions: LetterMaterial.sessions, create: (reader, scope) => new LetterMaterial(reader, scope) }
const token = () => randomBytes(16).toString('hex')
const reason = (e: unknown) => e instanceof ReaderError || (e instanceof Error && e.name === 'TimeoutError')
  ? e.name === 'TimeoutError' ? '本批模型调用超时，可以从当前批次继续' : e.message
  : '本轮处理遇到错误，请检查本机空间、读取状态和 DSH 默认模型后继续'

export class LetterTasks {
  private readonly views = new Map<string, View>()
  private writeFailure?: string
  private active?: Active
  private readonly unsubscribe?: () => void
  private closing = false

  constructor(private readonly store: LetterStore,
    private readonly readers: Pick<ReaderState, 'selected'> & Partial<Pick<ReaderState, 'onSelectionChanged' | 'requireDesktopLogin'>>,
    private readonly ask: Ask, private readonly books: Library = library,
    private readonly now = () => performance.now(), private readonly queries?: QueryService) {
    this.unsubscribe = readers.onSelectionChanged?.(() => {
      this.views.clear()
      this.active?.abort.abort()
    })
  }

  private reader(account: string) {
    const reader = this.readers.selected(account)
    if (reader.accountRef !== account) throw new ReaderError(403, '请重新核对当前账号')
    return reader
  }

  private async model() {
    const name = await this.ask({ phase: 'model' }, AbortSignal.timeout(6000))
    if (!name.trim()) throw new ReaderError(409, '请先在 DSH 中选择默认模型')
    return name
  }

  private progress(task: Job['summary']) {
    if (this.active?.id === task.id && task.status === 'running') {
      task.elapsedMs = this.active.elapsed()
      if (this.active.progress) task.queue = this.active.progress()
      if (this.active.lookup) task.lookup = this.active.lookup
      if (this.active.reading) task.reading = this.active.reading()
    } else if (task.queue && this.queries) Object.assign(task.queue, this.queries.queue.snapshot())
  }

  private async preview(account: string, year: number) {
    const model = await this.model()
    const sessions = this.books.sessions(this.reader(account))
    const until = Math.min(new Date(year + 1, 0, 1).getTime(), Date.now() + 1)
    const scopeToken = token()
    if (this.views.size >= 8) this.views.delete(this.views.keys().next().value!)
    this.views.set(scopeToken, { account, model, year, scope: {
      taskId: token(), sessions, start: new Date(year, 0, 1).getTime(), end: until,
    } })
    return { sessions, model, scopeToken, until }
  }

  private scope(input: Record<string, unknown>, account: string, year: number) {
    const scopeToken = boundedText(input.scopeToken, '预览编号', 32)
    const view = this.views.get(scopeToken)
    if (!view || view.account !== account || view.year !== year) throw new ReaderError(409, '请重新预览当前账号和年份')
    if (!Array.isArray(input.excluded)) throw new ReaderError(422, '请核对排除的会话')
    const excluded = new Set(input.excluded.map(item => boundedText(item, '会话', 256)))
    const sessions = view.scope.sessions.filter(s => !excluded.has(s.id))
    if (!sessions.length || sessions.length + excluded.size !== view.scope.sessions.length) {
      throw new ReaderError(422, '请至少选择一个预览范围内的会话，并核对排除项')
    }
    return { model: view.model, scope: { ...view.scope, sessions }, scopeToken, excludedCount: excluded.size }
  }

  private async sample(account: string, scope: Scope) {
    const book = this.books.create(this.reader(account), scope)
    const start = Date.now()
    let attempts = 0
    for (const session of scope.sessions) {
      let cursor: string | undefined
      do {
        this.reader(account)
        const page = await book.batch(session.id, cursor)
        this.reader(account)
        const message = page.items.find(row => row.source !== '占位') ?? page.items[0]
        if (message) return { sample: { year: new Date(scope.start).getFullYear(), material: { batch: present([message]) } } }
        if (++attempts >= 150 || Date.now() - start >= 8000) {
          return { sample: '本次限时抽查没有找到本人发言。可以调整会话范围重新预览。' }
        }
        cursor = page.next
        await yieldToServer()
      } while (cursor)
    }
    return { sample: '在所选时段和会话中未找到本人发言。' }
  }

  async control(input: Record<string, unknown>) {
    if (this.closing) throw new ReaderError(409, '工作台正在关闭')
    const account = boundedText(input.accountRef, '读取账号', 24)
    this.reader(account)
    const { action } = input
    if (action === 'preview' || action === 'sample' || action === 'start' || action === 'resume') {
      this.readers.requireDesktopLogin?.(account)
    }
    if (action === 'list') {
      const items = this.store.list(account)
      for (const task of items) this.progress(task)
      for (const task of items) if (task.id === this.writeFailure) {
        task.status = 'failed'
        task.error = '未能保存本轮进度，请检查数据目录或磁盘空间后继续'
      }
      return { items }
    }
    if (action === 'preview' || action === 'sample' || action === 'start') {
      const year = boundedInt(input.year, '年份', 2011, new Date().getFullYear())
      if (action === 'preview') return this.preview(account, year)
      const { scope, model, scopeToken, excludedCount } = this.scope(input, account, year)
      if (action === 'sample') return this.sample(account, scope)
      if (input.model !== model || await this.model() !== model) throw new ReaderError(409, '模型已更换，请重新预览')
      this.reader(account)
      if (this.active || this.closing || !this.views.delete(scopeToken)) throw new ReaderError(409, '请先核对进行中的来信')
      const startedAt = Date.now()
      const id = scope.taskId
      scope.end = Math.min(startedAt + 1, new Date(year + 1, 0, 1).getTime())
      const job: Job = {
        account, scope, phase: 'scan', session: 0, nextBatch: 1, noteNumber: 0, readingChars: 0, unknown: 0, placeholders: 0,
        summary: { id, year, model, startedAt, updatedAt: startedAt, status: 'running', stage: '整理本人发言',
          scopeCount: scope.sessions.length, excludedCount, scanned: 0, scannedSessions: 0, indexed: 0, totalBatches: 0,
          batches: 0, read: 0, months: [], coverage: {}, gaps: [] },
      }
      this.store.commit(job, () => this.store.log(job, '本人已在工作台发起', { model, year, start: scope.start,
        until: scope.end, scopeCount: scope.sessions.length, excludedCount }))
      this.launch(job)
      return { id }
    }
    const id = boundedText(input.id, '任务', 32)
    const job = this.store.get(account, id)
    if (!job) throw new ReaderError(404, '当前读取账号下找不到这封信')
    if (id === this.writeFailure) {
      job.summary.status = 'failed'
      job.summary.error = '未能保存本轮进度，请检查数据目录或磁盘空间后继续'
    }
    if (action === 'detail') {
      const type = input.type
      if (type === 'coverage') {
        const page = this.store.roomPage(job, boundedInt(input.after ?? 0, '位置', 0, Number.MAX_SAFE_INTEGER),
          boundedInt(input.limit ?? 30, '页大小', 1, 100), input.status === 'failed')
        this.progress(job.summary)
        return { task: job.summary, ...page }
      }
      if (type !== 'trace' && type !== 'note' && type !== 'source') throw new ReaderError(422, '请选择记录类型')
      const page = this.store.events(job, type, boundedInt(input.after ?? 0, '位置', 0, Number.MAX_SAFE_INTEGER),
        boundedInt(input.limit ?? 40, '页大小', 1, 100), input.ref == null ? undefined : boundedText(input.ref, '引用', 60),
        input.before == null ? undefined : boundedInt(input.before, '页尾', 1, Number.MAX_SAFE_INTEGER))
      this.progress(job.summary)
      return { task: job.summary, ...page }
    }
    if (action === 'pause' && this.active?.id === id && this.active.account === account) {
      const active = this.active
      active.abort.abort()
      await active.done
      this.reader(account)
      return { id }
    }
    if (action === 'resume' && ['paused', 'failed'].includes(job.summary.status)) {
      if (job.summary.scannedSessions >= job.scope.sessions.length && job.phase === 'scan') {
        throw new ReaderError(422, '没有本人发言，请重新选取范围')
      }
      if (await this.model() !== job.summary.model) throw new ReaderError(409, '请先恢复本次使用的 DSH 模型')
      this.reader(account)
      if (this.active || this.closing) throw new ReaderError(409, '请先暂停正在写的来信')
      job.summary.status = 'running'
      job.consecutiveTimeouts = 0
      delete job.summary.error
      this.store.commit(job, () => this.store.log(job, '从已保存进度继续', { phase: job.phase, batch: job.nextBatch }))
      this.launch(job)
      return { id }
    }
    throw new ReaderError(409, '请核对来信任务状态')
  }

  private launch(job: Job) {
    const abort = new AbortController()
    const id = job.summary.id
    // Persist active time only. Pauses, machine restarts and time spent on an
    // older build without a clock are excluded.
    const carried = job.summary.elapsedMs ?? 0
    const started = this.now()
    const elapsed = () => carried + Math.round(this.now() - started)
    delete job.summary.budgetMs
    job.summary.elapsedMs = carried
    this.writeFailure = undefined
    // Publish the active handle before scan() synchronously registers progress.
    const done = Promise.resolve().then(() => this.run(job, abort.signal, elapsed)).catch(() => {
      // If even writing the failure status failed (for example a full disk),
      // leave the earlier SQLite checkpoint intact for recovery on restart.
      this.writeFailure = id
    }).finally(() => {
      if (this.active?.abort === abort) this.active = undefined
    })
    this.active = { id, account: job.account, abort, done, elapsed }
  }

  private async run(job: Job, signal: AbortSignal, elapsed: () => number) {
    const { account } = job
    try {
      const reader = this.reader(account)
      let checked = performance.now()
      const check = () => {
        signal.throwIfAborted()
        if (performance.now() - checked >= 5000) {
          this.readers.requireDesktopLogin?.(account)
          checked = performance.now()
        }
        if (this.reader(account) !== reader) throw new ReaderError(409, '账号资料已变化，请核对后继续')
      }
      const book = this.books.create(reader, job.scope)
      if (job.phase === 'scan') {
        const pool = this.queries ? new LetterScanPool(this.readers as ReaderState) : undefined
        try {
          const material = pool ? {
            batch: (id: string, cursor?: string) => pool.page(reader, job.scope, id, cursor, signal),
            context: book.context.bind(book),
          } : book
          const scanner = new LetterWriter(this.store, material, this.ask, check, elapsed)
          await scanner.scan(job, signal, this.queries?.queue ?? new QueryQueue(), progress => {
            if (this.active) this.active.progress = progress
          })
        } finally {
          await pool?.close()
        }
      }
      const writer = new LetterWriter(this.store, book, this.ask, check, elapsed, progress => {
        if (this.active?.id === job.summary.id) this.active.lookup = progress
      }, reading => {
        if (this.active?.id === job.summary.id) this.active.reading = reading
      })
      while (job.summary.status === 'running') {
        await yieldToServer()
        check()
        job.summary.elapsedMs = elapsed()
        const detach = this.queries?.attach(job, this.store)
        try { await writer.write(job, signal) }
        finally {
          detach?.()
          if (this.active) delete this.active.lookup
        }
      }
    } catch (error) {
      // A half-finished model turn must never move the persisted reading position.
      const saved = this.store.get(account, job.summary.id)!
      saved.summary.elapsedMs = elapsed()
      delete saved.summary.budgetMs
      const progress = this.active?.progress?.()
      if (progress) {
        saved.summary.queue = progress
        if (progress.failed) saved.summary.stage = '部分会话读取失败，等待补查'
      }
      const reading = this.active?.reading?.()
      if (reading && saved.phase === 'read') {
        saved.summary.reading = reading
        this.store.stopReaders(saved)
        if (reading.failed) saved.summary.stage = '部分批次未完成，等待补读'
      }
      saved.summary.status = signal.aborted ? 'paused' : 'failed'
      saved.summary.error = signal.aborted ? undefined : reason(error)
      this.store.commit(saved, () => this.store.log(saved, signal.aborted ? '任务已暂停' : '本轮中断', {
        error: saved.summary.error, phase: saved.phase, nextBatch: saved.nextBatch,
      }))
    }
  }

  async close() {
    this.closing = true
    this.unsubscribe?.()
    this.active?.abort.abort()
    await this.active?.done
    this.store.close()
  }
}

@Injectable()
export class LetterService implements OnModuleInit, OnModuleDestroy {
  private tasks?: LetterTasks
  constructor(@Inject(serverSettings) private readonly settings: ServerSettings,
              @Inject(ReaderState) private readonly readers: ReaderState,
              @Inject(QueryService) private readonly queries: QueryService) {}

  onModuleInit() {
    if (process.connected && process.env.WECHAT_BOT_DSH_PARENT_PID) process.on('message', this.receive)
  }

  private readonly receive = (command: unknown) => {
    if (!record(command) || command.type !== 'wechat-bot:letter-control' || !record(command.input)
        || typeof command.requestId !== 'string' || !/^[a-f0-9]{32}$/.test(command.requestId)) return
    const { input, requestId } = command
    const respond = (body: object) => {
      if (process.connected) process.send?.({ type: 'wechat-bot:letter-result', requestId, ...body }, () => {})
    }
    // Missing disk space or a read-only data directory must not bring down the workbench.
    try {
      this.tasks ??= new LetterTasks(new LetterStore(this.settings.dataDir), this.readers, requestLetterStep,
        library, () => performance.now(), this.queries)
      void this.tasks.control(input).then(value => respond({ value }), error => respond({ error: reason(error) }))
    } catch (error) {
      respond({ error: reason(error) })
    }
  }

  async onModuleDestroy() {
    process.off('message', this.receive)
    await this.tasks?.close()
  }
}
