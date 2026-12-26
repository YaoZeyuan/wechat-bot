import { setImmediate as yieldToServer } from 'node:timers/promises'
import { ReaderError } from '../shared/input.js'
import { roomRef, type LetterMaterial, type LetterMessage } from './material.js'
import { ReadingPool, RateLimit, type ReadingProgress } from './reading-pool.js'
import { checks, mergeInputs, type MergeInput } from './merge.js'
import { LetterStore, type Checkpoint, type Job, type Phase, type Note } from './store.js'
import { selectReading } from './selection.js'
import type { QueryQueue, Progress } from '../mcp/query-queue.js'

export type Ask = (input: Record<string, unknown>, cancellation: AbortSignal,
  progress?: (entry: { type: string; label: string; data: unknown }) => void) => Promise<string>
interface Output {
  rateLimited?: boolean; retryAfterMs?: number
  model: string; request?: unknown; response: string; error?: string
  result?: NonNullable<Job['followUp']> & {
    text: string; next?: string; refs: string[]; notes?: Note[]
  }
}

const stages: Record<Phase, string> = {
  scan: '整理本人发言', plan: '规划全年阅读', read: '分批精读', merge: '汇总全年笔记', review: '回查与核对',
  draft: '写第一版信', revise: '核对原话并修订', final: '岁末来信',
}
const kinds: Record<string, string> = {
  plan: '阅读计划', scene: '场景', theme: '主题', withdrawn: '撤回判断', read: '精读摘要', merge: '汇总', review: '查证意见',
}
const limit = 24000
const size = (value: unknown) => JSON.stringify(value).length
const unique = (refs: string[]) => [...new Set(refs)]

// Raw session and database IDs remain on the workbench. Person IDs are stable
// across rooms, but a person's nickname in a group belongs to that room only.
export function present(rows: LetterMessage[], preview = 0) {
  const conversations = new Map<string, unknown>()
  const people = new Map<string, unknown>()
  const messages = rows.map(row => {
    const { sessionId, messageId, time, conversation, people: profiles, ...message } = row
    const room = conversation as { ref: string }
    conversations.set(room.ref, room)
    for (const [id, fields] of Object.entries(profiles as Record<string, Record<string, string>> ?? {})) {
      const { currentGroupNickname, ...person } = fields
      const key = id + '@' + room.ref
      people.set(id, person)
      if (currentGroupNickname) people.set(key, { currentGroupNickname })
    }
    if (preview && row.text.length > preview) {
      message.text = row.text.slice(0, preview)
      Object.assign(message, { truncated: true })
    }
    return { ...message, conversation: room.ref }
  })
  return { conversations: [...conversations.values()], people: Object.fromEntries(people), messages }
}

function excerpt(rows: LetterMessage[], max: number) {
  const selected: LetterMessage[] = []
  for (const row of rows) {
    if (size(present([...selected, row], 170)) <= max) selected.push(row)
  }
  return present(selected, 170)
}

function fromRef(store: LetterStore, job: Job, ref: string) {
  const message = store.source(job, ref)
  if (!message) throw new ReaderError(422, '本轮信件缺少所引消息，请重试当前批次')
  return message
}

export class LetterWriter {
  constructor(
    private readonly store: LetterStore,
    private readonly reader: Pick<LetterMaterial, 'batch' | 'context'>,
    private readonly ask: Ask,
    private readonly check: () => void,
    private readonly elapsed: () => number,
    private readonly lookup?: (progress?: Progress) => void,
    private readonly reading?: (snapshot: () => ReadingProgress) => void,
  ) {}

