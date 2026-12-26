import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { LetterMessage, LetterMaterial } from './material.js'

export type Scope = ConstructorParameters<typeof LetterMaterial>[1]
export type Phase = 'scan' | 'plan' | 'read' | 'merge' | 'review' | 'draft' | 'revise' | 'final'
export type Summary = {
  id: string; year: number; model: string; stage: string; startedAt: number; updatedAt: number
  status: 'running' | 'paused' | 'completed' | 'failed'; error?: string
  scopeCount: number; excludedCount: number; batches: number; read: number; months: number[]
  gaps: string[]; coverage: Record<string, number>; letter?: string; refs?: string[]
  scanned: number; indexed: number; totalBatches: number; scannedSessions: number
  queue?: import('../mcp/query-queue.js').Progress
  reading?: import('./reading-pool.js').ReadingProgress
  lookup?: import('../mcp/query-queue.js').Progress
  selectedCount?: number; elapsedMs?: number; budgetMs?: number; sampled?: boolean
  currentSession?: number; localFallback?: boolean; recentRate?: number
}
export type Note = { kind: string; title: string; text: string; refs: string[]; next?: string }
export type Page = { items: LetterMessage[]; next?: string }
export interface Checkpoint {
  ref: string
  noteRefs: string[]
  followUp?: Job['followUp']
}

export type Job = {
  summary: Summary; scope: Scope; account: string
  phase: Phase; cursor?: string; session: number; nextBatch: number; noteNumber: number
  followUp?: { searches?: { terms: string[]; month?: number }[]; expand?: string[]; openNotes?: string[] }
  plan?: string; handoff?: string; draft?: string
  reports?: Record<number, Checkpoint>
  readAttempts?: Record<number, number>
  readFailures?: number[]
  groups?: Checkpoint[]
  merged?: string
  review?: string; readingChars: number; unknown: number; placeholders: number
  rotation?: Array<{ session: number; cursor: string }>
  consecutiveTimeouts?: number
  sessionPages?: number; rateStart?: number; rateCount?: number
  maxVisited?: number
}

function monthOf(time: number) {
  const date = new Date(time)
  return date.getFullYear() + '-' + String(date.getMonth() + 1).padStart(2, '0')
}

// A job and its events are private to the selected account. All writes for one
// completed turn (including the next cursor) share a single SQLite transaction.
export class LetterStore {
  readonly db: DatabaseSync

