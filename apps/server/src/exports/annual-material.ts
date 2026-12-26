import { setImmediate as yieldToWorker } from 'node:timers/promises'
import { quotedMessageServerId } from '../messages/message-structured.js'
import { transcriptDetails } from '../messages/transcript.js'
import { comparePositions, type Contact, type CursorPosition, type MessageShardCoverage, type SqlcipherReader } from '../reader/sqlcipher-reader.js'
import { ReaderError } from '../shared/input.js'

type Session = { id: string; name: string; kind: 'group' | 'private' }
type Bounds = { start: number; end: number }
type Reader = Pick<SqlcipherReader, 'ownerUsername' | 'historyCount' | 'history' | 'localMessageId' | 'contacts'>
  & Partial<Pick<SqlcipherReader, 'historyCountRanges'>>
type History = Parameters<Reader['history']>[1]
type Page = ReturnType<Reader['history']>
type Message = Page['items'][number]
type Position = { row: Message; cursor: CursorPosition }
type Span = { start: CursorPosition; end: CursorPosition; main: boolean }
export type AnnualWindowSpan = Span
export type AnnualGroupSeeds = { owner: string; anchors: CursorPosition[]; quoteIds: string[]; unknownId: number }
export type AnnualWindowPlan = {
  owner: string; spans: Span[]; count: number; missing: number; unknownId: number; spanCounts?: number[]
  selected?: CursorPosition[]; gaps?: boolean[]
}
export type AnnualReadStrategy = {
  mode: 'exact' | 'coarse' | 'mixed'; spans: number; coarseClusters: number
  batches: number; scanned: number; written: number; sampleMs: number
}
export type AnnualPlanningStatus = {
  stage: 'anchors' | 'windows' | 'references' | 'positions' | 'counting'
  checked?: number; total?: number
}
export type AnnualQueryOperation = 'owner_page' | 'window_neighbors' | 'window_page' | 'quote_lookup'
  | 'quote_context' | 'window_count' | 'position_scan' | 'transcript_page'
type QueryStart = { operation: AnnualQueryOperation; limit?: number; ranges?: number }
export type AnnualQueryEvent = ({ phase: 'start' } & QueryStart)
  | { phase: 'end'; operation: AnnualQueryOperation; durationMs: number; rows?: number; failed: boolean }
type QueryReport = (event: AnnualQueryEvent) => void
type TextChunk = { text: string; count: number }
type Read = ReturnType<typeof scopedRead>

const pageSize = 1_000
const selectedPageSize = 500
const probePageSize = 1_000
const pageByteLimit = 4 * 1024 * 1024
const maxClusterDuration = 24 * 3600
const groupLookback = 30 * 60
const groupPredecessors = 30
const privateLookback = 72 * 3600
const sparseAnchors = 8
const neighborPageExtraPerAnchor = 8
const chinaTime = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'medium', hourCycle: 'h23',
})

function seconds({ start, end }: Bounds) {
  return { startSeconds: Math.ceil(start / 1000), endSeconds: Math.ceil(end / 1000) }
}

export function rankAnnual(reader: Pick<Reader, 'ownerUsername' | 'historyCount'>, session: Session, bounds: Bounds) {
  const memberId = reader.ownerUsername()
  return memberId ? reader.historyCount(session.id, { ...seconds(bounds), memberId }) : 0
}

function owned(row: Message, owner: string) {
  return row.sender.username === owner && row.direction === 'out' && !row.is_system_notice
}

function line(value?: string) {
  return (value ?? '').replace(/[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]+/gu, ' ').trim()
}

function speakerName(sender: Message['sender'] | Contact, group: boolean) {
  return line('remark' in sender ? sender.remark : undefined)
    || line(group && 'group_nickname' in sender ? sender.group_nickname : undefined)
    || line('original_name' in sender ? sender.original_name : undefined)
}

function speaker(row: Message, group: boolean, ownerName: string) {
  if (row.is_system_notice) return '系统消息'
  const sender = row.sender
  return speakerName(sender, group)
    || line(sender.display_name !== sender.username ? sender.display_name ?? undefined : undefined)
    || (row.direction === 'out' ? ownerName : group ? '未知群成员' : '对方')
}