  async scan(job: Job, signal: AbortSignal, queue: QueryQueue, publish: (get: () => Progress) => void) {
    const { summary, scope } = job
    const id = summary.id
    const db = this.store.db
    const mark = db.prepare('UPDATE letter_rooms SET state=?,error=? WHERE job=? AND position=?')
    // Import the single cursor and the pending busy-room cursors of v1 once.
    if (!db.prepare('SELECT 1 FROM letter_rooms WHERE job=? LIMIT 1').get(id)) {
      const cursors = new Map<number, string | undefined>(job.rotation?.map(r => [r.session, r.cursor]))
      cursors.set(job.session, job.cursor)
      const insert = db.prepare('INSERT INTO letter_rooms(job,position,state,cursor) VALUES (?,?,?,?)')
      this.store.commit(job, () => {
        for (const index of scope.sessions.keys()) {
          const completed = index <= (job.maxVisited ?? job.session - 1) && !cursors.has(index)
          insert.run(id, index, completed ? 'completed' : 'pending', cursors.get(index) ?? null)
        }
        delete job.rotation
        delete job.cursor
      })
    }
    const pending = db.prepare("SELECT position,cursor FROM letter_rooms WHERE job=? AND state!='completed' ORDER BY position").all(id)
    const save = db.prepare(`UPDATE letter_rooms SET state=?,cursor=?,unknown=unknown+?,placeholders=placeholders+?,
      indexed=indexed+?,error=NULL WHERE job=? AND position=?`)
    const work = pending.map(row => {
      const index = Number(row.position)
      const session = scope.sessions[index]!
      let cursor = row.cursor == null ? undefined : String(row.cursor)
      return async (stop: AbortSignal) => {
        for (let part = 0; part < 2; part++) {
          this.check()
          summary.currentSession = index + 1
          mark.run('running', null, id, index)
          const started = performance.now()
          try {
            const page = await this.reader.batch(session.id, cursor)
            stop.throwIfAborted()
            this.check()
            if (page.next && page.next === cursor) throw new ReaderError(409, '阅读位置没有前进，请检查本机会话')
            this.store.commit(job, () => {
              const { indexed } = summary
              const { unknown, missing } = this.savePage(job, page, index, started)
              save.run(page.next ? 'pending' : 'completed', page.next ?? null, unknown,
                missing, summary.indexed - indexed, id, index)
              if (!page.next) summary.scannedSessions++
            })
            cursor = page.next
            if (!cursor) return
          } catch (error) {
            if (!stop.aborted) mark.run('failed', error instanceof ReaderError ? error.message : '读取中断，等待补查', id, index)
            throw error
          }
        }
        return 'more' as const
      }
    })
    const batch = queue.submit(work, signal, summary.scannedSessions)
    publish(batch.progress)
    try {
      await batch.done
    } finally {
      summary.queue = batch.progress()
      db.prepare("UPDATE letter_rooms SET state='pending' WHERE job=? AND state='running'").run(id)
    }
    this.check()
    this.store.commit(job, () => this.endScan(job))
  }

  private savePage(job: Job, page: Awaited<ReturnType<LetterMaterial['batch']>>, index: number, start: number) {
    const { summary } = job
    const priorUnknown = job.unknown
    const priorMissing = job.placeholders
    // Merge small pages across quiet sessions so that each page does not cost a model call.
    const groups = new Map<number, LetterMessage[]>()
    for (const message of page.items) {
      const chars = size(present([message]))
      if (chars > limit) throw new ReaderError(422, '单条聊天资料超出本批阅读容量，请检查原消息')
      if (!summary.totalBatches || job.readingChars + chars > limit) {
        summary.totalBatches++
        job.readingChars = 0
      }
      job.readingChars += chars
      const group = groups.get(summary.totalBatches) ?? []
      group.push(message)
      groups.set(summary.totalBatches, group)
    }
    for (const [batch, items] of groups) this.store.saveMessages(job, items, batch)
    summary.scanned += page.scanned
    for (const gap of page.gaps ?? []) {
      if (gap.includes('占位')) job.placeholders += parseInt(gap) || 0
      else if (gap.includes('发送者')) job.unknown += parseInt(gap) || 0
      else if (!summary.gaps.includes(gap)) summary.gaps.push(gap)
    }
    summary.elapsedMs = this.elapsed()
    const interval = summary.elapsedMs - (job.rateStart ?? 0)
    if (interval >= 5000) {
      summary.recentRate = Math.round((summary.scanned - (job.rateCount ?? 0)) * 1000 / interval)
      job.rateStart = summary.elapsedMs
      job.rateCount = summary.scanned
    }
    if (page.items.length || page.gaps?.length) this.store.log(job, '读取本人发言', {
      tool: 'read_my_message_batch', session: job.scope.sessions[index]!.name, position: index + 1,
      scanned: page.scanned, items: page.items.length, gaps: page.gaps, tookMs: Math.round(performance.now() - start),
    })
    return { unknown: job.unknown - priorUnknown, missing: job.placeholders - priorMissing }
  }

