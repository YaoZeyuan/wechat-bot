import { setImmediate as yieldToServer } from 'node:timers/promises'
import { ReaderError } from '../shared/input.js'
import type { LetterMaterial, LetterMessage } from './material.js'
import { LetterStore, type Job, type Phase, type Note } from './store.js'
import { selectReading } from './selection.js'
import { FINISH_BY, SCAN_MS, maxBatches, nextPhase, remaining, timeoutOf } from './budget.js'

export type Ask = (input: Record<string, unknown>, cancellation: AbortSignal) => Promise<string>
interface Output {
  model: string; request?: unknown; response: string; error?: string
  result?: NonNullable<Job['followUp']> & {
    text: string; next?: string; refs: string[]; notes?: Note[]
  }
}

const stages: Record<Phase, string> = {
  scan: '整理本人发言', plan: '规划全年阅读', read: '逐批阅读', review: '回查与核对',
  draft: '写第一版信', revise: '核对原话并修订', final: '岁末来信',
}
const kinds: Record<string, string> = {
  plan: '阅读计划', scene: '场景', theme: '主题', withdrawn: '撤回判断', read: '交接', review: '查证意见',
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
  ) {}

  async scan(job: Job, signal: AbortSignal) {
    const { summary, scope } = job
    if (this.elapsed() >= SCAN_MS) {
      this.store.commit(job, () => this.endScan(job, true))
      return
    }
    const session = scope.sessions[job.session]
    summary.currentSession = job.session + 1
    this.check()
    const start = performance.now()
    const page = await this.reader.batch(session.id, job.cursor)
    signal.throwIfAborted()
    this.check()
    if (page.next && page.next === job.cursor) throw new ReaderError(409, '阅读位置没有前进，请检查本机会话')
    this.store.commit(job, () => {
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
        tool: 'read_my_message_batch', session: session.name, position: job.session + 1,
        scanned: page.scanned, items: page.items.length, gaps: page.gaps, tookMs: Math.round(performance.now() - start),
      })
      job.cursor = page.next
      // One very busy group must not monopolise the scan. Its continuation
      // travels in the same transaction as this page's messages.
      if (page.next) {
        job.sessionPages = (job.sessionPages ?? 0) + 1
        if (job.sessionPages < 2 || (job.session === scope.sessions.length - 1 && !job.rotation?.length)) return
        job.rotation ??= []
        job.rotation.push({ session: job.session, cursor: page.next })
      } else summary.scannedSessions++
      job.sessionPages = 0
      job.maxVisited = Math.max(job.maxVisited ?? job.session, job.session)
      if (job.maxVisited + 1 < scope.sessions.length) {
        job.maxVisited++
        job.session = job.maxVisited
        delete job.cursor
      } else if (job.rotation?.length) {
        const continuation = job.rotation.shift()!
        job.session = continuation.session
        job.cursor = continuation.cursor
      } else {
        job.session = scope.sessions.length
        this.endScan(job, false)
      }
    })
  }

  private endScan(job: Job, partial: boolean) {
    const { summary, scope } = job
    delete summary.currentSession
    if (partial) {
      summary.sampled = true
      summary.gaps.push('本机整理达到时间预算，' + (scope.sessions.length - summary.scannedSessions) + ' 个会话还有未查记录')
    }
    if (job.unknown) summary.gaps.push(job.unknown + ' 条缺少发送人')
    if (job.placeholders) summary.gaps.push(job.placeholders + ' 条仅有媒体占位')
    const missing = []
    for (let m = 1; m <= new Date(scope.end - 1).getMonth() + 1; m++) {
      if (!summary.months.includes(m)) missing.push(m)
    }
    if (missing.length) summary.gaps.push(missing.join('、') + ' 月在已查范围内没有可确认的本人发言')
    this.store.log(job, '核对本地记录覆盖', { tool: 'query_my_conversations', coverage: summary.coverage, gaps: summary.gaps })
    if (!summary.indexed) {
      summary.status = 'failed'
      summary.error = partial ? '整理预算内未找到可确认的本人发言，请缩小范围再试。' : '该范围内没有可确认的本人发言，请重新选择年份或会话。'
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

  private async prepare(job: Job, signal: AbortSignal) {
    const { summary, phase, followUp } = job
    const store = this.store
    const rows = phase === 'read' ? store.batch(job, job.nextBatch) : []
    if (phase === 'read' && !rows.length) throw new ReaderError(409, '已保存的阅读批次缺失')
    const needsSamples = phase === 'plan' || (!job.handoff && !rows.length)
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
    const draft = store.note(job, job.draft)
    const review = store.note(job, job.review)
    const handoff = store.note(job, job.handoff)
    const index = store.directory(job)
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
    const topics = phase === 'read' || phase === 'plan' ? [] : store.reviews(job)
    const notes = (followUp?.openNotes ?? []).map(id => store.note(job, id)).filter(Boolean)
    const notebook = { plan: store.note(job, job.plan), handoff, draft, review, index, notes, topics }
    if (job.noteNumber) store.log(job, '翻阅计划、交接和旧稿', {
      tool: 'read_notes', openNotes: followUp?.openNotes, draft: job.draft, plan: job.plan, handoff: job.handoff,
      directory: index.map(entry => entry.ref),
    })
    const material = {
      coverage: summary.coverage, gaps: summary.gaps, samples, batch, searchResults: results,
      readingScope: { available: summary.indexed, selected: summary.selectedCount, alreadyRead: summary.read,
        sampled: summary.sampled, checkedSessions: summary.scannedSessions, totalSessions: summary.scopeCount },
      context: [] as ReturnType<typeof present>[], batchNumber: job.nextBatch, totalBatches: summary.totalBatches,
    }
    if (samples) store.log(job, '按月份抽读全年', { tool: 'sample_my_exchanges', samples })
    if (batch) store.log(job, '展开本人发言 · 第 ' + job.nextBatch + ' 批', {
      tool: 'read_my_message_batch', count: rows.length, refs: rows.map(row => row.ref),
    })
    const cite = phase === 'read' || phase === 'plan' ? [] : (draft ?? handoff)?.refs ?? []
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
    for (const ref of wanted) {
      signal.throwIfAborted()
      this.check()
      const source = fromRef(store, job, ref)
      if (this.elapsed() > FINISH_BY - 5000) {
        material.context.push(present([source], 500))
        break
      }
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
    return { input, rows }
  }

  private finishFromEvidence(job: Job, reason = '达到写信时间预算') {
    const { summary } = job
    const draft = this.store.drafts(job).find(note =>
      note.refs.some(ref => this.store.source(job, ref)?.mine))
    const keepDraft = !!draft
    const quotes: LetterMessage[] = []
    if (!draft) {
      for (const month of Object.keys(summary.coverage).sort()) {
        const message = this.store.quote(job, 0, month)
        if (message) quotes.push(message)
      }
    }
    const refs = draft?.refs ?? quotes.map(m => m.ref)
    const lines = quotes.map(message => {
      const day = new Date(message.time)
      return day.getMonth() + 1 + ' 月 ' + day.getDate() + ' 日，你说过「' + message.text.trim() + '」'
    })
    const text = draft?.text ?? [
      '亲爱的你，', '在 ' + summary.year + ' 年的聊天里，我替你留下了这几句原话。',
      ...lines, '希望再读到这些话的时候，你还记得那天和你说话的人，也记得当时的自己。',
    ].join('\n\n')
    this.check()
    this.store.commit(job, () => {
      summary.elapsedMs = this.elapsed()
      if (!refs.length) {
        summary.status = 'failed'
        summary.stage = '缺少可核对的原话'
        summary.error = '本次限时内没有可用于写信的本人文字，请调整会话范围后重试。'
        return
      }
      summary.status = 'completed'
      summary.sampled ||= summary.read < summary.indexed
      summary.letter = text
      summary.refs = refs
      summary.localFallback = !keepDraft
      summary.stage = keepDraft ? '限时保留有出处的草稿' : '本机短笺'
      summary.gaps.push(reason + '，' + (keepDraft ? '保留已有草稿，完整复核未结束' : '模型未能完成成信，改由本机摘录本人原话'))
      const note = this.store.saveNote(job, { kind: 'final', title: summary.stage, text, refs })
      this.store.log(job, summary.stage, { note, refs, elapsedMs: summary.elapsedMs })
    })
  }

  async write(job: Job, signal: AbortSignal) {
    const { summary } = job
    if (summary.selectedCount == null) {
      await selectReading(this.store, job, maxBatches(job), row => size(present([row])), limit, this.check)
      summary.elapsedMs = this.elapsed()
      summary.stage = stages[job.phase]
      this.store.commit(job, () => this.store.log(job, '核对本轮阅读预算', {
        indexed: summary.indexed, selected: summary.selectedCount, batches: summary.totalBatches, elapsedMs: summary.elapsedMs,
      }))
    }
    const next = nextPhase(job)
    if (next === 'finish') return this.finishFromEvidence(job)
    if (next !== job.phase) {
      const before = job.phase
      job.phase = next
      job.stopReading = true
      summary.sampled = true
      summary.stage = stages[next]
      this.store.commit(job, () => this.store.log(job, '为写稿与核对保留时间', {
        before, next, remainingMs: remaining(job), read: summary.read, selected: summary.selectedCount,
      }))
    }
    const timeout = AbortSignal.timeout(Math.ceil(timeoutOf(job)))
    const turn = AbortSignal.any([signal, timeout])
    try {
      await this.writeTurn(job, turn)
    } catch (error) {
      this.check()
      if (!timeout.aborted && !(error instanceof Error && error.name === 'TimeoutError')) throw error
      summary.elapsedMs = this.elapsed()
      const phase = job.phase
      job.consecutiveTimeouts = (job.consecutiveTimeouts ?? 0) + 1
      job.turnMs = 170_000
      this.store.log(job, '模型本轮等待超时', { phase, elapsedMs: summary.elapsedMs, count: job.consecutiveTimeouts })
      if (job.consecutiveTimeouts >= 3 || remaining(job) < 3000) return this.finishFromEvidence(job, '模型等待超时')
      if (job.consecutiveTimeouts === 2 || job.draft || phase === 'final' || phase === 'draft') {
        job.phase = 'final'
        delete job.followUp
      } else if (phase !== 'plan' && summary.batches) job.phase = 'draft'
      summary.sampled ||= summary.read < summary.indexed
      summary.stage = stages[job.phase]
      this.store.commit(job, () => this.store.log(job, '缩减后续阅读，优先成信', { next: job.phase }))
    }
  }

  private async writeTurn(job: Job, signal: AbortSignal) {
    const { summary, phase } = job
    const started = this.elapsed()
    const { input, rows } = await this.prepare(job, signal)
    signal.throwIfAborted()
    this.check()
    this.store.log(job, stages[phase] + ' · 提交材料', { phase, batch: job.nextBatch, model: summary.model })
    const reply: Output = JSON.parse(await this.ask(input, signal))
    signal.throwIfAborted()
    this.check()
    const { result, ...trace } = reply
    if (trace.request) this.store.log(job, '模型请求 · ' + stages[phase], trace.request)
    this.store.log(job, '模型输出 · ' + stages[phase], { ...trace, request: undefined })
    if (trace.error || !result?.text || trace.model !== summary.model) {
      throw new ReaderError(502, trace.error || '岁末来信的模型响应无效，请继续重试')
    }
    for (const ref of unique([...result.refs, ...result.notes?.flatMap(n => n.refs) ?? [], ...result.expand ?? []])) {
      fromRef(this.store, job, ref)
    }
    const spentMs = this.elapsed() - started
    this.store.commit(job, () => {
      summary.elapsedMs = this.elapsed()
      job.turnMs = job.turnMs ? Math.round(job.turnMs * 0.65 + spentMs * 0.35) : spentMs
      job.consecutiveTimeouts = 0
      const current = this.store.saveNote(job, { kind: phase, title: stages[phase] +
        (phase === 'read' ? ' · 第 ' + job.nextBatch + ' 批' : ''), text: result.text, refs: result.refs, next: result.next })
      for (const note of result.notes ?? []) {
        const id = this.store.saveNote(job, note)
        if (note.kind === 'plan') job.plan = id
      }
      job.handoff = current
      const { searches, expand, openNotes } = result
      job.followUp = { searches, expand, openNotes }
      if (phase === 'plan') {
        job.plan ??= current
        job.phase = 'read'
      } else if (phase === 'read') {
        summary.batches++
        summary.read += rows.filter(item => !(Number(item.part) > 1)).length
        job.nextBatch++
        if (job.nextBatch > summary.totalBatches || summary.batches % 12 === 0) job.phase = 'review'
      } else if (phase === 'review') {
        job.review = current
        job.phase = !job.stopReading && job.nextBatch <= summary.totalBatches ? 'read' : 'draft'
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
