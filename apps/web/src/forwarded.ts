import type { Forwarded, ForwardedRecord } from './api'

export function recordTitle(record: ForwardedRecord) {
  const title = record.text.trim()
  return !title || /^\[?(合并转发的)?聊天记录\]?$/.test(title) ? '群聊的聊天记录' : title
}

function imageCaption(entry: Forwarded) {
  return entry.text.replace(/^(?:\[图片\]\s*)+/, '').trim()
}

function isImage(entry: Forwarded) {
  return entry.kind === 'image' || !!entry.image_url || (!entry.kind && entry.text.startsWith('[图片]'))
}

export function recordSummary(record: ForwardedRecord) {
  const entries = record.forwarded ?? []
  return entries.slice(0, 3).map(entry => {
    const text = entry.kind === 'record' || entry.forwarded?.length ? '[聊天记录]'
      : isImage(entry) ? '[图片]' : entry.text.replace(/\s+/g, ' ').trim()
    return (entry.sender ? entry.sender + '：' : '') + text.slice(0, 150)
  }).join('\n') + (entries.length > 3 ? '…' : '')
}

function splitTime(time: string) {
  const match = /^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?(?:[T\s]+(.*))?$/.exec(time.trim())
  return match
    ? { day: match[1] + '年' + Number(match[2]) + '月' + Number(match[3]) + '日', clock: match[4] || '' }
    : { day: '', clock: time }
}

function externalLink(value?: string) {
  if (!value) return
  try {
    const url = new URL(value)
    if ((url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password) return url.href
  } catch { /* Leave an invalid link as plain text. */ }
}

// Only the opened record needs a timeline. Do not walk descendants or fetch their media here.
export function recordPage(record: ForwardedRecord) {
  const days = new Set<string>()
  let lastDay = ''
  const images: string[] = []
  const rows = (record.forwarded ?? []).map((entry, index, entries) => {
    const { day, clock } = splitTime(entry.time)
    const newDay = !!day && day !== lastDay
    if (day) { days.add(day); lastDay = day }
    const image = isImage(entry)
    const source = image && entry.image_url?.startsWith('/api/reader/') ? entry.image_url : ''
    const imageIndex = source ? images.push(source) - 1 : -1
    const link = externalLink(entry.url)
    const [title, ...description] = link ? entry.text.replace(/^\[链接\]\s*/, '').split('\n') : []
    return {
      entry, day, clock, newDay, image, source, imageIndex, link,
      text: image ? imageCaption(entry) : link ? title || link : entry.text,
      description: description.join('\n'),
      avatar: entry.avatar_url?.startsWith('/api/reader/') ? entry.avatar_url : undefined,
      showAvatar: newDay || !entry.sender || entry.sender !== entries[index - 1]?.sender,
    }
  })
  const dates = [...days].sort((a, b) => a.localeCompare(b, 'zh-CN', { numeric: true }))
  return { title: recordTitle(record), rows, images, date: dates.length > 1 ? dates[0] + ' 至 ' + dates.at(-1) : dates[0] }
}
