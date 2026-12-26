import { createHash } from 'node:crypto'
import { quotedMessageServerId, type Forwarded } from '../messages/message-structured.js'
import { decodeCursor, encodeCursor } from '../reader/history-query.js'
import type { CursorPosition, SqlcipherReader } from '../reader/sqlcipher-reader.js'
import { ReaderError } from '../shared/input.js'

type Session = { id: string; name: string; kind: 'group' | 'private' }
type Scope = { start: number; end: number; sessions: Session[]; taskId: string }
type Message = ReturnType<SqlcipherReader['history']>['items'][number]
type Profile = { nickname?: string; currentRemark?: string; currentDescription?: string; currentGroupNickname?: string }

export interface LetterMessage {
  ref: string
  sessionId: string
  messageId: string
  time: number
  mine: boolean
  text: string
  [other: string]: unknown
}

const BATCH_CHARS = 12_000
const PART_CHARS = 2_000
const ROWS = 1_000
const MAX_PAGES = 8
const PAGE_BYTES = 256 * 1024
const PROFILE_MENTIONS = 8
type Page = ReturnType<SqlcipherReader['history']>
type BufferedPage = { page: Page; index: number; cursor: string; pending?: LetterMessage[] }
const SERVICES = new Set(['filehelper', 'weixin', 'brandsessionholder', 'brandservicesessionholder',
  'fmessage', 'helper_entry', 'floatbottle', 'medianote', 'newsapp', 'notification_messages',
  'qmessage', 'qqmail', 'weixinreminder'])

function digest(...fields: Array<string | number>) {
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex')
}

export function roomRef(account: string, taskId: string, id: string) {
  return 'C' + digest(account, taskId, id).slice(0, 14)
}

function localTime(timestamp: number) {
  const date = new Date(timestamp)
  const offset = -date.getTimezoneOffset()
  const zone = new Date(Math.abs(offset) * 60_000).toISOString().slice(11, 16)
  return new Date(timestamp + offset * 60_000).toISOString().slice(0, 19) + (offset < 0 ? '-' : '+') + zone
}

// Keep both halves of a supplementary character in the same part. Each part gets
// a separate source ref, while its messageId still locates the whole original.
function splitText(text: string) {
  const parts: string[] = []
  for (let start = 0; start < text.length;) {
    let end = Math.min(text.length, start + PART_CHARS)
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end--
    parts.push(text.slice(start, end))
    start = end
  }
  return parts
}

function brief(value?: string) {
  if (!value) return
  // A profile may contain an unexpectedly long address or a multi-line note.
  // Bound model metadata separately from the complete text of the speaker.
  if (value.length <= 180 && !/[\x00-\x1f\uD800-\uDFFF]/u.test(value)) return value
  const clean = value.replace(/[\x00-\x1f\uD800-\uDFFF]/gu, ' ')
  if (clean.length <= 180) return clean
  const end = /[\uD800-\uDBFF]/.test(clean[179]!) ? 179 : 180
  return clean.slice(0, end) + '…'
}

function mentioned(row: Message) {
  return [...new Set(row.mentioned_user_ids.filter(id => id && id !== 'notify@all'))]
}

function forwardedText(rows: Forwarded[]): string[] {
  return rows.flatMap(row => [
    [row.time, row.sender || '转发记录中的未知作者', row.text].filter(Boolean).join(' · '),
    ...row.quotes.map(quote => '引用 ' + quote.sender + ' · ' + quote.text),
    ...forwardedText(row.forwarded ?? []),
  ])
}

function body(row: Message) {
  if (row.is_system_notice) return { source: '系统通知', text: row.text || '[系统通知]' }
  if (row.forwarded?.length) return { source: '合并转发，按记录内作者归属', text: [row.text, ...forwardedText(row.forwarded)].join('\n') }
  if (row.articles?.length) return { source: '分享文章', text: row.articles.map(a => [a.title, a.description].filter(Boolean).join('\n')).join('\n') }
  if (row.link) return { source: '分享链接', text: [row.link.title, row.link.description].filter(Boolean).join('\n') }
  if (row.file_name) return { source: '文件名', text: row.file_name }
  if (row.kind === 'quote') return { source: '引用回复正文', text: row.text || '[引用]' }
  if (row.kind === 'text' && row.text) return { source: '原话', text: row.text }
  const label = row.message_label || (row.kind === 'image' ? '图片' : '其他消息')
  if (row.text) return { source: row.kind === 'voice' ? '已有语音转写' : '解析文本 · ' + label, text: row.text }
  return { source: '占位', text: '[' + label + ']' }
}