  private endScan(job: Job) {
    const { summary, scope } = job
    delete summary.currentSession
    if (job.unknown) summary.gaps.push(job.unknown + ' 条无法确认发送人，未归入本人')
    if (job.placeholders) summary.gaps.push(job.placeholders + ' 条已识别本人，缺少可读正文')
    const missing = []
    for (let m = 1; m <= new Date(scope.end - 1).getMonth() + 1; m++) {
      if (!summary.months.includes(m)) missing.push(m)
    }
    if (missing.length) summary.gaps.push(missing.join('、') + ' 月在已查范围内没有可确认的本人发言')
    this.store.log(job, '核对本地记录覆盖', { tool: 'query_my_conversations', coverage: summary.coverage, gaps: summary.gaps })
    if (!summary.indexed) {
      summary.status = 'failed'
      summary.error = '该范围内没有可确认的本人发言，请重新选择年份或会话。'
      job.session = scope.sessions.length
      summary.stage = '缺少材料'
    } else {
      job.phase = 'plan'
      summary.stage = '按月份和会话选择关键对话'
    }
  }

  private samples(job: Job) {
    const selected = new Map<string, LetterMessage[]>()
    for (const month of Object.keys(job.summary.coverage).sort()) {
      selected.set(month, this.store.sample(job, month, 4))
    }
    // Take turns, so every readable month gets a first choice.
    return excerpt([0, 1, 2, 3].flatMap(index => [...selected.values()].flatMap(rows => rows.slice(index, index + 1))), 18000)
  }

  private async prepare(job: Job, signal: AbortSignal, batchNumber: number, merge?: MergeInput) {
    const { summary, phase } = job
    const reading = phase === 'read'
    const independent = reading || !!merge
    const followUp = merge
      ? checks(merge.reports.map(report => report.followUp))
      : reading && batchNumber !== 1 ? undefined : job.followUp
    const store = this.store
    const rows = reading ? store.batch(job, batchNumber) : []
    if (phase === 'read' && !rows.length) throw new ReaderError(409, '已保存的阅读批次缺失')
    const needsSamples = phase === 'plan' || (!merge && !job.handoff && !rows.length)
      || (!summary.batches && !job.draft && phase === 'final')
    const samples = needsSamples ? this.samples(job) : undefined
    const batch = rows.length ? present(rows) : undefined
    const results = []
    for (const search of followUp?.searches ?? []) {
      const hits = store.search(job, search.terms, search.month)
      const result = excerpt(hits, 3600)
      results.push({ ...search, ...result })
      store.log(job, '跨会话检索本人原话', { tool: 'search_my_messages', ...search, result })
    }
    const draft = independent ? undefined : store.note(job, job.draft)
    const review = independent ? undefined : store.note(job, job.review)
    const handoff = independent ? undefined : store.note(job, job.handoff)
    const index = independent ? [] : store.directory(job)
    // A keyword raised in December may lead back to an early note that is no
    // longer visible on the last page of the chronological directory.
    const recent = new Set(index.map(entry => entry.ref))
    const matches = []
    for (const { terms } of followUp?.searches ?? []) {
      for (const term of terms) {
        const found = store.directory(job, term).filter(n => !recent.has(n.ref)).slice(0, 2)
        for (const row of found) {
          if (matches.length >= 12) break
          recent.add(row.ref)
          matches.push(row)
        }
        store.log(job, '查找旧笔记', { tool: 'search_notes', term, hits: found.map(n => n.ref) })
        if (matches.length >= 12) break
      }
      if (matches.length >= 12) break
    }
    index.push(...matches)
    const topics = independent || phase === 'plan' ? [] : store.reviews(job)
    const notes = (followUp?.openNotes ?? []).map(id => store.note(job, id)).filter(Boolean)
    const plan = store.note(job, job.plan)
    const notebook = reading ? { plan } : {
      plan, handoff, draft, review, index, notes, topics,
      merged: store.note(job, job.merged), reports: merge?.reports,
    }
    if (!reading && job.noteNumber) store.log(job, '翻阅计划、交接和旧稿', {
      tool: 'read_notes', openNotes: followUp?.openNotes, draft: job.draft, plan: job.plan, handoff: job.handoff,
      directory: index.map(entry => entry.ref),
    })
    const material = {
      coverage: summary.coverage, gaps: summary.gaps, samples, batch, searchResults: results,
      readingScope: { available: summary.indexed, selected: summary.selectedCount, alreadyRead: summary.read,
        sampled: summary.sampled, checkedSessions: summary.scannedSessions, totalSessions: summary.scopeCount },
      context: [] as ReturnType<typeof present>[], batchNumber, totalBatches: summary.totalBatches,
      mergeLevel: merge?.mergeLevel, groupNumber: merge?.group,
    }
    if (samples) store.log(job, '按月份抽读全年', { tool: 'sample_my_exchanges', samples })
    if (batch) store.log(job, '展开本人发言 · 第 ' + batchNumber + ' 批', {
      tool: 'read_my_message_batch', batch: batchNumber, count: rows.length, refs: rows.map(row => row.ref),
    })
    const cite = independent || phase === 'plan' ? [] : (draft ?? handoff)?.refs ?? []
    // Revision and final checks need at least one first-person source, even
    // when an earlier handoff contained only other people's replies.
    const evidence = unique([...cite, ...topics.flatMap(note => note.refs), ...index.flatMap(note => note.refs)])
    const firstPerson = ['draft', 'revise', 'final'].includes(phase)
      ? evidence.find(ref => store.source(job, ref)?.mine) ?? store.batch(job, 1)[0]?.ref
      : undefined
    const wanted = unique([...firstPerson ? [firstPerson] : [], ...(followUp?.expand ?? []), ...cite]).slice(0, 8)
    const input = { phase, model: summary.model, year: summary.year, material, notebook,
      task: '我想收到一封老朋友写给我的信。请回顾全年不同状态下的我，温暖而诚实地写出你观察到的事。'
        + 'P0 是我。人物表中 P…@C… 表示这个人只在该群使用的称呼。current 开头的资料是当前备注。'
        + '优先核对明确引用。若需要开启其他笔记、搜索不同月份或补读一句话，请按约定给出编号与检索词。' }
    if (merge && size(input) > 74_000) {
      // Reports already contain the handoffs. Keep all of them before adding optional context.
      notes.length = 0
      results.length = 0
      if (size(input) > 74_000) throw new ReaderError(422, '汇总材料超出单轮容量，请核对本机阅读笔记')
    }
    for (const ref of wanted) {
      signal.throwIfAborted()
      this.check()
      const source = fromRef(store, job, ref)
      const context = await this.reader.context(source.sessionId, source.messageId, ref)
      signal.throwIfAborted()
      this.check()
      const slice = present(context.length ? context : [source])
      if (size(input) + size(slice) > 79_000) {
        if (!material.context.length) material.context.push(present([source], 500))
        store.log(job, '本轮补读达到输入上限', { ref, remaining: wanted.slice(wanted.indexOf(ref)) })
        break
      }
      material.context.push(slice)
      store.commit(job, () => {
        store.saveMessages(job, context, null)
        store.log(job, '回查原话、引用与相邻回应', { tool: 'query_my_exchanges', ref, result: slice,
          missing: !context.length })
        if (!context.length && summary.gaps.length < 40) summary.gaps.push(ref + ' 回查时缺少原记录，沿用本批快照')
      })
      await yieldToServer()
    }
    return { input, rows, merge }
  }

