export interface RuntimeLogEvent {
  id: string
  timestamp: string | null
  level: string
  module: string
  event: string
  stage: string
  summary: string
  failed: boolean
  http_status: number | null
  business_status: string | null
  http_request_id: string | null
  job_id: string | null
  model_request_id: string | null
  model: string | null
  provider: string | null
  delivery_id: number | null
  error_type: string | null
  duration_ms: number | null
  run_id?: string
  operation_id?: string
  payload_bytes?: number
}

export interface RuntimeLogPage {
  items: RuntimeLogEvent[]
  next_cursor: string | null
  recording_error?: string | null
}

export interface RuntimeLogDetail {
  event: RuntimeLogEvent
  repository_path: string
  related: RuntimeLogEvent[]
  recording_error?: string | null
}

export function eventReferences(event: RuntimeLogEvent) {
  const refs: { label: string; value: string }[] = []
  if (event.http_request_id) refs.push({ label: 'HTTP 请求', value: event.http_request_id })
  if (event.job_id) refs.push({ label: '发送任务', value: event.job_id })
  if (event.model_request_id) refs.push({ label: '模型调用', value: event.model_request_id })
  if (event.delivery_id != null) refs.push({ label: '规则投递', value: String(event.delivery_id) })
  if (event.run_id) refs.push({ label: '业务运行', value: event.run_id })
  if (event.operation_id) refs.push({ label: '业务步骤', value: event.operation_id })
  return refs
}

export function diagnosticPrompt(detail: RuntimeLogDetail, pageUrl: string, jsonUrl: string) {
  const e = detail.event
  const rawUrls = e.run_id && jsonUrl.includes('/runtime-logs/')
    ? [
      ...(e.payload_bytes != null ? ['此事件原文 ' + jsonUrl + '/payload'] : []),
      '本次运行的事件列表 ' + jsonUrl.replace(/\/[^/]+$/, '/runs/' + e.run_id),
      '按事件 ID 打开原文。原文存在下一页时，将 next_offset 作为 offset 继续读取。运行事件列表用 next_cursor 分页。',
    ]
    : []
  const facts = [
    e.timestamp || '时间未知', e.module, e.stage, e.event, e.summary, e.provider, e.model, e.error_type, e.business_status,
    e.http_status != null && 'HTTP ' + e.http_status,
    e.duration_ms != null && e.duration_ms + ' ms',
  ].filter(Boolean).join(' · ')
  return [
    '请在本机仓库 ' + detail.repository_path + ' 排查这一次故障。',
    '事件页面 ' + pageUrl,
    '只读 JSON ' + jsonUrl,
    ...rawUrls,
    '工作台记录 ' + facts,
    ...eventReferences(e).map(ref => ref.label + '编号 ' + ref.value),
    '请先核对该事件和有关联编号的步骤。若链接已过期，请用上述摘要说明证据缺口。',
    '如果是代码缺陷，请修复并用测试输入运行针对性回归。如果是配置或外部服务问题，请给出原因和恢复办法。请回报证据、改动和验证结果。',
  ].join('\n')
}
