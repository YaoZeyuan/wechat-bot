import { DOMParser } from '@xmldom/xmldom'

const AVATAR_HOSTS = ['qlogo.cn', 'qpic.cn']
const COVER_HOSTS = ['qpic.cn', 'video.qq.com', 'wxapp.tc.qq.com', 'vweixinf.tc.qq.com']
const LOCATION_SHARE = Number(BigInt.asUintN(32, -1879048186n))
const XML_MESSAGE_TYPES = new Set([34, 42, 43, 47, 48, 49, 50, 66, 10000, 10002, 570425393, LOCATION_SHARE])

export type Quote = { sender: string; text: string }
export type Forwarded = {
  sender: string; time: string; text: string; quotes: Quote[]
  kind?: 'image' | 'record' | 'link' | 'text' | 'other'
  article?: { title: string; description: string; source: string }
  image_url?: string; avatar_url?: string; cover_url?: string; url?: string; forwarded?: Forwarded[]
}
export type ForwardedMedia = {
  publisherId?: string
  dataId?: string; md5?: string; thumbMd5?: string; sourceId?: string; originalImageId?: string
  senderId?: string; senderHash?: string; sourceTime?: string; roomId?: string; avatarUrl?: string
}

// Lookup hints belong to the local reader, never the serialized HTTP/MCP response.
export const forwardedMedia = new WeakMap<Forwarded, ForwardedMedia>()
export const quoteSource = new WeakMap<Quote, { chatUser: string; fromUser: string; serverId: string }>()
// The live poller can resolve this hint within its current group. It is omitted from HTTP and MCP JSON.
export const quotedMessageServerId = Symbol('quotedMessageServerId')
type QuoteLookup = (serverId: string) => string | undefined

type StructuredMessage = {
  kind?: string; text?: string; message_label?: string | null; file_name?: string | null; is_system_notice?: boolean
  articles?: Array<{ title: string; description: string; url: string; cover: string; pictures?: string[]; picture_count?: number }>
  link?: { title: string; url: string; description: string; source: string; cover: string; has_local_thumbnail?: boolean }
  quotes?: Quote[]; forwarded?: Forwarded[]
  [quotedMessageServerId]?: string
  video_card?: { duration?: string; cover_url?: string }
  profile_card?: { name: string; subtitle?: string; avatar_url?: string; verified?: boolean }
  mini_program?: { name: string; title: string }
  channel_post?: { title: string; author: string; cover_url?: string; thumbnail_url?: string }
  location_card?: { name: string; address: string }
  transfer_card?: { title?: string; amount: string; note: string }
  gift_card?: { title: string; description: string }
  music_card?: { title: string; artist: string; source?: string; cover_url?: string }
}

function xml(value: string) {
  const content = value.trimStart().replace(/^(<msg>\s*)<\?xml\s+[^?]*\?>/, '$1')
  if (!content.startsWith('<') || /<!\s*(?:DOCTYPE|ENTITY)\b/i.test(content)) return undefined
  try {
    return new DOMParser({ errorHandler: () => { throw new Error() } }).parseFromString(content, 'application/xml').documentElement
  } catch {
    return undefined
  }
}

function children(node?: Element | null) {
  return node ? Array.from(node.childNodes).filter((part): part is Element => part.nodeType === 1) : []
}

function child(node: Element | null | undefined, name: string) {
  return children(node).find(part => part.localName === name)
}

function descendants(node: Element | undefined, name: string) {
  return node ? Array.from(node.getElementsByTagName(name)) : []
}

function search(node: Element | undefined, name: string) {
  return node?.localName === name ? node : descendants(node, name)[0]
}

function text(node?: Element) {
  return Array.from(node?.childNodes ?? []).filter(item => item.nodeType === 3 || item.nodeType === 4)
    .map(item => item.nodeValue ?? '').join('').trim()
}

function field(node: Element | undefined, path: string) {
  return text(path.split('/').reduce<Element | undefined>((part, name) => child(part, name), node))
}

function attr(node: Element | undefined, name: string) {
  return node?.getAttribute(name)?.trim() ?? ''
}

function summary(...parts: string[]) {
  return [...new Set(parts.map(value => value.trim().slice(0, 300)).filter(Boolean))].join('\n')
}

