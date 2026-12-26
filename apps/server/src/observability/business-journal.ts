import { existsSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'

type JournalEvent = {
  id: string; timestamp: string; trace_id: string | null; job_id: string | null
  event: string; module: string; level: string; failed: boolean
}
export type BusinessJournalFilter = {
  id?: string; traceId?: string; reference?: string; cursor?: string; ascending?: boolean; operationId?: string
  start?: number; end?: number; event?: string; module?: string; level?: string; failedOnly?: boolean
}

const RETENTION = 30 * 86_400_000

export class BusinessJournal<T extends JournalEvent> {
  readonly #waiting = new Map<string, { event: T; detail?: Buffer }>()
  #db?: DatabaseSync
  #timer?: ReturnType<typeof setTimeout>
  #lastPruned = 0
  #closed = false
  lastError: string | null = null

  constructor(private readonly path: string) {}

  #database() {
    if (this.#db) return this.#db
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 })
    const db = new DatabaseSync(this.path)
    try {
      db.exec(`PRAGMA busy_timeout=1000; PRAGMA journal_mode=WAL;
        CREATE TABLE IF NOT EXISTS business_entries (
          id TEXT PRIMARY KEY, at INTEGER NOT NULL, trace_id TEXT, job_id TEXT,
          module TEXT NOT NULL, event TEXT NOT NULL, severity TEXT NOT NULL, failed INTEGER NOT NULL,
          summary TEXT NOT NULL, detail BLOB);
        CREATE INDEX IF NOT EXISTS business_age ON business_entries(at);
        CREATE INDEX IF NOT EXISTS business_trace ON business_entries(trace_id, at);
        CREATE INDEX IF NOT EXISTS business_job ON business_entries(job_id, at)`)
      this.#db = db
      return db
    } catch (error) {
      db.close()
      throw error
    }
  }

  #read<V>(action: (db: DatabaseSync) => V) {
    let reader: DatabaseSync | undefined
    try {
      const db = this.#db ?? (existsSync(this.path) ? reader = new DatabaseSync(this.path, { readOnly: true }) : undefined)
      return db ? action(db) : undefined
    } catch {
      this.lastError = '业务详情暂时无法读取，请检查本机日志数据'
      return undefined
    } finally { reader?.close() }
  }

  add(event: T, detail?: Buffer) {
    if (this.#closed) return
    this.#waiting.set(event.id, { event, detail })
    if (this.#waiting.size >= 1000) this.#flush()
    else if (!this.#timer) {
      this.#timer = setTimeout(() => this.#flush(), 5000)
      this.#timer.unref()
    }
  }

  #flush() {
    clearTimeout(this.#timer)
    this.#timer = undefined
    if (!this.#waiting.size) return
    let transaction: DatabaseSync | undefined
    try {
      const db = this.#database()
      db.exec('BEGIN IMMEDIATE')
      transaction = db
      const save = db.prepare('INSERT OR REPLACE INTO business_entries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      for (const { event, detail } of this.#waiting.values()) {
        save.run(event.id, Date.parse(event.timestamp), event.trace_id, event.job_id, event.module,
          event.event, event.level, Number(event.failed), JSON.stringify(event), detail ?? null)
      }
      const now = Date.now()
      if (now - this.#lastPruned >= 3_600_000) db.prepare('DELETE FROM business_entries WHERE at < ?').run(now - RETENTION)
      db.exec('COMMIT')
      if (now - this.#lastPruned >= 3_600_000) this.#lastPruned = now
      this.lastError = null
    } catch {
      try { transaction?.exec('ROLLBACK') } catch { /* The write already failed. */ }
      this.lastError = '业务详情写入失败，请检查应用数据目录和磁盘空间'
    } finally {
      this.#waiting.clear()
    }
  }

  detail(id: string) {
    const pending = this.#waiting.get(id)
    if (pending) return pending.detail
    const record = this.#read(db => db.prepare('SELECT detail FROM business_entries WHERE id=? AND at>=?').get(id, Date.now() - RETENTION))
    return record?.detail instanceof Uint8Array ? Buffer.from(record.detail) : undefined
  }

  pendingBytes(id: string) { return this.#waiting.get(id)?.detail?.length }

  events(filter: BusinessJournalFilter = {}) {
    return this.#read(db => this.#entries(db, filter)) ?? []
  }

  #entries(db: DatabaseSync, filter: BusinessJournalFilter) {
    const { start, end, traceId, reference, module, event, level, id, cursor, failedOnly, ascending, operationId } = filter
    const conditions = ['at>=?']
    const bindings: SQLInputValue[] = [Math.max(Date.now() - RETENTION, start ?? 0)]
    const clauses: Array<[string, SQLInputValue | undefined]> = [
      ['id=?', id], ['trace_id=?', traceId], ['at<=?', end], ['severity=?', level || undefined],
      ["json_extract(summary,'$.operation_id')=?", operationId],
      ['instr(lower(module),lower(?))>0', module || undefined], ['instr(lower(event),lower(?))>0', event || undefined],
    ]
    for (const [sql, value] of clauses) {
      if (value !== undefined) {
        conditions.push(sql)
        bindings.push(value)
      }
    }
    if (reference) {
      conditions.push('(trace_id=? OR job_id=?)')
      bindings.push(reference, reference)
    }
    if (failedOnly) conditions.push('failed<>0')
    if (cursor) {
      const anchor = db.prepare('SELECT at, rowid AS ordinal FROM business_entries WHERE id=?').get(cursor)
      if (typeof anchor?.at === 'number' && typeof anchor.ordinal === 'number') {
        conditions.push(ascending ? '(at,rowid) >= (?,?)' : '(at,rowid) <= (?,?)')
        bindings.push(anchor.at, anchor.ordinal)
      }
    }
    const order = ascending ? 'ASC' : 'DESC'
    const rows = db.prepare(`SELECT summary,length(detail) AS bytes FROM business_entries
      WHERE ${conditions.join(' AND ')} ORDER BY at ${order}, rowid ${order} LIMIT 1000`).all(...bindings)
    if (ascending) rows.reverse()
    return rows.map(row => ({ ...JSON.parse(String(row.summary)) as T,
      ...(typeof row.bytes === 'number' ? { payload_bytes: row.bytes } : {}) }))
  }

  close() {
    this.#flush()
    this.#closed = true
    try { this.#db?.close() } catch { this.lastError = '业务详情数据库关闭失败' }
    this.#db = undefined
  }
}
