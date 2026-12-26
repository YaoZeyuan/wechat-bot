import { AsyncLocalStorage } from 'node:async_hooks'

export type SqlReadTraceEvent = {
  phase: 'request'; sequence: number; database: string; sql: string; bindings: string
} | {
  phase: 'result' | 'error'; sequence: number; durationMs: number; rows?: number
  result?: string; partial?: boolean; errorCode?: string
}

type ReadTrace = { sequence: number; emit: (event: SqlReadTraceEvent) => void }
const tracing = new AsyncLocalStorage<ReadTrace>()

export function withSqlReadTrace<T>(emit: (event: SqlReadTraceEvent) => void, action: () => T): T {
  return tracing.run({ sequence: 0, emit }, action)
}

const fieldSize = 2000
const firstSize = 1500
const ellipsis = '.....'
const bufferSize = fieldSize - firstSize

// Count code points. Keep the full first part and a suffix ring, even for a
// multi-megabyte row. The extra five suffix slots preserve exact 2,000-char inputs.
class BoundedField {
  #head: string[] = []
  #tail: string[] = new Array<string>(bufferSize)
  #length = 0

  get full() {
    return this.#length >= fieldSize
  }

  add(text: string) {
    for (const point of text) {
      const i = this.#length++
      if (i < firstSize) this.#head.push(point)
      else this.#tail[(i - firstSize) % bufferSize] = point
    }
  }