function webUrl(value: string) {
  if (/[\\\x00-\x20\x7f]/.test(value)) return ''
  try {
    const url = new URL(value)
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? value : ''
  } catch {
    return ''
  }
}

function resourceUrl(value: string, hosts: string[]) {
  if (!webUrl(value) || value.length > 4096) return ''
  const url = new URL(value)
  return url.port || !hosts.some(host => url.hostname === host || url.hostname.endsWith(`.${host}`))
    ? '' : value.replace(/^http:/i, 'https:')
}

export function avatarResource(value: unknown) {
  return typeof value === 'string' ? resourceUrl(value.trim(), AVATAR_HOSTS) : ''
}

function playLength(root?: Element) {
  const length = attr(search(root, 'videomsg'), 'playlength')
  if (!/^\d{1,10}$/.test(length) || Number(length) <= 0) return ''
  const value = Number(length)
  return `${Math.floor(value / 60).toString().padStart(2, '0')}:${(value % 60).toString().padStart(2, '0')}`
}

function templateNotice(template: Element) {
  const plain = field(template, 'plain')
  const pattern = field(template, 'template')
  if (plain && !/群聊(?:参与人|成员)|群成员/.test(pattern)) return plain
  const values = new Map<string, string>()
  let omitted = false
  for (const link of children(child(template, 'link_list'))) {
    const key = attr(link, 'name')
    if (!key || !pattern.includes(`$${key}$`)) continue
    const names = descendants(link, 'nickname').map(text).filter(Boolean)
    omitted ||= names.some(name => !plain.includes(name))
    values.set(key, names.join('、') || field(link, 'plain') || field(link, 'title'))
  }
  if (plain && (!omitted || [...pattern.matchAll(/\$([\w-]+)\$/g)].some(match => !values.get(match[1])))) return plain
  return pattern.replace(/\$([\w-]+)\$/g, (_, key) => values.get(key) || '…')
}

function systemMessage(root: Element | undefined, raw: string) {
  if (!root) return raw.trim().startsWith('<') ? '' : raw.trim()
  if (attr(root, 'type') === 'revokemsg') {
    const notice = field(root, 'revokemsg/replacemsg') || field(root, 'revokemsg/content')
    return notice.includes('撤回') && !notice.startsWith('<') ? notice : '撤回了一条消息'
  }
  const template = search(root, 'content_template')
  return template ? templateNotice(template) : text(search(root, 'replacemsg')) || text(search(root, 'plain')) || text(search(root, 'text'))
}

function quoteLines(app: Element, firstTag = 'refermsg', lookup?: QuoteLookup): Quote[] {
  const labels: Record<string, string> = { '3': '图片', '34': '语音', '42': '名片', '43': '视频', '47': '动画表情', '48': '位置' }
  const quotes: Quote[] = []
  const known = new Set<string>()
  let scope: Element | undefined = app
  for (let depth = 0; depth < 3 && scope; depth++) {
    const row = child(scope, depth === 0 ? firstTag : 'refermsg')
    if (!row) break
    const serverId = field(row, 'svrid')
    if (serverId && serverId !== '0') {
      if (known.has(serverId)) break
      known.add(serverId)
    }
    const type = field(row, 'type')
    const container = child(row, 'content')
    const body = text(container)
    let caption = body
    let nested: Element | undefined
    if (['49', '57', '2001'].includes(type)) {
      nested = child(container, 'appmsg') || child(child(container, 'msg'), 'appmsg') || search(xml(body), 'appmsg')
      let nestedType = field(nested, 'type')
      const refer = child(nested, 'refermsg')
      if (depth < 2 && lookup && /^[1-9][0-9]{0,18}$/.test(serverId)
          && (type === '57' || nestedType === '57') && !children(refer).length) {
        const original = search(xml(lookup(serverId) ?? ''), 'appmsg')
        if (original && field(original, 'type') === '57') {
          nested = original
          nestedType = '57'
        }
      }
      if (type === '2001' || nestedType === '2001') {
        const pay = nested || container
        const greeting = text(search(pay, 'receivertitle')) || text(search(pay, 'sendertitle'))
        caption = greeting ? `[红包] ${greeting}` : '[红包]'
      } else {
        caption = field(nested, 'title') || (type === '49' && nestedType !== '57' ? '[链接]' : '')
      }
    }
    const display = field(row, 'displayname')
    const quote = {
      sender: display.startsWith('wxid_') ? '' : display,
      text: labels[type] ? `[${labels[type]}]` : caption || field(row, 'referdesc') || '[引用消息]',
    }
    quoteSource.set(quote, { chatUser: field(row, 'chatusr'), fromUser: field(row, 'fromusr'), serverId })
    quotes.push(quote)
    scope = nested && field(nested, 'type') === '57' ? nested : undefined
  }
  return quotes
}

