import { randomUUID } from 'node:crypto'
import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common'
import { LetterMaterial, type LetterMessage } from '../letter/material.js'
import { LetterScanPool } from '../letter/scan-pool.js'
import type { Job, LetterStore, Scope } from '../letter/store.js'
import { ReaderState } from '../reader/reader-state.js'
import { ReaderError, boundedText, boundedInt, record } from '../shared/input.js'
import { QueryQueue, type Progress } from './query-queue.js'

type Query = { id: string; session: string; start: number; end: number; terms: string[] }
type Request = { account: string; id: string; task?: string; queries: Query[] }
type Result = {
  id: string; status: 'queued' | 'running' | 'completed' | 'failed'
  total: number; months: Record<string, number>; cursor?: string; error?: string
  unknown: number; placeholders: number; scanned: number
}
type Attached = { job: Job; store: LetterStore }
type Hit = { ref: string; time: number; text: string }
type Subtask = { spec: Query; state: Result; items: Hit[] }
type Batch = {
  id: string; request: Request; touched: number; tasks: Subtask[]; abort: AbortController
  bytes: number; progress: () => Progress; done: Promise<void>; finished: boolean
}

const lifetime = 30 * 60_000
const capacity = 128 * 1024 * 1024
type Reader = ReturnType<ReaderState['selected']>

function localMonth(time: number) {
  const date = new Date(time)
  return date.getFullYear() + '-' + String(date.getMonth() + 1).padStart(2,'0')
}

function identifier(value: unknown) {
  const id = boundedText(value, '查询标识', 96)
  if (!/^[A-Za-z0-9_.:-]+$/.test(id)) throw new ReaderError(422, '查询标识仅支持英文、数字、下划线、点、冒号和短横线')
  return id
}

function parse(account: string, input: Record<string, unknown>): Request {
  const id = identifier(input.request_id)
  const task = input.task_id == null ? undefined : boundedText(input.task_id, '范围编号', 32)
  if (!Array.isArray(input.queries) || !input.queries.length || input.queries.length > 5000) {
    throw new ReaderError(422, '每次提交 1 至 5,000 项查询，可继续追加批次')
  }
  const ids = new Set<string>()
  const queries = input.queries.map(row => {
    if (!record(row) || Object.keys(row).some(k => !['id','session_id','start_ms','end_ms','terms'].includes(k))) {
      throw new ReaderError(422, '请核对单项查询字段')
    }
    const id = identifier(row.id)
    if (ids.has(id)) throw new ReaderError(422, '同一批次的查询编号不能重复')
    ids.add(id)
    const session = boundedText(row.session_id, '会话', 256)
    const start = boundedInt(row.start_ms, '开始时间', 0, 8640000000000000)
    const end = boundedInt(row.end_ms, '截止时间', start + 1, 8640000000000000)
    const values = row.terms ?? []
    if (!Array.isArray(values) || values.length > 10) throw new ReaderError(422, '每项最多 10 个短语')
    const terms = values.map(v => boundedText(v, '检索短语', 100).toLowerCase())
    return { id, session, start, end, terms }
  })
  return { account, id, task, queries }
}

function empty(id: string): Result {
  return { id, status: 'queued', total: 0, months: {}, unknown: 0, placeholders: 0, scanned: 0 }
}

@Injectable()
export class QueryService implements OnModuleDestroy {
  readonly queue = new QueryQueue()
  private readonly batches = new Map<string, Batch>()
  private readonly cleanup = setInterval(() => this.expire(), 60_000).unref()
  private bytes = 0
  private readonly materials = new Map<string, Attached>()
  private readonly unsubscribe: () => void

  constructor(@Inject(ReaderState) private readonly readers: ReaderState) {
    this.unsubscribe = readers.onSelectionChanged(() => {
      this.clear()
      this.materials.clear()
    })
  }

  attach(job: Job, store: LetterStore) {
    this.materials.set(job.summary.id, { job, store })
    return () => {
      this.materials.delete(job.summary.id)
      for (const item of this.batches.values()) {
        if (item.request.task === job.summary.id && !item.finished) item.abort.abort()
      }
    }
  }

  private forget(batch: Batch) {
    if (!this.batches.delete(batch.id)) return
    batch.abort.abort()
    this.bytes -= batch.bytes
    for (const step of batch.tasks) step.items = []
  }

  private clear() {
    for (const batch of this.batches.values()) this.forget(batch)
  }

