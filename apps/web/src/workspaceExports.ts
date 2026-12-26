import { readerImageUrl } from './api'

export type ExportRange = 'day' | 'week' | 'month' | 'quarter' | 'halfyear' | 'year' | 'all' | 'custom'
export type ExportFormat = 'txt' | 'html' | 'markdown'
export type AnnualPlanningStage = 'starting' | 'anchors' | 'positions' | 'windows' | 'references' | 'counting'

type MomentsImageProgress = {
  phase: 'scanning'
  scanned_posts: number
  total?: number | null
  checked?: number | null
} | {
  phase: 'downloading' | 'done'
  scanned_posts: number
  total: number
  cached: number
  unavailable: number
  to_download: number
  downloaded: number
  failed: number
  reused: number
  retrying?: number
}

export interface ChatExport {
  id: string
  kind?: 'chat' | 'moments' | 'roster' | 'annual'
  session_id: string
  session_name: string
  scope: string
  created_at: string
  request_id?: string
  run_id?: string
  format: ExportFormat | 'csv' | 'folder'
  status: 'queued' | 'running' | 'cancelling' | 'cancelled' | 'completed' | 'failed'
  can_cancel?: boolean
  count: number
  total_count: number | null
  processed_sessions?: number
  total_sessions?: number
  current_session?: string
  annual_progress?:
    | { phase: 'planning'; planned_sessions: number; planned_count: number; current_own: number; active_sessions?: number
        current_stage?: AnnualPlanningStage; current_checked?: number; current_total?: number; current_workers?: number }
    | { phase: 'writing'; session_count: number; session_total: number; active_sessions?: number }
  missing_media: number
  missing_media_unit?: 'image'
  image_progress?: MomentsImageProgress
  path?: string
  error?: string
}

interface ImageProgressDisplay {
  title: string
  remaining?: string
  detail?: string
  meter?: { value?: number; max: number }
}

const imageCount = new Intl.NumberFormat('zh-CN')

export function momentsImageProgress(job: ChatExport): ImageProgressDisplay | undefined {
  const progress = job.image_progress
  if (job.kind !== 'moments' || job.format !== 'html' || job.status === 'queued' || !progress) return

  if (progress.phase === 'scanning') {
    const scanning = job.status === 'running'
    const { checked, total } = progress
    if (checked != null && total != null && Number.isInteger(checked) && Number.isInteger(total)) {
      return {
        title: scanning ? '正在核对图片缓存' : '图片缓存核对未完成',
        detail: '已核对 ' + imageCount.format(checked) + ' / ' + imageCount.format(total) + ' 张',
        meter: total > 0 ? { value: checked, max: total } : undefined,
      }
    }
    return {
      title: scanning ? '正在统计需要下载的图片' : '图片统计未完成',
      detail: '已检查 ' + imageCount.format(progress.scanned_posts) + ' 条动态',
      meter: scanning ? { max: 1 } : undefined,
    }
  }

  if (!progress.total) return { title: '所选范围没有图片' }
  const details = ['共 ' + imageCount.format(progress.total) + ' 张图片']
  if (progress.cached) details.push('已缓存 ' + imageCount.format(progress.cached) + ' 张')
  if (progress.reused) details.push('下载时复用缓存 ' + imageCount.format(progress.reused) + ' 张')
  if (progress.retrying && job.status === 'running') details.push('重试中 ' + imageCount.format(progress.retrying) + ' 张')
  if (progress.failed) details.push('下载失败 ' + imageCount.format(progress.failed) + ' 张')
  if (progress.unavailable) details.push('缺少可用地址 ' + imageCount.format(progress.unavailable) + ' 张')
  if (!progress.to_download) {
    return {
      title: progress.cached === progress.total ? '全部图片已缓存' : '没有需要下载的图片',
      detail: details.join(' · '),
    }
  }

  const processed = progress.downloaded + progress.failed + progress.reused
  const remaining = progress.to_download - processed
  const stopped = ['cancelling', 'cancelled', 'failed'].includes(job.status)
  return {
    title: '已下载 ' + imageCount.format(progress.downloaded) + ' / ' + imageCount.format(progress.to_download) + ' 张',
    remaining: (stopped ? '未处理 ' : '剩余 ') + imageCount.format(remaining) + ' 张',
    detail: details.join(' · '),
    meter: { value: processed, max: progress.to_download },
  }
}

