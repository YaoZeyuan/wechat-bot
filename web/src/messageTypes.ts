import type { RecentReaderMessage } from './api'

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