function scopedRead(reader: Pick<Reader, 'history'>, session: Session, dates: ReturnType<typeof seconds>,
                    onRead?: (durationMs: number) => void, onQuery?: QueryReport) {
  return (options: Partial<History>, operation: AnnualQueryOperation | null = 'transcript_page') =>
    observedQuery(operation ? onQuery : undefined, { operation: operation ?? 'transcript_page', limit: options.limit ?? pageSize },
      () => timedRead(() => reader.history(session.id, {
        ...dates, limit: pageSize, offset: 0, orderByTime: true, ...options, quoteBounds: dates,
        quoteAuthor: operation === 'transcript_page' ? contact => speakerName(contact, session.kind === 'group') : undefined,
      }), onRead), page => page.scanned ?? page.items.length)
}

function observedQuery<T>(report: QueryReport | undefined, description: QueryStart, work: () => T,
                          count?: (result: T) => number) {
  if (!report) return work()
  report({ phase: 'start', ...description })
  const started = performance.now()
  let failed = true
  let rows: number | undefined
  try {
    const result = work()
    rows = count?.(result)
    failed = false
    return result
  } finally {
    report({ phase: 'end', operation: description.operation, durationMs: performance.now() - started,
      failed, ...(rows === undefined ? {} : { rows }) })
  }
}

function timedRead<T>(query: () => T, report?: (ms: number) => void) {
  const started = performance.now()
  try { return query() }
  finally { report?.(performance.now() - started) }
}

function countsFor(reader: Reader, session: Session, dates: ReturnType<typeof seconds>, ranges: readonly Span[],
                   onCounted?: (checked: number) => void) {
  if (reader.historyCountRanges) {
    const counts = reader.historyCountRanges(session.id, dates, ranges)
    onCounted?.(ranges.length)
    return counts
  }
  return ranges.map((positions, index) => {
    const count = reader.historyCount(session.id, { ...dates, positions })
    const checked = index + 1
    if (checked % 32 === 0 || checked === ranges.length) onCounted?.(checked)
    return count
  })
}

function totalMessages(counts: number[]) {
  return counts.reduce((total, count) => total + count, 0)
}

function transcriptFile(reader: Pick<Reader, 'contacts'>, session: Session, bounds: Bounds, owner: string) {
  const group = session.kind === 'group'
  let ownerName = '本人'
  let remark = '无法读取当前备注'
  try {
    const profiles = reader.contacts(owner ? [owner, session.id] : [session.id])
    const me = profiles.get(owner)
    ownerName = line(me?.remark) || line(me?.original_name) || ownerName
    remark = line(profiles.get(session.id)?.remark) || '无备注'
  } catch (error) {
    if (!(error instanceof ReaderError)) throw error
  }
  const scope = `${chinaTime.format(bounds.start)} 至 ${chinaTime.format(bounds.end - 1)}`
  const title = line(session.name.trim() === session.id ? '' : session.name) || (group ? '未命名群聊' : '未命名单聊')
  const header = `会话 · ${group ? '群聊' : '单聊'} · ${title}\n本人：${ownerName}\n筛选范围（北京时间）：${scope}\n\n`
  let lastDay = ''
  return {
    header,
    appendix: ['--- 附录 ---', `${group ? '群' : '对方'}当前备注：${remark}`],
    newSection() { lastDay = '' },
    *message(row: Message): Generator<TextChunk> {
      const stamp = chinaTime.format(row.timestampMs)
      const day = stamp.slice(0, 10)
      if (day !== lastDay) {
        yield { text: `--- ${day} ---\n`, count: 0 }
        lastDay = day
      }
      const detail = transcriptDetails(row)
      const content = detail === '[非文本消息]' && (row.type_code >>> 0) === 3 ? '[图片]' : detail
      yield { text: `${speaker(row, group, ownerName)} ${stamp.slice(11)}:\n${content}\n\n`, count: 1 }
    },
  }
}

function* pages(read: Read, options: Partial<History>, side: 'after' | 'before', operation?: AnnualQueryOperation) {
  let cursor = options[side]
  while (true) {
    const page = read({ ...options, [side]: cursor }, operation)
    const last = page.scanLast ?? page.last
    const order = cursor && last ? comparePositions(cursor, last) : undefined
    if ((page.has_more && (!last || !(page.scanned ?? page.items.length)))
        || (order !== undefined && (side === 'after' ? order >= 0 : order <= 0))) {
      throw new ReaderError(502, '导出记录缺少有效的下一页位置')
    }
    yield page
    if (!page.has_more) return
    cursor = last
  }
}

function appendSpan(spans: Span[], span: Span) {
  const last = spans.at(-1)
  if (!last || comparePositions(span.start, last.end) > 0) {
    spans.push({ ...span })
    return
  }
  if (comparePositions(span.end, last.end) > 0) last.end = span.end
  last.main ||= span.main
}