  private readonly lookups = new Map<number, Progress>()

  private reportLookup(batch: number, progress?: Progress) {
    if (!this.lookup) return
    if (progress) this.lookups.set(batch, progress)
    else if (!this.lookups.delete(batch)) return
    if (!this.lookups.size) return this.lookup(undefined)
    const totals = { ...(progress ?? this.lookups.values().next().value!) }
    for (const key of ['total','running','queued','succeeded','failed','cancelled'] as const) {
      totals[key] = [...this.lookups.values()].reduce((sum, item) => sum + item[key], 0)
    }
    this.lookup(totals)
  }

  private async readAll(job: Job, signal: AbortSignal) {
    const { summary } = job
    job.reports ??= summary.batches ? this.store.priorBatches(job) : {}
    if (Object.keys(job.reports).length !== summary.batches) throw new ReaderError(409, '旧阅读进度与已保存笔记不符，请检查历史批次')
    const numbers = Array.from({ length: summary.totalBatches }, (_, i) => i + 1).filter(n => !job.reports![n])
    const prior = { ...job.readAttempts }
    const pool = new ReadingPool(numbers, summary.batches)
    summary.stage = stages.read
    job.readFailures = []
    const update = (progress: ReadingProgress) => { summary.reading = progress }
    update(pool.snapshot())
    this.reading?.(() => pool.snapshot())
    this.store.commit(job, () => this.store.log(job, '按独立批次精读', {
      planned: summary.totalBatches, retained: summary.batches, pending: numbers, limit: pool.snapshot().limit,
    }))
    await pool.run(signal, async (batch, stop, slowDown) => {
      const timeout = AbortSignal.timeout(600_000)
      const turn = AbortSignal.any([stop, timeout])
      const attempts = (job.readAttempts ??= {})
      const attempt = attempts[batch] = (attempts[batch] ?? 0) + 1
      this.store.commit(job, () => {
        this.store.log(job, '第 ' + batch + ' 批开始精读', { batch, attempt, limit: pool.snapshot().limit })
      })
      try {
        await this.writeTurn(job, turn, batch, slowDown)
      } catch (error) {
        this.check()
        stop.throwIfAborted()
        summary.elapsedMs = this.elapsed()
        const timedOut = timeout.aborted || (error instanceof Error && error.name === 'TimeoutError')
        const limited = error instanceof RateLimit
        const canRetry = (limited || timedOut) && attempt - (prior[batch] ?? 0) < 3
        if (!canRetry) job.readFailures!.push(batch)
        const reason = limited ? '限流' : timedOut ? '请求超时' : '调用中断'
        this.store.commit(job, () => this.store.log(job, '第 ' + batch + ' 批精读' + reason, {
          phase: 'read', batch, attempt, canRetry, limit: pool.snapshot().limit,
        }))
        if (timedOut) throw new DOMException('本批精读超时', 'TimeoutError')
        throw error
      } finally {
        this.reportLookup(batch)
      }
    }, update)
    this.check()
    signal.throwIfAborted()
    this.store.commit(job, () => {
      if (summary.batches !== summary.totalBatches) throw new ReaderError(409, '精读尚有缺口，请继续补读')
      job.phase = 'merge'
      job.nextBatch = summary.totalBatches + 1
      delete job.handoff
      delete job.followUp
      job.consecutiveTimeouts = 0
      summary.stage = stages.merge
      this.store.log(job, '全部批次已精读，开始汇总', { batches: summary.batches, read: summary.read })
    })
  }

