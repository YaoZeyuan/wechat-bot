import { setImmediate as yieldToServer } from 'node:timers/promises'
import type { LetterMessage } from './material.js'
import { LetterStore, type Job } from './store.js'

type Candidate = { ref: string; session: string; time: number; score: number; key: string }
const milestone = /第一次|最后一次|终于|决定|打算|没想到|后来|原来|改变|放弃|重来|试试|居然|开始|突然|好在|没关系|帮我|谢谢你|对不起|抱歉|希望|开心|紧张|想念|害怕|担心|辛苦|生日|出院|搬家|入职|离职|毕业|结婚|领证|分手|见面|回家|再见|还记得|想你|我在|累了|愿意|为你|一起|我想/
const routine = /^(?:嗯+|好[哒的啊哦滴]*|哈+|呵+|收到|行|知道了|可以|ok|谢谢|早安?|晚安|[1+]+|是的|对的|打卡|签到|[\s。！!.,，？?]+)$/i
const richer = (a: Candidate, b: Candidate) => b.score - a.score || a.time - b.time || a.ref.localeCompare(b.ref)
const fingerprint = (text: string) => text.trim().toLowerCase().replace(/\s+/gu, ' ').slice(0, 300)

// Rank on the local workbench. Even a very quiet group can contribute a key
// exchange. Reusing one sentence in several busy rooms does not buy more slots.
function weight(text: string, source: string, group: boolean, frequency: number) {
  if (source === '占位' || !text) return -100
  if (routine.test(text) || /^https?:\/\/\S+$/.test(text)) return -50
  const words = new Set(text.slice(0, 160)).size
  const event = milestone.test(text) ? 20 : 0
  const role = source === '原话' || source.includes('回复') || source.includes('转写') ? 6 : -8
  const room = group ? (frequency < 8 ? -5 : 0) : 5
  return Math.min(20, words / 2) + role + room + event + (/[？?]/.test(text) ? 3 : 0)
}

// Read at most one month of snippets at a time. Keep a few distinct scenes
// per day and chat, then take turns by room, with every month represented first.
async function candidates(store: LetterStore, job: Job, month: string, check: () => void) {
  const db = store.db
  const args = [job.summary.id, month, job.nextBatch] as const
  const freq = new Map(db.prepare(`SELECT session,count(*) AS n FROM material
    WHERE job=? AND month=? AND batch>=? GROUP BY session`).all(...args)
    .map(r => [String(r.session), Number(r.n)] as const))
  const query = db.prepare(`SELECT rowid AS ordinal,ref,session,stamp,substr(body,1,310) AS preview,
    json_extract(data,'$.source') AS source FROM material WHERE job=? AND month=? AND batch>=?
    AND rowid>? ORDER BY rowid LIMIT 3000`)
  const days = new Map<string, Candidate[]>()
  let cursor = 0
  while (true) {
    check()
    const rows = query.all(...args, cursor)
    for (const row of rows) {
      cursor = Number(row.ordinal)
      const session = String(row.session)
      const time = Number(row.stamp)
      const day = new Date(time).getDate()
      const slot = session + '/' + day
      const text = String(row.preview)
      const key = fingerprint(text)
      const score = weight(key, String(row.source), session.endsWith('@chatroom'), freq.get(session)!)
      const entries = days.get(slot) ?? []
      if (entries.some(entry => entry.key === key)) continue
      entries.push({ ref: String(row.ref), session, time, score, key })
      entries.sort(richer)
      if (entries.length > 6) entries.pop()
      days.set(slot, entries)
    }
    if (rows.length < 3000) break
    await yieldToServer()
  }
  const rooms = new Map<string, Candidate[]>()
  for (const entries of days.values()) {
    for (const [index, option] of entries.entries()) {
      const room = rooms.get(option.session) ?? []
      option.score -= 3 * index
      room.push(option)
      rooms.set(option.session, room)
    }
  }
  const ranked = []
  for (const room of rooms.values()) {
    // Damp a single busy room, while letting an exceptional quote beat a routine one.
    for (const [position, option] of room.sort(richer).entries()) {
      option.score -= Math.min(25, position * 2)
      ranked.push(option)
    }
  }
  return ranked.sort(richer).slice(0, 1500)
}

export async function selectReading(store: LetterStore, job: Job, max: number,
    chars: (row: LetterMessage) => number, limit: number, check: () => void) {
  const { summary } = job
  const remaining = summary.totalBatches - job.nextBatch + 1
  const first = job.nextBatch
  const budget = Math.max(1, max)
  if (remaining <= budget && (summary.indexed < 250 || job.nextBatch > 1)) {
    summary.selectedCount ??= summary.indexed
    return
  }
  const byMonth = []
  for (const month of Object.keys(summary.coverage).sort()) {
    check()
    byMonth.push(await candidates(store, job, month, check))
    await yieldToServer()
  }
  const chosen = new Map<string, number>()
  const seen = new Map<string, number>()
  const used = new Array<number>(budget).fill(0)
  let start = 0
  let count = 0
  const cap = Math.max(1, Math.min(1500, Math.ceil(budget * 100 / byMonth.length)))
  for (let i = 0; i < cap; i++) {
    for (const pool of byMonth) {
      const row = pool[i]
      if (!row || row.score < 0) continue
      if ((seen.get(row.key) ?? 0) >= (row.key.length < 14 ? 1 : 3)) continue
      const source = store.source(job, row.ref)!
      const cost = chars(source)
      if (cost > limit) continue
      // Put a representative from all months in the first few batches. If the
      // model slows down late in the run, the early batches still cover the year.
      let slot = start
      while (slot < budget && used[slot] + cost > limit) slot++
      if (slot === budget) continue
      used[slot] += cost
      chosen.set(row.ref, slot + first)
      if (!(Number(source.part) > 1)) count++
      seen.set(row.key, (seen.get(row.key) ?? 0) + 1)
      while (start < budget && used[start] > limit - 280) start++
      if (start >= budget) break
    }
    if (start >= budget) break
    if (i % 20 === 0) { check(); await yieldToServer() }
  }
  check()
  if (!chosen.size) {
    const row = store.firstOriginal(job, first) ?? store.batch(job, first)[0]
    if (!row) throw new Error('找不到可供阅读的原消息')
    chosen.set(row.ref, first)
    count = 1
  }
  store.commit(job, () => {
    const reset = store.db.prepare('UPDATE material SET batch=0 WHERE job=? AND batch>=?')
    reset.run(summary.id, first)
    const update = store.db.prepare('UPDATE material SET batch=? WHERE job=? AND ref=?')
    for (const [ref, slot] of chosen) update.run(slot, summary.id, ref)
    summary.selectedCount = summary.read + count
    summary.sampled ||= summary.selectedCount < summary.indexed
    summary.totalBatches = Math.max(...chosen.values())
    store.log(job, '按月份和会话选择关键对话', {
      indexed: summary.indexed, selectedCount: summary.selectedCount, totalBatches: summary.totalBatches, maxBatches: max,
    })
  })
}