function originalPosition(id: string) {
  const match = /^((?:biz_)?message_\d{1,10}):(-?\d{1,19})$/.exec(id)
  if (!match) throw new ReaderError(422, '原消息位置无效')
  const localId = BigInt(match[2]!)
  if (BigInt.asIntN(64, localId) !== localId) throw new ReaderError(422, '原消息位置无效')
  return { shard: match[1]!, localId }
}

// Like the contacts export, use the optional description only when present.
// Restrict the projection to people directly involved in this part of the letter.
function descriptions(reader: SqlcipherReader, ids: string[]) {
  const result = new Map<string, string>()
  if (!ids.length) return result
  try {
    reader.open('contact/contact.db', db => {
      if (!db.prepare<[], { name: string }>('PRAGMA table_info("contact")').all().some(c => c.name === 'description')) return
      for (let i = 0; i < ids.length; i += 200) {
        const values = ids.slice(i, i + 200)
        const query = `SELECT username, description FROM contact WHERE username IN (${values.map(() => '?').join(',')})`
        for (const row of db.prepare<string[], { username: string; description: unknown }>(query).all(...values)) {
          if (typeof row.description === 'string' && row.description.trim()) result.set(row.username, row.description.trim())
        }
      }
    })
  } catch { /* Optional profile data may be absent on this device. */ }
  return result
}

export class LetterMaterial {
  private readonly sessions: Map<string, Session>
  private readonly owner: string
  private readonly bounds: { startSeconds: number; endSeconds: number }
  // Eviction affects throughput only. The persisted cursor is sufficient to
  // resume the same account, session, time range and part after a restart.
  private readonly pages = new Map<string, BufferedPage>()
  private readonly pageLimits = new Map<string, number>()

  constructor(private readonly reader: SqlcipherReader, private readonly scope: Scope) {
    this.sessions = new Map(scope.sessions.map(row => [row.id, row]))
    this.owner = reader.ownerUsername()
    if (!this.owner) throw new ReaderError(409, '当前读取账号无法确认本人身份，请检查账号与读取')
    this.bounds = { startSeconds: Math.ceil(scope.start / 1000), endSeconds: Math.ceil(scope.end / 1000) }
  }

  static sessions(reader: SqlcipherReader): Session[] {
    const sessions = new Map<string, Session>()
    const owner = reader.ownerUsername()
    let offset = 0
    while (true) {
      // conversations() starts at the head and resolves contacts up to offset.
      // Request the whole local list once instead of repeatedly walking it.
      const page = reader.conversations('', 'all', offset, Number.MAX_SAFE_INTEGER)
      for (const { id, name, kind } of page.items) {
        if (!id || id === owner || SERVICES.has(id) || id.startsWith('gh_') || id.startsWith('fake_') || id.startsWith('@')) continue
        if (kind !== 'private' && kind !== 'group') continue
        if ((kind === 'group') !== id.endsWith('@chatroom')) continue
        sessions.set(id, { id, name, kind })
      }
      if (!page.has_more || !page.items.length) break
      offset += page.items.length
    }
    return [...sessions.values()]
  }

  private session(id: string) {
    const row = this.sessions.get(id)
    if (!row) throw new ReaderError(403, '该会话在本轮信件范围之外')
    return row
  }

  private allowed(row: Message) {
    return row.timestampMs >= this.scope.start && row.timestampMs < this.scope.end
  }

  private mine(row: Message) {
    return !row.is_system_notice && row.direction === 'out' && row.sender.username === this.owner
  }

  private id(prefix: string, ...fields: Array<string | number>) {
    return prefix + digest(this.reader.accountRef, this.scope.taskId, ...fields).slice(0, 14)
  }

  private person(id: string) {
    return id === this.owner ? 'P0' : this.id('P', id)
  }

  private parts(session: Session, row: Message) {
    const { text, source } = body(row)
    const pieces = splitText(text || '[正文缺失]')
    const sender = row.sender.username
    const mentions = mentioned(row)
    const base = {
      sessionId: session.id, messageId: row.messageId, mine: this.mine(row), time: row.timestampMs,
      localTime: localTime(row.timestampMs), kind: row.kind, source,
      author: row.is_system_notice ? '系统' : sender ? this.person(sender) : null,
      ...(mentions.length ? { mentions: mentions.slice(0, PROFILE_MENTIONS).map(id => this.person(id)) } : {}),
      ...(mentions.length > PROFILE_MENTIONS ? { mentionsOmitted: mentions.length - PROFILE_MENTIONS } : {}),
      ...(row.mentioned_user_ids.includes('notify@all') ? { mentionAll: true } : {}),
    }
    return pieces.map((part, index): LetterMessage => ({
      ...base, ref: this.id('M', session.id, row.messageId, index), text: part,
      ...(pieces.length > 1 ? { part: index + 1, parts: pieces.length } : {}),
    }))
  }

