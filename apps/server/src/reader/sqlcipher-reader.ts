import { createHash } from 'node:crypto'
import { readBusinessSql } from '../observability/runtime-logs.js'
import { traceSqlDatabase } from '../observability/sql-trace.js'
import { closeSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative as relativePath, resolve, sep, win32 } from 'node:path'
import DatabaseDriver from 'better-sqlite3-multiple-ciphers'
import { decodeMessage } from '../messages/message-content.js'
import { avatarResource, forwardedMedia, quoteSource, type Forwarded, type Quote } from '../messages/message-structured.js'
import { ReaderError, record } from '../shared/input.js'
import { hiddenAccountFilter } from './desktop-conversations.js'

type Row = Record<string, unknown>
type Database = InstanceType<typeof DatabaseDriver>
type Value = string | number | bigint | null
type StoredKey = { key: string; salt?: string }
type FileIdentity = { ino: bigint; dev: bigint }
type IdleConnection = { version: string; db: Database; expires: number; timer: NodeJS.Timeout }
export type Contact = {
  id: string
  name: string
  original_name: string
  remark: string
  wechat_id: string
  group_nickname: string
  avatar_url: string
}

export type CursorPosition = readonly [sequence: bigint, localId: bigint, shard: string, stamp?: bigint]
type MessageDates = { startSeconds?: number; endSeconds?: number }
type PositionRange = { start: CursorPosition; end: CursorPosition }
type MessageCursors = { before?: CursorPosition; after?: CursorPosition; orderByTime?: boolean; positions?: PositionRange }
type MessageShardSources = { ordinary: string[]; business: string[]; businessSessions: string[] }
type SenderQuery = { name: string; condition: string; parameters: Value[] }
export type MessageShardCoverage = { shard: string; first: number | null; last: number | null }
type WindowProbe = { owner?: string; coverage?: readonly MessageShardCoverage[] }

function coversWindow(shard: string, options: MessageDates & MessageCursors, probe: WindowProbe | undefined) {
  const range = probe?.coverage?.find(entry => entry.shard === shard)
  if (!range) return true
  if (range.first === null && range.last === null) return false
  if (typeof range.first !== 'number' || typeof range.last !== 'number' ||
      !Number.isSafeInteger(range.first) || !Number.isSafeInteger(range.last)) return true
  const since = Math.max(options.startSeconds ?? -Infinity, Number(options.after?.[3] ?? -Infinity),
    Number(options.positions?.start[3] ?? -Infinity))
  const before = Math.min(options.endSeconds ?? Infinity, Number(options.before?.[3] ?? Infinity) + 1,
    Number(options.positions?.end[3] ?? Infinity) + 1)
  return range.last >= since && range.first < before
}
const senderFilter = 'm.real_sender_id IN (SELECT rowid FROM Name2Id WHERE user_name COLLATE BINARY=?)'
const plainNoticeTypes = '10000,10002,570425393'
const ambiguousNoticeTypes = '49,2415919110' // App messages and location-sharing records.
const primaryType = '(m.local_type & 4294967295)'
const positionProjection = decodeMessage(null, null, 0n, null)
const MAX_IDLE_CONNECTIONS = 32
const IDLE_TIMEOUT_MS = 5_000
const idleConnections = new Map<string, IdleConnection>()

function takeIdle(file: string, version: string) {
  const entry = idleConnections.get(file)
  if (!entry) return undefined
  idleConnections.delete(file)
  clearTimeout(entry.timer)
  if (entry.version === version && entry.expires > performance.now()) return entry.db
  entry.db.close()
  return undefined
}

function poolIdle(file: string, version: string, db: Database) {
  if (idleConnections.has(file)) {
    db.close()
    return
  }
  if (idleConnections.size >= MAX_IDLE_CONNECTIONS) {
    const oldest = idleConnections.keys().next().value!
    const entry = idleConnections.get(oldest)!
    idleConnections.delete(oldest)
    clearTimeout(entry.timer)
    entry.db.close()
  }
  const timer = setTimeout(() => {
    if (idleConnections.get(file)?.db !== db) return
    idleConnections.delete(file)
    db.close()
  }, IDLE_TIMEOUT_MS).unref()
  idleConnections.set(file, { version, db, expires: performance.now() + IDLE_TIMEOUT_MS, timer })
}

export function closeAllMessageConnections() {
  for (const entry of idleConnections.values()) {
    clearTimeout(entry.timer)
    entry.db.close()
  }
  idleConnections.clear()
}

function fileIdentity(file: string): FileIdentity {
  const { dev, ino } = statSync(file, { bigint: true })
  return { dev, ino }
}

function databaseSalt(file: string) {
  const descriptor = openSync(file, 'r')
  try {
    const bytes = Buffer.alloc(16)
    if (readSync(descriptor, bytes, 0, 16, 0) !== 16) throw new Error('short SQLite header')
    return bytes.toString('hex')
  } finally {
    closeSync(descriptor)
  }
}