const MAX_RECORD_DEPTH = 8
const MAX_RECORD_ITEMS = 1000
const recordLabels: Record<string, string> = {
  2: '图片', 3: '语音', 4: '视频', 5: '链接', 6: '位置', 7: '音乐', 8: '文件',
  10: '名片', 15: '表情', 34: '语音', 43: '视频', 47: '表情',
}

function recordNotice(message: string): Forwarded {
  return { kind: 'other', sender: '', time: '', text: `[${message}]`, quotes: [] }
}

function recordContainer(node?: Element) {
  return children(node).find(part => ['recordinfo', 'recordxml', 'recorditem'].includes(part.localName)
    && (children(part).length || text(part)))
}

// Only unwrap the current container. A descendant search would also return
// the inner records, duplicating their messages at the top level.
function recordRoot(container?: Element) {
  let node = container
  for (let layer = 0; node && layer < 8; layer++) {
    if (node.localName === 'datalist' || child(node, 'datalist')) return node
    const inner = recordContainer(node) || child(node, 'appmsg')
    if (inner) {
      node = inner
      continue
    }
    // A record may be a CDATA string, XML entities or both, even recursively.
    const value = text(node)
    if (!value) return node.localName === 'recordinfo' ? node : undefined
    node = value.startsWith('&') || value.startsWith('<![CDATA[')
      ? xml(`<value>${value}</value>`)
      : xml(value)
  }
  return undefined
}

function recordTitle(root: Element | undefined, container?: Element) {
  const room = [root, container].flatMap(node => ['chatroomname', 'roomname', 'groupname'].map(name => field(node, name)))
    .find(value => value && !value.endsWith('@chatroom') && !value.startsWith('wxid_'))
  if (room) return room.endsWith('聊天记录') ? room : `${room}的聊天记录`
  return [field(root, 'title'), field(container, 'title'), field(container, 'datatitle')].find(value => value
    && !/^\[?(?:合并转发|(?:合并转发的|群聊的)?聊天记录)\]?$/.test(value)) || '群聊的聊天记录'
}

function recordTime(value: string) {
  if (!/^(?:\d{10}|\d{13})$/.test(value)) return value
  const ms = value.length === 10 ? Number(value) * 1000 : Number(value)
  return new Date(ms + 8 * 3600_000).toISOString().slice(0, 19).replace('T', ' ')
}

function recordMedia(item: Element): ForwardedMedia {
  const source = child(item, 'dataitemsource')
  const fields = new Map([...children(source), ...children(item)].map(node => [node.localName, node]))
  const value = (name: string) => text(fields.get(name)) || attr(item, name)
  const id = (value: string) => /^[\w@.-]{1,256}$/.test(value) && value !== '.' && value !== '..' ? value : undefined
  const digest = (...values: string[]) => values.find(value => /^[0-9a-f]{32}$/i.test(value))?.toLowerCase()
  const senders = ['realchatname', 'sourceusername', 'fromusr', 'sourceuserid'].map(name => id(value(name)))
  const imageId = field(item, 'group/fileid')
  return {
    ...(/^[a-f0-9]{32,512}$/i.test(imageId) ? { originalImageId: imageId } : {}),
    dataId: id(value('dataid')),
    md5: digest(value('fullmd5'), value('datamd5'), value('md5'), attr(fields.get('img'), 'md5')),
    thumbMd5: digest(value('thumbfullmd5'), value('thumbmd5'), value('cdnthumbmd5')),
    sourceId: [field(item, 'fromnewmsgid'), value('sourceid'), value('sourcemsgid'), value('srcMsgSvrId')]
      .map(id).find(value => value && value !== '0'),
    senderId: senders.find(name => name && !name.endsWith('@chatroom')),
    senderHash: value('hashusername') || undefined,
    roomId: [...senders, id(value('tousr')), id(value('chatroomname'))].find(name => name?.endsWith('@chatroom')),
    sourceTime: value('createtime') || value('sourcetime') || undefined,
    avatarUrl: avatarResource(value('sourceheadurl') || value('sourceheadimgurl')) || undefined,
  }
}