  private describe(session: Session, selected: Array<{ row: Message; item: LetterMessage }>) {
    if (!selected.length) return []
    const group = session.kind === 'group'
    const ids = new Set<string>([session.id])
    for (const { row } of selected) {
      if (row.sender.username && !row.is_system_notice) ids.add(row.sender.username)
      for (const id of mentioned(row).slice(0, PROFILE_MENTIONS)) ids.add(id)
    }
    let profiles: ReturnType<SqlcipherReader['contacts']> = new Map()
    try { profiles = this.reader.contacts([...ids], group ? session.id : undefined) }
    catch { /* Anonymous references are sufficient when a profile is unavailable. */ }
    const notes = descriptions(this.reader, [...ids].filter(id => id !== this.owner && !id.endsWith('@chatroom')))
    const contact = profiles.get(session.id)
    const conversation = {
      ref: roomRef(this.reader.accountRef, this.scope.taskId, session.id), kind: session.kind,
      ...(group ? { title: brief(contact?.original_name || (session.name === session.id ? undefined : session.name)),
        currentRemark: brief(contact?.remark) } : { peer: this.person(session.id) }),
    }
    return selected.map(({ row, item }) => {
      const related = new Set(mentioned(row).slice(0, PROFILE_MENTIONS))
      if (!group) related.add(session.id)
      if (row.sender.username && !row.is_system_notice) related.add(row.sender.username)
      const people: Record<string, Profile> = {}
      for (const id of related) {
        if (!id || id === 'notify@all') continue
        const p = profiles.get(id)
        people[this.person(id)] = {
          nickname: brief(p?.original_name),
          currentRemark: brief(p?.remark),
          currentDescription: brief(notes.get(id)),
          currentGroupNickname: group ? brief(p?.group_nickname) : undefined,
        }
      }
      return { ...item, conversation, people }
    })
  }

  async batch(sessionId: string, cursor?: string): Promise<{
    items: LetterMessage[]; next?: string; scanned: number; gaps?: string[]
  }> {
    const session = this.session(sessionId)
    const scope = digest(this.reader.accountRef, this.scope.taskId, sessionId, this.scope.start, this.scope.end)
    const [position, rawPart] = cursor?.split('.') ?? []
    let part = rawPart === undefined ? 0 : Number(rawPart)
    if (cursor !== undefined && (!/^([a-zA-Z0-9_-]+|0)\.\d+$/.test(cursor) || !Number.isSafeInteger(part))) {
      throw new ReaderError(422, '岁末来信阅读位置无效')
    }
    let after = !position || position === '0' ? undefined : decodeCursor(position, scope)
    const scan = { byteLimit: PAGE_BYTES, countUnknown: !cursor, unknown: 0 }
    const cached = this.pages.get(sessionId)
    this.pages.delete(sessionId)
    const buffered = cached?.cursor === cursor ? cached : undefined
    const page = buffered?.page ?? this.reader.history(sessionId, {
      ...this.bounds, memberId: this.owner, letterScan: scan, limit: this.pageLimits.get(sessionId) ?? ROWS,
      offset: 0, ascending: true, after,
    })
    let scanned = scan.unknown, chars = 0, unknown = scan.unknown, placeholders = 0
    const selected: Array<{ row: Message; item: LetterMessage }> = []
    const finish = (more: boolean) => {
      const next = more ? (after ? encodeCursor(after, scope) : '0') + '.' + part : undefined
      const gaps = [unknown ? `${unknown} 条消息缺少发送者` : '', placeholders ? `${placeholders} 条本人消息仅有类型占位` : ''].filter(Boolean)
      return { items: this.describe(session, selected), scanned, next, ...(gaps.length ? { gaps } : {}) }
    }
    for (let index = buffered?.index ?? 0; index < page.items.length; index++) {
      const row = page.items[index]!
      if (this.allowed(row)) {
        if (!row.sender.username && !row.is_system_notice) unknown++
        if (this.mine(row)) {
          const pieces = buffered?.index === index && buffered.pending ? buffered.pending : this.parts(session, row)
          if (part >= pieces.length) throw new ReaderError(409, '续读时原消息内容已变化')
          for (; part < pieces.length; part++) {
            const item = pieces[part]!
            if (chars + item.text.length > BATCH_CHARS) {
              const result = finish(true)
              if (this.pages.size >= MAX_PAGES) {
                const oldest = this.pages.keys().next().value!
                // The scheduler gives a busy chat two slices per turn. If there
                // are more active chats than cache slots, budget the next cold
                // read for about two slices instead of repeatedly reading the tail.
                const previous = this.pages.get(oldest)!
                const chars = previous.page.items.reduce((sum, message) => sum + message.text.length, 0)
                this.pageLimits.set(oldest, Math.min(ROWS, Math.max(1,
                  Math.ceil(2 * BATCH_CHARS * previous.page.items.length / Math.max(1, chars)))))
                this.pages.delete(oldest)
              }
              this.pages.set(sessionId, { page, index, pending: pieces, cursor: result.next! })
              return result
            }
            selected.push({ row, item })
            chars += item.text.length
            if (item.source === '占位') placeholders++
          }
        }
      }
      scanned++
      after = page.positions[index]
      part = 0
    }
    if (page.has_more && !page.last) throw new ReaderError(502, '消息读取缺少后续位置')
    return finish(page.has_more)
  }