function openReadonly(file: string, credentials: StoredKey) {
  const db = new DatabaseDriver(file, { readonly: true, fileMustExist: true, timeout: 1500 })
  try {
    db.pragma("cipher = 'sqlcipher'")
    db.pragma('legacy = 4')
    db.pragma(`key = "x'${credentials.key}'"`)
    db.pragma('query_only = ON')
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

function cleanString(input: unknown) {
  return typeof input === 'string' ? input.trim() : ''
}

function relativeDatabaseName(value: string) {
  const name = win32.normalize(value).replaceAll('\\', '/').toLowerCase().replace(/^db_storage\//, '')
  if (win32.isAbsolute(value) || value.includes(':') || value.includes('\0')
      || value.split(/[\\/]/).includes('..') || !name.endsWith('.db')) {
    throw new ReaderError(422, '清单中的数据库名称必须是相对路径')
  }
  return name
}

function loadManifest(filename: string) {
  let payload: unknown
  try {
    if (!statSync(filename).isFile() || statSync(filename).size > 4 * 1024 * 1024) throw new Error()
    payload = JSON.parse(readFileSync(filename, 'utf8').replace(/^\uFEFF/, ''))
  } catch {
    throw new ReaderError(422, '无法读取逐库密钥 JSON，请检查文件与格式')
  }
  if (!record(payload)) throw new ReaderError(422, '逐库密钥 JSON 顶层应为数据库相对路径到密钥的映射')
  const keys = new Map<string, StoredKey>()
  for (const [filename, entry] of Object.entries(payload)) {
    if (filename.startsWith('_') || filename === 'db_dir' || filename === 'version') continue
    const name = relativeDatabaseName(filename)
    const key = typeof entry === 'string' ? entry : record(entry) ? entry.enc_key : undefined
    const salt = record(entry) ? entry.salt : undefined
    if (typeof key !== 'string' || !/^[a-f0-9]{64}$/i.test(key)) {
      throw new ReaderError(422, '逐库密钥必须是 64 个十六进制字符')
    }
    if (salt != null && (typeof salt !== 'string' || !/^[a-f0-9]{32}$/i.test(salt))) {
      throw new ReaderError(422, '逐库密钥清单中的 salt 必须是 32 个十六进制字符')
    }
    const candidate = { key: key.toLowerCase(), salt: salt?.toLowerCase() }
    const previous = keys.get(name)
    if (previous && (previous.key !== candidate.key || previous.salt !== candidate.salt)) {
      throw new ReaderError(422, '逐库密钥清单包含同一数据库的冲突条目')
    }
    keys.set(name, candidate)
  }
  if (!keys.size) throw new ReaderError(422, '逐库密钥清单中没有数据库条目')
  return keys
}

function tableExists(db: Database, name: string) {
  return db.prepare<unknown[], Row>("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ? COLLATE NOCASE").get(name)
}

function selectedColumns(db: Database, table: string) {
  return new Set(db.prepare<unknown[], Row>(`PRAGMA table_info("${table}")`).all().map(column => String(column.name)))
}

function sequenceField(columns: Set<string>) {
  return columns.has('sort_seq') ? 'm.sort_seq' : 'm.create_time'
}

function originalServerId(id: string) {
  if (typeof id !== 'string' || !/^[1-9]\d{0,19}$/.test(id)) return
  const value = BigInt(id)
  if (value < 1n << 64n) return BigInt.asIntN(64, value)
}

function firstLocalId(table: string, dates: MessageDates) {
  const { conditions, parameters } = messageDates(dates)
  conditions.unshift('m.server_id=?')
  return { sql: `SELECT m.local_id FROM "${table}" m WHERE ${conditions.join(' AND ')} LIMIT 1`, parameters }
}

function annualPosition(row: Row, stem: string): CursorPosition {
  return [intField(row.sort_seq), intField(row.local_id), stem, intField(row.create_time)]
}

function messageLayout(columns: Set<string>, hasNames: boolean, probe?: WindowProbe) {
  const hasSenders = columns.has('real_sender_id') && hasNames
  const senderJoin = hasSenders ? 'LEFT JOIN Name2Id AS n ON n.rowid=m.real_sender_id' : ''
  const sender = hasSenders ? 'n.user_name' : 'NULL'
  const seq = sequenceField(columns)
  const rawContent = columns.has('compress_content')
    ? 'CASE WHEN length(m.message_content)>0 THEN m.message_content ELSE m.compress_content END' : 'm.message_content'
  const owner = hasSenders ? probe?.owner : undefined
  const content = probe ? owner
    ? `CASE WHEN ${sender} COLLATE BINARY=? AND ${primaryType} IN (${ambiguousNoticeTypes}) THEN ${rawContent} END`
    : 'NULL' : rawContent
  const source = !probe && columns.has('source') ? 'm.source' : 'NULL'
  const fields = `m.local_id, ${seq} AS sort_seq, m.create_time, m.local_type, ${content} AS message_content,
                  ${sender} AS user_name, ${source} AS message_source`
  return { hasSenders, senderJoin, seq, fields, projectionBindings: owner ? [owner] : [] }
}

function messageDates({ startSeconds, endSeconds }: { startSeconds?: number | bigint; endSeconds?: number | bigint }) {
  const conditions: string[] = []
  const parameters: Value[] = []
  if (startSeconds !== undefined) {
    conditions.push('m.create_time >= ?')
    parameters.push(startSeconds)
  }
  if (endSeconds !== undefined) {
    conditions.push('m.create_time < ?')
    parameters.push(endSeconds)
  }
  return { conditions, parameters }
}

function boundedMessageDates(dates: MessageDates, cursors: MessageCursors) {
  if (!cursors.orderByTime) return messageDates(dates)
  let start: number | bigint | undefined = dates.startSeconds
  let end: number | bigint | undefined = dates.endSeconds
  // Give a leading time index one tight bound as well as the exact tuple.
  // SQLite may otherwise scan from the original year start on every page.
  for (const stamp of [cursors.after?.[3], cursors.positions?.start[3]]) {
    if (stamp !== undefined && (start === undefined || stamp > start)) start = stamp
  }
  for (const stamp of [cursors.after ? undefined : cursors.before?.[3], cursors.positions?.end[3]]) {
    if (stamp === undefined || stamp === 0x7fffffffffffffffn) continue
    const exclusive = stamp + 1n
    if (end === undefined || exclusive < end) end = exclusive
  }
  return messageDates({ startSeconds: start, endSeconds: end })
}

function addMessageCursors(query: ReturnType<typeof messageDates>, stem: string, seq: string, options: MessageCursors) {
  const { conditions, parameters } = query
  const addCursor = (cursor: CursorPosition, after: boolean, inclusive = false) => {
    const [ordering, id, lastShard, stamp] = cursor
    // Equal positions in another shard are ordered by the shard name.
    const includeTie = (after ? stem > lastShard : stem < lastShard) || (inclusive && stem === lastShard)
    const comparison = (after ? '>' : '<') + (includeTie ? '=' : '')
    if (options.orderByTime) {
      if (stamp === undefined) throw new ReaderError(422, '时间顺序游标不完整')
      if (inclusive && after && !lastShard) {
        // The non-exclusive time floor is already in boundedMessageDates.
        return
      }
      conditions.push(`(m.create_time, ${seq}, m.local_id) ${comparison} (?, ?, ?)`)
      parameters.push(stamp)
    } else conditions.push(`(${seq}, m.local_id) ${comparison} (?, ?)`)
    parameters.push(ordering, id)
  }
  if (options.after) addCursor(options.after, true)
  else if (options.before) addCursor(options.before, false)
  if (options.positions) {
    addCursor(options.positions.start, true, true)
    addCursor(options.positions.end, false, true)
  }
}

function countRange(db: Database, table: string, range: MessageDates, stem: string, seq: string) {
  const statements = new Map<string, ReturnType<typeof db.prepare<Value[], { count: number }>>>()
  return (positions: PositionRange) => {
    const cursors = { positions, orderByTime: true }
    const query = boundedMessageDates(range, cursors)
    addMessageCursors(query, stem, seq, cursors)
    const where = query.conditions.join(' AND ')
    let statement = statements.get(where)
    if (!statement) {
      statement = db.prepare<Value[], { count: number }>(`SELECT count(*) AS count FROM "${table}" m WHERE ${where}`)
      statements.set(where, statement)
    }
    return statement.get(...query.parameters)!.count
  }
}

function countMessageTable(db: Database, table: string, stem: string,
                           range: MessageDates & { positions?: PositionRange }, sender?: SenderQuery) {
  const columns = sender || range.positions ? selectedColumns(db, table) : undefined
  if (sender && !columns?.has('real_sender_id')) return 0
  const query = boundedMessageDates(range, { orderByTime: !!range.positions, positions: range.positions })
  const { conditions, parameters } = query
  if (range.positions && columns) {
    addMessageCursors(query, stem, sequenceField(columns), { orderByTime: true, positions: range.positions })
  }
  if (sender) {
    conditions.push(sender.condition, `${primaryType} NOT IN (${plainNoticeTypes})`)
    parameters.push(...sender.parameters)
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
  let total = db.prepare<Value[], { count: number }>(`SELECT count(*) AS count FROM "${table}" m ${where}`).get(...parameters)!.count
  if (!sender || !columns || !total) return total
  // App notices and location-sharing endings share their primary type with some
  // user messages. Decode only those candidate rows after the SQL count.
  const { fields } = messageLayout(columns, false)
  const candidates = db.prepare<Value[], Row>(`SELECT ${fields} FROM "${table}" m ${where}
    AND ${primaryType} IN (${ambiguousNoticeTypes})`).safeIntegers(true)
  for (const row of candidates.iterate(...parameters)) {
    if (decodeMessage(row.message_content, null, intField(row.local_type), sender.name).is_system_notice) total--
  }
  return total
}

function bodyBytes(row: Row) {
  let bytes = 0
  for (const field of [row.message_content, row.message_source]) {
    bytes += typeof field === 'string' ? Buffer.byteLength(field) : Buffer.isBuffer(field) ? field.byteLength : 0
  }
  return bytes
}

function contactFields(db: Database) {
  const columns = selectedColumns(db, 'contact')
  return ['remark', 'nick_name', 'alias', 'small_head_url', 'big_head_url']
    .map(field => columns.has(field) ? field : `NULL AS ${field}`).join(', ')
}

function stringField(field: unknown) {
  return typeof field === 'string' ? field : ''
}

function intField(field: unknown) {
  if (typeof field === 'bigint') return field
  if (typeof field === 'number' && Number.isSafeInteger(field)) return BigInt(field)
  return 0n
}

export function comparePositions(a: CursorPosition, b: CursorPosition) {
  if (a[3] !== undefined && b[3] !== undefined && a[3] !== b[3]) return a[3] > b[3] ? 1 : -1
  if (a[0] !== b[0]) return a[0] > b[0] ? 1 : -1
  if (a[1] !== b[1]) return a[1] > b[1] ? 1 : -1
  return a[2] === b[2] ? 0 : a[2] > b[2] ? 1 : -1
}

function asContact(id: string, row: Row = {}, groupName = ''): Contact {
  const remark = cleanString(row.remark)
  const original = cleanString(row.nick_name)
  const url = avatarResource(row.small_head_url) || avatarResource(row.big_head_url)
  return {
    id, original_name: original, remark, name: remark || groupName || original || id,
    wechat_id: cleanString(row.alias), group_nickname: groupName,
    avatar_url: url,
  }
}

function protobufFields(data: Buffer) {
  let offset = 0
  function varint() {
    let result = 0n
    for (let shift = 0n; shift < 64n && offset < data.length; shift += 7n) {
      const byte = data[offset++]
      result |= BigInt(byte & 127) << shift
      if (byte < 128) return result
    }
    throw new Error('invalid protobuf')
  }
  const fields: Array<[number, Buffer]> = []
  while (offset < data.length) {
    const tag = varint()
    switch (Number(tag & 7n)) {
      case 0: varint(); break
      case 1: offset += 8; break
      case 2: {
        const length = Number(varint())
        const start = offset
        const fieldEnd = start + length
        if (fieldEnd > data.length || fieldEnd < start) throw new Error('invalid protobuf')
        fields.push([Number(tag >> 3n), data.subarray(start, fieldEnd)])
        offset = fieldEnd
        break
      }
      case 5: offset += 4; break
      default: throw new Error('invalid protobuf')
    }
    if (offset > data.length) throw new Error('invalid protobuf')
  }
  return fields
}

export class SqlcipherReader {
  readonly root: string
  readonly accountRef: string
  readonly #keys: Map<string, StoredKey>
  #owner?: string

  constructor(readonly account: string, databasePath: string, manifestPath: string) {
    try {
      const given = realpathSync(databasePath)
      const nested = join(given, 'db_storage')
      this.root = realpathSync(statSync(nested, { throwIfNoEntry: false })?.isDirectory() ? nested : given)
      if (!statSync(this.root).isDirectory()) throw new Error()
    } catch {
      throw new ReaderError(422, '无法打开所选账号的数据库目录')
    }
    this.accountRef = createHash('sha256').update(`${account}\0${this.root}`).digest('hex').slice(0, 24)
    this.#keys = loadManifest(manifestPath)
  }

  open<T>(relative: string, query: (db: Database) => T): T {
    const name = relativeDatabaseName(relative)
    const credentials = this.#keys.get(name)
    if (!credentials) throw new ReaderError(502, `逐库密钥清单未包含 ${name}`)
    try {
      const file = realpathSync(resolve(this.root, relative))
      const location = relativePath(this.root, file)
      if (isAbsolute(location) || location === '..' || location.startsWith(`..${sep}`)) {
        throw new ReaderError(502, '数据库路径超出所选账号目录')
      }
      const shard = /^message\/(?:biz_)?message_\d+\.db$/.test(name)
      const salt = shard || credentials.salt ? databaseSalt(file) : undefined
      if (credentials.salt && credentials.salt !== salt) {
        throw new ReaderError(502, `${name} 与逐库密钥清单不匹配，请核对账号和数据库副本`)
      }
      const identity = shard ? fileIdentity(file) : undefined
      const version = identity?.ino ? createHash('sha256').update(
        `${this.accountRef}\0${identity.dev}\0${identity.ino}\0${salt}\0${credentials.key}`,
      ).digest('hex') : undefined
      const db = (version ? takeIdle(file, version) : undefined) ?? openReadonly(file, credentials)
      let reusable = false
      try {
        if (identity?.ino) {
          const current = fileIdentity(file)
          if (identity.ino !== current.ino || identity.dev !== current.dev) {
            throw new ReaderError(502, '数据库文件在打开时已替换，请重新读取')
          }
        }
        const result = query(traceSqlDatabase(db, name))
        if (db.inTransaction) db.exec('ROLLBACK')
        reusable = true
        return result
      } finally {
        if (reusable && version) poolIdle(file, version, db)
        else db.close()
      }
    } catch (error) {
      if (error instanceof ReaderError) throw error
      throw new ReaderError(502, `无法只读查询 ${name}，请检查路径、密钥和数据库版本`)
    }
  }

  check() {
    this.open('contact/contact.db', db => db.prepare('SELECT username FROM contact LIMIT 1').get())
    this.open('session/session.db', db => db.prepare('SELECT username FROM SessionTable LIMIT 1').get())
  }

  ownerUsername() {
    if (this.#owner !== undefined) return this.#owner
    const custom = this.account.startsWith('wxid_') ? null : /^(.+)_[a-f0-9]{4}$/i.exec(this.account)
    if (!custom || basename(this.root).toLowerCase() !== 'db_storage' || basename(dirname(this.root)) !== this.account) {
      return this.#owner = this.account
    }
    this.#owner = this.open('contact/contact.db', db => {
      const columns = selectedColumns(db, 'contact')
      const exact = db.prepare<string[], Row>('SELECT username FROM contact WHERE username COLLATE BINARY = ? LIMIT 2').all(this.account)
      if (exact.length) return exact.length === 1 ? this.account : ''
      if (!columns.has('alias')) return ''
      const matches = db.prepare<string[], Row>('SELECT username FROM contact WHERE username COLLATE BINARY = ? OR alias COLLATE BINARY = ? LIMIT 2')
        .all(custom[1], custom[1])
      return matches.length === 1 ? stringField(matches[0].username) : ''
    })
    return this.#owner
  }

  groupNames(db: Database, groupId?: string) {
    const names = new Map<string, string>()
    if (!groupId || !tableExists(db, 'chat_room') || !selectedColumns(db, 'chat_room').has('ext_buffer')) return names
    const row = db.prepare<unknown[], Row>('SELECT ext_buffer FROM chat_room WHERE username=?').get(groupId)
    if (!row || !Buffer.isBuffer(row.ext_buffer) || row.ext_buffer.length > 2 * 1024 * 1024) return names
    try {
      for (const [tag, nested] of protobufFields(row.ext_buffer)) {
        if (tag !== 1) continue
        const values = new Map(protobufFields(nested))
        const username = values.get(1)?.toString('utf8')
        const nickname = values.get(2)?.toString('utf8')
        if (username && nickname) names.set(username, nickname)
      }
      return names
    } catch {
      return new Map<string, string>()
    }
  }

  contacts(ids: readonly string[], groupId?: string) {
    const entries = new Map<string, Contact>()
    if (!ids.length) return entries
    return this.open('contact/contact.db', db => {
      const groupNames = this.groupNames(db, groupId)
      const fields = contactFields(db)
      const unique = [...new Set(ids)]
      for (let start = 0; start < unique.length; start += 300) {
        const batch = unique.slice(start, start + 300)
        const query = `SELECT username, ${fields} FROM contact WHERE username COLLATE BINARY IN (${batch.map(() => '?').join(', ')})`
        const byId = new Map(db.prepare<string[], Row>(query).all(...batch).map(row => [String(row.username), row]))
        for (const id of batch) entries.set(id, asContact(id, byId.get(id), groupNames.get(id)))
      }
      return entries
    })
  }

  conversation(id: string) {
    const contact = this.contacts([id]).get(id) ?? asContact(id)
    return { ...contact, kind: id.endsWith('@chatroom') ? 'group' : 'private' }
  }

  contactGroups(search: string, limit: number) {
    const term = search.toLowerCase()
    const group = 'group' as const
    return this.open('contact/contact.db', db => {
      const rows = db.prepare<[], Row>(`SELECT username, ${contactFields(db)} FROM contact WHERE username LIKE '%@chatroom'`).all()
      const matches = rows.map(row => asContact(stringField(row.username), row))
        .filter(row => [row.id, row.remark, row.original_name].some(value => value.toLowerCase().includes(term)))
        .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN') || a.original_name.localeCompare(b.original_name, 'zh-CN') || a.id.localeCompare(b.id))
      const items = matches.slice(0, limit).map(({ id, name, original_name, remark, avatar_url }) =>
        ({ sessionId: id, displayName: name, kind: group, original_name, remark, avatar_url }))
      return { items, hasMore: matches.length > limit }
    })
  }

  conversations(search: string, kind: string, offset: number, limit: number) {
    const items: Array<Contact & { kind: string; timestamp_ms: number }> = []
    const hidden = kind === 'group' ? undefined : hiddenAccountFilter(this)
    const term = search.toLowerCase()
    let count = 0
    return this.open('session/session.db', db => {
      const columns = selectedColumns(db, 'SessionTable')
      const order = columns.has('sort_timestamp') ? 'sort_timestamp' : 'last_timestamp'
      const sessions = db.prepare<string[], Row>(`
        SELECT username, last_timestamp FROM SessionTable
        WHERE username <> '' AND substr(username, 1, 3) <> 'gh_' AND username <> '@placeholder_foldgroup'
          AND (?='all' OR (username LIKE '%@chatroom') = (?='group'))
        ORDER BY ${order} DESC, username`)
      const batch: Row[] = []
      const consume = () => {
        const profiles = this.contacts(batch.map(row => String(row.username)))
        for (const row of batch) {
          const id = String(row.username)
          const contact = profiles.get(id) ?? asContact(id)
          if (![id, contact.remark, contact.original_name].some(value => value.toLowerCase().includes(term))) continue
          if (count++ < offset) continue
          if (items.length === limit) return true
          items.push({ ...contact, kind: id.endsWith('@chatroom') ? 'group' : 'private', timestamp_ms: Number(row.last_timestamp || 0) * 1000 })
        }
        batch.length = 0
        return false
      }
      for (const row of sessions.iterate(kind, kind)) {
        if (hidden?.(String(row.username))) continue
        batch.push(row)
        if (batch.length === 100 && consume()) return { items, has_more: true }
      }
      return { items, has_more: consume() }
    })
  }

  groupMembers(groupId: string) {
    const ids = this.open('contact/contact.db', db => db.prepare<string[], Row>(`
      SELECT c.username FROM chat_room r JOIN chatroom_member m ON m.room_id = r.id
      LEFT JOIN contact c ON c.id = m.member_id WHERE r.username = ?
    `).all(groupId).map(row => stringField(row.username)))
    if (!ids.length || ids.some(id => !id)) throw new ReaderError(502, '本地数据库没有完整的当前群成员名单')
    return [...this.contacts(ids, groupId).values()].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN') || a.id.localeCompare(b.id))
  }

  #messageShardFiles() {
    let files: string[]
    try {
      files = readdirSync(join(this.root, 'message'))
    } catch {
      files = []
    }
    return {
      business: files.filter(name => /^biz_message_\d+\.db$/.test(name)).sort(),
      ordinary: files.filter(name => /^message_\d+\.db$/.test(name)).sort(),
    }
  }

  #messageShards(sessionId?: string) {
    const { ordinary, business } = this.#messageShardFiles()
    // Some service accounts have a named ID instead of gh_*. Keep the general
    // recent-message stream and ordinary chats independent of the business shards.
    if (sessionId && business.length && !sessionId.endsWith('@chatroom') &&
        (sessionId.startsWith('gh_') || this.open('contact/contact.db', db =>
          tableExists(db, 'biz_info') && db.prepare('SELECT 1 FROM biz_info WHERE username = ? LIMIT 1').get(sessionId)))) {
      return business
    }
    if (ordinary.length) return ordinary
    throw new ReaderError(502, '未找到微信消息分库')
  }

  // Resolve the original room and publisher together, once per page, including nested records.
  #nameForwardedSources(messages: { text: string; forwarded?: Forwarded[] }[]) {
    const roomsById = new Map<string, { text: string }[]>()
    const articlesById = new Map<string, NonNullable<Forwarded['article']>[]>()
    function collect(record: { text: string; forwarded?: Forwarded[] }) {
      if (!record.forwarded?.length) return
      const rooms = new Set<string>()
      for (const item of record.forwarded) {
        const { roomId, publisherId } = forwardedMedia.get(item) ?? {}
        if (roomId) rooms.add(roomId)
        if (publisherId && item.article && !item.article.source) {
          if (!articlesById.has(publisherId)) articlesById.set(publisherId, [])
          articlesById.get(publisherId)!.push(item.article)
        }
        if (item.forwarded) collect(item)
      }
      if (record.text !== '群聊的聊天记录' || rooms.size !== 1) return
      const id = [...rooms][0]!
      if (!roomsById.has(id)) roomsById.set(id, [])
      roomsById.get(id)!.push(record)
    }
    for (const message of messages) collect(message)
    if (!roomsById.size && !articlesById.size) return
    try {
      for (const [id, contact] of this.contacts([...roomsById.keys(), ...articlesById.keys()])) {
        const name = contact.original_name || contact.remark
        if (!name || name === id) continue
        for (const record of roomsById.get(id) ?? []) record.text = name + '的聊天记录'
        for (const article of articlesById.get(id) ?? []) article.source = contact.original_name
      }
    } catch (error) {
      if (!(error instanceof ReaderError)) throw error
    }
  }

  // Only look in the enclosing conversation. A forwarded server ID is not a global file handle.
  localMessageId(sessionId: string, serverId: string, range: MessageDates = {}) {
    const signed = originalServerId(serverId)
    if (signed === undefined) return
    const table = 'Msg_' + createHash('md5').update(sessionId).digest('hex')
    const { sql, parameters } = firstLocalId(table, range)
    for (const shard of this.#messageShards(sessionId)) {
      const row = this.open('message/' + shard, db => {
        if (!tableExists(db, table)) return
        const columns = db.prepare<[], Row>('PRAGMA table_info("' + table + '")').all()
        if (!columns.some(c => c.name === 'server_id')) return
        return db.prepare<Value[], Row>(sql).safeIntegers().get(signed, ...parameters)
      })
      if (typeof row?.local_id === 'bigint') return shard.slice(0, -3) + ':' + row.local_id
    }
  }

  annualQuotePositions(sessionId: string, dates: MessageDates, ids: readonly string[]): CursorPosition[] {
    const unique = new Set<bigint>()
    for (const value of ids) {
      const id = originalServerId(value)
      if (id !== undefined) unique.add(id)
    }
    if (!unique.size) return []
    const table = `Msg_${createHash('md5').update(sessionId).digest('hex')}`
    const { conditions, parameters } = messageDates(dates)
    const scope = conditions.length ? ' AND ' + conditions.join(' AND ') : ''
    const found = new Map<bigint, CursorPosition>()
    for (const shard of this.#messageShards(sessionId)) {
      const pending = [...unique].filter(id => !found.has(id))
      if (!pending.length) break
      const stem = shard.slice(0, -3)
      this.open(`message/${shard}`, db => {
        if (!tableExists(db, table)) return
        const columns = selectedColumns(db, table)
        if (!columns.has('server_id') || !columns.has('local_id') || !columns.has('create_time')) return
        const seq = sequenceField(columns)
        for (let offset = 0; offset < pending.length; offset += 300) {
          const batch = pending.slice(offset, offset + 300)
          const sql = `SELECT CAST(m.server_id AS INTEGER) AS matched_id, m.local_id, ${seq} AS sort_seq, m.create_time
            FROM "${table}" m WHERE m.server_id IN (${batch.map(() => '?').join(',')})${scope}`
          const rows = db.prepare<Value[], Row>(sql).safeIntegers(true).all(...batch, ...parameters)
          const repeated = new Set<bigint>()
          for (const row of rows) {
            const id = intField(row.matched_id)
            if (found.has(id)) repeated.add(id)
            else found.set(id, annualPosition(row, stem))
          }
          // A batch and a one-ID query can pick different indexes. Preserve
          // the original lookup's choice for duplicate IDs in the same shard.
          if (!repeated.size) continue
          const single = firstLocalId(table, dates)
          const lookup = db.prepare<Value[], Row>(single.sql).safeIntegers(true)
          for (const id of repeated) {
            const chosen = lookup.get(id, ...single.parameters)
            const row = rows.find(item => item.matched_id === id && item.local_id === chosen?.local_id)
            if (row) found.set(id, annualPosition(row, stem))
            else found.delete(id)
          }
        }
      })
    }
    const positions: CursorPosition[] = []
    for (const id of unique) {
      const position = found.get(id)
      if (position) positions.push(position)
    }
    return positions
  }

  scanAnnualPositions(sessionId: string, dates: MessageDates, shard: string, visit: (position: CursorPosition) => void) {
    if (!this.#messageShards(sessionId).includes(shard)) throw new ReaderError(422, '年度消息分库无效')
    const table = `Msg_${createHash('md5').update(sessionId).digest('hex')}`
    const stem = shard.slice(0, -3)
    return this.open(`message/${shard}`, db => {
      if (!tableExists(db, table)) return 0
      const seq = sequenceField(selectedColumns(db, table))
      const { conditions, parameters } = messageDates(dates)
      const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
      const sql = `SELECT m.local_id, ${seq} AS sort_seq, m.create_time FROM "${table}" m ${where}
        ORDER BY m.create_time ASC, ${seq} ASC, m.local_id ASC`
      let count = 0
      for (const row of db.prepare<Value[], Row>(sql).safeIntegers(true).iterate(...parameters)) {
        visit(annualPosition(row, stem))
        count++
      }
      return count
    })
  }

  historyCount(sessionId: string, range: MessageDates & { memberId?: string; positions?: PositionRange }) {
    const table = `Msg_${createHash('md5').update(sessionId).digest('hex')}`
    const member = range.memberId
    const sender = member === undefined ? undefined : { name: member, condition: senderFilter, parameters: [member] }
    let count = 0
    for (const shard of this.#messageShards(sessionId)) {
      count += this.open(`message/${shard}`, db => {
        if (!tableExists(db, table) || (sender && !selectedColumns(db, 'Name2Id').has('user_name'))) return 0
        return countMessageTable(db, table, shard.slice(0, -3), range, sender)
      })
    }
    return count
  }

  historyCountRanges(sessionId: string, dates: MessageDates, ranges: readonly PositionRange[]) {
    const counts = new Array<number>(ranges.length).fill(0)
    if (!ranges.length) return counts
    const table = `Msg_${createHash('md5').update(sessionId).digest('hex')}`
    for (const shard of this.#messageShards(sessionId)) {
      this.open(`message/${shard}`, db => {
        if (!tableExists(db, table)) return
        const count = countRange(db, table, dates, shard.slice(0, -3), sequenceField(selectedColumns(db, table)))
        for (const [i, window] of ranges.entries()) counts[i]! += count(window)
      })
    }
    return counts
  }

  // A single date-range summary per shard is shared by the group's window lookups.
  historyWindowCoverage(sessionId: string, dates: MessageDates): MessageShardCoverage[] {
    const table = `Msg_${createHash('md5').update(sessionId).digest('hex')}`
    const { conditions, parameters } = messageDates(dates)
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
    const sql = `SELECT min(m.create_time) AS first, max(m.create_time) AS last FROM "${table}" m ${where}`
    return this.#messageShards(sessionId).map(shard => this.open(`message/${shard}`, db => {
      const empty = { shard, first: null, last: null }
      if (!tableExists(db, table)) return empty
      return readBusinessSql(sql, parameters, () => {
        const times = db.prepare<Value[], { first: number | null; last: number | null }>(sql).get(...parameters)
        return times ? { shard, ...times } : empty
      }, result => ({ first: result.first, last: result.last }))
    }))
  }

  historyCountSources(sessionIds: readonly string[]): MessageShardSources {
    if (!sessionIds.length) return { ordinary: [], business: [], businessSessions: [] }
    const { ordinary, business } = this.#messageShardFiles()
    const businessSessions = new Set<string>()
    if (business.length) {
      const privateIds = [...new Set(sessionIds.filter(id => !id.endsWith('@chatroom')))]
      for (const id of privateIds) if (id.startsWith('gh_')) businessSessions.add(id)
      const named = privateIds.filter(id => !businessSessions.has(id))
      if (named.length) this.open('contact/contact.db', db => {
        if (!tableExists(db, 'biz_info')) return
        for (let i = 0; i < named.length; i += 300) {
          const batch = named.slice(i, i + 300)
          // Keep the same username collation as an individual history lookup.
          const query = `WITH candidates(id) AS (VALUES ${batch.map(() => '(?)').join(',')})
            SELECT id FROM candidates WHERE EXISTS(SELECT 1 FROM biz_info WHERE username=candidates.id)`
          for (const row of db.prepare<string[], { id: string }>(query).iterate(...batch)) businessSessions.add(row.id)
        }
      })
    }
    const hasOrdinary = sessionIds.some(id => !businessSessions.has(id))
    if (hasOrdinary && !ordinary.length) throw new ReaderError(502, '未找到微信消息分库')
    return {
      ordinary: hasOrdinary ? ordinary : [],
      business: businessSessions.size ? business : [],
      businessSessions: [...businessSessions],
    }
  }

  historyCountsInShard(shard: string, sessionIds: readonly string[], range: MessageDates & { memberId: string }): Map<string, number> {
    const counts = new Map<string, number>()
    if (!sessionIds.length || !range.memberId) return counts
    if (!/^(?:biz_)?message_\d+\.db$/.test(shard)) throw new ReaderError(422, '无效的消息分库名称')
    const sessions = new Map<string, string[]>()
    for (const id of new Set(sessionIds)) {
      const key = createHash('md5').update(id).digest('hex')
      const sameTable = sessions.get(key) ?? []
      sameTable.push(id)
      sessions.set(key, sameTable)
    }
    this.open(`message/${shard}`, db => {
      if (!selectedColumns(db, 'Name2Id').has('user_name')) return
      const senderIds = db.prepare<string[], { id: bigint }>('SELECT rowid AS id FROM Name2Id WHERE user_name COLLATE BINARY=?')
        .safeIntegers(true).all(range.memberId).map(row => row.id)
      if (!senderIds.length) return
      const sender: SenderQuery = senderIds.length <= 300
        ? { name: range.memberId, condition: `m.real_sender_id IN (${senderIds.map(() => '?').join(',')})`, parameters: senderIds }
        : { name: range.memberId, condition: senderFilter, parameters: [range.memberId] }
      const tables = db.prepare<[], { name: string }>("SELECT name FROM sqlite_master WHERE type='table'").all()
      for (const { name } of tables) {
        if (!/^Msg_[a-f0-9]{32}$/i.test(name)) continue
        const ids = sessions.get(name.slice(4).toLowerCase())
        if (!ids) continue
        const count = countMessageTable(db, name, shard.slice(0, -3), range, sender)
        if (count) for (const id of ids) counts.set(id, count)
      }
    })
    return counts
  }

  #quoteAuthors(sessionId: string, table: string, dates: MessageDates, shards: { name: string; join: string }[],
                items: { quotes: Quote[] }[]) {
    const group = sessionId.endsWith('@chatroom')
    const authors = new Map<Quote, string>()
    const pending = new Map<bigint, Quote[]>()
    for (const item of items) for (const quote of item.quotes) {
      const source = quoteSource.get(quote)
      if (!source) continue
      const { chatUser, fromUser, serverId } = source
      if ([fromUser, chatUser].some(id => id.endsWith('@chatroom') && id !== sessionId)) continue
      const candidates = group ? [chatUser, fromUser] : [fromUser, chatUser]
      const username = candidates.find(id => /^[\w@.-]{1,256}$/.test(id) && !id.endsWith('@chatroom')
        && (group || id === sessionId || id === this.ownerUsername()))
      if (username) {
        authors.set(quote, username)
        continue
      }
      const id = originalServerId(serverId)
      if (id === undefined) continue
      const list = pending.get(id) ?? []
      list.push(quote)
      pending.set(id, list)
    }
    if (!pending.size) return authors

    // Older snapshots can omit the sender. Resolve only the IDs on this page,
    // without loading original bodies or widening the export's conversation or dates.
    const { conditions, parameters } = messageDates(dates)
    const scope = conditions.length ? ' AND ' + conditions.join(' AND ') : ''
    for (const shard of shards) {
      if (!pending.size) break
      if (!shard.join) continue
      const ids = [...pending.keys()]
      this.open(`message/${shard.name}`, db => {
        for (let offset = 0; offset < ids.length; offset += 300) {
          const batch = ids.slice(offset, offset + 300)
          const sql = `SELECT CAST(m.server_id AS INTEGER) AS matched_id, n.user_name
            FROM "${table}" m ${shard.join} WHERE m.server_id IN (${batch.map(() => '?').join(',')})${scope}`
          const found = new Map<bigint, string>()
          for (const row of db.prepare<Value[], Row>(sql).safeIntegers(true).iterate(...batch, ...parameters)) {
            const id = intField(row.matched_id)
            const username = stringField(row.user_name)
            found.set(id, found.has(id) && found.get(id) !== username ? '' : username)
          }
          for (const [id, username] of found) {
            if (username) for (const quote of pending.get(id)!) authors.set(quote, username)
            pending.delete(id)
          }
        }
      })
    }
    return authors
  }

  history(sessionId: string, options: MessageDates & MessageCursors & {
    limit: number; offset: number; ascending?: boolean
    message?: { shard: string; localId: bigint }
    memberId?: string; primaryTypes?: number[]
    quoteBounds?: MessageDates
    quoteAuthor?: (contact: Contact) => string
    pageByteLimit?: number
    acceptPosition?: (position: CursorPosition) => boolean
    selectedPositions?: readonly CursorPosition[]
    // Annual range discovery. An empty probe uses positions alone. Owner
    // probes additionally resolve that sender's system and quote metadata.
    windowProbe?: WindowProbe
    // Private year-end scan only. Resolve profiles later for the selected
    // speakers and defer original quote lookup until a context is requested.
    letterScan?: { byteLimit: number; countUnknown: boolean; unknown: number }
    mediaRows?: Map<string, { localId: bigint; type: number; stamp: bigint; content: unknown; alternate?: unknown; packed: unknown }>
    measure?: (step: string, started: number) => void
  }) {
    const table = `Msg_${createHash('md5').update(sessionId).digest('hex')}`
    const target = options.offset + options.limit + 1
    const ascending = options.ascending || !!options.after
    const order = ascending ? 'ASC' : 'DESC'
    const queryStarted = performance.now()
    const gathered: Array<{ row: Row; position: CursorPosition }> = []
    const scan = options.memberId === undefined ? undefined : options.letterScan
    const probe = options.windowProbe
    const lightweight = !!scan || !!probe
    const byteLimit = options.pageByteLimit ?? scan?.byteLimit
    const positionOf = (row: Row, stem: string): CursorPosition => options.orderByTime
      ? annualPosition(row, stem) : [intField(row.sort_seq), intField(row.local_id), stem]
    const selected = options.selectedPositions
    const byShard = new Map<string, Map<bigint, CursorPosition>>()
    if (selected) {
      if (selected.length > 500 || options.limit !== selected.length || !options.ascending || !options.orderByTime
          || options.offset !== 0) throw new ReaderError(422, '年度消息批次范围无效')
      for (const position of selected) {
        if (position[3] === undefined) throw new ReaderError(422, '年度消息缺少时间游标')
        const batch = byShard.get(position[2]) ?? new Map<bigint, CursorPosition>()
        batch.set(position[1], position)
        byShard.set(position[2], batch)
      }
    }
    const inOrder = (a: CursorPosition, b: CursorPosition) => ascending ? comparePositions(a, b) : comparePositions(b, a)
    let boundary: CursorPosition | undefined
    const quoteShards: Array<{ name: string; fields: string; join: string }> = []
    for (const shard of this.#messageShards(sessionId)) {
      if (!coversWindow(shard, options, probe)) continue
      const stem = shard.slice(0, -3)
      const batch = byShard.get(stem)
      const rows = this.open(`message/${shard}`, db => {
        if (!tableExists(db, table)) return []
        const columns = selectedColumns(db, table)
        const senderNeeded = !probe || !!probe.owner || options.memberId !== undefined
        const names = senderNeeded && !!tableExists(db, 'Name2Id') &&
          (!(lightweight || options.orderByTime) || selectedColumns(db, 'Name2Id').has('user_name'))
        const { hasSenders, senderJoin, seq, fields, projectionBindings } = messageLayout(columns, names, probe)
        if (!lightweight && columns.has('server_id')) quoteShards.push({ name: shard, fields, join: senderJoin })
        // Other shards may still supply the original text of a quoted message.
        if (selected && !batch || options.message && options.message.shard !== stem) return []
        const query = boundedMessageDates(options, options)
        const { conditions, parameters } = query
        if (scan?.countUnknown) {
          // Filtering by sender skips both incomplete name mappings and old
          // shards with no sender column. Count the gap once without reading
          // the bodies of unknown or incoming messages.
          const scope = messageDates(options)
          const filters = [...scope.conditions, `${primaryType} NOT IN (${plainNoticeTypes})`]
          if (hasSenders) filters.push("(n.user_name IS NULL OR n.user_name='')")
          const sql = `SELECT count(*) AS count FROM "${table}" m ${senderJoin} WHERE ${filters.join(' AND ')}`
          scan.unknown += db.prepare<Value[], { count: number }>(sql).get(...scope.parameters)!.count
        }
        if (options.memberId !== undefined && !hasSenders) return []
        if (options.message) {
          conditions.push('m.local_id=?')
          parameters.push(options.message.localId)
        }
        if (batch) {
          conditions.push(`m.local_id IN (${Array(batch.size).fill('?').join(',')})`)
          parameters.push(...batch.keys())
        }
        if (options.memberId !== undefined) {
          conditions.push(senderFilter)
          parameters.push(options.memberId)
        }
        if (options.primaryTypes?.length) {
          conditions.push(`${primaryType} IN (${options.primaryTypes.map(() => '?').join(',')})`)
          parameters.push(...options.primaryTypes)
        }
        addMessageCursors(query, stem, seq, options)
        const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
        const mediaFields = options.mediaRows ? ['packed_info_data', 'compress_content'].map((column, index) => columns.has(column)
          ? `, CASE WHEN (m.local_type & 4294967295) IN (3,42,43,47,48,49,66) THEN m.${column} END AS ${index === 0 ? 'media_packed' : 'media_alternate'}` : '').join('') : ''
        const sql = `
          SELECT ${fields}${mediaFields}
          FROM "${table}" m ${senderJoin} ${where}
          ORDER BY ${options.orderByTime ? `m.create_time ${order}, ` : ''}${seq} ${order}, m.local_id ${order} LIMIT ?
        `
        const bindings = [...projectionBindings, ...parameters, target]
        return readBusinessSql(sql, bindings, () => {
          const statement = db.prepare<Value[], Row>(sql).safeIntegers(true)
          if (byteLimit === undefined) return statement.all(...bindings)
          const result: Row[] = []
          let bytes = 0
          for (const row of statement.iterate(...bindings)) {
            result.push(row)
            bytes += bodyBytes(row)
            if (bytes < byteLimit || result.length >= target) continue
            // Retain one lookahead so a page ending exactly at the byte budget
            // can finish a small session without requesting a second page.
            if (result.length > options.offset + 1) {
              const edge = positionOf(row, stem)
              if (!boundary || inOrder(edge, boundary) < 0) boundary = edge
              break
            }
          }
          return result
        },
          result => ({
            count: result.length, rows: result.slice(0, 100).map(row => ({
              local_id: row.local_id, create_time: row.create_time, local_type: row.local_type, sort_seq: row.sort_seq,
            })),
          }))
      })
      for (const row of rows) {
        const position = positionOf(row, stem)
        if (batch && comparePositions(position, batch.get(position[1])!) !== 0) {
          throw new ReaderError(409, '导出期间会话内容发生变化，请重新导出')
        }
        gathered.push({ row, position })
      }
      gathered.sort((a, b) => inOrder(a.position, b.position))
      if (gathered.length > target) gathered.length = target
    }
    // A byte-limited shard cannot release messages newer than its lookahead,
    // even when another shard returned a full page.
    const cutoff = boundary && gathered.findIndex(item => inOrder(item.position, boundary!) >= 0)
    let pageEnd = Math.min(options.offset + options.limit, cutoff !== undefined && cutoff >= 0 ? cutoff : target)
    if (options.pageByteLimit !== undefined) {
      let used = 0
      for (let index = options.offset; index < Math.min(pageEnd, gathered.length); index++) {
        used += bodyBytes(gathered[index]!.row)
        if (used > options.pageByteLimit && index > options.offset) {
          pageEnd = index
          break
        }
      }
    }
    const consumed = gathered.slice(options.offset, pageEnd)
    const scanOffsets: number[] = []
    const page = options.acceptPosition ? consumed.filter((item, index) => {
      if (!options.acceptPosition!(item.position)) return false
      scanOffsets.push(index)
      return true
    }) : consumed
    const quotes = new Map<string, { content: unknown; sender: string } | undefined>()
    const quoteRange = messageDates(options.quoteBounds ?? {})
    const whereQuote = ['m.server_id=?', ...quoteRange.conditions].join(' AND ')
    const lookupQuote = (serverId: string) => {
      if (quotes.has(serverId)) return quotes.get(serverId)
      for (const shard of quoteShards) {
        const row = this.open(`message/${shard.name}`, db => db.prepare<Value[], Row>(
          `SELECT ${shard.fields} FROM "${table}" m ${shard.join} WHERE ${whereQuote} LIMIT 1`,
        ).safeIntegers(true).get(serverId, ...quoteRange.parameters))
        if (row) {
          const quote = { content: row.message_content, sender: stringField(row.user_name) }
          quotes.set(serverId, quote)
          return quote
        }
      }
      quotes.set(serverId, undefined)
      return undefined
    }
    const decoded = page.map(({ row, position }) => {
      const type = Number(BigInt.asUintN(32, intField(row.local_type)))
      if (options.mediaRows && [3, 42, 43, 47, 48, 49, 66].includes(type)) {
        const messageId = `${position[2]}:${position[1]}`
        options.mediaRows.set(messageId, { localId: position[1], type, stamp: intField(row.create_time),
          content: row.message_content, alternate: row.media_alternate, packed: row.media_packed })
      }
      return probe && !probe.owner ? positionProjection
        : decodeMessage(row.message_content, row.message_source, intField(row.local_type), stringField(row.user_name) || null,
          lightweight ? undefined : lookupQuote, position[2].startsWith('biz_'))
    })
    const quoteAuthors = !lightweight && options.quoteAuthor
      ? this.#quoteAuthors(sessionId, table, options.quoteBounds ?? options, quoteShards, decoded) : undefined
    const profilesStarted = performance.now()
    const usernames = page.map(item => stringField(item.row.user_name)).filter(Boolean)
    if (quoteAuthors) for (const username of quoteAuthors.values()) usernames.push(username)
    let profiles = new Map<string, Contact>()
    if (!lightweight && usernames.length) {
      try { profiles = this.contacts(usernames, sessionId.endsWith('@chatroom') ? sessionId : undefined) }
      catch { /* Message text still works without the contact profile. */ }
    }
    options.measure?.('sender_profiles', profilesStarted)
    const decodeStarted = performance.now()
    if (quoteAuthors && options.quoteAuthor) for (const [quote, username] of quoteAuthors) {
      const profile = profiles.get(username)
      if (profile) quote.sender = options.quoteAuthor(profile) || quote.sender
    }
    const items = page.map(({ row, position }, index) => {
      const username = stringField(row.user_name) || null
      const profile = username && profiles.get(username)
      return {
        messageId: `${position[2]}:${position[1]}`,
        timestampMs: Number(row.create_time) * 1000,
        direction: username !== null && username === this.ownerUsername() ? 'out' : 'in',
        sender: profile
          ? { username, display_name: profile.name, avatar_url: profile.avatar_url, original_name: profile.original_name,
              remark: profile.remark, wechat_id: profile.wechat_id, group_nickname: profile.group_nickname }
          : { username, display_name: username },
        ...decoded[index]!,
      }
    })
    if (!lightweight) this.#nameForwardedSources(items)
    options.measure?.('shard_query_decode', queryStarted + decodeStarted - profilesStarted)
    return { items, has_more: gathered.length > pageEnd,
      last: page.at(-1)?.position, positions: page.map(row => row.position),
      scanLast: consumed.at(-1)?.position, scanned: consumed.length, scanOffsets }
  }

  recent(limit: number) {
    type Position = { table: string; timestamp: bigint; sequence: bigint; id: bigint; shard: string }
    type RecentItem = ReturnType<typeof decodeMessage> & {
      session_hash: string; session_id: string; source_message_id: string; sender: string; timestamp_ms: number; direction: string
    }
    function newest(a: Position, b: Position) {
      if (a.timestamp !== b.timestamp) return a.timestamp > b.timestamp ? -1 : 1
      return -comparePositions([a.sequence, a.id, a.shard], [b.sequence, b.id, b.shard])
    }
    const best: Array<{ position: Position; item: RecentItem }> = []
    const warnings: string[] = []
    let readable = 0
    for (const name of this.#messageShards()) {
      const shard = name.slice(0, -3)
      try {
        best.push(...this.open(`message/${name}`, db => {
          db.exec('BEGIN')
          const positions: Position[] = []
          const columns = new Map<string, Set<string>>()
          const tables = db.prepare<unknown[], Row>("SELECT name FROM sqlite_master WHERE type = 'table' AND name GLOB 'Msg_*'")
            .all().map(row => String(row.name)).filter(table => /^Msg_[0-9a-f]{32}$/i.test(table))
          for (const table of tables) {
            const fields = selectedColumns(db, table)
            const seq = fields.has('sort_seq') ? 'sort_seq' : 'create_time'
            columns.set(table, fields)
            const rows = db.prepare<number[], Row>(`SELECT create_time, ${seq} AS seq, local_id FROM "${table}"
              ORDER BY create_time DESC, ${seq} DESC, local_id DESC LIMIT ?`).safeIntegers(true).all(limit)
            for (const row of rows) positions.push({
              table, shard, timestamp: intField(row.create_time), sequence: intField(row.seq), id: intField(row.local_id),
            })
            positions.sort(newest)
            if (positions.length > limit) positions.length = limit
          }
          if (!positions.length) return []
          const hasNames = !!tableExists(db, 'Name2Id')
          const matches = hasNames ? sessionHashes(db, 'SELECT user_name AS username FROM Name2Id', new Set(positions.map(({ table }) => table.slice(4).toLowerCase()))) : new Map<string, string>()
          const result: Array<{ position: Position; item: RecentItem }> = []
          for (const position of positions) {
            const { fields, senderJoin } = messageLayout(columns.get(position.table)!, hasNames)
            const row = db.prepare<bigint[], Row>(`SELECT ${fields} FROM "${position.table}" m ${senderJoin} WHERE m.local_id=? LIMIT 1`)
              .safeIntegers(true).get(position.id)
            if (!row) continue
            const sender = stringField(row.user_name)
            const digest = position.table.slice(4).toLowerCase()
            const type = intField(row.local_type)
            const decoded = decodeMessage(row.message_content, row.message_source, type, sender || null)
            result.push({ position, item: {
              ...decoded, session_hash: digest, session_id: matches.get(digest) ?? '',
              source_message_id: `${shard}:${position.id}`, timestamp_ms: Number(position.timestamp) * 1000,
              sender, direction: sender && sender === this.ownerUsername() ? 'out' : 'in',
              kind: BigInt.asUintN(32, type) === 3n ? 'image' : decoded.kind,
            } })
          }
          return result
        }))
        readable += 1
        best.sort((a, b) => newest(a.position, b.position))
        if (best.length > limit) best.length = limit
      } catch (error) {
        if (!(error instanceof ReaderError)) throw error
        warnings.push(`${name}：${error.message}`)
      }
    }
    this.#nameForwardedSources(best.map(row => row.item))
    if (!readable) throw new ReaderError(502, '没有可读的消息分库。' + warnings.join('；'))
    const items = best.map(entry => entry.item)
    const sessionNames = new Map(items.filter(item => item.session_id).map(item => [item.session_hash, item.session_id]))
    const needed = new Set(items.filter(item => !sessionNames.has(item.session_hash)).map(item => item.session_hash))
    for (const [database, statement] of [
      ['session/session.db', 'SELECT username FROM SessionTable'], ['contact/contact.db', 'SELECT username FROM contact'],
    ]) {
      if (!needed.size) break
      try {
        for (const [hash, name] of this.open(database, db => sessionHashes(db, statement, needed))) {
          needed.delete(hash)
          sessionNames.set(hash, name)
        }
      } catch (error) {
        if (!(error instanceof ReaderError)) throw error
      }
    }
    for (const item of items) item.session_id = sessionNames.get(item.session_hash) ?? ''
    if (needed.size) warnings.push('部分会话未匹配到会话 ID，已保留会话哈希与来源消息 ID。')
    return { items, warnings }
  }
}

function sessionHashes(db: Database, query: string, wanted: Set<string>) {
  const matches = new Map<string, string>()
  for (const { username } of db.prepare<unknown[], Row>(query).iterate()) {
    if (typeof username !== 'string') continue
    const hash = createHash('md5').update(username).digest('hex')
    if (wanted.has(hash)) matches.set(hash, username)
    if (matches.size === wanted.size) break
  }
  return matches
}