function recordBody(type: string, title: string, description: string) {
  if (type === '1') return description || title || '（空白文本）'
  const label = recordLabels[type] || (type ? `其他消息 · 类型 ID ${type}` : '其他消息')
  const marker = `[${label}]`
  const parts = [title, description].map(value => {
    while (value.startsWith(marker)) value = value.slice(marker.length).trimStart()
    return value
  })
  const detail = [...new Set(parts.filter(Boolean))].join('\n')
  return detail ? `${marker} ${detail}` : marker
}

function forwarded(root?: Element, depth = 1, budget = { remaining: MAX_RECORD_ITEMS }): Forwarded[] {
  if (depth > MAX_RECORD_DEPTH) return [recordNotice('转发层级过多，未展开更深的记录')]
  const list = root?.localName === 'datalist' ? root : child(root, 'datalist')
  const result: Forwarded[] = []
  for (const item of children(list)) {
    if (item.localName !== 'dataitem') continue
    if (budget.remaining === 0) {
      result.push(recordNotice('转发消息过多，后续记录未展开'))
      return result
    }
    budget.remaining--
    const rawType = attr(item, 'datatype') || field(item, 'datatype')
    const type = /^-?\d{1,10}$/.test(rawType) ? String(Number(rawType)) : ''
    const nested = type === '17' || recordContainer(item)
    const media = recordMedia(item)
    const entry: Forwarded = {
      sender: field(item, 'sourcename'),
      time: recordTime(field(item, 'sourcetime') || media.sourceTime || ''),
      quotes: quoteLines(item, child(item, 'refermsgitem') ? 'refermsgitem' : 'refermsg'),
      text: '',
    }
    if (nested) {
      const inner = recordRoot(item)
      entry.kind = 'record'
      entry.text = recordTitle(inner, item)
      entry.forwarded = forwarded(inner, depth + 1, budget)
    } else {
      entry.kind = type === '2' ? 'image' : type === '1' ? 'text' : type === '5' ? 'link' : 'other'
      const web = entry.kind === 'link' ? child(item, 'weburlitem') : undefined
      const title = field(item, 'datatitle') || field(web, 'title')
      const description = field(item, 'datadesc') || field(web, 'desc')
      entry.text = recordBody(type, title, description)
      if (entry.kind === 'link') {
        // WeChat's forwarded articles can carry the destination only in streamweburl.
        const url = ['link', 'streamweburl', 'weburlitem/link', 'weburlitem/url', 'url']
          .map(path => webUrl(field(item, path))).find(Boolean)
        if (url) entry.url = url
        if (url && new URL(url).hostname === 'mp.weixin.qq.com') {
          // Keep empty fields distinct. Splitting the transcript would promote a lone description to a title.
          const clean = (value: string) => value.replace(/^(?:\[链接\]\s*)+/, '').trim()
          const publisher = field(item, 'brandid') || field(web, 'brandid')
          if (/^gh_[\w-]{1,128}$/.test(publisher)) media.publisherId = publisher
          entry.article = {
            title: clean(title).slice(0, 300),
            description: clean(description).slice(0, 600),
            source: (field(item, 'sourcedisplayname') || field(web, 'sourcedisplayname') || field(item, 'brandname')).slice(0, 120),
          }
        }
      }
    }
    forwardedMedia.set(entry, media)
    result.push(entry)
  }
  if (!result.length) return [recordNotice('本机暂无可读的转发内容')]
  if (Number(attr(list, 'count')) > result.length) result.push(recordNotice('部分转发内容在本机不可用'))
  return result
}

function profile(name: string, subtitle: string, icon: string, verified = false) {
  return { name, ...(subtitle && name !== subtitle ? { subtitle } : {}), ...(icon ? { avatar_url: icon } : {}), ...(verified ? { verified: true } : {}) }
}

