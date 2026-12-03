import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { GroupEvent, GroupNamesSource } from './group-events.mts'

export const groupOrderMetadata = {
  name: '秩序管理', description: '管理群警告并查询警告列表和信用分',
  default_enabled: false, version: '1.0.0', capability: '手机发送', group: '群聊工具',
} as const

const LIST_QUERIES = ['警告列表', '党人碑', '元佑党人碑']
const QUERIES = [...LIST_QUERIES, '信用分', '信用分列表']
const COMMAND = /^(警告|全部撤销|撤销|以无暗者之名净化)\s*@(.+)$/s
const GROUP_ID = /^[0-9]+@chatroom$/
const INVALID = '警告指令格式不正确，请按警告@xxx Y天格式进行，Y 为 1 至 99 的整数'
const EMPTY = '本群目前没有生效中的违规记录'
const DAY = 86_400

interface Person {
  id: string
  username: string
  group_nickname: string
}

export interface WarningRecord {
  id: string
  target: Person
  issuer: Person
  issued_at: number
  expires_at: number
  active: boolean
  ended_at: number | null
  ended_by: Person | string | null
  reason: string
  note: string
  ended_by_message_id?: string
}

interface WarningHistory {
  last30day: WarningRecord[]
  other: WarningRecord[]
}

interface OrderSource extends GroupNamesSource {
  groupMembers(groupId: string): Set<string> | Promise<Set<string>>
}

export function matchesGroupOrder(text: string): boolean {
  return QUERIES.includes(text.trim()) || COMMAND.test(text.trim())
}

function timestamp(seconds: number, length = 19, start = 0): string {
  return new Date((seconds + 8 * 3600) * 1_000).toISOString().replace('T', ' ').slice(start, length)
}

function read<T>(filename: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(filename, 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fallback
    throw error
  }
}

function write(filename: string, data: unknown): void {
  mkdirSync(dirname(filename), { recursive: true })
  const pending = filename.replace(/\.json$/, '.tmp')
  writeFileSync(pending, JSON.stringify(data, null, 2) + '\n', 'utf8')
  renameSync(pending, filename)
}

function deactivate(record: WarningRecord, when: number, actor: Person | string, reason: string): void {
  Object.assign(record, { active: false, ended_at: when, ended_by: actor, reason })
}

function display(person: Person): string {
  return person.group_nickname || person.username || person.id
}

function groupRecords(records: WarningRecord[]): WarningRecord[][] {
  const grouped = new Map<string, WarningRecord[]>()
  for (const record of records) {
    const existing = grouped.get(record.target.id) ?? []
    existing.push(record)
    grouped.set(record.target.id, existing)
  }
  return [...grouped.values()]
}

function warningList(active: WarningRecord[]): string {
  if (!active.length) return EMPTY
  const groups = groupRecords(active.toSorted((a, b) => a.expires_at - b.expires_at))
    .sort((a, b) => a[a.length - 1].expires_at - b[b.length - 1].expires_at)
  const lines = ['⚠️ 累计警告列表']
  for (const [index, rows] of groups.entries()) {
    const i = index + 1
    const latest = rows[rows.length - 1]
    const end = timestamp(latest.expires_at)
    lines.push(`${i}. ${display(latest.target)} > ${rows.length}次 (${end} 结束)`)
    if (rows.length > 1) {
      rows.slice(0, 3).forEach((row, j) => lines.push(
        `${i}.${j + 1}  ${timestamp(row.issued_at, 16, 5)}-警告${j + 1} (${timestamp(row.expires_at)} 结束)`,
      ))
    }
    if (rows.length > 3) lines.push(`${i}.4  ...(省略剩余${rows.length - 3}条, 最晚警告至${end} )`)
  }
  return lines.join('\n')
}