async function addReferencedSpans(reader: Reader, session: Session, dates: ReturnType<typeof seconds>,
                                  read: Read, seeds: Set<string>, spans: Span[], onChecked?: (checked: number) => void,
                                  onQuery?: QueryReport) {
  let missing = 0
  let checked = 0
  for (const serverId of seeds) {
    try {
      const id = observedQuery(onQuery, { operation: 'quote_lookup', limit: 1 },
        () => reader.localMessageId(session.id, serverId, dates), result => Number(!!result))
      const location = id && /^([^:]+):(-?\d+)$/.exec(id)
      if (!location) { missing++; continue }
      const context = observedQuery(onQuery, { operation: 'quote_context', limit: 21 }, () => {
        const target = read({ message: { shard: location[1]!, localId: BigInt(location[2]!) }, limit: 1, windowProbe: {} }, null)
        const cursor = target.last
        if (!cursor || target.items[0]?.messageId !== id) return
        const before = read({ before: cursor, limit: 10, windowProbe: {} }, null)
        const after = read({ after: cursor, limit: 10, windowProbe: {} }, null)
        return { span: { start: before.last ?? cursor, end: after.last ?? cursor, main: false },
          rows: before.items.length + 1 + after.items.length }
      }, result => result?.rows ?? 0)
      if (!context) { missing++; continue }
      spans.push(context.span)
    } finally {
      checked++
      if (checked % 32 === 0 || checked === seeds.size) onChecked?.(checked)
    }
    await yieldToWorker()
  }
  return missing
}

export async function locateAnnualReferences(reader: Reader, session: Session, bounds: Bounds,
                                             quoteIds: readonly string[], onChecked?: (checked: number) => void,
                                             onQuery?: QueryReport): Promise<{ spans: AnnualWindowSpan[]; missing: number }> {
  const dates = seconds(bounds)
  const read = scopedRead(reader, session, dates, undefined, onQuery)
  const spans: Span[] = []
  const missing = await addReferencedSpans(reader, session, dates, read, new Set(quoteIds), spans, onChecked, onQuery)
  return { spans, missing }
}

function mergeSpans(spans: Span[]) {
  const joined: Span[] = []
  for (const span of spans.sort((a, b) => comparePositions(a.start, b.start))) appendSpan(joined, span)
  return joined
}

type Cluster = { spans: Span[]; envelope: Span; count: number; exactPages: number }

function clusters(plan: AnnualWindowPlan) {
  const groups: Cluster[] = []
  if (!plan.spanCounts || plan.spanCounts.length !== plan.spans.length) return groups
  for (const [i, span] of plan.spans.entries()) {
    const count = plan.spanCounts[i]!
    const exactPages = Math.ceil(count / pageSize)
    const last = groups.at(-1)
    if (!last || timestamp(span.start) - timestamp(last.envelope.end) > groupLookback
        || timestamp(span.end) - timestamp(last.envelope.start) > maxClusterDuration) {
      groups.push({ spans: [span], envelope: { ...span }, count, exactPages })
      continue
    }
    last.spans.push(span)
    last.envelope.end = span.end
    last.count += count
    last.exactPages += exactPages
  }
  return groups.filter(group => group.spans.length > 1 && group.count > 0
    && Math.ceil(group.count / pageSize) * 2 <= group.exactPages)
}

function insideSpans(spans: Span[]) {
  // The reader feeds this predicate from a merged chronological page.
  let i = 0
  return (position: CursorPosition) => {
    while (i < spans.length && comparePositions(position, spans[i]!.end) > 0) i++
    return i < spans.length && comparePositions(position, spans[i]!.start) >= 0
  }
}