function captionTexts(value: string) {
  if (value.length > 4096 || !/^[a-z0-9+/]+={0,2}$/i.test(value)) return { plain: value.slice(0, 300) }
  const buffer = Buffer.from(value, 'base64')
  function readFields(data: Buffer) {
    let index = 0
    function number() {
      let result = 0
      for (let shift = 0; shift <= 21 && index < data.length; shift += 7) {
        const byte = data[index++]
        result |= (byte & 127) << shift
        if (!(byte & 128)) return result
      }
      throw new Error()
    }
    const fields: Array<[number, Buffer]> = []
    while (index < data.length) {
      const key = number()
      const length = number()
      const end = index + length
      if (key < 8 || (key & 7) !== 2 || end > data.length) throw new Error()
      fields.push([key >> 3, data.subarray(index, end)])
      index = end
    }
    return fields
  }
  const captions: { zh?: string; fallback?: string; plain?: string } = {}
  try {
    const records = readFields(buffer)
    if (!records.length || records.some(([key]) => key !== 1)) throw new Error()
    for (const [, bytes] of records) {
      const fields = new Map(readFields(bytes))
      const language = fields.get(1)?.toString('utf8').toLowerCase().replace('-', '_')
      const title = fields.get(2)?.toString('utf8').trim().slice(0, 300)
      if (language === 'zh_cn' && title) captions.zh ??= title
      if (language === 'default' && title) captions.fallback ??= title
    }
    return captions
  } catch {
    return { plain: value.slice(0, 300) }
  }
}

function nativeProjection(type: number, root: Element | undefined, raw: string): StructuredMessage {
  if (type === 34) {
    const duration = attr(search(root, 'voicemsg'), 'voicelength')
    if (/^\d{1,10}(?:\.\d{1,3})?$/.test(duration) && Number(duration) > 0) {
      return { message_label: `语音消息:${Math.floor((Number(duration) + 50) / 100) / 10}秒` }
    }
  } else if (type === 43) {
    const duration = playLength(root)
    return { video_card: duration ? { duration } : {}, ...(duration ? { message_label: `视频: ${duration}` } : {}) }
  } else if (type === 42 || type === 66) {
    const contact = search(root, 'msg')
    const alias = summary(attr(contact, 'alias'))
    const name = summary(attr(contact, 'nickname')) || alias
    const icon = avatarResource(attr(contact, 'bigheadimgurl')) || avatarResource(attr(contact, 'smallheadimgurl'))
    return { text: summary(name, alias), profile_card: profile(name, alias, icon),
      ...(attr(contact, 'username').startsWith('gh_') ? { message_label: '公众号名片' } : {}) }
  } else if (type === 48) {
    const node = search(root, 'location')
    const name = summary(attr(node, 'poiname'))
    const address = summary(attr(node, 'label'))
    return { location_card: { name, address }, text: summary(name, address) }
  } else if (type === 50) {
    const video = text(search(root, 'room_type')) === '0'
    return { ...(video ? { message_label: '视频通话' } : {}),
      text: summary(root ? text(search(root, 'msg')) : raw.length <= 300 && !/[<>]/.test(raw) ? raw : '') }
  } else if (type === 47) {
    const node = search(root, 'emoji')
    const description = captionTexts(attr(node, 'desc') || field(node, 'desc') || text(search(root, 'desc')))
    const attached = captionTexts(attr(node, 'attachedtext') || field(node, 'attachedtext') || text(search(root, 'attachedtext')))
    const caption = description.zh || attached.zh || description.fallback || description.plain || attached.fallback || attached.plain
    return { message_label: attr(node, 'productid') ? caption || '商店表情' : '自定义表情' }
  } else if ([10000, 10002, 570425393, LOCATION_SHARE].includes(type)) {
    const title = systemMessage(root, raw) || (type === LOCATION_SHARE ? text(root) : '')
    const ended = /^位置共享(?:已经|已)结束[。！!]?$/.test(title)
    if (type === LOCATION_SHARE) {
      const started = /^[^<>\r\n]{0,80}发起(?:了)?位置共享[。！!]?$/.test(title)
      return { kind: 'location_share', message_label: '位置共享', text: started || ended ? title : '', is_system_notice: ended }
    }
    return { ...(ended ? { kind: 'location_share' } : {}), text: title, is_system_notice: true }
  }
  return {}
}

