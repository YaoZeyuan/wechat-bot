import type { SqlcipherReader } from './sqlcipher-reader.js'

const folders = {
  folded: { id: '@placeholder_foldgroup', name: '折叠的聊天' },
  official: { id: 'brandsessionholder', name: '公众号' },
  service: { id: 'brandservicesessionholder', name: '服务号' },
} as const
type Folder = keyof typeof folders
export type DesktopView = 'desktop' | Folder
const folderKeys = Object.keys(folders) as Folder[]
const PINNED = 0x800
const FOLDED = 0x10000000
const WECHAT_PAY = 'gh_3dfda90e39d6'

type Session = {
  username: string; last_timestamp: number; summary?: string; last_sender_display_name?: string
  last_msg_type?: number; unread_count?: number
}
type Category = { flag: number; bizType?: number }
type Row = { id: string; timestamp_ms: number; summary: string; pinned: boolean; folder?: Folder }

// Some PC versions have no index on username. Scan once for the two flags
// instead of rescanning the entire address book for every batch of sessions.
function categories(reader: SqlcipherReader) {
  return reader.open('contact/contact.db', db => {
    const columns = (table: string) => new Set(db.prepare<[], { name: string }>(`PRAGMA table_info("${table}")`).all().map(c => c.name))
    const types = new Map<string, Category>()
    if (columns('contact').has('flag')) {
      for (const { username, flag } of db.prepare<[number], { username: string; flag: number }>(
        'SELECT username, flag FROM contact WHERE (flag & ?) <> 0').iterate(PINNED | FOLDED)) types.set(username, { flag })
    }
    const biz = columns('biz_info')
    if (biz.has('username') && biz.has('type')) {
      for (const { username, type } of db.prepare<[], { username: string; type: number }>(
        'SELECT username, type FROM biz_info').iterate()) {
        types.set(username, { flag: types.get(username)?.flag ?? 0, bizType: type })
      }
    }
    return types
  })
}

function membership(id: string, { flag, bizType }: Category): Folder | undefined {
  if (id.endsWith('@chatroom')) return flag & FOLDED ? 'folded' : undefined
  // WeChat Pay has the same type as a service account, but has its own chat.
  if (id === WECHAT_PAY) return
  if (bizType === 1) return 'service'
  if (bizType === 0 || id.startsWith('gh_')) return 'official'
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
  const types = categories(reader)
  const entries = new Map<Folder, Row>()
  const latest = new Map<Folder, Row>()
  const rows: Row[] = []
  for (const session of sessions) {
    const id = session.username
    const category = types.get(id) ?? { flag: 0 }
    const item = { id, timestamp_ms: session.last_timestamp * 1000, summary: preview(session), pinned: !!(category.flag & PINNED) }
    const holder = folderKeys.find(key => folders[key].id === id)
    if (holder) {
      entries.set(holder, { ...item, folder: holder })
      continue
    }
    const folder = membership(id, category)
    if (folder && item.timestamp_ms > (latest.get(folder)?.timestamp_ms ?? 0)) latest.set(folder, item)
    if (folder ? view === folder : view === 'desktop') rows.push(item)
  }
  if (view === 'desktop') {
    for (const folder of folderKeys) {
      // The native entry can have a newer headline than the locally stored account messages.
      const entry = entries.get(folder)
      const child = latest.get(folder)
      if (entry) rows.push(entry)
      else if (child) rows.push({ ...child, id: folders[folder].id, folder, pinned: false })
    }
  }
  rows.sort((a, b) => (view === 'desktop' ? Number(b.pinned) - Number(a.pinned) : 0)
    || b.timestamp_ms - a.timestamp_ms || a.id.localeCompare(b.id))
  const page = rows.slice(offset, offset + limit)
  const profiles = reader.contacts(page.filter(row => !row.folder).map(row => row.id))
  const items = page.map(row => {
    const profile = profiles.get(row.id)
    return { ...row, name: row.folder ? folders[row.folder].name : profile?.name || row.id,
      avatar_url: profile?.avatar_url || '', kind: row.id.endsWith('@chatroom') ? 'group' : 'private' }
  })
  return { items, has_more: offset + limit < rows.length }
}