function remainingWarnings(records: WarningRecord[]): string {
  const deadlines = records.filter(row => row.active).map(row => row.expires_at).sort((a, b) => a - b)
  if (!deadlines.length) return '当前生效警告 0 次'
  const last = deadlines[deadlines.length - 1]
  const lines = [`当前生效警告${deadlines.length}次，最远${timestamp(last)} 结束`, '']
  deadlines.slice(0, 3).forEach((deadline, j) => lines.push(
    `- 警告${j + 1} ${timestamp(deadline, 19, 5)} 结束`,
  ))
  if (deadlines.length > 3) {
    lines.push(`- ……以及剩余${deadlines.length - 3}条警告, 最晚${timestamp(last, 19, 5)} 结束`)
  }
  return lines.join('\n')
}

function ranking(records: WarningRecord[], cutoff: number): string {
  const top = groupRecords(records.filter(row => row.issued_at >= cutoff
      && row.reason !== '撤销' && row.reason !== '被无暗者净化').sort((a, b) => a.issued_at - b.issued_at))
    .sort((a, b) => b.length - a.length || b[b.length - 1].issued_at - a[a.length - 1].issued_at)
    .slice(0, 10)
  if (!top.length) return EMPTY
  return ['信用分列表', ...top.map((rows, index) => `${index + 1}. ${display(rows[rows.length - 1].target)} > ${rows.length}次`)].join('\n')
}

export class GroupOrderStore {
  readonly root: string

  constructor(root: string) {
    this.root = root
  }

  activeWarningCount(groupId: string, userId: string, now: number): number {
    const [path] = this.paths(groupId)
    return read<WarningRecord[]>(path, []).filter(row =>
      row.target.id === userId && row.active && row.expires_at > now).length
  }

  recordTrialWarning(groupId: string, record: WarningRecord): void {
    const [path, historyPath] = this.paths(groupId)
    const active = read<WarningRecord[]>(path, [])
    const history = read<WarningHistory>(historyPath, { last30day: [], other: [] })
    if ([...active, ...history.last30day, ...history.other].some(item => item.id === record.id)) return
    active.push(record)
    write(path, active)
  }

  async handle(source: OrderSource, event: GroupEvent, admins: readonly string[], now: number): Promise<string | null> {
    const text = event.text.trim()
    const match = COMMAND.exec(text)
    if (!GROUP_ID.test(event.group_id)) return null
    if (!QUERIES.includes(text) && (!match || event.mentioned_user_ids.length !== 1 || !admins.includes(event.sender_id))) {
      return null
    }
    const members = await source.groupMembers(event.group_id)
    if (!members.has(event.sender_id)) return null

    if (!match) return this.update(event, text, now)
    const [, action, tail] = match
    const [targetId] = event.mentioned_user_ids
    if (!members.has(targetId)) return null
    const contacts = await source.conversationDetails([...new Set([targetId, event.sender_id])])
    const nicknames = await source.groupNicknames(event.group_id)
    const person = (id: string): Person => ({
      id, username: contacts[id]?.original_name || '', group_nickname: nicknames[id] || '',
    })
    const target = person(targetId)
    const labels = [...new Set([display(target), target.username, contacts[targetId]?.remark || ''])]
      .filter(Boolean).sort((a, b) => b.length - a.length)
    const label = labels.find(name => tail === name || (tail.startsWith(name) && /^[\s\p{Nd}]/u.test(tail.slice(name.length))))
    if (label === undefined) return action === '警告' ? INVALID : null
    const suffix = tail.slice(label.length).trim()
    let days = 1
    if (suffix) {
      if (action !== '警告') return null
      const duration = /^([0-9]+)\s*天$/.exec(suffix)
      const digits = duration?.[1].replace(/^0+/, '') ?? ''
      if (!digits || digits.length > 2) return INVALID
      days = Number(digits)
    }
    return this.update(event, action, now, { target, actor: person(event.sender_id), days })
  }