function accountArticles(app: Element) {
  const reader = child(app, 'mmreader')
  const items = children(reader).filter(node => node.localName === 'category')
    .flatMap(category => children(category).filter(node => node.localName === 'item')).slice(0, 32)
  const picture = (url: string) => resourceUrl(url, ['qpic.cn'])
  return items.map((item, index) => {
    const title = (field(item, 'title') || field(item, 'title_v2') || field(item, 'text_title')).slice(0, 300)
    // For picture posts appmsg/des can contain the full post, not the preview.
    const description = (field(item, 'digest') || field(item, 'summary')).slice(0, 600)
    const url = webUrl(field(item, 'url')) || webUrl(field(item, 'longurl')) || webUrl(field(item, 'shorturl'))
      || (items.length === 1 ? webUrl(field(app, 'url')) : '')
    const cover = picture(field(item, index === 0 ? 'cover_235_1' : 'cover_1_1')) || picture(field(item, 'cover'))
      || picture(field(item, 'cover_16_9')) || picture(field(item, 'cover_1_1'))
    const collage = children(child(item, 'multi_picture_cover')).filter(node => node.localName === 'cover_url')
    const originals = children(child(item, 'pic_urls')).filter(node => node.localName === 'pic_url')
    const pictures = (collage.length ? collage : originals).slice(0, 3).map(node => picture(text(node))).filter(Boolean)
    const count = field(item, 'pic_num')
    const total = Math.max(/^\d{1,4}$/.test(count) ? Number(count) : 0, originals.length, pictures.length)
    return { title, description, url, cover, ...(pictures.length ? { pictures } : {}), ...(total > 1 ? { picture_count: total } : {}) }
  }).filter(entry => entry.title || entry.description || entry.cover || entry.pictures?.length)
}

