import type { SqlcipherReader } from '../reader/sqlcipher-reader.js'
import type { Forwarded } from '../messages/message-structured.js'

type Message = ReturnType<SqlcipherReader['history']>['items'][number]

export const CARD_STYLES = `
.archive-card{display:grid;gap:6px;width:min(300px,100%);padding:11px 14px;text-align:left;border-radius:8px;background:#ecefed;color:#26382f}
.archive-card h2{font-size:16px;line-height:1.35;margin:0;overflow-wrap:anywhere}
.archive-card p{font-size:13px;line-height:1.45;white-space:pre-wrap;overflow-wrap:anywhere}
.archive-card footer{display:flex;align-items:center;justify-content:space-between;gap:6px;color:#687c70;font-size:12px}
.archive-card footer a{border:1px solid #c0d8c9;padding:2px 7px;border-radius:4px}
.archive-card .card-body{display:flex;gap:9px;align-items:start;justify-content:space-between;min-width:0}
.archive-card .card-thumb{width:48px;aspect-ratio:1;max-height:48px;object-fit:cover;border-radius:4px}
.archive-card .card-cover{max-width:100%;width:100%;max-height:240px;object-fit:contain;background:#f4f7f4}
.archive-card.redpacket,.archive-card.transfer{background:#f8a554;color:#301e11}
.archive-card.gift{background:#1c4674;color:#f8dfae}
.archive-card.gift p,.archive-card.gift footer{color:inherit}
.archive-card.redpacket footer,.archive-card.transfer footer{color:#523620}
.archive-card.video{background:#273c34;color:#fff}
.archive-card.video footer{color:#cee2d8}
.archive-card .certified{display:inline-block;color:#9a5c05;margin-left:5px}
.offline-notice{max-width:68%;text-align:center;margin:14px auto;color:#697972;padding:4px 6px}
.offline-quote{padding:5px 8px;margin:5px 0 0;color:#687c70;border-left:2px solid #cbd8d0;font-size:12px;white-space:pre-wrap}
.outgoing .offline-quote{border-left:0;border-right:2px solid #cbd8d0;text-align:right}
`

export function escaped(input: string) {
  return input.replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]!)
}

function renderQuotes(quotes: Forwarded['quotes']) {
  return quotes.map(quote => `<blockquote class="offline-quote">${escaped([quote.sender, quote.text].filter(Boolean).join('：'))}</blockquote>`).join('')
}

// Archive resources are local, content-addressed files. A live preview URL must
// never be copied into the exported page, even when the media lookup failed.
function localResource(path?: string) {
  return path && /^resource\/(?:img|avatar)\/[\w-]+\.(?:jpe?g|png|gif|webp|bmp)$/i.test(path) ? path : ''
}

function forwardedTime(raw: string) {
  const date = /^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?(?:[ T]+(.*))?$/.exec(raw.trim())
  return date
    ? { day: `${date[1]}年${Number(date[2])}月${Number(date[3])}日`, time: date[4] ?? '' }
    : { day: '', time: raw }
}

function forwardedImage(entry: Forwarded) {
  return entry.kind === 'image' || !!entry.image_url || (!entry.kind && entry.text.startsWith('[图片]'))
}

function forwardedBody(entry: Forwarded): string {
  if (entry.forwarded?.length) return forwardedCard(entry.text, entry.forwarded)
  if (forwardedImage(entry)) {
    const path = localResource(entry.image_url)
    const caption = entry.text.replace(/^(?:\[图片\]\s*)+/, '').trim()
    const image = path
      ? `<button class="media-preview" type="button" aria-label="放大图片"><img src="${path}" loading="lazy" alt="聊天图片"></button>`
      : '<span class="forwarded-missing">图片暂不可用</span>'
    return image + (caption ? `<div class="forwarded-text">${escaped(caption)}</div>` : '')
  }
  const link = entry.url && URL.parse(entry.url)
  if (link && ['http:', 'https:'].includes(link.protocol) && !link.username && !link.password) {
    const [title, ...description] = entry.text.replace(/^\[链接\]\s*/, '').split('\n')
    return `<a class="forwarded-link" href="${escaped(link.href)}" target="_blank" rel="noopener noreferrer">`
      + `<span>${escaped(title || link.href)}</span><small>${escaped(description.join('\n'))}</small></a>`
  }
  return `<div class="forwarded-text">${escaped(entry.text)}</div>`
}