export function isChatExportPending(job: ChatExport) {
  return job.status === 'queued' || job.status === 'running' || job.status === 'cancelling'
}

export function canCancelChatExport(job: ChatExport) {
  return job.can_cancel === true && (job.status === 'queued' || job.status === 'running')
}

export class ExportRequestError extends Error {
  readonly status: number
  readonly requestId?: string

  constructor(message: string, status: number, requestId?: string) {
    super(message)
    this.status = status
    this.requestId = requestId
  }
}

export async function exportResponse(path: string, options?: RequestInit) {
  const response = await fetch(readerImageUrl('/api/reader/exports/' + path), options)
  if (!response.ok) {
    const failure = await response.json().catch(() => null)
    const detail = typeof failure?.detail === 'string' ? failure.detail : '导出失败（HTTP ' + response.status + '）'
    throw new ExportRequestError(detail, response.status, response.headers.get('X-Request-ID') || undefined)
  }
  return response
}

export async function startWorkspaceExport(
  account: string, session: string | null, format: ExportFormat, range: ExportRange, start: string, end: string, signal: AbortSignal,
): Promise<ChatExport> {
  const body = { account_ref: account, ...(session !== null ? { session_id: session } : {}), format, range, ...(range === 'custom' ? { start, end } : {}) }
  const response = await exportResponse(session === null ? 'moments' : 'chat', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal,
  })
  const job: ChatExport = await response.json()
  return { ...job, request_id: job.request_id || response.headers.get('X-Request-ID') || undefined }
}

export async function getChatExport(id: string, account: string, signal: AbortSignal): Promise<ChatExport> {
  const query = new URLSearchParams({ account_ref: account })
  return (await exportResponse('chat/' + encodeURIComponent(id) + '?' + query, { signal })).json()
}

export async function cancelChatExport(id: string, account: string): Promise<ChatExport> {
  const query = new URLSearchParams({ account_ref: account })
  return (await exportResponse('chat/' + encodeURIComponent(id) + '/cancel?' + query, { method: 'POST' })).json()
}

export async function listChatExports(account: string, signal: AbortSignal): Promise<ChatExport[]> {
  const query = new URLSearchParams({ account_ref: account })
  return (await exportResponse('chat?' + query, { signal })).json()
}

export const exportFileTypes = {
  markdown: { suffix: 'md', label: 'Markdown' },
  html: { suffix: 'zip', label: 'ZIP' },
  txt: { suffix: 'txt', label: 'TXT' },
  csv: { suffix: 'csv', label: 'CSV' },
  folder: { label: 'TXT 文件夹' },
}

export function exportDownloadUrl(job: Pick<ChatExport, 'id' | 'format'>, account: string) {
  if (job.format === 'folder') throw new Error('请在 DSH 工作台保存文件夹。')
  const query = new URLSearchParams({ account_ref: account })
  return readerImageUrl('/api/reader/exports/chat/' + encodeURIComponent(job.id) + '/' + exportFileTypes[job.format].suffix + '?' + query)
}

export async function submitRosterExport(account: string, group: string | undefined, signal: AbortSignal) {
  const response = await exportResponse('roster', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
    body: JSON.stringify({ account_ref: account, ...(group ? { group_id: group } : {}) }),
  })
  const job: ChatExport = await response.json()
  if (job.status !== 'completed' || job.format !== 'csv') throw new Error('名单导出尚未完成。')
  return job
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
