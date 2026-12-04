import { setImmediate as yieldTurn } from 'node:timers/promises'
import type { UserPluginEvent } from '@wechat-bot/builtin-plugins'
import type { SqlcipherReader } from '../reader/sqlcipher-reader.js'

const DAY_MS = 86_400_000
const BEIJING_OFFSET_MS = 8 * 3_600_000
export const activityCommands = new Set(['活跃日榜', '活跃总榜', '潜水总榜'])

export interface SentText {
  text: string
  earliest: number
  latest: number
}

export function activityStart(event: UserPluginEvent) {
  if (event.text !== '活跃日榜') return 0
  return Math.floor((event.timestamp_ms + BEIJING_OFFSET_MS) / DAY_MS) * DAY_MS - BEIJING_OFFSET_MS
}

export async function groupActivity(
  reader: SqlcipherReader, event: UserPluginEvent, sentTexts: SentText[], active: () => boolean,
) {
  const group = event.group_id
  const daily = event.text === '活跃日榜'
  const lurkers = event.text === '潜水总榜'
  const start = activityStart(event)
  const counts = new Map<string, number>(lurkers ? reader.groupMembers(group).map(member => [member.id, 0]) : [])
  const nicknames = reader.open('contact/contact.db', db => reader.groupNames(db, group))
  const sent = new Map<string, SentText[]>()
  for (const item of sentTexts) {
    const matches = sent.get(item.text) ?? []
    matches.push(item)
    sent.set(item.text, matches)
  }
  let before: Parameters<SqlcipherReader['history']>[1]['before']
  while (active()) {
    const page = reader.history(group, {
      offset: 0, limit: 1_000, before, startSeconds: Math.ceil(start / 1_000),
      endSeconds: Math.floor(event.timestamp_ms / 1_000) + 1,
    })
    for (const row of page.items) {
      const user = row.sender?.username
      const primaryType = Number(row.type_code) >>> 0
      if (!user || row.timestampMs < start || row.timestampMs > event.timestamp_ms
          || primaryType === 10000 || primaryType === 10002 || (lurkers && !counts.has(user))) continue
      if (row.direction === 'out' && row.kind === 'text') {
        const matches = sent.get(row.text)
        const matched = matches?.findIndex(item => item.earliest <= row.timestampMs && row.timestampMs <= item.latest) ?? -1
        if (matches && matched >= 0) {
          matches.splice(matched, 1)
          continue
        }
      }
      counts.set(user, (counts.get(user) ?? 0) + 1)
      if (!nicknames.has(user) && row.sender.group_nickname) nicknames.set(user, row.sender.group_nickname)
    }
    if (!page.has_more || !page.last) break
    before = page.last
    await yieldTurn()
  }
  if (!active()) return null
  const ranking = [...counts].sort(([one, a], [two, b]) => (lurkers ? a - b : b - a) || (one < two ? -1 : one > two ? 1 : 0))
    .slice(0, daily ? 10 : 20)
  if (!ranking.length) return daily ? '今天还没有可统计的发言。' : '本群没有可统计的发言。'
  const details = reader.contacts(ranking.map(([id]) => id))
  return ranking.map(([id, count], index) => {
    const name = details.get(id)?.original_name || id
    const nickname = nicknames.get(id) || name
    return `${index + 1}. ${nickname === name ? name : nickname + '-' + name}-${count}条`
  }).join('\n')
}