function appProjection(root: Element | undefined, base: StructuredMessage, lookup?: QuoteLookup, encodedSubtype = 0, business = false): StructuredMessage {
  const app = root?.localName === 'appmsg' ? root : child(root, 'appmsg')
  const type = Number(field(app, 'type')) || encodedSubtype
  if (type === 19 || (!type && recordContainer(app))) {
    const record = recordRoot(app || root)
    return {
      kind: 'other', message_label: '合并转发的聊天记录', text: recordTitle(record, app),
      forwarded: forwarded(record),
    }
  }
  if (!app) {
    const template = search(root, 'content_template')
    return template && search(template, 'memberlist') ? { message_label: '系统消息', text: templateNotice(template), is_system_notice: true } : {}
  }
  const title = field(app, 'title')
  if (business && type === 5) {
    const articles = accountArticles(app)
    if (articles.length) return { kind: 'link', message_label: null, text: articles.map(a => a.title).filter(Boolean).join('\n'), articles }
  }
  if (type === 33 || type === 36) {
    return { kind: 'mini_program', text: title.slice(0, 300), mini_program: {
      title: title.slice(0, 300), name: (field(app, 'sourcedisplayname') || field(app, 'weappinfo/nickname')).slice(0, 120),
    } }
  }
  if (type === 2001) {
    const pay = child(app, 'wcpayinfo')
    return { kind: 'red_packet', text: text(search(pay, 'receivertitle')) || text(search(pay, 'sendertitle')) }
  }
  if (type === 2000) {
    const amount = summary(field(app, 'wcpayinfo/feedesc'))
    const note = summary(field(app, 'wcpayinfo/pay_memo'))
    const usefulTitle = title.includes('转账') && ![amount, note, '转账', '微信转账'].includes(title)
    return { kind: 'transfer', text: summary(amount, note), transfer_card: { amount, note, ...(usefulTitle ? { title } : {}) } }
  }
  if (type === 115) {
    const title = summary(field(app, 'skutitle'))
    const description = summary(field(app, 'wishmessage'))
    return { text: summary(title, description), gift_card: { title, description } }
  }
  if (type === 3) {
    const artist = summary(field(app, 'des'))
    const source = summary(field(app, 'appname')) || summary(field(root, 'appinfo/appname')) || summary(field(app, 'sourcedisplayname'))
    const cover = resourceUrl(field(app, 'songalbumurl'), [...COVER_HOSTS, 'y.gtimg.cn'])
    return { text: summary(title, artist), music_card: { title: summary(title), artist,
      ...(source ? { source } : {}), ...(cover ? { cover_url: cover } : {}) } }
  }
  if (type === 50) {
    const username = field(app, 'findernamecard/username')
    const nickname = summary(field(app, 'findernamecard/nickname')) || summary(title)
    const name = nickname === username || nickname.toLowerCase().endsWith('@finder') ? '' : nickname
    const subtitle = summary(field(app, 'findernamecard/auth_job')) || summary(field(app, 'findernamecard/desc'))
      || summary(field(app, 'findernamecard/signature'))
    const avatar = avatarResource(field(app, 'findernamecard/avatar')) || avatarResource(field(app, 'findernamecard/headUrl'))
    return { kind: 'contact_card', text: [name, subtitle === name ? '' : subtitle].filter(Boolean).join(' · '),
      profile_card: profile(name, subtitle, avatar, field(app, 'findernamecard/auth_icon') === '1') }
  }
  if (type === 51) {
    const author = summary(field(app, 'finderFeed/nickname'))
    const headline = summary(field(app, 'finderFeed/desc')) || summary(title)
    const card: NonNullable<StructuredMessage['channel_post']> = { title: headline, author }
    for (const media of children(child(child(app, 'finderFeed'), 'mediaList'))) {
      const cover = resourceUrl(field(media, 'coverUrl'), COVER_HOSTS)
      const thumbnail = resourceUrl(field(media, 'thumbUrl'), COVER_HOSTS)
      if (cover) card.cover_url = cover
      if (thumbnail && thumbnail !== cover) card.thumbnail_url = thumbnail
      if (cover || thumbnail) break
    }
    return { kind: 'channel_post', text: headline || author, channel_post: card }
  }
  if (type === 53) {
    const duration = playLength(app)
    const cover = resourceUrl(field(app, 'thumburl'), COVER_HOSTS)
    return { text: title, video_card: { ...(duration ? { duration } : {}), ...(cover ? { cover_url: cover } : {}) } }
  }
  if (type === 57) {
    const serverId = field(child(app, 'refermsg'), 'svrid')
    return { message_label: null, quotes: quoteLines(app, 'refermsg', lookup),
      ...(/^[1-9][0-9]{0,19}$/.test(serverId) ? { [quotedMessageServerId]: serverId } : {}) }
  }
  if (type === 87) return { text: summary(field(app, 'textannouncement')) }
  if (type === 1) return { message_label: '' }
  if (type === 6 && title) return { message_label: null }
  if ((type === 4 || type === 5) && base.link) {
    const url = base.link.url
    const domain = new URL(url).hostname
    const cover = webUrl(text(search(app, 'coverpicimageurl')))
      || ['thumburl', 'appattach/thumburl', 'appattach/cdnthumburl', 'cdnthumburl'].map(path =>
        resourceUrl(field(app, path), [...COVER_HOSTS, 'xhscdn.com'])).find(Boolean) || ''
    const source = /(?:^|\.)(?:xiaohongshu\.com|xhslink\.com)$/.test(domain) ? '小红书'
      : domain === 'mp.weixin.qq.com' ? field(app, 'sourcedisplayname') || field(app, 'brandname')
      : field(app, 'sourcedisplayname') || field(app, 'appname') || field(root, 'appinfo/appname') || domain
    return { message_label: null, link: { ...base.link, title: title.slice(0, 300), description: field(app, 'des').slice(0, 600),
      cover, source: source.slice(0, 120), has_local_thumbnail: /^[a-f0-9]{32}$/i.test(field(app, 'appattach/cdnthumbmd5') || field(app, 'cdnthumbmd5')) } }
  }
  return {}
}

export function projectStructuredMessage(type: number, raw: string, base: StructuredMessage, lookup?: QuoteLookup, encodedSubtype = 0, business = false): StructuredMessage {
  if (!XML_MESSAGE_TYPES.has(type)) return {}
  const content = raw.replace(/^[^\s:]+@chatroom:\r?\n/, '')
  const root = xml(type === 47 && content.includes('<') ? content.slice(content.indexOf('<')) : content) ?? undefined
  return type === 49 ? appProjection(root, base, lookup, encodedSubtype, business) : nativeProjection(type, root, content)
}