function trial(read: Read, cluster: Cluster) {
  const metadata = read({ ascending: true, positions: cluster.envelope, windowProbe: {} })
  const end = metadata.scanLast ?? metadata.last
  if (!end) return false
  const sample = cluster.spans.filter(span => comparePositions(span.start, end) <= 0)
    .map(span => comparePositions(span.end, end) <= 0 ? span : { ...span, end })
  if (sample.length < 2) return false
  const start = performance.now()
  const coarse = read({ ascending: true, positions: { ...cluster.envelope, end }, pageByteLimit,
    acceptPosition: insideSpans(sample) })
  const coarseMs = performance.now() - start
  if (coarse.has_more || !coarse.items.length || coarse.scanOffsets?.length !== coarse.items.length) return false

  const exactStart = performance.now()
  const ranges = sample.map(positions => read({ ascending: true, positions, pageByteLimit }))
  const exactMs = performance.now() - exactStart
  if (!exactMs || coarseMs >= exactMs || coarseMs > exactMs * 0.85 || ranges.some(page => page.has_more)) return false
  const positions = ranges.flatMap(page => page.positions)
  return positions.length === coarse.positions.length
    && positions.every((position, i) => comparePositions(position, coarse.positions[i]!) === 0)
    && JSON.stringify(ranges.flatMap(page => page.items)) === JSON.stringify(coarse.items)
}

function chooseCluster(reader: Reader, session: Session, dates: ReturnType<typeof seconds>, plan: AnnualWindowPlan,
                       read: Read, stats: AnnualReadStrategy, onRead?: (ms: number) => void, onQuery?: QueryReport) {
  const possible = clusters(plan)
  if (!possible.length) return
  const start = performance.now()
  try {
    const counts = observedQuery(onQuery, { operation: 'window_count', ranges: possible.length },
      () => timedRead(() => countsFor(reader, session, dates, possible.map(group => group.envelope)), onRead), totalMessages)
    let candidate: Cluster | undefined
    let best = 0
    for (const [i, group] of possible.entries()) {
      const total = counts[i]!
      const batches = Math.ceil(total / pageSize)
      const saved = group.exactPages - batches
      if (total >= group.count && group.count / total >= 0.95 && batches * 2 <= group.exactPages && saved > best) {
        candidate = group
        best = saved
      }
    }
    if (candidate && trial(read, candidate)) return candidate
  } catch { /* Counts or a trial may fail; the exact ranges remain available. */ }
  finally { stats.sampleMs = performance.now() - start }
}

function checkedSelection(plan: AnnualWindowPlan) {
  const { selected, spanCounts, gaps, spans } = plan
  if (!selected) return
  if (!spanCounts || !gaps || spanCounts.length !== spans.length || gaps.length !== spans.length
      || spanCounts.some(count => !Number.isSafeInteger(count) || count <= 0)
      || gaps.some(gap => typeof gap !== 'boolean')
      || selected.length !== plan.count || selected.length !== totalMessages(spanCounts)) {
    throw new ReaderError(409, '待导出消息位置与窗口统计不一致，请重新导出')
  }
  return { selected, spanCounts, gaps }
}