  async context(sessionId: string, messageId: string, ref?: string): Promise<LetterMessage[]> {
    const session = this.session(sessionId)
    const locate = (id: string) => this.reader.history(sessionId, {
      ...this.bounds, limit: 1, offset: 0, message: originalPosition(id),
    })
    const { items: [target], last } = locate(messageId)
    if (!target || !last || target.messageId !== messageId || !this.allowed(target)) return []
    const parts = this.parts(session, target)
    const focus = ref ? parts.find(item => item.ref === ref) : parts[0]
    if (!focus) return []
    focus.contextRole = '本次回查的发言'
    const selected = [{ row: target, item: focus }]
    let remaining = 3000 - focus.text.length
    const serverId = target[quotedMessageServerId]
    const quoteId = (row: Message) => {
      const id = row[quotedMessageServerId]
      if (!id) return
      return this.reader.localMessageId(sessionId, id)
    }
    const quotedId = serverId && quoteId(target)
    if (quotedId && quotedId !== messageId) {
      const quoted = locate(quotedId).items[0]
      if (quoted && quoted.messageId === quotedId && this.allowed(quoted)) {
        const item = this.parts(session, quoted)[0]!
        item.contextRole = '被引用的原消息'
        focus.quotedRef = item.ref
        remaining -= item.text.length
        selected.unshift({ row: quoted, item })
      } else {
        focus.quoteUnavailable = '引用原文超出本次范围或当前无法读取'
      }
    }
    if (!quotedId && target.quotes.length) {
      // The stored preview has a display label but no verified member identity.
      focus.quotePreview = target.quotes.slice(0, 3).map(q => ({ senderLabel: q.sender, text: q.text.slice(0, 200) }))
    }
    const nearby = (cursor: CursorPosition, side: 'before' | 'after') => this.reader.history(sessionId, {
      ...this.bounds, [side]: cursor, limit: 6, offset: 0,
    }).items
    const prior = nearby(last, 'before')
    const later = nearby(last, 'after')
    // Give a verified reply priority over unrelated chatter. Preserve original
    // sequence when two rows have the same wall-clock timestamp.
    const ordered = [...prior.reverse(), target, ...later]
    const candidates = ordered.flatMap((row, index) => {
      if (!this.allowed(row) || selected.some(pair => pair.row.messageId === row.messageId)) return []
      const direct = quoteId(row) === messageId
      const rank = direct ? 0 : Math.abs(index - prior.length)
      return [{ row, direct, rank }]
    })
    for (const { row, direct } of candidates.sort((a, b) => a.rank - b.rank)) {
      if (remaining <= 0) break
      const item = this.parts(session, row)[0]!
      if (item.text.length > remaining) {
        if (remaining < 100) continue
        item.text = item.text.slice(0, Math.min(remaining, 500))
        item.truncated = true
      }
      remaining -= item.text.length
      if (direct) {
        item.quotedRef = focus.ref
        item.contextRole = '直接引用本次发言'
      } else item.contextRole = '相邻消息，回应对象待核实'
      selected.push({ row, item })
    }
    const order = (row: Message) => ordered.findIndex(other => other.messageId === row.messageId)
    return this.describe(session, selected.sort((a, b) => order(a.row) - order(b.row)))
  }
}