  private expire() {
    for (const batch of this.batches.values()) {
      if (batch.finished && Date.now() - batch.touched >= lifetime) this.forget(batch)
    }
  }

  private reserve(bytes: number) {
    if (this.bytes + bytes <= capacity) return
    const inactive = [...this.batches.values()].filter(b => b.finished).sort((a, b) => a.touched - b.touched)
    for (const old of inactive) {
      this.forget(old)
      if (this.bytes + bytes <= capacity) return
    }
    throw new ReaderError(429, '当前批次超出本机查询缓存容量，请缩短时段或增加关键词')
  }

  async call(name: string, input: Record<string, unknown>) {
    if (name === 'currentUser') {
      try { return this.readers.currentUser() }
      catch (error) { this.clear(); throw error }
    }
    const account = boundedText(input.account_ref, '读取账号', 24)
    try { this.readers.currentUser(account) }
    catch (error) {
      if ([...this.batches.values()].some(b => b.request.account === account)) this.clear()
      throw error
    }
    const reader = this.readers.selected(account)
    if (name === 'list_my_conversations') {
      const cursor = boundedInt(input.cursor ?? 0, '会话位置', 0, Number.MAX_SAFE_INTEGER)
      const rows = LetterMaterial.sessions(reader)
      return { account_ref: account, items: rows.slice(cursor, cursor + 500),
        next_cursor: cursor + 500 < rows.length ? cursor + 500 : undefined }
    }
    this.expire()
    let batch: Batch | undefined
    if (name === 'submit_queries') {
      const spec = parse(account, input)
      batch = [...this.batches.values()].find(b => b.request.id === spec.id && b.request.account === account)
      if (batch?.abort.signal.aborted) {
        this.forget(batch)
        batch = undefined
      }
      if (batch && JSON.stringify(spec) !== JSON.stringify(batch.request)) throw new ReaderError(409, '同一请求编号已有不同的查询内容')
      batch ??= this.launch(reader, spec)
    } else {
      const id = boundedText(input.batch_id, '批次编号', 32)
      batch = this.batches.get(id)
    }
    if (!batch || batch.request.account !== account || batch.abort.signal.aborted) {
      throw new ReaderError(404, '批次已失效，请重新提交查询')
    }
    batch.touched = Date.now()
    const response = { batch_id: batch.id, progress: batch.progress() }
    if (name !== 'get_query_result') return response
    if (response.progress.running || response.progress.queued) throw new ReaderError(409, '查询仍在运行，请查看查询进度')
    return { ...response, ...this.results(batch, input) }
  }

  private results(batch: Batch, input: Record<string, unknown>) {
    const cursor = boundedInt(input.cursor ?? 0, '查询位置', 0, Number.MAX_SAFE_INTEGER)
    if (input.query_id != null) {
      const id = identifier(input.query_id)
      const task = batch.tasks.find(item => item.spec.id === id)
      if (!task) throw new ReaderError(404, '请核对本批次的子查询编号')
      let bytes = 0
      const items = []
      for (const item of task.items.slice(cursor, cursor + 500)) {
        bytes += Buffer.byteLength(item.text) + 80
        if (items.length && bytes > 120_000) break
        items.push(item)
      }
      const end = cursor + items.length
      return { results: [{ ...task.state, items }], next_cursor: end < task.items.length ? end : undefined }
    }
    const results = []
    let bytes = 0
    for (const row of batch.tasks.slice(cursor, cursor + 100)) {
      const items = row.items.slice(0, 4).map(hit => ({ ...hit, text: hit.text.slice(0, 300) }))
      const preview = { ...row.state, items }
      bytes += Buffer.byteLength(JSON.stringify(preview))
      if (results.length && bytes > 120_000) break
      results.push(preview)
    }
    const end = cursor + results.length
    return { results, next_cursor: end < batch.tasks.length ? end : undefined }
  }

