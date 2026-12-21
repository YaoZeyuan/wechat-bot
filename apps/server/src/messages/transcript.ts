import type { SqlcipherReader } from '../reader/sqlcipher-reader.js'
import type { Forwarded } from './message-structured.js'
import { record } from '../shared/input.js'

type Message = ReturnType<SqlcipherReader['history']>['items'][number]

export function messageText(row: Message) {
  return row.text || ('file_name' in row ? String(row.file_name ?? '') : '')
    || ('link' in row && record(row.link) ? String(row.link.title ?? '') : '')
    || `[${row.message_label || '非文本消息'}]`
}

export function messageAuthor(row: Message) {
  if (row.is_system_notice) return '系统消息'
  const sender = row.sender
  return ('group_nickname' in sender ? sender.group_nickname : '')
    || ('original_name' in sender ? sender.original_name : '') || sender.display_name || '未知成员'
}

export function summaryMessage(row: Message) {
  const stamp = new Date(row.timestampMs + 8 * 3600 * 1000).toISOString().slice(0, 19).replace('T', ' ')
  return `### ${messageAuthor(row)} · ${stamp}\n\n${transcriptDetails(row)}\n`
}

function forwardedTranscript(entries: Forwarded[], indentation = ''): string {
  return entries.map(item => {
    const header = [item.sender, item.time].filter(Boolean).join(' · ')
    const quoted = item.quotes.map(quote => `> ${[quote.sender, quote.text].filter(Boolean).join('：')}`)
    const url = item.url && !item.text.includes(item.url) ? `<${item.url}>` : ''
    const block = [header, item.text, url, ...quoted].filter(Boolean).join('\n')
      .split('\n').map(line => indentation + line).join('\n')
    return item.forwarded?.length ? block + '\n' + forwardedTranscript(item.forwarded, indentation + '  ') : block
  }).filter(Boolean).join('\n\n')
}

export function transcriptDetails(row: Message) {
  if (row.articles?.length) {
    return row.articles.map(({ title, description, url }) =>
      [title, description !== title && description, url && `<${url}>`].filter(Boolean).join('\n')).join('\n\n')
  }
  const text = messageText(row)
  const detail = 'link' in row && record(row.link)
    ? [`[链接] ${row.link.title || '网页链接'}`, '', String(row.link.description ?? ''), '', `<${row.link.url}>`].join('\n')
    : 'file_name' in row && row.file_name ? `[文件] ${row.file_name}`
      : row.message_label && row.text ? `[${row.message_label}] ${text}` : text
  const quotes = row.quotes.slice(0, 3).flatMap((item, index) => {
    const label = item.sender ? item.sender + '：' : ''
    const marker = '>'.repeat(index + 1)
    return (label + item.text).split('\n').map(line => `${marker} ${line}`)
  }).join('\n')
  const forwarded = forwardedTranscript(row.forwarded ?? [])
  return [detail, quotes, forwarded].filter(Boolean).join('\n\n')
}
