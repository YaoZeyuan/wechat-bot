import { exportResponse, type ChatExport } from './workspaceExports'

export type AnnualRange = number | 'last365'
export type AnnualSession = { id: string; name: string; kind: 'private' | 'group'; count: number }
export type AnnualPreview = {
  id: string
  status: 'queued' | 'running' | 'completed' | 'failed'
  checked: number
  total: number
  session_total?: number
  scope?: string
  sessions?: AnnualSession[]
  error?: string
}

async function post(path: string, payload: object, signal: AbortSignal) {
  return exportResponse(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload), signal,
  })
}

export async function startAnnualPreview(account: string, time: AnnualRange, signal: AbortSignal): Promise<AnnualPreview> {
  const scope = time === 'last365' ? { range: time } : { year: time }
  return (await post('annual/preview', { account_ref: account, ...scope }, signal)).json()
}

export async function getAnnualPreview(account: string, id: string, signal: AbortSignal): Promise<AnnualPreview> {
  const query = new URLSearchParams({ account_ref: account })
  return (await exportResponse('annual/preview/' + encodeURIComponent(id) + '?' + query, { signal })).json()
}

export async function startAnnualExport(
  account: string, preview: string, sessions: string[], signal: AbortSignal, time?: AnnualRange,
): Promise<ChatExport> {
  const scope = time === 'last365' ? { range: time } : time === undefined ? {} : { year: time }
  return (await post('annual', { account_ref: account, preview_id: preview, session_ids: sessions, ...scope }, signal)).json()
}
