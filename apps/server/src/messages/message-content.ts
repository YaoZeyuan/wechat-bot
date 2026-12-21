import { zstdDecompressSync } from 'node:zlib'
import { projectStructuredMessage, type Forwarded } from './message-structured.js'

const MAX_MESSAGE_BYTES = 1024 * 1024
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

const labels: Record<number, string> = {
  3: '图片', 34: '语音消息', 42: '服务号名片', 43: '视频', 47: '表情', 48: '位置', 49: '链接或文件',
  50: '通话', 66: '个人名片', 10000: '系统消息', 10002: '系统消息', 570425393: '系统消息',
}
const appLabels: Record<number, string> = {
  1: '文本', 3: '音乐', 4: '网页链接', 5: '网页链接', 6: '文件', 8: '自定义表情', 19: '合并转发的聊天记录',
  33: '小程序', 36: '小程序', 50: '视频号名片', 51: '视频号卡片', 53: '视频',
  57: '引用消息', 62: '拍一拍', 87: '群公告', 115: '微信礼物', 2000: '转账', 2001: '微信红包',
}
const kinds: Record<number, string> = {
  1: 'text', 34: 'voice', 42: 'contact_card', 43: 'video', 47: 'emoji', 48: 'location',
  50: 'call', 66: 'contact_card', 2415919110: 'location_share',
}

export function asText(content: unknown) {
  if (typeof content === 'string') return content.slice(0, MAX_MESSAGE_BYTES)
  if (!Buffer.isBuffer(content) || content.length > MAX_MESSAGE_BYTES) return ''
  if (!content.subarray(0, 4).equals(ZSTD_MAGIC)) return content.toString('utf8')
  try {
    return zstdDecompressSync(content, { maxOutputLength: MAX_MESSAGE_BYTES }).toString('utf8')
  } catch {
    return ''
  }
}

function unescapeXml(text: string) {
  const chars: Record<string, string> = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>' }
  return text.replace(/&(#x[0-9a-f]+|#\d+|amp|quot|apos|lt|gt);/gi, (original, entity: string) => {
    if (!entity.startsWith('#')) return chars[entity] ?? original
    const value = entity.startsWith('#x') ? Number.parseInt(entity.slice(2), 16) : Number.parseInt(entity.slice(1), 10)
    return Number.isInteger(value) && value >= 0 && value <= 0x10ffff ? String.fromCodePoint(value) : original
  })
}

function tag(xml: string, field: string) {
  return new RegExp(`<${field}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${field}\\s*>`, 'i').exec(xml)?.[1]?.trim() ?? ''
}

function bodyText(body: string) {
  const cdata = /^<!\[CDATA\[([\s\S]*)\]\]>$/.exec(body)
  return cdata?.[1] ?? unescapeXml(body.replace(/<[^>]*>/g, '')).trim()
}

function fieldText(xml: string, field: string) {
  return bodyText(tag(xml, field))
}

function safeUrl(raw: string) {
  try {
    const url = new URL(raw)
    return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password ? raw : ''
  } catch {
    return ''
  }
}

export function decodeMessage(content: unknown, source: unknown, rawType: bigint, sender: string | null,
                              lookup?: (serverId: string) => { content: unknown; sender: string } | undefined, business = false) {
  const primary = Number(BigInt.asUintN(32, rawType))
  const encodedSubtype = Number((rawType >> 32n) & 0xffffffffn)
  let text = asText(content)
  if (sender && text.startsWith(`${sender}:\n`)) text = text.slice(sender.length + 2)
  else if (sender && text.startsWith(`${sender}:\r\n`)) text = text.slice(sender.length + 3)
  const mentioned = primary === 1 || primary === 49
    ? fieldText(asText(source), 'atuserlist').split(',').map(id => id.trim()).filter(Boolean) : []
  const isSystem = primary === 10000 || primary === 10002 || primary === 570425393
  const typeValue = Number(rawType)
  const result = {
    kind: kinds[primary] ?? 'other',
    type_code: Number.isSafeInteger(typeValue) ? typeValue : primary,
    ...(Number.isSafeInteger(typeValue) ? {} : { raw_type_code: rawType.toString() }),
    message_label: primary === 1 || primary === 3 ? null as string | null : labels[primary] ?? `其他消息 · 类型 ID ${rawType}`,
    is_system_notice: isSystem,
    text: primary === 1 ? text : '',
    mentioned_user_ids: mentioned,
    quotes: [] as Array<{ sender: string; text: string }>,
    forwarded: [] as Forwarded[],
    file_name: null as string | null,
    link: null as { title: string; url: string; description: string; source: string; cover: string } | null,
  }
  const unsafeXml = /<!\s*(?:DOCTYPE|ENTITY)\b/i.test(text)
  if (unsafeXml) text = ''
  if (isSystem) {
    result.text = fieldText(text, 'replacemsg') || fieldText(text, 'plain') || bodyText(text)
  } else if (primary === 49) {
    const app = tag(text, 'appmsg')
    const subtype = Number(fieldText(app, 'type')) || encodedSubtype
    const title = fieldText(app, 'title')
    result.message_label = appLabels[subtype] ?? (subtype ? `其他消息 · 类型 ID 49 / ${subtype}` : '链接或文件')
    if (subtype === 57) {
      result.kind = 'quote'
      result.text = title
      const quote = tag(app, 'refermsg')
      const body = fieldText(quote, 'content')
      result.quotes = quote ? [{ sender: fieldText(quote, 'displayname') || fieldText(quote, 'fromusr'), text: body || '[引用消息]' }] : []
    } else if (subtype === 6) {
      result.file_name = title || null
    } else if (subtype === 62) {
      result.is_system_notice = true
      result.text = title
    } else if ([4, 5].includes(subtype)) {
      const url = safeUrl(fieldText(app, 'url'))
      if (url) {
        result.kind = 'link'
        result.link = { title, url, description: fieldText(app, 'des'), source: fieldText(app, 'sourceusername'), cover: safeUrl(fieldText(app, 'thumburl')) }
      } else {
        result.text = title
      }
    } else {
      result.text = title
    }
  }
  return { ...result, ...(unsafeXml ? {} : projectStructuredMessage(primary, text, { ...result, link: result.link ?? undefined }, lookup ? serverId => {
    const stored = lookup(serverId)
    if (!stored) return undefined
    const decoded = asText(stored.content)
    return stored.sender && decoded.startsWith(`${stored.sender}:\n`) ? decoded.slice(stored.sender.length + 2) : decoded
  } : undefined, encodedSubtype, business)) }
}
