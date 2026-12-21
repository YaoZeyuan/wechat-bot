import type { Forwarded, ForwardedRecord } from './api'
import { webUrl } from './web-url.ts'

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

function forwardedLink(entry: Forwarded) {
  const url = webUrl(entry.url)
  if (entry.kind !== 'link' && !url) return
  const [title, ...rest] = entry.text.replace(/^(?:\[链接\]\s*)+/, '').trim().split(/\r?\n/)
  const cover = entry.cover_url?.startsWith('/api/reader/recent/forwarded-image?') ? entry.cover_url : undefined
  const description = rest.join('\n').trim()
  if (url?.hostname === 'mp.weixin.qq.com') {
    const article = {
      ...(entry.article ?? { title: title || '', description, source: '' }),
      url: url.href, cover: '', local_cover: cover,
    }
    return { href: url.href, title: article.title, description: article.description, article, cover }
  }
  return { href: url?.href, title: title || url?.href || '网页链接', description, cover }
}

export function recordSummary(record: ForwardedRecord) {
  const entries = record.forwarded ?? []
  return entries.slice(0, 3).map(entry => {
    const link = forwardedLink(entry)
    const text = entry.kind === 'record' || entry.forwarded?.length ? '[聊天记录]'
      : isImage(entry) ? '[图片]' : link ? '[链接] ' + link.title : entry.text.replace(/\s+/g, ' ').trim()
    return (entry.sender ? entry.sender + '：' : '') + text.slice(0, 150)
  }).join('\n') + (entries.length > 3 ? '…' : '')
}

function splitTime(time: string) {
  const match = /^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?(?:[T\s]+(.*))?$/.exec(time.trim())
  return match
    ? { day: match[1] + '年' + Number(match[2]) + '月' + Number(match[3]) + '日', clock: match[4] || '' }
    : { day: '', clock: time }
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
    const card = forwardedLink(entry)
    return {
      entry, day, clock, newDay, image, source, imageIndex, link: card?.href, isLink: !!card,
      text: image ? imageCaption(entry) : card?.title ?? entry.text,
      description: card?.description, cover: card?.cover, article: card?.article,
      avatar: entry.avatar_url?.startsWith('/api/reader/') ? entry.avatar_url : undefined,
      showAvatar: newDay || !entry.sender || entry.sender !== entries[index - 1]?.sender,
    }
  })
  const dates = [...days].sort((a, b) => a.localeCompare(b, 'zh-CN', { numeric: true }))
  return { title: recordTitle(record), rows, images, date: dates.length > 1 ? dates[0] + ' 至 ' + dates.at(-1) : dates[0] }
}
