import { ReaderError, record } from '../shared/input.js'

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const MAX_SENDER_ASSET = 20 * 1024 * 1024
export type Mention = { group_nickname: string; username: string; remark?: string }
export type SenderText = { type: 'text'; text: string; mentions: Mention[]; mention_position: 'start' | 'end' }
export type SenderAsset = { type: 'image' | 'file'; asset_id: string }
export type SenderTarget = { kind: 'contact' | 'group' | 'file_helper'; id: string; name: string }
export type SenderJob = {
  request_id: string; version: 1; mode: 'send' | 'dry_run'; target: SenderTarget; trigger_text?: string; serial?: string
  messages: (SenderText | SenderAsset)[]
}
export type SenderTextSend = [index: number, start: number, end: number, text: string]
export type SenderResult = {
  request_id: string; status: 'queued' | 'running' | 'completed' | 'failed' | 'uncertain'
  steps: string[]; step_times_ms: (number | null)[]; items: string[]; screens?: number[]; trigger_text?: string
  generation_failed?: boolean
  trial_generation?: boolean
  trial_resumable?: boolean
  text_sends?: SenderTextSend[]
}

export function senderUuid(value: unknown) {
  if (typeof value !== 'string' || !UUID.test(value)) throw new ReaderError(422, '任务或附件编号无效')
  return value.toLowerCase()
}

function text(value: unknown, maximum: number, label: string, trim = false) {
  if (typeof value !== 'string') throw new ReaderError(422, `${label}无效`)
  const result = trim ? value.trim() : value
  if (!result.length || result.length > maximum) throw new ReaderError(422, `${label}无效`)
  return result
}

export function senderJob(raw: unknown): SenderJob {
  if (!record(raw) || raw.version !== 1 || (raw.mode !== 'send' && raw.mode !== 'dry_run') || !record(raw.target)
      || !Array.isArray(raw.messages) || !raw.messages.length || raw.messages.length > 20) {
    throw new ReaderError(422, '发送任务参数无效')
  }
  const kind = raw.target.kind
  if (kind !== 'contact' && kind !== 'group' && kind !== 'file_helper') throw new ReaderError(422, '收件人类型无效')
  const messages = raw.messages.map((value): SenderText | SenderAsset => {
    if (!record(value)) throw new ReaderError(422, '消息参数无效')
    if (value.type === 'image' || value.type === 'file') return { type: value.type, asset_id: senderUuid(value.asset_id) }
    if (value.type !== 'text') throw new ReaderError(422, '消息类型无效')
    const mention_position = value.mention_position ?? 'end'
    if (mention_position !== 'start' && mention_position !== 'end') throw new ReaderError(422, '成员提及位置无效')
    const members = value.mentions ?? []
    if (!Array.isArray(members) || members.length > 10) throw new ReaderError(422, '提及成员参数无效')
    if (members.length && kind !== 'group') throw new ReaderError(422, '@成员仅支持群聊')
    const mentions = members.map(value => {
      if (!record(value)) throw new ReaderError(422, '提及成员参数无效')
      return {
        group_nickname: text(value.group_nickname, 128, '群昵称', true),
        username: text(value.username, 128, '成员 ID', true),
        ...(value.remark ? { remark: text(value.remark, 128, '成员备注', true) } : {}),
      }
    })
    return { type: 'text', text: text(value.text, 256 * 1024, '消息正文'), mentions, mention_position }
  })
  return {
    version: 1, request_id: senderUuid(raw.request_id), mode: raw.mode,
    target: { kind, id: text(raw.target.id, 256, '收件人 ID'), name: text(raw.target.name, 256, '收件人名称') },
    ...(raw.trigger_text == null || raw.trigger_text === '' ? {} : { trigger_text: text(raw.trigger_text, 256 * 1024, '触发正文') }),
    ...(raw.serial == null || raw.serial === '' ? {} : { serial: text(raw.serial, 256, '设备编号', true) }),
    messages,
  }
}
