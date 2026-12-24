import { createHash } from 'node:crypto'
import { setImmediate as yieldTurn } from 'node:timers/promises'
import type { Forwarded } from '../messages/message-structured.js'
import { decodeCursor, encodeCursor, MAX_CURSOR, MAX_TIMESTAMP, MCP_PAGE_SIZE } from '../reader/history-query.js'
import type { CursorPosition, SqlcipherReader } from '../reader/sqlcipher-reader.js'
import { boundedInt, boundedText, ReaderError } from '../shared/input.js'

export const messageKinds = [
  'text', 'image', 'link', 'forwarded', 'system', 'quote', 'voice', 'video', 'file',
  'emoji', 'contact_card', 'location', 'location_share', 'call', 'mini_program', 'channel_post',
  'red_packet', 'transfer', 'other',
] as const
export const messageGroups = ['sender', 'kind', 'day'] as const
type MessageKind = typeof messageKinds[number]
type Message = ReturnType<SqlcipherReader['history']>['items'][number]

export const SEARCH_SCAN_LIMIT = 4_000
export const SUMMARY_SCAN_LIMIT = 50_000
const SCAN_MS = 8_000
const SCAN_PAGE = 64
const MAX_PREVIEW = 200
const DEFAULT_RESULT_LIMIT = 10

function oneOf<T extends string>(value: unknown, choices: readonly T[], name: string): T {
  if (typeof value !== 'string' || !choices.includes(value as T)) throw new ReaderError(422, `${name} 不符合输入约束`)
  return value as T
}

function list<T>(value: unknown, max: number, name: string, item: (raw: unknown) => T): T[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || !value.length || value.length > max) throw new ReaderError(422, `${name} 不符合输入约束`)
  return [...new Set(value.map(item))]
}

function askText(value: unknown, name: string, max: number) {
  const text = boundedText(value, name, max).trim()
  if (!text) throw new ReaderError(422, `${name} 不能为空`)
  return text
}

function filters(args: Record<string, unknown>) {
  const start = args.start_ms == null ? undefined : boundedInt(args.start_ms, '开始时间', 0, MAX_TIMESTAMP)
  const end = args.end_ms == null ? undefined : boundedInt(args.end_ms, '结束时间', 0, MAX_TIMESTAMP)
  if (start !== undefined && end !== undefined && start >= end) throw new ReaderError(422, '结束时间必须晚于开始时间')
  return {
    start, end,
    sender: args.sender === undefined ? undefined : askText(args.sender, '发言人', 256),
    mentioned: args.mentioned === undefined ? undefined : askText(args.mentioned, '被提及者', 256),
    keywords: list(args.keywords, 8, '关键词', value => askText(value, '关键词', 100).toLowerCase()).sort(),
    kinds: list(args.kinds, messageKinds.length, '消息类型', value => oneOf(value, messageKinds, '消息类型')).sort(),
    match: args.match === undefined ? 'all' : oneOf(args.match, ['all', 'any'] as const, '关键词匹配方式'),
  }
}

function range({ start, end }: ReturnType<typeof filters>) {
  return {
    startSeconds: start === undefined ? undefined : Math.ceil(start / 1000),
    endSeconds: end === undefined ? undefined : Math.ceil(end / 1000),
  }
}

type Coverage = {
  start_ms: number | null
  end_ms: number | null
  first_scanned_ms: number | null
  last_scanned_ms: number | null
  scanned_count: number
  complete: boolean
  stop_reason?: 'page_limit' | 'scan_limit' | 'time_limit'
}

function initialCoverage(filter: ReturnType<typeof filters>): Coverage {
  return { start_ms: filter.start ?? null, end_ms: filter.end ?? null, first_scanned_ms: null,
    last_scanned_ms: null, scanned_count: 0, complete: false }
}

function normalizedKind(row: Message): MessageKind {
  if (row.is_system_notice) return 'system'
  if ((row.type_code >>> 0) === 3) return 'image'
  if (row.forwarded?.length || row.message_label === '合并转发的聊天记录') return 'forwarded'
  if (row.file_name) return 'file'
  if (row.video_card) return 'video'
  return messageKinds.includes(row.kind as MessageKind) ? row.kind as MessageKind : 'other'
}

// A raw category can select candidates; the decoded message still determines its final type.
const candidateTypes: Partial<Record<MessageKind, readonly number[]>> = {
  text: [1], image: [3], voice: [34], emoji: [47], link: [49], quote: [49], forwarded: [49], file: [49],
  system: [49, 10000, 10002, 570425393, 2415919110],
}

function primaryTypes(kinds: MessageKind[]) {
  if (!kinds.length || kinds.some(kind => !candidateTypes[kind])) return undefined
  return [...new Set(kinds.flatMap(kind => candidateTypes[kind]!))]
}

function* forwardedText(items: Forwarded[]): Generator<string> {
  for (const item of items) {
    yield item.text
    if (item.article) {
      yield item.article.title
      yield item.article.description
    }
    for (const quote of item.quotes) yield quote.text
    if (item.forwarded) yield* forwardedText(item.forwarded)
  }
}