  async write(job: Job, signal: AbortSignal) {
    const { summary } = job
    if (summary.selectedCount == null) {
      await selectReading(this.store, job, 36, row => size(present([row])), limit, this.check)
      summary.elapsedMs = this.elapsed()
      summary.stage = stages[job.phase]
      this.store.commit(job, () => this.store.log(job, '核对关键对话选材', {
        indexed: summary.indexed, selected: summary.selectedCount, batches: summary.totalBatches, elapsedMs: summary.elapsedMs,
      }))
    }
    if (job.phase === 'read' || (job.phase === 'review' && !job.reports && summary.batches > 0)) {
      job.phase = 'read'
      await this.readAll(job, signal)
      return
    }
    const merges = job.phase === 'merge' ? mergeInputs(this.store, job) : []
    if (merges[0]?.mergeLevel === 'group') {
      const pending = new Map(merges.map(item => [item.group, item]))
      const groups = new ReadingPool([...pending.keys()], job.groups?.filter(Boolean).length ?? 0)
      await groups.run(signal, async (number, stop, backoff) => {
        const turn = AbortSignal.any([stop, AbortSignal.timeout(600_000)])
        try { await this.writeTurn(job, turn, number, backoff, pending.get(number)) }
        finally { this.reportLookup(number) }
      }, () => {})
      return
    }
    const timeout = AbortSignal.timeout(600_000)
    try {
      await this.writeTurn(job, AbortSignal.any([signal, timeout]), job.nextBatch, undefined, merges[0])
    } catch (error) {
      this.check()
      if (!timeout.aborted && !(error instanceof Error && error.name === 'TimeoutError')) throw error
      summary.elapsedMs = this.elapsed()
      job.consecutiveTimeouts = (job.consecutiveTimeouts ?? 0) + 1
      this.store.commit(job, () => this.store.log(job, '模型本轮等待超时', {
        phase: job.phase, elapsedMs: summary.elapsedMs, attempts: job.consecutiveTimeouts,
      }))
      if (job.consecutiveTimeouts >= 3) throw new ReaderError(504, '连续三次模型请求超时，已保留进度，请检查模型后继续本轮')
    }
  }