function forwardedCard(rawTitle: string, items: Forwarded[]): string {
  const title = rawTitle.trim().replace(/^\[?(合并转发的)?聊天记录\]?$/, '') || '群聊的聊天记录'
  const summary = items.slice(0, 3).map(entry => {
    const content = entry.forwarded?.length ? '[聊天记录]' : forwardedImage(entry) ? '[图片]' : entry.text.replace(/\s+/g, ' ').trim()
    return (entry.sender ? entry.sender + '：' : '') + content.slice(0, 150)
  }).join('\n') + (items.length > 3 ? '…' : '')
  const times = items.map(item => forwardedTime(item.time))
  const days = [...new Set(times.map(item => item.day).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'zh-CN', { numeric: true }))
  const date = days.length > 1 ? days[0] + ' 至 ' + days.at(-1) : days[0] ?? ''
  let previousDay = ''
  const entries = items.map((entry, index) => {
    const { day, time } = times[index]!
    const newDay = day && day !== previousDay
    if (day) previousDay = day
    const sender = entry.sender
    const avatar = localResource(entry.avatar_url)
    const portrait = avatar ? `<img src="${avatar}" alt="" loading="lazy">` : ''
    const face = !sender || (sender === items[index - 1]?.sender && !newDay) ? ''
      : `<span class="forwarded-avatar" aria-hidden="true">${escaped([...sender][0]!)}${portrait}</span>`
    const meta = sender || time ? `<div class="forwarded-meta"><span>${escaped(sender)}</span><time>${escaped(time)}</time></div>` : ''
    return (newDay && days.length > 1 ? `<div class="forwarded-day">${day}</div>` : '')
      + `<div class="forwarded-entry">${face}<div class="forwarded-content">${meta}`
      + `${forwardedBody(entry)}${renderQuotes(entry.quotes)}</div></div>`
  }).join('')
  // The virtual list mounts only a window of messages. The template keeps
  // nested cards and their images inert until this particular card is opened.
  return `<button type="button" class="forwarded-card" aria-haspopup="dialog"><span class="forwarded-title">${escaped(title)}</span>`
    + `<span class="forwarded-summary">${escaped(summary)}</span><span class="forwarded-label">聊天记录</span></button>`
    + `<template><section class="forwarded-page" tabindex="0" aria-label="转发详情" data-date="${date}">${entries}</section></template>`
}

export function offlineCard(item: Message, cover?: string) {
  if (item.forwarded?.length) return forwardedCard(item.text, item.forwarded)
  const thumbnail = cover ? `<img class="card-thumb" src="${escaped(cover)}" loading="lazy" alt="">` : ''
  const portrait = cover ? `<img class="card-cover" src="${escaped(cover)}" loading="lazy" alt="">` : ''
  const itemLabel = item.message_label ?? ''
  const card = (title: string, description: string, label: string, className: string, image = '', suffix = '') => (
    `<section class="archive-card ${className}"><h2>${escaped(title)}${suffix}</h2><div class="card-body"><p>${escaped(description)}</p>${image}</div><footer><span>${escaped(label)}</span></footer></section>`
  )
  if (item.link?.url && /^https?:\/\//i.test(item.link.url)) {
    const { title, description, source, url } = item.link
    return `<section class="archive-card"><h2>${escaped(title || '网页链接')}</h2><div class="card-body"><p>${escaped(description)}</p>${thumbnail}</div><footer><span>${escaped(source)}</span>`
      + `<a href="${escaped(url)}" target="_blank" rel="noopener noreferrer">点击访问</a></footer></section>`
  }
  if (item.mini_program) {
    const { name, title } = item.mini_program
    return `<section class="archive-card mini"><small>${escaped(name)}</small><h2>${escaped(title || '小程序')}</h2>${portrait}<footer>小程序</footer></section>`
  }
  if (item.profile_card) return card(item.profile_card.name, item.profile_card.subtitle ?? '', itemLabel || '名片', 'profile', thumbnail,
    item.profile_card.verified ? '<span class="certified" aria-label="已认证">✦</span>' : '')
  if (item.channel_post) return `<section class="archive-card video">${portrait}<h2>${escaped(item.channel_post.title || '视频号')}</h2>`
    + `<footer>${escaped(item.channel_post.author || '视频号')}</footer></section>`
  if (item.video_card) {
    const label = item.video_card.duration ? '视频: ' + item.video_card.duration : '视频'
    return cover ? `<section class="archive-card video">${portrait}<footer>${escaped(label)}</footer></section>`
      : `<div class="bubble"><strong>[${escaped(label)}]</strong></div>`
  }
  if (item.location_card) return card(item.location_card.name || '位置', item.location_card.address, '位置', 'location', thumbnail)
  if (item.transfer_card) return card(item.transfer_card.title || item.transfer_card.amount || '微信转账',
    [item.transfer_card.title ? item.transfer_card.amount : '', item.transfer_card.note].filter(Boolean).join('\n'), '微信转账', 'transfer')
  if (item.gift_card) return card(item.gift_card.title || '礼物', item.gift_card.description, '礼物', 'gift')
  if (item.music_card) return card(item.music_card.title || '音乐', item.music_card.artist, item.music_card.source || '音乐', 'music', thumbnail)
  if (item.kind === 'red_packet' || itemLabel === '微信红包') return card(item.text || '微信红包', '', '微信红包', 'redpacket')
  if (item.quotes?.length) {
    return `<div class="bubble">${escaped(item.text || '[引用消息]')}</div>${renderQuotes(item.quotes)}`
  }
  return undefined
}