async function* renderSpans(read: Read, file: ReturnType<typeof transcriptFile>, joined: Span[], nextOwn: string,
                            stats?: AnnualReadStrategy, coarse?: Cluster,
                            selection?: ReturnType<typeof checkedSelection>): AsyncGenerator<TextChunk> {
  let previous: Span | undefined
  let last: CursorPosition | undefined
  let usedExact = false
  let usedCoarse = false
  const countPage = (page: Page) => {
    if (!stats) return
    stats.batches++
    stats.scanned += page.scanned ?? page.items.length
  }

  function* section(span: Span, gap?: boolean): Generator<TextChunk> {
    if (previous === span) return
    if (previous && gap === undefined) {
      const before = read({ before: span.start, limit: 1, windowProbe: {} }).last
      gap = !before || comparePositions(before, previous.end) !== 0
    }
    if (previous && gap) {
      yield { text: `--- 中间有未导出的消息 · ${span.main ? nextOwn : '以下为引用回查'} ---\n\n`, count: 0 }
      file.newSection()
    } else if (!previous && !span.main) {
      yield { text: '--- 以下为引用回查 ---\n\n', count: 0 }
    }
    previous = span
  }

  function* write(row: Message, position: CursorPosition): Generator<TextChunk> {
    yield* file.message(row)
    last = position
    if (stats) stats.written++
  }

  if (selection) {
    const { selected, spanCounts, gaps } = selection
    let span = 0
    let remaining = 0
    let consumed = 0
    while (consumed < selected.length) {
      // A byte-limited page can stop inside a span. Advance by the returned prefix only.
      const selectedPositions = selected.slice(consumed, consumed + selectedPageSize)
      const page = read({ selectedPositions, ascending: true, limit: selectedPositions.length, pageByteLimit })
      countPage(page)
      const size = page.items.length
      if (!size || size > selectedPositions.length || page.positions.length !== size
          || (size < selectedPositions.length && !page.has_more)
          || page.positions.some((position, i) => position[3] !== selectedPositions[i]![3]
            || comparePositions(position, selectedPositions[i]!) !== 0)) {
        throw new ReaderError(409, '导出期间会话内容发生变化，请重新导出')
      }
      for (const [i, row] of page.items.entries()) {
        if (!remaining) {
          yield* section(joined[span]!, gaps[span]!)
          remaining = spanCounts[span]!
          span++
        }
        yield* write(row, page.positions[i]!)
        remaining--
        consumed++
      }
      await yieldToWorker()
    }
    return
  }

  async function* exact(span: Span, after?: CursorPosition): AsyncGenerator<TextChunk> {
    usedExact = true
    yield* section(span)
    for (const page of pages(read, { ascending: true, positions: span, after, pageByteLimit }, 'after')) {
      countPage(page)
      for (const [i, row] of page.items.entries()) yield* write(row, page.positions[i]!)
      await yieldToWorker()
    }
  }

  async function* clustered(group: Cluster): AsyncGenerator<TextChunk> {
    let child = 0
    let scanned = 0
    let lastOffset: number | undefined
    for (const page of pages(read, { ascending: true, positions: group.envelope, pageByteLimit,
      acceptPosition: insideSpans(group.spans) }, 'after')) {
      countPage(page)
      if (page.scanOffsets?.length !== page.items.length) throw new ReaderError(502, '批读缺少过滤位置')
      for (const [i, row] of page.items.entries()) {
        const position = page.positions[i]!
        while (child < group.spans.length && comparePositions(position, group.spans[child]!.end) > 0) child++
        const span = group.spans[child]
        if (!span || comparePositions(position, span.start) < 0) throw new ReaderError(502, '批读结果超出导出范围')
        const offset = scanned + page.scanOffsets[i]!
        yield* section(span, lastOffset === undefined ? undefined : offset > lastOffset + 1)
        yield* write(row, position)
        lastOffset = offset
        usedCoarse = true
      }
      scanned += page.scanned
      await yieldToWorker()
    }
  }

  try {
    for (let i = 0; i < joined.length; i++) {
      const span = joined[i]!
      if (coarse?.spans[0] !== span) {
        yield* exact(span)
        continue
      }
      let resume: CursorPosition | undefined
      try {
        yield* clustered(coarse)
      } catch {
        // A failed coarse page has no externally yielded messages. Continue
        // from the last successfully written cursor with the original ranges.
        resume = last
        for (const window of coarse.spans) {
          if (resume && comparePositions(resume, window.end) >= 0) continue
          yield* exact(window, resume && comparePositions(resume, window.start) >= 0 ? resume : undefined)
        }
      }
      i += coarse.spans.length - 1
    }
  } finally {
    if (stats && usedCoarse) {
      stats.mode = usedExact ? 'mixed' : 'coarse'
      stats.coarseClusters = 1
    }
  }
}

function timestamp(cursor: CursorPosition) {
  if (cursor[3] === undefined) throw new ReaderError(502, '导出记录缺少时间游标')
  return Number(cursor[3])
}

// A time-only lower bound sorts before all signed SQLite sequence/local IDs
// at that second, including messages on other shards.
function timeFloor(seconds: number): CursorPosition {
  const min = -0x8000000000000000n
  return [min, min, '', BigInt(seconds)]
}

function addSparseGroupSpans(read: Read, startSeconds: number, anchors: readonly CursorPosition[],
                             from: number, to: number, into: Span[], onChecked?: (checked: number) => void) {
  const since = (end: CursorPosition) => Math.max(startSeconds, timestamp(end) - groupLookback)
  const earliest = since(anchors[from]!)
  const recent = read({ before: anchors[to - 1]!, startSeconds: earliest,
    limit: groupPredecessors + (to - from - 1) * neighborPageExtraPerAnchor, windowProbe: {} }, 'window_neighbors')
  const positions = recent.positions
  const oldest = positions.at(-1)
  const resolved: Span[] = []
  let firstPrevious = 0
  let unresolved = to - 1
  // The bounded reverse read always covers the last anchor. Reuse its rows
  // for previous anchors only when their thirty predecessors are determined.
  for (; unresolved >= from; unresolved--) {
    const end = anchors[unresolved]!
    const lower = since(end)
    while (firstPrevious < positions.length && comparePositions(positions[firstPrevious]!, end) >= 0) firstPrevious++
    const until = firstPrevious + groupPredecessors
    if (recent.has_more && until > positions.length && (!oldest || timestamp(oldest) >= lower)) break
    let start = end
    for (let i = firstPrevious; i < Math.min(until, positions.length); i++) {
      const position = positions[i]!
      if (timestamp(position) < lower) break
      start = position
    }
    resolved.push({ start, end, main: true })
  }
  for (let i = from; i <= unresolved; i++) {
    const end = anchors[i]!
    const start = read({ before: end, startSeconds: since(end), limit: groupPredecessors, windowProbe: {} },
      'window_neighbors').last ?? end
    appendSpan(into, { start, end, main: true })
    onChecked?.(i + 1)
  }
  for (let i = resolved.length - 1; i >= 0; i--) {
    appendSpan(into, resolved[i]!)
    onChecked?.(to - i)
  }
}

