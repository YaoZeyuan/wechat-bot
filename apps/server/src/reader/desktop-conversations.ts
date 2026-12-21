import type { SqlcipherReader } from './sqlcipher-reader.js'

export type DesktopView = 'desktop' | 'folded'
const PINNED = 0x800
const FOLDED = 0x10000000
const FOLDED_ID = '@placeholder_foldgroup'
const WECHAT_PAY = 'gh_3dfda90e39d6'

type Session = {
  username: string; last_timestamp: number; summary?: string; last_sender_display_name?: string
  last_msg_type?: number; unread_count?: number
}
type Row = { id: string; timestamp_ms: number; summary: string; pinned: boolean; folder?: 'folded' }

function conversationMetadata(reader: SqlcipherReader, includeFlags: boolean) {
  return reader.open('contact/contact.db', db => {
    // Some service accounts have named IDs. Only WeChat Pay has a separate chat.
    const accounts = new Set(['brandsessionholder', 'brandservicesessionholder'])
    const fields = new Set(db.prepare<[], { name: string }>('PRAGMA table_info("biz_info")').all().map(c => c.name))
    if (fields.has('username') && fields.has('type')) {
      for (const { username } of db.prepare<[], { username: string }>(
        'SELECT username FROM biz_info WHERE type IN (0, 1)').iterate()) accounts.add(username)
    }
    const hidden = (id: string) => id !== WECHAT_PAY && !id.endsWith('@chatroom') && (accounts.has(id) || id.startsWith('gh_'))
    // Only the desktop and folded lists need a scan for pinned and folded contacts.
    const flags = new Map<string, number>()
    if (includeFlags && db.prepare<[], { name: string }>('PRAGMA table_info("contact")').all().some(c => c.name === 'flag')) {
      for (const { username, flag } of db.prepare<[number], { username: string; flag: number }>(
        'SELECT username, flag FROM contact WHERE (flag & ?) <> 0').iterate(PINNED | FOLDED)) flags.set(username, flag)
    }
    return { flags, hidden }
  })
}

export function hiddenAccountFilter(reader: SqlcipherReader) {
  return conversationMetadata(reader, false).hidden
}

function preview(row: Session) {
  const raw = typeof row.summary === 'string' ? row.summary.trim().replace(/\s+/g, ' ') : ''
  const content = raw && !raw.startsWith('<') ? raw :
    ({ 3: '[图片]', 34: '[语音]', 43: '[视频]', 47: '[表情]', 49: '[链接]' } as Record<number, string>)[row.last_msg_type ?? 0] ?? ''
  if (!content) return ''
  const name = row.username.endsWith('@chatroom') ? row.last_sender_display_name?.trim() : ''
  const prefix = name && !content.startsWith(name + ':') && !content.startsWith(name + '：') ? name + '：' : ''
  const unread = (row.unread_count ?? 0) > 1 ? `[${row.unread_count}条] ` : ''
  return (unread + prefix + content).slice(0, 200)
}

export function desktopConversations(reader: SqlcipherReader, view: DesktopView, offset: number, limit: number) {
  const sessions = reader.open('session/session.db', db => {
    const fields = new Set(db.prepare<[], { name: string }>('PRAGMA table_info("SessionTable")').all().map(c => c.name))
    const select = ['username', 'last_timestamp', 'summary', 'last_sender_display_name', 'last_msg_type', 'unread_count']
      .filter(field => fields.has(field)).join(', ')
    const visible = fields.has('is_hidden') ? ' AND COALESCE(is_hidden, 0) = 0' : ''
    return db.prepare<[], Session>(`SELECT ${select} FROM SessionTable WHERE username <> '' AND last_timestamp > 0${visible}`).all()
  })
  const { flags, hidden } = conversationMetadata(reader, true)
  const rows: Row[] = []
  let entry: Row | undefined
  let latest: Row | undefined
  for (const session of sessions) {
    const id = session.username
    if (hidden(id)) continue
    const flag = flags.get(id) ?? 0
    const item = { id, timestamp_ms: session.last_timestamp * 1000, summary: preview(session), pinned: !!(flag & PINNED) }
    if (id === FOLDED_ID) {
      entry = { ...item, folder: 'folded' }
    } else if (id.endsWith('@chatroom') && (flag & FOLDED)) {
      if (view === 'folded') rows.push(item)
      else if (!latest || item.timestamp_ms > latest.timestamp_ms) latest = item
    } else if (view === 'desktop') rows.push(item)
  }
  if (view === 'desktop') {
    if (entry) rows.push(entry)
    else if (latest) rows.push({ ...latest, id: FOLDED_ID, folder: 'folded', pinned: false })
  }
  rows.sort((a, b) => (view === 'desktop' ? Number(b.pinned) - Number(a.pinned) : 0)
    || b.timestamp_ms - a.timestamp_ms || a.id.localeCompare(b.id))
  const page = rows.slice(offset, offset + limit)
  const profiles = reader.contacts(page.filter(row => !row.folder).map(row => row.id))
  const items = page.map(row => {
    const profile = profiles.get(row.id)
    return { ...row, name: row.folder ? '折叠的聊天' : profile?.name || row.id,
      avatar_url: profile?.avatar_url || '', kind: row.id.endsWith('@chatroom') ? 'group' : 'private' }
  })
  return { items, has_more: offset + limit < rows.length }
}
