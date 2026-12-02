import { readerImageUrl } from './api'

export type ExportRange = 'day' | 'week' | 'month' | 'quarter' | 'all' | 'custom'
export type ExportFormat = 'txt' | 'html'

export interface ChatExport {
  id: string
  session_id: string
  session_name: string
  scope: string
  created_at: string
  format: ExportFormat
  status: 'queued' | 'running' | 'completed' | 'failed'
  count: number
  total_count: number | null
  missing_media: number
  path?: string
  error?: string
}

export function isChatExportPending(job: ChatExport) {
  return job.status === 'queued' || job.status === 'running'
}

export class ExportRequestError extends Error {
  readonly status: number

  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

async function exportResponse(path: string, options?: RequestInit) {
  const response = await fetch(readerImageUrl('/api/reader/exports/' + path), options)
  if (!response.ok) {
    const failure = await response.json().catch(() => null)
    const detail = typeof failure?.detail === 'string' ? failure.detail : '导出失败（HTTP ' + response.status + '）'
    throw new ExportRequestError(detail, response.status)
  }
  return response
}

export async function startChatExport(
  account: string, session: string, format: ExportFormat, range: ExportRange, start: string, end: string, signal: AbortSignal,
): Promise<ChatExport> {
  const body = { account_ref: account, session_id: session, format, range, ...(range === 'custom' ? { start, end } : {}) }
  const response = await exportResponse('chat', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal,
  })
  return response.json()
}

export async function getChatExport(id: string, account: string, signal: AbortSignal): Promise<ChatExport> {
  const query = new URLSearchParams({ account_ref: account })
  return (await exportResponse('chat/' + encodeURIComponent(id) + '?' + query, { signal })).json()
}

export async function listChatExports(account: string, signal: AbortSignal): Promise<ChatExport[]> {
  const query = new URLSearchParams({ account_ref: account })
  return (await exportResponse('chat?' + query, { signal })).json()
}

export function chatDownloadUrl(id: string, account: string) {
  const query = new URLSearchParams({ account_ref: account })
  return readerImageUrl('/api/reader/exports/chat/' + encodeURIComponent(id) + '/txt?' + query)
}

function rosterFilename(response: Response, group?: string) {
  const encoded = response.headers.get('Content-Disposition')?.match(/(?:^|;)\s*filename\*=utf-8''([^;]+)/i)?.[1]
  if (encoded) {
    try {
      const filename = decodeURIComponent(encoded.trim())
      if (filename) return filename
    } catch { /* Keep the default for an invalid header. */ }
  }
  return group ? '群成员.csv' : '联系人.csv'
}

export async function downloadRoster(account: string, group: string | undefined, signal: AbortSignal) {
  const query = new URLSearchParams({ account_ref: account })
  if (group) query.set('group_id', group)
  const response = await exportResponse((group ? 'group-members' : 'contacts') + '?' + query, { signal })
  const blob = await response.blob()
  if (signal.aborted) return
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = rosterFilename(response, group)
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}