  text() {
    const clipped = this.#length > fieldSize
    const first = clipped ? this.#length - (bufferSize - ellipsis.length) : firstSize
    let result = this.#head.join('') + (clipped ? ellipsis : '')
    for (let i = first; i < this.#length; i++) result += this.#tail[(i - firstSize) % bufferSize]
    return result
  }
}

export function clipSqlField(text: string): string {
  if (text.length <= fieldSize) return text
  const field = new BoundedField()
  field.add(text)
  return field.text()
}

function stringField(field: BoundedField, value: string) {
  field.add('"')
  for (let offset = 0; offset < value.length;) {
    let end = Math.min(offset + 2048, value.length)
    if (end < value.length && value.charCodeAt(end - 1) >= 0xd800 && value.charCodeAt(end - 1) <= 0xdbff
        && value.charCodeAt(end) >= 0xdc00 && value.charCodeAt(end) <= 0xdfff) end++
    field.add(JSON.stringify(value.slice(offset, end)).slice(1, -1))
    offset = end
  }
  field.add('"')
}

function writeValue(field: BoundedField, value: unknown, stack = new Set<object>()) {
  if (typeof value === 'string') return stringField(field, value)
  if (typeof value === 'bigint') return field.add('{"type":"BigInt","value":"' + value + '"}')
  if (typeof value === 'number') {
    return field.add(Number.isFinite(value) ? (Object.is(value, -0) ? '-0' : String(value))
      : '{"type":"Number","value":"' + value + '"}')
  }
  if (typeof value === 'boolean' || value === null) return field.add(String(value))
  if (value === undefined) return field.add('{"type":"Undefined"}')
  if (value instanceof Uint8Array) {
    const bytes = Buffer.from(value.buffer, value.byteOffset, value.byteLength)
    field.add('{"type":"BLOB","encoding":"base64","data":"')
    for (let i = 0; i < bytes.length; i += 3072) field.add(bytes.toString('base64', i, i + 3072))
    return field.add('"}')
  }
  if (typeof value !== 'object') return field.add('{"type":"Unsupported"}')
  if (stack.has(value)) return field.add('{"type":"Circular"}')
  stack.add(value)
  if (Array.isArray(value)) {
    field.add('[')
    for (let i = 0; i < value.length; i++) {
      if (i) field.add(',')
      writeValue(field, Object.getOwnPropertyDescriptor(value, i)?.value, stack)
    }
    field.add(']')
  } else {
    field.add('{')
    let first = true
    for (const key of Object.keys(value)) {
      if (!first) field.add(',')
      first = false
      stringField(field, key)
      field.add(':')
      const property = Object.getOwnPropertyDescriptor(value, key)
      if (property && 'value' in property) writeValue(field, property.value, stack)
      else field.add('{"type":"Accessor"}')
    }
    field.add('}')
  }
  stack.delete(value)
}

function rawFragment(value: unknown) {
  try {
    const field = new BoundedField()
    writeValue(field, value)
    return field.text()
  } catch {
    return '{"type":"Unavailable"}'
  }
}

function publish(trace: ReadTrace, message: SqlReadTraceEvent) {
  try { trace.emit(message) }
  catch { /* Logging must never abort an otherwise valid read. */ }
}

function errorCode(error: unknown) {
  if (!(error instanceof Error)) return undefined
  const code = 'code' in error ? error.code : error.name
  return typeof code === 'string' && /^[a-zA-Z][a-zA-Z_0-9]{0,63}$/.test(code) ? code : undefined
}

function businessQuery(sql: string) {
  // Strip leading comments without altering the template in log output.
  const source = sql.replace(/^(?:\s+|--[^\r\n]*(?:\r?\n|$)|\/\*[\s\S]*?\*\/)+/, '')
  if (/^PRAGMA\s+table_info\s*\(\s*(?:[\w]+|"(?:[^"]|"")*"|'(?:[^']|'')*')\s*\)\s*;?\s*$/i.test(source)) return true
  return /^(?:SELECT|WITH)\b/i.test(source)
    && !/\b(?:pragma_\w*|sqlite_dbpage|sqlite_dbdata|sqlite_dbptr|load_extension|readfile|writefile)\b/i.test(source)
}

function tracedIterator(iterator: IterableIterator<unknown>, trace: ReadTrace, sequence: number, initialMs: number) {
  const field = new BoundedField()
  field.add('[')
  let durationMs = initialMs
  let rows = 0
  let finished = false
  let unavailable = false
  // Position scans can stream millions of rows. After the head is complete
  // only the last 500 characters can survive. Even a one-column numeric row
  // with an empty alias takes seven characters including its comma.
  const tail: object[] = []
  function flushTail() {
    for (const row of tail) {
      field.add(',')
      writeValue(field, row)
    }
    tail.length = 0
  }

  function appendRow(value: unknown) {
    if (field.full && value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
      const fields = Object.values(value)
      if (fields.length && fields.length <= 8 && fields.every(item => typeof item === 'bigint' || typeof item === 'number')) {
        if (tail.length >= 80) tail.shift()
        tail.push({ ...value })
        return
      }
    }
    if (tail.length) flushTail()
    if (rows) field.add(',')
    writeValue(field, value)
  }

  function finish(phase: 'result' | 'error', partial: boolean, error?: unknown) {
    if (finished) return
    finished = true
    if (!unavailable) flushTail()
    field.add(']')
    const code = errorCode(error)
    publish(trace, { phase, sequence, durationMs, rows,
      result: unavailable ? '{"type":"Unavailable"}' : field.text(),
      ...(partial ? { partial: true } : {}), ...(code ? { errorCode: code } : {}) })
  }

  const execute = (step: () => IteratorResult<unknown>, close: boolean) => {
    const started = performance.now()
    let entry: IteratorResult<unknown>
    try { entry = step() }
    catch (error) {
      durationMs += performance.now() - started
      finish('error', rows !== 0, error)
      throw error
    }
    durationMs += performance.now() - started
    if (close || entry.done) finish('result', close)
    else {
      if (!unavailable) {
        try { appendRow(entry.value) } catch { unavailable = true }
      }
      rows++
    }
    return entry
  }

  return {
    next: (...args: [] | [unknown]) => execute(() => iterator.next(...args), false),
    return: (value?: unknown) => execute(() => iterator.return?.(value) ?? { value, done: true }, true),
    [Symbol.iterator]() { return this },
  }
}

function tracedStatement<T extends object>(statement: T, trace: ReadTrace, database: string, sql: string) {
  let bound: string | undefined
  const proxy: T = new Proxy(statement, {
    get(target, property) {
      const original: unknown = Reflect.get(target, property, target)
      if (typeof original !== 'function') return original
      return (...args: unknown[]) => {
        const execute = () => Reflect.apply(original, target, args) as unknown
        if (property === 'bind') {
          const result = execute()
          bound = tracing.getStore() === trace ? rawFragment(args) : undefined
          return result === target ? proxy : result
        }
        if (tracing.getStore() !== trace || (property !== 'get' && property !== 'all' && property !== 'iterate')) {
          const result = execute()
          return result === target ? proxy : result
        }
        const sequence = ++trace.sequence
        const bindings = bound !== undefined && !args.length ? bound : rawFragment(args)
        publish(trace, { phase: 'request', sequence, database, sql, bindings })
        const started = performance.now()
        let result: unknown
        try { result = execute() }
        catch (error) {
          const code = errorCode(error)
          publish(trace, { phase: 'error', sequence, durationMs: performance.now() - started, ...(code ? { errorCode: code } : {}) })
          throw error
        }
        const durationMs = performance.now() - started
        if (property === 'iterate') return tracedIterator(result as IterableIterator<unknown>, trace, sequence, durationMs)
        const rows = property === 'all' && Array.isArray(result) ? result.length : Number(result !== undefined)
        publish(trace, { phase: 'result', sequence, durationMs, rows, result: rawFragment(result) })
        return result
      }
    },
  })
  return proxy
}

export function traceSqlDatabase<T extends object>(db: T, sourceName: string): T {
  const trace = tracing.getStore()
  if (!trace) return db
  const database = clipSqlField(sourceName)
  const proxy = new Proxy(db, {
    get(target, property) {
      const original: unknown = Reflect.get(target, property, target)
      if (typeof original !== 'function') return original
      if (property !== 'prepare') return (...args: unknown[]) => {
        const result = Reflect.apply(original, target, args) as unknown
        return result === target ? proxy : result
      }
      return (sql: string) => {
        const statement = Reflect.apply(original, target, [sql]) as { reader: boolean; readonly: boolean }
        return tracing.getStore() === trace && statement.reader && statement.readonly && businessQuery(sql)
          ? tracedStatement(statement, trace, database, clipSqlField(sql)) : statement
      }
    },
  })
  return proxy
}