  constructor(directory: string) {
    mkdirSync(directory, { recursive: true })
    this.db = new DatabaseSync(join(directory, 'year-end-letter.sqlite'))
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS letters(
        id TEXT PRIMARY KEY, account TEXT NOT NULL, updated INTEGER NOT NULL,
        summary TEXT NOT NULL, scope TEXT NOT NULL, state TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS events(
        seq INTEGER PRIMARY KEY, job TEXT NOT NULL, time INTEGER NOT NULL, type TEXT NOT NULL,
        label TEXT NOT NULL, ref TEXT, data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS letter_events ON events(job,type,seq);
      CREATE INDEX IF NOT EXISTS letter_reference ON events(job,type,ref);
      CREATE TABLE IF NOT EXISTS material(
        job TEXT NOT NULL, ref TEXT NOT NULL, batch INTEGER, month TEXT NOT NULL,
        session TEXT NOT NULL, stamp INTEGER NOT NULL, body TEXT NOT NULL, data TEXT NOT NULL,
        PRIMARY KEY(job,ref)
      );
      CREATE INDEX IF NOT EXISTS letter_batch ON material(job,batch);
      CREATE INDEX IF NOT EXISTS letter_month ON material(job,month,session,stamp);
      CREATE TABLE IF NOT EXISTS letter_rooms(
        job TEXT NOT NULL, position INTEGER NOT NULL, state TEXT NOT NULL, cursor TEXT,
        unknown INTEGER NOT NULL DEFAULT 0, placeholders INTEGER NOT NULL DEFAULT 0,
        indexed INTEGER NOT NULL DEFAULT 0, error TEXT, PRIMARY KEY(job, position)
      );
      CREATE INDEX IF NOT EXISTS letter_room_state ON letter_rooms(job,state,position);
      CREATE INDEX IF NOT EXISTS letter_session ON material(job,session,stamp);
      CREATE INDEX IF NOT EXISTS letter_selection ON material(job,month);
    `)
    const interrupted = this.db.prepare("SELECT id,account FROM letters WHERE json_extract(summary,'$.status')='running'").all()
    for (const row of interrupted) {
      const job = this.get(String(row.account), String(row.id))!
      job.summary.status = 'paused'
      this.stopReaders(job)
      this.commit(job, () => this.log(job, '工作台曾中断，可从已保存进度继续', { phase: job.phase }))
    }
  }

  stopReaders(job: Job) {
    const { reading } = job.summary
    if (!reading) return
    reading.completed = job.summary.batches
    reading.failed = job.readFailures?.length ?? 0
    reading.queued = Math.max(0, reading.total - reading.completed - reading.failed)
    reading.active = 0
    delete reading.retryAfterMs
  }

  list(account: string): Summary[] {
    return this.db.prepare("SELECT json_remove(summary, '$.letter', '$.refs') AS info FROM letters WHERE account=? ORDER BY updated DESC")
      .all(account).map(row => JSON.parse(String(row.info)))
  }

  get(account: string, id: string): Job | undefined {
    const row = this.db.prepare('SELECT * FROM letters WHERE account=? AND id=?').get(account, id)
    if (row) return { ...JSON.parse(String(row.state)), scope: JSON.parse(String(row.scope)), account,
      summary: JSON.parse(String(row.summary)) }
  }

  commit(job: Job, write: () => void) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      write()
      const { account, scope, summary, ...state } = job
      summary.updatedAt = Date.now()
      this.db.prepare(`INSERT INTO letters VALUES(?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET updated=excluded.updated,summary=excluded.summary,state=excluded.state`)
        .run(summary.id, account, summary.updatedAt, JSON.stringify(summary), this.scopeText(scope), JSON.stringify(state))
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  // Thousands of sessions can share a scope across tens of thousands of commits.
  // It is frozen at start and is never revised by subsequent model turns.
  private readonly scopes = new WeakMap<Scope, string>()
  private scopeText(scope: Scope) {
    const prior = this.scopes.get(scope)
    if (prior) return prior
    const encoded = JSON.stringify(scope)
    this.scopes.set(scope, encoded)
    return encoded
  }

  log(job: Job, label: string, data: unknown, type = 'trace', ref?: string) {
    this.db.prepare('INSERT INTO events(job,time,type,label,ref,data) VALUES(?,?,?,?,?,?)')
      .run(job.summary.id, Date.now(), type, label, ref ?? null, JSON.stringify(data))
  }

  events(job: Job, type: string, after: number, limit: number, ref?: string, before?: number) {
    if (type === 'source') {
      const source = ref && this.source(job, ref)
      return { events: source ? [{ type, label: '原聊天位置', time: source.time, ref, data: source, seq: 1 }] : [],
        hasMore: false, hasPrevious: false }
    }
    const args: SQLInputValue[] = [job.summary.id, type]
    if (ref) args.push(ref)
    const condition = 'job=? AND type=?' + (ref ? ' AND ref=?' : '')
    const backward = before !== undefined
    const rows = this.db.prepare(`SELECT seq,time,type,label,ref,data FROM events
      WHERE ${condition} AND seq ${backward ? '<' : '>'} ? ORDER BY seq ${backward ? 'DESC' : 'ASC'} LIMIT ?`)
      .all(...args, before ?? after, limit + 1)
    const events = []
    let chars = 0
    for (const row of rows) {
      if (events.length === limit || (events.length && chars + String(row.data).length > 700_000)) break
      chars += String(row.data).length
      events.push({ ...row, seq: Number(row.seq), data: JSON.parse(String(row.data)) })
    }
    if (backward) events.reverse()
    const more = events.length < rows.length
    const adjacent = !!this.db.prepare(`SELECT 1 FROM events WHERE ${condition} AND seq ${backward ? '>' : '<'} ? LIMIT 1`)
      .get(...args, backward ? (events.at(-1)?.seq ?? before!) : (events[0]?.seq ?? after))
    return { events, hasMore: backward ? adjacent : more, hasPrevious: backward ? more : adjacent }
  }

  roomPage(job: Job, after: number, limit: number, failed: boolean) {
    const rows = this.db.prepare(`SELECT * FROM letter_rooms WHERE job=? AND position>=?
      ${failed ? "AND state='failed'" : ''} ORDER BY position LIMIT ?`).all(job.summary.id, after, limit + 1)
    const events = rows.slice(0, limit).map(row => {
      const index = Number(row.position)
      return { seq: index + 1, type: 'coverage', label: '会话整理进度', time: job.summary.updatedAt, data: {
        name: job.scope.sessions[index]!.name, status: row.state, unknown: Number(row.unknown),
        placeholders: Number(row.placeholders), indexed: Number(row.indexed), error: row.error ?? undefined,
      } }
    })
    return { events, hasPrevious: after > 0, hasMore: rows.length > limit }
  }

  saveNote(job: Job, data: Note) {
    const ref = 'N' + (++job.noteNumber)
    this.log(job, data.title, data, 'note', ref)
    this.log(job, '保存笔记 · ' + data.title, { tool: 'save_note', ref, ...data })
    return ref
  }

  note(job: Job, ref?: string): (Note & { ref: string }) | undefined {
    const row = ref && this.db.prepare("SELECT data FROM events WHERE job=? AND type='note' AND ref=?")
      .get(job.summary.id, ref)
    if (row) return { ...JSON.parse(String(row.data)), ref }
  }

  // Serial checkpoints saved their handoffs and individual notes before
  // moving nextBatch. Import the same evidence instead of paying to read it again.
  priorBatches(job: Job) {
    const completed: Record<number, Checkpoint> = {}
    let number = 0
    let collecting = false
    for (const row of this.db.prepare(`SELECT ref,json_extract(data,'$.kind') AS kind
      FROM events WHERE job=? AND type='note' ORDER BY seq`).iterate(job.summary.id)) {
      if (row.kind === 'read') {
        collecting = true
        completed[++number] = { ref: String(row.ref), noteRefs: [] }
      } else if (row.kind === 'review') collecting = false
      else if (collecting) completed[number]!.noteRefs.push(String(row.ref))
    }
    return completed
  }

  directory(job: Job, filter?: string) {
    const condition = filter ? "AND instr(data, ?) > 0" : ''
    return this.db.prepare(`SELECT ref, label AS title, json_extract(data,'$.kind') AS kind,
      substr(json_extract(data,'$.text'),1,110) AS preview, json_extract(data,'$.refs') AS refs
      FROM events WHERE job=? AND type='note' ${condition} ORDER BY seq DESC LIMIT 32`)
      .all(job.summary.id, ...filter ? [filter] : []).map(row => ({ ...row, ref: String(row.ref), refs: JSON.parse(String(row.refs)).slice(0, 6) }))
  }

  reviews(job: Job) {
    // A year's first review must remain discoverable after hundreds of turns.
    // Keep the last corrections plus a representative from each span of reading.
    return this.db.prepare(`WITH ordered AS (
      SELECT seq,ref, row_number() OVER (ORDER BY seq DESC) AS pos, count(*) OVER () AS n
      FROM events WHERE job=? AND type='note' AND json_extract(data,'$.kind') IN ('review','withdrawn')
    ), chosen AS (
      SELECT seq FROM ordered WHERE pos<=8 OR n<=24 OR (pos-9)*16/(n-8) <> (pos-8)*16/(n-8)
    ) SELECT ref, substr(json_extract(data,'$.text'),1,400) AS text,
      json_extract(data,'$.refs') AS refs FROM events JOIN chosen USING(seq) ORDER BY seq DESC`)
      .all(job.summary.id).map(row => ({ ...row, refs: JSON.parse(String(row.refs)).slice(0, 12) }))
  }

  source(job: Job, ref: string): LetterMessage | undefined {
    const row = this.db.prepare('SELECT data FROM material WHERE job=? AND ref=?').get(job.summary.id, ref)
    if (row) return JSON.parse(String(row.data))
  }

  saveMessages(job: Job, items: LetterMessage[], batch: number | null) {
    const stmt = this.db.prepare('INSERT OR IGNORE INTO material VALUES (?,?,?,?,?,?,?,?)')
    const summary = job.summary
    for (const message of items) {
      const month = monthOf(message.time)
      const { changes } = stmt.run(summary.id, message.ref, batch, month, message.sessionId, message.time,
        message.mine ? message.text : '', JSON.stringify(message))
      if (!changes || batch === null || (Number(message.part) > 1)) continue
      summary.indexed++
      summary.coverage[month] = (summary.coverage[month] ?? 0) + 1
      if (summary.coverage[month] === 1) {
        summary.months = Object.keys(summary.coverage).map(date => Number(date.slice(5))).sort((a, b) => a - b)
      }
    }
  }

  batch(job: Job, batch: number): LetterMessage[] {
    return this.db.prepare('SELECT data FROM material WHERE job=? AND batch=? ORDER BY stamp,rowid')
      .all(job.summary.id, batch).map(row => JSON.parse(String(row.data)))
  }

  firstOriginal(job: Job, first: number) {
    const row = this.db.prepare(`SELECT data FROM material WHERE job=? AND batch>=?
      AND length(trim(body))>0 AND json_extract(data,'$.source')='原话'
      ORDER BY stamp LIMIT 1`).get(job.summary.id, first)
    if (row) return JSON.parse(String(row.data)) as LetterMessage
  }

  // Spread samples over conversations before allowing a busy chat to take a second slot.
  sample(job: Job, month: string, count: number) {
    return this.db.prepare(`SELECT ref FROM material WHERE job=? AND month=? AND batch>0
      ORDER BY row_number() OVER (PARTITION BY session ORDER BY stamp,ref), stamp,ref LIMIT ?`)
      .all(job.summary.id, month, count).map(row => this.source(job, String(row.ref))!)
  }

  search(job: Job, terms: string[], month?: number) {
    const args: SQLInputValue[] = [job.summary.id, ...terms]
    if (month) args.push(job.summary.year + '-' + String(month).padStart(2, '0'))
    const tests = terms.map(() => 'instr(lower(body),lower(?)) > 0').join(' OR ')
    const result = this.db.prepare(`SELECT ref FROM material WHERE job=? AND batch IS NOT NULL AND (${tests})
      ${month ? 'AND month=?' : ''} ORDER BY row_number() OVER (PARTITION BY month ORDER BY stamp,ref),stamp,ref LIMIT 12`).all(...args)
    return result.map(row => this.source(job, String(row.ref))!)
  }

  close() { this.db.close() }
}