  private paths(groupId: string): [string, string] {
    if (!GROUP_ID.test(groupId)) throw new Error('无效的群聊 ID')
    const directory = join(this.root, groupId)
    return [join(directory, '秩序管理.json'), join(directory, '秩序管理-history.json')]
  }

  private update(
    event: GroupEvent, action: string, now: number,
    context?: { target: Person; actor: Person; days: number },
  ): string {
    const [activePath, historyPath] = this.paths(event.group_id)
    let active = read<WarningRecord[]>(activePath, [])
    const history = read<WarningHistory>(historyPath, { last30day: [], other: [] })
    const original = JSON.stringify([active, history])
    const archived = new Map([...history.other, ...history.last30day].map(row => [row.id, row]))
    const cutoff = now - 30 * DAY
    active = active.filter(row => !archived.has(row.id))
    for (const row of active) {
      if (row.expires_at <= now) deactivate(row, row.expires_at, '系统', '超时过期')
    }

    let response: string
    if (action === '警告' && context) {
      const { target, actor, days } = context
      let record = active.find(row => row.id === event.message_id) ?? archived.get(event.message_id)
      if (!record) {
        const issued = event.timestamp_ms / 1_000
        record = {
          id: event.message_id, target, issuer: actor, issued_at: issued, expires_at: issued + days * DAY,
          active: true, ended_at: null, ended_by: null, reason: '未失效', note: '',
        }
        if (record.expires_at <= now) deactivate(record, record.expires_at, '系统', '超时过期')
        active.push(record)
      }
      const count = active.filter(row => row.active && row.target.id === target.id).length
      response = `[${display(target)}] 累计警告${count}次，本次警告${timestamp(record.expires_at)} 结束。`
    } else if (context) {
      response = this.applyRemoval(event, action, active, archived, context.target, context.actor, now, cutoff)
    } else if (LIST_QUERIES.includes(action)) {
      response = warningList(active.filter(row => row.active))
    } else {
      response = ranking([...active, ...archived.values()], cutoff)
    }

    for (const row of active) {
      if (!row.active) archived.set(row.id, row)
    }
    active = active.filter(row => row.active)
    const rows = [...archived.values()].sort((a, b) => a.issued_at - b.issued_at || (a.id < b.id ? -1 : 1))
    const next = {
      last30day: rows.filter(row => row.issued_at >= cutoff),
      other: rows.filter(row => row.issued_at < cutoff).slice(-1_000),
    }
    if (JSON.stringify([active, next]) !== original) {
      write(historyPath, next)
      write(activePath, active)
    }
    return response
  }

  private applyRemoval(
    event: GroupEvent, action: string, active: WarningRecord[], archived: Map<string, WarningRecord>,
    target: Person, actor: Person, now: number, cutoff: number,
  ): string {
    if (action === '以无暗者之名净化') {
      const candidates = [...active, ...archived.values()].filter(row => row.target.id === target.id
        && row.issued_at >= cutoff && (row.active || row.reason === '超时过期'))
      for (const row of candidates) deactivate(row, now, actor, '被无暗者净化')
      return `[${display(target)}] 已净化${candidates.length}条警告。`
    }
    const candidates = active.filter(row => row.target.id === target.id && row.active)
    let removed = [...archived.values()].filter(row => row.ended_by_message_id === event.message_id).length
    if (!removed) {
      const selected = action === '全部撤销' ? candidates
        : candidates.toReversed().sort((a, b) => b.issued_at - a.issued_at).slice(0, 1)
      for (const row of selected) {
        deactivate(row, now, actor, '撤销')
        row.ended_by_message_id = event.message_id
      }
      removed = selected.length
    }
    if (!removed) return '该成员没有可撤销的警告'
    const notice = action === '撤销' ? '已撤销最近一条生效警告。' : `已撤销全部 ${removed} 条生效警告。`
    return `[${display(target)}] ${notice}\n\n${remainingWarnings(candidates)}`
  }
}