  private launch(reader: Reader, spec: Request): Batch {
    const id = randomUUID().replaceAll('-', '')
    const attached = spec.task ? this.materials.get(spec.task) : undefined
    if (spec.task && (!attached || attached.job.account !== spec.account)) throw new ReaderError(403, '来信查询范围已失效')
    const sessions = attached?.job.scope.sessions ?? LetterMaterial.sessions(reader)
    const allowed = new Set(sessions.map(room => room.id))
    const targets = new Set<string>()
    const until = attached?.job.scope.end ?? Date.now() + 1
    for (const query of spec.queries) {
      if (!allowed.has(query.session) || query.start < (attached?.job.scope.start ?? 0)
          || (attached && query.end > until)) throw new ReaderError(403, '请核对会话、账号和时间范围')
      if (query.start >= until) throw new ReaderError(422, '开始时间晚于本次可读时刻')
      targets.add(query.session)
    }
    const scope: Scope = { start: Math.min(...spec.queries.map(q => q.start)),
      end: Math.min(until, Math.max(...spec.queries.map(q => q.end))), taskId: id,
      sessions: sessions.filter(row => targets.has(row.id)) }
    const tasks: Subtask[] = spec.queries.map(q => ({ spec: q, state: empty(q.id), items: [] }))
    const overhead = Buffer.byteLength(JSON.stringify(spec)) + tasks.length * 2048
    this.reserve(overhead)
    const abort = new AbortController()
    const pool = attached ? undefined : new LetterScanPool(this.readers, { workers: 2 })
    let checked = performance.now()
    const check = () => {
      abort.signal.throwIfAborted()
      this.readers.selected(spec.account)
      if (performance.now() - checked >= 5000) {
        try { this.readers.currentUser(spec.account) }
        catch (error) { abort.abort(error); throw error }
        checked = performance.now()
      }
    }
    const lastMatches = new Map<string, string>()
    const steps = tasks.map(({ spec: q, state, items }) => async (signal: AbortSignal) => {
      check()
      state.status = 'running'
      try {
        const page = attached ? this.indexed(attached, q, state.cursor)
          : await pool!.page(reader, scope, q.session, state.cursor, signal)
        check()
        if (page.next && page.next === state.cursor) throw new ReaderError(409, '查询位置没有前进')
        for (const row of page.items) {
          if (!row.mine || row.sessionId !== q.session || row.time < q.start || row.time >= q.end) continue
          if (row.source === '占位') { state.placeholders++; continue }
          if (q.terms.length && !q.terms.some(word => row.text.toLowerCase().includes(word))) continue
          const cost = 160 + row.text.length * 2
          this.reserve(cost)
          this.bytes += cost
          batch.bytes += cost
          items.push({ ref: row.ref, time: row.time, text: row.text })
          if (!row.messageId || row.messageId !== lastMatches.get(q.id)) {
            lastMatches.set(q.id, row.messageId)
            state.total++
            const month = localMonth(row.time)
            state.months[month] = (state.months[month] ?? 0) + 1
          }
        }
        for (const gap of page.gaps ?? []) if (gap.includes('发送者')) state.unknown += parseInt(gap) || 0
        state.scanned += page.scanned
        state.cursor = page.next
        state.status = page.next ? 'queued' : 'completed'
        if (page.next) return 'more' as const
      } catch (error) {
        state.status = 'failed'
        state.error = error instanceof ReaderError ? error.message : '查询失败，可重新提交本项'
        throw error
      }
    })
    const scheduled = this.queue.submit(steps, abort.signal)
    const done = scheduled.done.catch(() => { /* Failed items have individual errors. */ }).finally(async () => {
      batch.finished = true
      batch.touched = Date.now()
      await pool?.close()
    })
    const batch: Batch = { id, request: spec, tasks, abort, done, touched: Date.now(),
      progress: scheduled.progress, bytes: overhead, finished: false }
    this.bytes += overhead
    this.batches.set(id, batch)
    return batch
  }

  private indexed({ job, store }: Attached, query: Query, cursor?: string) {
    const found = store.db.prepare(`SELECT rowid AS n,data FROM material WHERE job=? AND session=?
      AND stamp>=? AND stamp<? AND batch IS NOT NULL AND rowid>? ORDER BY rowid LIMIT 501`)
      .all(job.summary.id, query.session, query.start, query.end, Number(cursor ?? 0))
    const items: LetterMessage[] = found.slice(0, 500).map(row => JSON.parse(String(row.data)))
    return { items, scanned: items.length, next: found.length > 500 ? String(found[499]!.n) : undefined, gaps: [] as string[] }
  }

  async onModuleDestroy() {
    clearInterval(this.cleanup)
    this.unsubscribe()
    const pending = Array.from(this.batches.values(), batch => batch.done)
    this.clear()
    await Promise.allSettled(pending)
  }
}