async function addGroupSpans(read: Read, startSeconds: number, anchors: readonly CursorPosition[],
                             from: number, to: number, into: Span[], onChecked?: (checked: number) => void) {
  if (to - from <= sparseAnchors) {
    addSparseGroupSpans(read, startSeconds, anchors, from, to, into, onChecked)
    return
  }

  // Each dense run shares a coarse time interval, so read only positions once
  // and retain at most thirty predecessors to recover each exact group window.
  const start = timeFloor(Math.max(startSeconds, timestamp(anchors[from]!) - groupLookback))
  const end = anchors[to - 1]!
  const recent: CursorPosition[] = []
  let index = from
  for (const page of pages(read, { ascending: true, positions: { start, end }, limit: probePageSize, windowProbe: {} },
    'after', 'window_page')) {
    for (const position of page.positions) {
      const anchor = anchors[index]!
      const comparison = comparePositions(position, anchor)
      if (comparison > 0) throw new ReaderError(409, '导出期间会话内容发生变化，请重新导出')
      if (comparison === 0) {
        const since = timestamp(anchor) - groupLookback
        const first = recent.find(cursor => timestamp(cursor) >= since) ?? anchor
        appendSpan(into, { start: first, end: anchor, main: true })
        if (++index === to) {
          onChecked?.(index)
          return
        }
      }
      recent.push(position)
      if (recent.length > groupPredecessors) recent.shift()
    }
    onChecked?.(index)
    await yieldToWorker()
  }
  throw new ReaderError(409, '导出期间会话内容发生变化，请重新导出')
}

export async function* annualRows(reader: Reader, session: Session, bounds: Bounds,
                                  onRead?: (durationMs: number) => void, onQuery?: QueryReport): AsyncGenerator<TextChunk> {
  const owner = reader.ownerUsername()
  if (!owner) return
  const dates = seconds(bounds)
  const read = scopedRead(reader, session, dates, onRead, onQuery)

  let anchor: Position | undefined
  for (const page of pages(read, { memberId: owner, limit: 10 }, 'before', 'owner_page')) {
    const i = page.items.findIndex(row => owned(row, owner))
    if (i >= 0) {
      anchor = { row: page.items[i]!, cursor: page.positions[i]! }
      break
    }
    await yieldToWorker()
  }
  if (!anchor) return

  const group = session.kind === 'group'
  const seeds = new Set<string>()
  let unknownId = 0
  const seed = (row: Message) => {
    if (!owned(row, owner)) return
    const id = row[quotedMessageServerId]
    if (id) seeds.add(id)
    else if (row.kind === 'quote' || row.quotes.length) unknownId++
  }
  seed(anchor.row)
  let mainStart = anchor.cursor
  const lookback = group ? groupLookback : privateLookback
  const startSeconds = Math.max(dates.startSeconds, timestamp(anchor.cursor) - lookback)
  for (const page of pages(read, { before: anchor.cursor, startSeconds, ...(group ? { limit: 30 } : {}) },
    'before', group ? 'window_neighbors' : 'window_page')) {
    for (const row of page.items) seed(row)
    mainStart = page.last ?? mainStart
    if (group) break
    await yieldToWorker()
  }

  const spans: Span[] = [{ start: mainStart, end: anchor.cursor, main: true }]
  const missing = await addReferencedSpans(reader, session, dates, read, seeds, spans, undefined, onQuery)

  const file = transcriptFile(reader, session, bounds, owner)
  yield { text: file.header, count: 0 }

  yield* renderSpans(read, file, mergeSpans(spans), '恢复主窗口')

  const notes = [
    ...file.appendix,
    '主窗口与引用上下文按聊天记录计算，可包含系统消息。',
    ...(unknownId ? [`${unknownId} 条本人引用缺少可定位的原消息编号，保留原有摘要。`] : []),
    ...(missing ? [`${missing} 个被引用的原消息超出筛选范围或未在本机定位，保留原有摘要。`] : []),
  ]
  yield { text: notes.join('\n') + '\n', count: 0 }
}

