import { open, realpath } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { ReaderError } from './sqlcipher-reader.js'

export const BUSINESS_EVENT = /^b-[a-f0-9]{32}$/
export const BUSINESS_RUN = /^[a-f0-9]{32}$/
const SEGMENT = /^\d{4}-\d{2}-\d{2}\.\d+\.log$/
const phases: Record<string, string> = { request: '输入参数', result: '返回结果', rows: 'SQL 结果行', error: '处理失败' }
type EventRow = {
  id: string; seq: number; run_id: string; operation_id: string; operation: string; phase: string
  timestamp: string; http_request_id: string | null; error_type: string | null; duration_ms: number | null; size: number
}
type BusinessFilter = {
  cursor?: string; limit: number; start?: number; end?: number; level?: string; module?: string; event?: string
  reference?: string; failedOnly?: boolean; runId?: string
}

function expired(): never {
  throw new ReaderError(410, '对应日志已轮转清理、已替换或超出可查询范围')
}

function summary(row: EventRow) {
  const failed = row.error_type !== null
  return {
    id: row.id, timestamp: row.timestamp, level: failed ? 'error' : 'info',
    module: row.operation.split('.')[0], event: row.operation + '.' + row.phase,
    stage: '业务记录', summary: row.operation + ' · ' + (phases[row.phase] ?? row.phase),
    failed, http_status: null, business_status: failed ? 'failed' : null,
    http_request_id: row.http_request_id, trace_id: BUSINESS_RUN.test(row.http_request_id ?? '') ? row.http_request_id : null,
    duration_ms: row.duration_ms, run_id: row.run_id, operation_id: row.operation_id, payload_bytes: row.size,
    job_id: null, model_request_id: null, model: null, provider: null, delivery_id: null, error_type: row.error_type,
  }
}

export class BusinessLogReader {
  constructor(readonly root: string) {}

  private read<T>(action: (db?: DatabaseSync) => T) {
    const path = join(this.root, 'index.sqlite')
    if (!existsSync(path)) return action()
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      return action(db)
    } catch (error) {
      if (error instanceof ReaderError) throw error
      throw new ReaderError(503, '业务日志暂时无法读取')
    } finally {
      db.close()
    }
  }

  list(options: BusinessFilter) {
    const { cursor, limit, start, end, level, module, event, reference, failedOnly, runId } = options
    if (runId && !BUSINESS_RUN.test(runId) || cursor && !BUSINESS_EVENT.test(cursor)) {
      throw new ReaderError(422, '业务运行编号或分页位置无效')
    }
    const items = this.read(db => {
      if (!db) {
        if (cursor || runId) expired()
        return []
      }
      if (level && level !== 'error' && level !== 'info') return []
      const filters: string[] = []
      const bindings: SQLInputValue[] = []
      const clauses: [string, SQLInputValue | undefined][] = [
        ['julianday(timestamp)>=julianday(?)', start === undefined ? undefined : new Date(start).toISOString()],
        ['julianday(timestamp)<=julianday(?)', end === undefined ? undefined : new Date(end).toISOString()],
        ['instr(lower(operation),lower(?))>0', module || undefined],
        ["instr(lower(operation || '.' || phase),lower(?))>0", event || undefined], ['run_id=?', runId],
      ]
      for (const [clause, value] of clauses) {
        if (value === undefined) continue
        filters.push(clause)
        bindings.push(value)
      }
      if (reference) {
        filters.push('(run_id=? OR operation_id=? OR http_request_id=? OR id=?)')
        bindings.push(reference, reference, reference, reference)
      }
      if (failedOnly || level === 'error') filters.push('error_type IS NOT NULL')
      if (level === 'info') filters.push('error_type IS NULL')
      if (cursor) {
        const row = db.prepare('SELECT seq, run_id FROM events WHERE id=?').get(cursor)
        if (!row || (runId && runId !== row.run_id)) expired()
        filters.push(runId ? 'seq>?' : 'seq<?')
        bindings.push(Number(row.seq))
      }
      const where = filters.length ? ' WHERE ' + filters.join(' AND ') : ''
      const order = runId ? 'ASC' : 'DESC'
      const rows = db.prepare(`SELECT * FROM events${where} ORDER BY seq ${order} LIMIT ?`).all(...bindings, limit + 1)
      if (runId && !cursor && !rows.length) expired()
      return (rows as EventRow[]).map(summary)
    })
    return { items: items.slice(0, limit), next_cursor: items.length > limit ? items[limit - 1]!.id : null }
  }

  detail(id: string) {
    const found = this.read(db => db?.prepare('SELECT * FROM events WHERE id=?').get(id)) as EventRow | undefined
    if (!found) expired()
    const event = summary(found)
    const related = this.list({ reference: event.trace_id ?? event.run_id, limit: 21 }).items
      .filter(candidate => candidate.id !== id).slice(0, 20)
    return { event, related }
  }

  async payload(id: string, offset: number, limit: number) {
    if (!BUSINESS_EVENT.test(id) || !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit)
        || limit < 4 || limit > 262_144) {
      throw new ReaderError(422, '业务事件编号或分页位置无效')
    }
    const data = this.read(db => {
      const event = db?.prepare('SELECT seq,size FROM events WHERE id=?').get(id)
      if (!db || !event) expired()
      const size = Number(event.size)
      if (offset > size) throw new ReaderError(422, '分页位置超出日志长度')
      const parts = db.prepare('SELECT segment,position,size FROM parts WHERE event_seq=? ORDER BY ordinal').all(Number(event.seq))
      return { size, parts }
    })
    const raw = Buffer.alloc(Math.min(limit, data.size - offset))
    let skip = offset
    let used = 0
    try {
      const directory = await realpath(this.root)
      for (const part of data.parts) {
        if (used === raw.length) break
        const size = Number(part.size)
        if (skip >= size) {
          skip -= size
          continue
        }
        const segment = String(part.segment)
        if (!SEGMENT.test(segment)) throw new Error()
        const path = await realpath(join(directory, segment))
        if (dirname(path) !== directory) throw new Error()
        const amount = Math.min(raw.length - used, size - skip)
        const file = await open(path, 'r')
        try {
          const result = await file.read(raw, used, amount, Number(part.position) + skip)
          if (result.bytesRead !== amount) throw new Error()
        } finally {
          await file.close()
        }
        used += amount
        skip = 0
      }
      if (used !== raw.length) throw new Error()
    } catch {
      throw new ReaderError(503, '业务日志分卷暂时无法读取')
    }
    try {
      const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
      const incomplete = offset + raw.length < data.size
      const text = decoder.decode(raw, { stream: incomplete })
      const next = offset + Buffer.byteLength(text)
      if (raw.length && next <= offset) throw new Error()
      return { text, next_offset: next < data.size ? next : null, total_bytes: data.size }
    } catch {
      throw new ReaderError(422, '分页位置无效，请使用上页返回的字节偏移')
    }
  }
}