function* messageText(row: Message): Generator<string> {
  yield row.text
  if (row.file_name) yield row.file_name
  if (row.link) {
    yield row.link.title
    yield row.link.description
    yield row.link.url
  }
  for (const article of row.articles ?? []) {
    yield article.title
    yield article.description
    yield article.url
  }
  for (const quote of row.quotes) yield quote.text
  yield* forwardedText(row.forwarded)
}

type Candidate = { row: Message; kind: MessageKind; part?: string; index?: number }

function matchMessage(row: Message, filter: ReturnType<typeof filters>): Candidate | undefined {
  const kind = normalizedKind(row)
  if (filter.kinds.length && !filter.kinds.includes(kind)) return
  if (filter.mentioned && !row.mentioned_user_ids.includes(filter.mentioned)) return
  if (!filter.keywords.length) return { row, kind }
  const missing = new Set(filter.keywords)
  let part: string | undefined
  let index: number | undefined
  for (const text of messageText(row)) {
    if (!text) continue
    const lower = text.toLowerCase()
    for (const keyword of missing) {
      const at = lower.indexOf(keyword)
      if (at < 0) continue
      part ??= text
      index ??= at
      missing.delete(keyword)
      if (filter.match === 'any' || !missing.size) return { row, kind, part, index }
    }
  }
}

async function scanGroup(
  reader: SqlcipherReader, group: string, filter: ReturnType<typeof filters>,
  options: { oldest?: boolean; cursor?: CursorPosition; candidateLimit: number; signal: AbortSignal },
  visit: (candidate: Candidate) => boolean,
) {
  const { oldest, signal, candidateLimit } = options
  let cursor = options.cursor
  const coverage = initialCoverage(filter)
  const deadline = performance.now() + SCAN_MS
  const types = primaryTypes(filter.kinds)
  const dateRange = range(filter)
  while (coverage.scanned_count < candidateLimit) {
    signal.throwIfAborted()
    const page = reader.history(group, {
      ...dateRange, primaryTypes: types, memberId: filter.sender, ascending: oldest,
      ...(oldest ? { after: cursor } : { before: cursor }),
      limit: Math.min(SCAN_PAGE, candidateLimit - coverage.scanned_count), offset: 0,
    })
    for (const [index, row] of page.items.entries()) {
      cursor = page.positions[index]
      coverage.scanned_count += 1
      coverage.first_scanned_ms = Math.min(coverage.first_scanned_ms ?? row.timestampMs, row.timestampMs)
      coverage.last_scanned_ms = Math.max(coverage.last_scanned_ms ?? row.timestampMs, row.timestampMs)
      const candidate = matchMessage(row, filter)
      const hasNext = index < page.items.length - 1 || page.has_more
      if (candidate && !visit(candidate)) {
        coverage.complete = !hasNext
        if (hasNext) coverage.stop_reason = 'page_limit'
        return { coverage, cursor }
      }
      if (hasNext && performance.now() >= deadline) {
        coverage.stop_reason = 'time_limit'
        return { coverage, cursor }
      }
    }
    if (!page.has_more) {
      coverage.complete = true
      return { coverage, cursor }
    }
    await yieldTurn(undefined, { signal })
  }
  coverage.stop_reason = 'scan_limit'
  return { coverage, cursor }
}

function short(value: string, max: number) {
  let offset = 0
  for (const character of value) {
    if (!max--) return value.slice(0, offset)
    offset += character.length
  }
  return value
}

function displayName(row: Message) {
  return row.sender.group_nickname || row.sender.original_name || row.sender.display_name || '未知发言人'
}

function preview({ row, kind, part, index }: Candidate) {
  const source = part ?? row.text ?? ''
  // Include enough text before a hit to disambiguate its context without sending the whole message.
  let start = Math.max(0, (index ?? 0) - 50)
  const first = source.charCodeAt(start)
  if (start > 0 && first >= 0xdc00 && first <= 0xdfff) start--
  const text = short(source.slice(start), MAX_PREVIEW)
  const link = row.link?.url && row.link.url.length <= 2048 ? { title: short(row.link.title, MAX_PREVIEW), url: row.link.url } : undefined
  return {
    messageId: row.messageId, timestampMs: row.timestampMs, type_code: row.type_code, kind,
    sender: { username: row.is_system_notice ? null : row.sender.username, display_name: short(displayName(row), 128) },
    message_label: row.message_label ? short(row.message_label, 100) : null,
    is_system_notice: row.is_system_notice, text, missing_body: row.is_system_notice && !row.text,
    text_truncated: source !== row.text || text !== source, ...(link ? { link } : {}),
  }
}

