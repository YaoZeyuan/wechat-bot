import type { SqlcipherReader } from '../reader/sqlcipher-reader.js'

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
.forwarded-list{display:grid;gap:5px;min-width:0}
.forwarded-entry{padding:6px 9px;border-left:2px solid #cbd8d0;white-space:pre-wrap;overflow-wrap:anywhere}
`

export function escaped(input: string) {
  return input.replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]!)
}

export function offlineCard(item: Message, cover?: string) {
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
  if (item.forwarded?.length) {
    const items = item.forwarded.map(entry => {
      const header = [entry.sender, entry.time].filter(Boolean).join(' · ')
      const quotes = entry.quotes.map(quote =>
        `<blockquote class="offline-quote">${escaped([quote.sender, quote.text].filter(Boolean).join('：'))}</blockquote>`).join('')
      return `<div class="forwarded-entry" style="margin-inline-start:${Math.min(entry.depth - 1, 5) * 10}px"><small>${escaped(header)}</small><div>${escaped(entry.text)}</div>${quotes}</div>`
    }).join('')
    return `<section class="archive-card"><h2>${escaped(item.text || '合并转发')}</h2><div class="forwarded-list">${items}</div></section>`
  }
  if (item.quotes?.length) {
    const quotes = item.quotes.map(quote => `<blockquote class="offline-quote">${escaped([quote.sender, quote.text].filter(Boolean).join('：'))}</blockquote>`).join('')
    return `<div class="bubble">${escaped(item.text || '[引用消息]')}</div>${quotes}`
  }
  return undefined
}