async function scanAnnualOwner(reader: Reader, session: Session, bounds: Bounds, anchor: (position: CursorPosition) => void,
                               onScan?: (own: number) => void, onStage?: (status: AnnualPlanningStatus) => void,
                               onQuery?: QueryReport) {
  onStage?.({ stage: 'anchors', checked: 0 })
  const owner = reader.ownerUsername() || ''
  if (!owner) return { owner, quoteIds: [], unknownId: 0 }
  const read = scopedRead(reader, session, seconds(bounds), undefined, onQuery)
  const seeds = new Set<string>()
  let unknownId = 0
  let own = 0
  let reported = 0
  for (const page of pages(read, { memberId: owner, ascending: true, limit: probePageSize, windowProbe: { owner } },
    'after', 'owner_page')) {
    for (const [index, row] of page.items.entries()) {
      if (!owned(row, owner)) continue
      own++
      const id = row[quotedMessageServerId]
      if (id) seeds.add(id)
      else if (row.kind === 'quote' || row.quotes.length) unknownId++
      anchor(page.positions[index]!)
    }
    if (own) onScan?.(own)
    if (own !== reported) onStage?.({ stage: 'anchors', checked: own })
    reported = own
    await yieldToWorker()
  }
  onStage?.({ stage: 'anchors', checked: own, total: own })
  return { owner, quoteIds: [...seeds], unknownId }
}

export async function readAnnualGroupSeeds(reader: Reader, session: Session, bounds: Bounds,
                                           onScan?: (own: number) => void, onStage?: (status: AnnualPlanningStatus) => void,
                                           onQuery?: QueryReport): Promise<AnnualGroupSeeds> {
  const anchors: CursorPosition[] = []
  const seeds = await scanAnnualOwner(reader, session, bounds, position => anchors.push(position), onScan, onStage, onQuery)
  return { ...seeds, anchors }
}

export async function locateAnnualGroupWindows(reader: Reader, session: Session, bounds: Bounds,
                                               anchors: readonly CursorPosition[], onChecked?: (checked: number) => void,
                                               onQuery?: QueryReport, coverage?: readonly MessageShardCoverage[]): Promise<AnnualWindowSpan[]> {
  const spans: Span[] = []
  if (!anchors.length) return spans
  const dates = seconds(bounds)
  const readPositions = scopedRead(reader, session, dates, undefined, onQuery)
  const read: Read = (options, operation) => readPositions(coverage
    ? { ...options, windowProbe: { coverage } } : options, operation)
  let reported = 0
  const advance = (checked: number) => {
    if (checked <= reported) return
    reported = checked
    onChecked?.(checked)
  }
  let from = 0
  for (let i = 1; i < anchors.length; i++) {
    if (timestamp(anchors[i]!) - timestamp(anchors[i - 1]!) <= groupLookback) continue
    await addGroupSpans(read, dates.startSeconds, anchors, from, i, spans, advance)
    from = i
    await yieldToWorker()
  }
  await addGroupSpans(read, dates.startSeconds, anchors, from, anchors.length, spans, advance)
  return spans
}

async function finishAnnualPlan(reader: Reader, session: Session, bounds: Bounds,
                                selected: Omit<AnnualGroupSeeds, 'anchors'>, spans: Span[],
                                onStage?: (status: AnnualPlanningStatus) => void, onCount?: (durationMs: number) => void,
                                onQuery?: QueryReport, onMerge?: (durationMs: number, count: number) => void,
                                resolvedMissing?: number): Promise<AnnualWindowPlan> {
  const plan: AnnualWindowPlan = { owner: selected.owner, spans: [], count: 0,
    missing: resolvedMissing ?? 0, unknownId: selected.unknownId }
  if (!spans.length) return plan

  const dates = seconds(bounds)
  if (resolvedMissing === undefined && selected.quoteIds.length) {
    const read = scopedRead(reader, session, dates, undefined, onQuery)
    const seeds = new Set(selected.quoteIds)
    onStage?.({ stage: 'references', checked: 0, total: seeds.size })
    plan.missing = await addReferencedSpans(reader, session, dates, read, seeds, spans, checked =>
      onStage?.({ stage: 'references', checked, total: seeds.size }), onQuery)
  }
  const mergeStarted = performance.now()
  plan.spans = mergeSpans(spans)
  onMerge?.(performance.now() - mergeStarted, plan.spans.length)
  onStage?.({ stage: 'counting', checked: 0, total: plan.spans.length })
  const countStarted = performance.now()
  try {
    plan.spanCounts = observedQuery(onQuery, { operation: 'window_count', ranges: plan.spans.length },
      () => countsFor(reader, session, dates, plan.spans, checked =>
        onStage?.({ stage: 'counting', checked, total: plan.spans.length })), totalMessages)
    plan.count = totalMessages(plan.spanCounts)
  } finally {
    onCount?.(performance.now() - countStarted)
  }
  return plan
}