export function findGroupMembers(reader: SqlcipherReader, group: string, args: Record<string, unknown>) {
  const term = askText(args.query, '成员名称', 100).toLowerCase()
  const limit = boundedInt(args.limit ?? DEFAULT_RESULT_LIMIT, '候选条数', 1, MCP_PAGE_SIZE)
  try {
    const matches = reader.groupMembers(group).flatMap(member => {
      const names = [member.group_nickname, member.original_name, member.name].map(name => name.toLowerCase())
      if (names.includes(term)) return [{ member, exact: true }]
      return names.some(name => name.includes(term)) ? [{ member, exact: false }] : []
    })
    matches.sort((a, b) => Number(b.exact) - Number(a.exact))
    return {
      account_ref: reader.accountRef,
      items: matches.slice(0, limit).map(({ member }) => ({
        id: member.id, name: member.group_nickname || member.original_name || member.name, group_nickname: member.group_nickname,
      })),
      has_more: matches.length > limit,
      complete: true,
    }
  } catch (error) {
    if (!(error instanceof ReaderError) || error.status !== 502 || error.message !== '本地数据库没有完整的当前群成员名单') throw error
    return { account_ref: reader.accountRef, items: [], has_more: false, complete: false }
  }
}

export async function searchGroupMessages(reader: SqlcipherReader, group: string, args: Record<string, unknown>, signal: AbortSignal) {
  const filter = filters(args)
  const limit = boundedInt(args.limit ?? DEFAULT_RESULT_LIMIT, '每页条数', 1, MCP_PAGE_SIZE)
  const order = args.order === undefined ? 'newest' : oneOf(args.order, ['newest', 'oldest'] as const, '排序方式')
  const scope = createHash('sha256').update(JSON.stringify(['search', reader.accountRef, group, order, filter])).digest('hex')
  const cursor = args.cursor == null ? undefined : decodeCursor(boundedText(args.cursor, '分页游标', MAX_CURSOR), scope)
  const items: ReturnType<typeof preview>[] = []
  const page = await scanGroup(reader, group, filter, { cursor, oldest: order === 'oldest', signal, candidateLimit: SEARCH_SCAN_LIMIT },
    candidate => items.push(preview(candidate)) < limit)
  const next = !page.coverage.complete && page.cursor ? encodeCursor(page.cursor, scope) : null
  return { account_ref: reader.accountRef, items, has_more: next !== null, next_cursor: next, coverage: page.coverage }
}

// Dates follow the same UTC+8 convention as the workbench's existing daily activity totals.
function bucket(candidate: Candidate, by: typeof messageGroups[number]) {
  const { row, kind } = candidate
  if (by === 'day') {
    const date = new Date(row.timestampMs + 8 * 60 * 60 * 1000).toISOString().slice(0, 10)
    return { identity: date, key: date, label: date }
  }
  if (by === 'kind') return { identity: kind, key: kind, label: kind }
  if (row.is_system_notice) return { identity: 'system', key: null, label: '系统' }
  if (!row.sender.username) return { identity: 'unknown', key: null, label: '未知发言人' }
  return { identity: 'sender:' + row.sender.username, key: row.sender.username, label: short(displayName(row), 128) }
}

function bodyLength(row: Message) {
  let size = 0
  for (const part of new Set(messageText(row))) for (const _character of part) size++
  return size
}

export async function summarizeGroupMessages(reader: SqlcipherReader, group: string, args: Record<string, unknown>, signal: AbortSignal) {
  const filter = filters(args)
  const by = args.group_by === undefined ? undefined : oneOf(args.group_by, messageGroups, '聚合字段')
  const limit = boundedInt(args.limit ?? DEFAULT_RESULT_LIMIT, '分组条数', 1, MCP_PAGE_SIZE)
  if (args.estimate_chars !== undefined && typeof args.estimate_chars !== 'boolean') throw new ReaderError(422, 'estimate_chars 必须是布尔值')
  const base = { account_ref: reader.accountRef, has_more: false }
  signal.throwIfAborted()
  if (!by && !args.estimate_chars && !filter.sender && !filter.mentioned && !filter.keywords.length && !filter.kinds.length) {
    return { ...base, total_matches: reader.historyCount(group, range(filter)), coverage: { ...initialCoverage(filter), complete: true } }
  }
  const groups = new Map<string, { key: string | null; label: string; count: number }>()
  const senders = new Set<string>()
  let matches = 0
  let chars = 0
  let sampled = 0
  const { coverage } = await scanGroup(reader, group, filter, { signal, candidateLimit: SUMMARY_SCAN_LIMIT }, candidate => {
    matches++
    if (!candidate.row.is_system_notice && candidate.row.sender.username) senders.add(candidate.row.sender.username)
    if (by) {
      const { identity, key, label } = bucket(candidate, by)
      const group = groups.get(identity)
      if (group) group.count++
      else groups.set(identity, { key, label, count: 1 })
    }
    if (args.estimate_chars && sampled < 64) {
      chars += bodyLength(candidate.row)
      sampled++
    }
    return true
  })
  const sorted = [...groups.values()].sort((a, b) => (by === 'day' ? 0 : b.count - a.count)
    || String(a.key ?? a.label).localeCompare(String(b.key ?? b.label), 'zh-CN'))
  return {
    ...base, total_matches: matches, distinct_senders: senders.size, coverage,
    ...(by ? { groups: sorted.slice(0, limit), has_more: sorted.length > limit } : {}),
    ...(args.estimate_chars ? { estimated_body_chars: sampled ? Math.round(chars * matches / sampled) : 0,
      estimate_sample_count: sampled } : {}),
  }
}
