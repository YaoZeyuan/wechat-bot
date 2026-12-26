import { setImmediate as yieldToWorker } from 'node:timers/promises'
import { quotedMessageServerId } from '../messages/message-structured.js'
import { transcriptDetails } from '../messages/transcript.js'
import { comparePositions, type CursorPosition, type SqlcipherReader } from '../reader/sqlcipher-reader.js'
import { ReaderError } from '../shared/input.js'

type Session = { id: string; name: string; kind: 'group' | 'private' }
type Bounds = { start: number; end: number }
type Reader = Pick<SqlcipherReader, 'ownerUsername' | 'historyCount' | 'history' | 'localMessageId' | 'contacts'>
type History = Parameters<Reader['history']>[1]
type Page = ReturnType<Reader['history']>
type Message = Page['items'][number]
type Position = { row: Message; cursor: CursorPosition }
type Span = { start: CursorPosition; end: CursorPosition; main: boolean }

const pageSize = 250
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

function speaker(row: Message, group: boolean, ownerName: string) {
  if (row.is_system_notice) return '系统消息'
  const sender = row.sender
  return line('remark' in sender ? sender.remark : undefined)
    || line(group && 'group_nickname' in sender ? sender.group_nickname : undefined)
    || line('original_name' in sender ? sender.original_name : undefined)
    || line(sender.display_name !== sender.username ? sender.display_name ?? undefined : undefined)
    || (row.direction === 'out' ? ownerName : group ? '未知群成员' : '对方')
}

function* pages(read: (options: Partial<History>) => Page, options: Partial<History>, side: 'after' | 'before') {
  let cursor = options[side]
  while (true) {
    const page = read({ ...options, [side]: cursor })
    yield page
    if (!page.has_more) return
    const order = cursor && page.last ? comparePositions(cursor, page.last) : undefined
    if (!page.last || (order !== undefined && (side === 'after' ? order >= 0 : order <= 0))) {
      throw new ReaderError(502, '导出记录缺少有效的下一页位置')
    }
    cursor = page.last
  }
}

function merge(spans: Span[]) {
  const result: Span[] = []
  for (const span of spans.sort((a, b) => comparePositions(a.start, b.start))) {
    const last = result.at(-1)
    if (!last || comparePositions(span.start, last.end) > 0) {
      result.push({ ...span })
      continue
    }
    if (comparePositions(span.end, last.end) > 0) last.end = span.end
    last.main ||= span.main
  }
  return result
}

export async function* annualRows(reader: Reader, session: Session, bounds: Bounds): AsyncGenerator<{ text: string; count: number }> {
  const owner = reader.ownerUsername()
  if (!owner) return
  const dates = seconds(bounds)
  const read = (options: Partial<History>) => reader.history(session.id, {
    ...dates, limit: pageSize, offset: 0, orderByTime: true, quoteBounds: dates, ...options,
  })

  let anchor: Position | undefined
  for (const page of pages(read, { memberId: owner, limit: 10 }, 'before')) {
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
  const lookback = group ? 30 * 60_000 : 72 * 3600_000
  const startSeconds = Math.ceil(Math.max(bounds.start, anchor.row.timestampMs - lookback) / 1000)
  for (const page of pages(read, { before: anchor.cursor, startSeconds, ...(group ? { limit: 30 } : {}) }, 'before')) {
    for (const row of page.items) seed(row)
    mainStart = page.last ?? mainStart
    if (group) break
    await yieldToWorker()
  }

  const spans: Span[] = [{ start: mainStart, end: anchor.cursor, main: true }]
  let missing = 0
  for (const serverId of seeds) {
    const id = reader.localMessageId(session.id, serverId, dates)
    const location = id && /^([^:]+):(-?\d+)$/.exec(id)
    if (!location) { missing++; continue }
    const target = read({ message: { shard: location[1]!, localId: BigInt(location[2]!) }, limit: 1 })
    const cursor = target.last
    if (!cursor || target.items[0]?.messageId !== id) { missing++; continue }
    const before = read({ before: cursor, limit: 10 }).last
    const after = read({ after: cursor, limit: 10 }).last
    spans.push({ start: before ?? cursor, end: after ?? cursor, main: false })
    await yieldToWorker()
  }

  let ownerName = '本人'
  let remark = '无法读取当前备注'
  try {
    const profiles = reader.contacts([owner, session.id])
    const me = profiles.get(owner)
    ownerName = line(me?.remark) || line(me?.original_name) || ownerName
    remark = line(profiles.get(session.id)?.remark) || '无备注'
  } catch (error) {
    if (!(error instanceof ReaderError)) throw error
  }
  const scope = `${chinaTime.format(bounds.start)} 至 ${chinaTime.format(bounds.end - 1)}`
  const title = line(session.name.trim() === session.id ? '' : session.name) || (group ? '未命名群聊' : '未命名单聊')
  yield { text: `会话 · ${group ? '群聊' : '单聊'} · ${title}\n本人：${ownerName}\n筛选范围（北京时间）：${scope}\n\n`, count: 0 }

  let lastDay = ''
  let previous: Span | undefined
  for (const span of merge(spans)) {
    const before = previous && read({ before: span.start, limit: 1 }).last
    if (previous && (!before || comparePositions(before, previous.end) !== 0)) {
      yield { text: `--- 中间有未导出的消息 · ${span.main ? '恢复主窗口' : '以下为引用回查'} ---\n\n`, count: 0 }
      lastDay = ''
    } else if (!previous && !span.main) {
      yield { text: '--- 以下为引用回查 ---\n\n', count: 0 }
    }
    for (const page of pages(read, { ascending: true, positions: span }, 'after')) {
      for (const row of page.items) {
        const stamp = chinaTime.format(row.timestampMs)
        const day = stamp.slice(0, 10)
        if (day !== lastDay) {
          yield { text: `--- ${day} ---\n`, count: 0 }
          lastDay = day
        }
        const detail = transcriptDetails(row)
        const content = detail === '[非文本消息]' && (row.type_code >>> 0) === 3 ? '[图片]' : detail
        yield { text: `${speaker(row, group, ownerName)} ${stamp.slice(11)}:\n${content}\n\n`, count: 1 }
      }
      await yieldToWorker()
    }
    previous = span
  }

  const notes = [
    '--- 附录 ---',
    `${group ? '群' : '对方'}当前备注：${remark}`,
    '主窗口与引用上下文按聊天记录计算，可包含系统消息。',
    ...(unknownId ? [`${unknownId} 条本人引用缺少可定位的原消息编号，保留原有摘要。`] : []),
    ...(missing ? [`${missing} 个被引用的原消息超出筛选范围或未在本机定位，保留原有摘要。`] : []),
  ]
  yield { text: notes.join('\n') + '\n', count: 0 }
}