export function finishAnnualGroupPlan(reader: Reader, session: Session, bounds: Bounds, seeds: AnnualGroupSeeds,
                                     spans: readonly AnnualWindowSpan[], onStage?: (status: AnnualPlanningStatus) => void,
                                     onCount?: (durationMs: number) => void, onQuery?: QueryReport,
                                     onMerge?: (durationMs: number, count: number) => void,
                                     resolvedMissing?: number): Promise<AnnualWindowPlan> {
  return finishAnnualPlan(reader, session, bounds, seeds, [...spans], onStage, onCount, onQuery, onMerge, resolvedMissing)
}

// Keep only the merged cursor ranges and counters between planning and writing.
export async function planAnnualOwnWindows(reader: Reader, session: Session, bounds: Bounds,
                                           onScan?: (own: number) => void,
                                           onCount?: (durationMs: number) => void,
                                           onStage?: (status: AnnualPlanningStatus) => void,
                                           onQuery?: QueryReport): Promise<AnnualWindowPlan> {
  if (session.kind === 'group') {
    const seeds = await readAnnualGroupSeeds(reader, session, bounds, onScan, onStage, onQuery)
    const total = seeds.anchors.length
    const report = (checked: number) => onStage?.({ stage: 'windows', checked, total })
    if (total) report(0)
    const spans = await locateAnnualGroupWindows(reader, session, bounds, seeds.anchors, report, onQuery)
    return finishAnnualGroupPlan(reader, session, bounds, seeds, spans, onStage, onCount, onQuery)
  }
  const spans: Span[] = []
  const { startSeconds } = seconds(bounds)
  const seeds = await scanAnnualOwner(reader, session, bounds, end => {
    const start = timeFloor(Math.max(startSeconds, timestamp(end) - privateLookback))
    appendSpan(spans, { start, end, main: true })
  }, onScan, onStage, onQuery)
  return finishAnnualPlan(reader, session, bounds, seeds, spans, onStage, onCount, onQuery)
}

export async function* annualOwnWindowRows(reader: Reader, session: Session, bounds: Bounds,
                                           plan?: AnnualWindowPlan,
                                           onRead?: (durationMs: number) => void,
                                           onStrategy?: (stats: AnnualReadStrategy) => void,
                                           onQuery?: QueryReport): AsyncGenerator<TextChunk> {
  const planned = plan ?? await planAnnualOwnWindows(reader, session, bounds, undefined, undefined, undefined, onQuery)
  const { owner, spans, missing, unknownId } = planned
  const stats: AnnualReadStrategy = { mode: 'exact', spans: spans.length, coarseClusters: 0,
    batches: 0, scanned: 0, written: 0, sampleMs: 0 }
  try {
    const selection = checkedSelection(planned)
    if (!spans.length) return
    const dates = seconds(bounds)
    const read = scopedRead(reader, session, dates, onRead, onQuery)
    const coarse = selection ? undefined : chooseCluster(reader, session, dates, planned, read, stats, onRead, onQuery)
    const file = transcriptFile(reader, session, bounds, owner)
    yield { text: file.header, count: 0 }
    yield* renderSpans(read, file, spans, '以下为本人发言窗口', stats, coarse, selection)
    const notes = [
      ...file.appendix,
      '已合并所选范围内本人发言窗口与引用上下文，可包含系统消息。',
      ...(unknownId ? [`${unknownId} 条本人引用缺少可定位的原消息编号，保留原有摘要。`] : []),
      ...(missing ? [`${missing} 个被引用的原消息超出筛选范围或未在本机定位，保留原有摘要。`] : []),
    ]
    yield { text: notes.join('\n') + '\n', count: 0 }
  } finally {
    onStrategy?.(stats)
  }
}
