import type { HistoryMessage, LocalReaderAccount, RecentReaderMessage } from './api'

type ReaderMessage = RecentReaderMessage | HistoryMessage

// Legacy SoftBank emoji codes found in older contact names.
// https://www.unicode.org/wg2/docs/n3681.pdf
const legacyNicknameEmoji: Record<string, string> = {
  '\uE307': '\u{1F334}',
  '\uE03E': '\u{1F3B5}',
}

export function displayNickname(name: string) {
  return name.replace(/[\uE000-\uF8FF]/g, character => legacyNicknameEmoji[character] ?? character)
}

export function isSystemMessage(message: ReaderMessage) {
  return message.is_system_notice ?? (message.kind !== 'emoji' && (message.type_code ?? 0) % 4294967296 !== 47
    && (message.message_label === '系统消息' || message.message_label === '拍一拍'))
}

export function withReaderDirection<T extends ReaderMessage>(message: T, account: LocalReaderAccount | null): T {
  if (message.direction === 'in' || message.direction === 'out') return message
  const sender = typeof message.sender === 'string' ? message.sender : message.sender?.username
  const own = !!sender && (sender === account?.account || sender === account?.wechat_id)
  return { ...message, direction: own ? 'out' : 'in' }
}

const typeBase = 2 ** 32
const nativeLabels: Record<number, string> = {
  1: '', 3: '图片', 34: '语音消息', 42: '服务号名片', 43: '视频', 47: '表情',
  48: '位置', 50: '通话', 66: '个人名片', 10000: '系统消息', 10002: '系统消息',
  2415919110: '位置共享',
}
const appLabels: Record<number, string> = {
  1: '', 3: '音乐', 4: '网页链接', 5: '网页链接', 6: '文件', 8: '自定义表情',
  19: '合并转发的聊天记录', 33: '小程序', 36: '小程序', 50: '视频号名片', 51: '视频号卡片',
  53: '视频', 57: '引用', 62: '拍一拍', 87: '群公告', 115: '微信礼物', 2000: '转账', 2001: '微信红包',
}
const kindLabels: Record<string, string> = { text: '', image: '图片', emoji: '表情', voice: '语音消息', link: '网页链接', quote: '引用' }

export function formatMessageTypeId(code: number) {
  return code >= typeBase && (code >>> 0) === 49 ? '49 / ' + Math.floor(code / typeBase) : String(code)
}

export function messageSummaryLabel(message: Pick<RecentReaderMessage, 'type_code' | 'kind' | 'message_label'>) {
  const { type_code: code, message_label: label } = message
  if (label && (message.kind === 'voice' || (code != null && (code >>> 0) === 34))) return label.replace(/^语音(?=$|[:：])/, '语音消息')
  // Explicit empty labels identify app messages whose readable content is plain text.
  if (label != null && label !== '其他消息' && label !== '链接或文件') return label
  if (Object.hasOwn(kindLabels, message.kind)) return kindLabels[message.kind]
  if (code == null || !Number.isSafeInteger(code)) return label || '其他消息'
  const base = code >>> 0
  const known = base === 49 ? appLabels[Math.floor(code / typeBase)] : nativeLabels[base]
  return known ?? '其他消息 · 类型 ID ' + formatMessageTypeId(code)
}