  private async writeTurn(job: Job, signal: AbortSignal, batchNumber: number, slowDown?: (ms?: number) => void,
      part?: MergeInput) {
    const { summary, phase } = job
    const { input, rows, merge } = await this.prepare(job, signal, batchNumber, part)
    signal.throwIfAborted()
    this.check()
    const tag = phase === 'read' ? ' · 第 ' + batchNumber + ' 批' : merge?.group ? ' · 第 ' + merge.group + ' 组' : ''
    const scope = { phase, batch: phase === 'read' ? batchNumber : undefined,
      group: merge?.group, attempt: phase === 'read' ? job.readAttempts?.[batchNumber] : undefined }
    this.store.log(job, stages[phase] + tag + ' · 提交材料', { ...scope, model: summary.model })
    const queryScope = {
      task_id: summary.id, account_ref: job.account, start_ms: job.scope.start, end_ms: job.scope.end,
      sessions: job.scope.sessions.map(({ id }) => ({ id, ref: roomRef(job.account, job.scope.taskId, id) })),
    }
    let throttled = false
    const reply: Output = JSON.parse(await this.ask({ ...input, queryScope }, signal, event => {
      this.check()
      signal.throwIfAborted()
      if (event.type === 'mcp_progress') {
        this.reportLookup(batchNumber, event.data as Progress)
        return
      }
      if (event.type === 'model_rate_limit') {
        throttled = true
        slowDown?.((event.data as Output)?.retryAfterMs)
      }
      this.store.commit(job, () => this.store.log(job, event.label + tag, { ...scope, type: event.type, detail: event.data }))
    }))
    signal.throwIfAborted()
    this.check()
    const { result, ...trace } = reply
    if (trace.request) this.store.log(job, '模型请求 · ' + stages[phase] + tag, trace.request)
    this.store.log(job, '模型输出 · ' + stages[phase] + tag, { ...trace, ...scope, request: undefined })
    if (trace.rateLimited && slowDown && !result?.text) {
      if (!throttled) slowDown(trace.retryAfterMs)
      throw new RateLimit(trace.retryAfterMs)
    }
    if (trace.error || !result?.text || trace.model !== summary.model) {
      throw new ReaderError(502, trace.error || '岁末来信的模型响应无效，请继续重试')
    }
    for (const ref of unique([...result.refs, ...result.notes?.flatMap(n => n.refs) ?? [], ...result.expand ?? []])) {
      fromRef(this.store, job, ref)
    }
    this.store.commit(job, () => {
      summary.elapsedMs = this.elapsed()

      job.consecutiveTimeouts = 0
      const current = this.store.saveNote(job, { kind: phase, title: stages[phase] + tag,
        text: result.text, refs: result.refs, next: result.next })
      const noteRefs = []
      for (const note of result.notes ?? []) {
        const id = this.store.saveNote(job, note)
        noteRefs.push(id)
        if (phase !== 'read' && phase !== 'merge' && note.kind === 'plan') job.plan = id
      }
      const { searches, expand, openNotes } = result
      const point: Checkpoint = { ref: current, noteRefs, followUp: { searches, expand, openNotes } }
      if (phase === 'read') {
        // The note, its source pointers and the completed batch share one transaction.
        // All other batches keep their original plan and their own next steps.
        if (job.reports![batchNumber]) throw new ReaderError(409, '阅读批次已保存，请核对进度')
        job.reports![batchNumber] = point
        summary.batches++
        summary.read += rows.filter(item => !(Number(item.part) > 1)).length
        while (job.reports![job.nextBatch]) job.nextBatch++
        this.store.log(job, '已保存第 ' + batchNumber + ' 批笔记', {
          ...scope, ref: current, noteRefs, completed: summary.batches, total: summary.totalBatches,
        })
        return
      }
      if (merge?.mergeLevel === 'group') {
        job.groups ??= []
        job.groups[merge.group - 1] = point
        summary.stage = '已汇总第 ' + merge.group + ' 组笔记'
        this.store.log(job, summary.stage, { ref: current, group: merge.group, batches: merge.reports.map(r => r.batchNumber) })
        return
      }
      job.handoff = current
      job.followUp = point.followUp
      if (phase === 'plan') {
        job.plan ??= current
        job.phase = 'read'
      } else if (phase === 'merge') {
        job.merged = current
        job.phase = 'review'
      } else if (phase === 'review') {
        job.review = current
        job.phase = 'draft'
      } else if (phase === 'draft' || phase === 'revise') {
        job.draft = current
        job.phase = phase === 'draft' ? 'revise' : 'final'
      } else if (phase === 'final') {
        summary.letter = result.text
        summary.refs = result.refs
        summary.status = 'completed'
      }
      summary.stage = summary.status === 'completed' ? '已成信' : stages[job.phase]
      this.store.log(job, '已保存本轮进度', { phase, ref: current, next: summary.stage, batches: summary.batches })
    })
  }
}
