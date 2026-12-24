import type { Simulation } from './contracts.js'

interface Quoted { sender: string; text: string }
interface Forwarded {
  url?: string
  sender: string
  time: string
  text: string
  kind?: string
  quotes?: Quoted[]
  forwarded?: Forwarded[]
  article?: { title: string; description: string; source: string }
}

export interface Message {
  type_code?: number
  articles?: Array<{ title: string; url: string }>
  messageId: string
  text: string
  text_truncated: boolean
  timestampMs: number
  sender: {
    username: string | null
    display_name: string | null
    group_nickname?: string | null
    original_name?: string | null
  }
  kind: string
  message_label?: string | null
  is_system_notice?: boolean
  missing_body?: boolean
  mentioned_user_ids?: string[]
  quotes?: Quoted[]
  forwarded?: Forwarded[]
  file_name?: string | null
  link?: { title: string; url: string; description: string } | null
}

function displayName(sender?: Message['sender']) {
  return sender?.group_nickname || sender?.original_name || sender?.display_name
}

function quoteLines(quotes?: Quoted[]) {
  return quotes?.length ? quotes.map(({ sender, text }) => ({ sender: sender || '未知', text })) : undefined
}

// Forwarded records have their own authors, separate from the member posting the bundle.
function forwarded(rows?: Forwarded[]): unknown[] | undefined {
  if (!rows?.length) return
  return rows.map(row => ({
    sender: row.sender || undefined, time: row.time || undefined,
    url: row.url || undefined, description: row.article?.description || undefined,
    text: row.text || row.article?.title || (row.kind === 'image' ? '[图片]' : '[转发]'),
    quotes: quoteLines(row.quotes), forwarded: forwarded(row.forwarded),
  }))
}

function localTime(at: number, year: number) {
  const date = new Date(at)
  const local = new Date(at - date.getTimezoneOffset() * 60_000).toISOString()
  return local.slice(date.getFullYear() === year ? 5 : 0, date.getMilliseconds() ? 23 : 19).replace('T', ' ')
}

// Keep identifiers local to one simulation, including across overlapping tools and pages.
export class ModelMessages {
  private readonly ids = new Map<string, string>()
  private readonly byRef = new Map<string, string>()
  private readonly members = new Map<string, string>()
  private readonly memberIds: string[] = []
  private readonly year: number

  constructor(private readonly input: Simulation, now: number) {
    this.year = new Date(now).getFullYear()
  }

  messageId(value: unknown) {
    if (typeof value !== 'string') throw new Error('请给出 message_id')
    const id = this.byRef.get(value) ?? value
    if (!this.ids.has(id)) throw new Error('请使用本轮查询或近期聊天中的消息序号')
    return id
  }

  private memberRef(id: string) {
    let ref = this.members.get(id)
    if (!ref) {
      ref = '@' + this.memberIds.push(id)
      this.members.set(id, ref)
    }
    return ref
  }

  memberId(value: string) {
    if (!/^@\d+$/.test(value)) return value
    const id = this.memberIds[Number(value.slice(1)) - 1]
    if (!id || this.members.get(id) !== value) throw new Error('请使用本轮出现过的成员编号')
    return id
  }

  private label(id: string | null, name?: string | null) {
    if (id === this.input.memberId) return this.input.memberName + '（提问者）'
    if (id === 'notify@all') return '所有人'
    if (!id) return name || '未知成员'
    const ref = this.memberRef(id)
    return name && name !== id ? name + '（' + ref + '）' : ref
  }

  member(id: string, sample?: Message) {
    const name = sample?.sender.username === id ? displayName(sample.sender) : undefined
    return { member_id: id === this.input.memberId ? id : this.memberRef(id), name: this.label(id, name) }
  }

  memberCandidate(id: string, name: string) {
    return { member_id: id === this.input.memberId ? id : this.memberRef(id), name: this.label(id, name) }
  }

  format(row: Message, memberId?: string) {
    let ref = this.ids.get(row.messageId)
    if (!ref) {
      ref = '#' + (this.ids.size + 1)
      this.ids.set(row.messageId, ref)
      this.byRef.set(ref, row.messageId)
    }
    const { sender, text, message_label, mentioned_user_ids } = row
    const kind = row.type_code === 3 ? 'image' : row.kind
    const name = displayName(sender)
    const media = kind !== 'text' && kind !== 'quote' && !row.forwarded?.length
    return {
      ref, time: localTime(row.timestampMs, this.year),
      url: row.link?.url || undefined,
      articles: row.articles?.map(({ title, url }) => ({ title, url })),
      sender: row.is_system_notice ? '系统' : memberId && sender.username === memberId
        ? undefined : this.label(sender.username, name),
      text: text || row.file_name || row.link?.title || undefined,
      kind: media ? message_label || (kind === 'image' ? '图片' : kind === 'emoji' ? '表情' : kind) : undefined,
      text_truncated: row.text_truncated || undefined,
      missing_body: row.missing_body || undefined,
      quotes: quoteLines(row.quotes),
      mentions: mentioned_user_ids?.length ? mentioned_user_ids.map(id => this.label(id)) : undefined,
      forwarded: forwarded(row.forwarded),
    }
  }
}
