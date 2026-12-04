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
  trace_id?: string | null
  step?: string | null
  step_during_ms?: number | null
  total_during_ms?: number | null
  job_id: string | null
  model_request_id: string | null
  model: string | null
  provider: string | null
  delivery_id: number | null
  error_type: string | null
  error_code?: string
  count?: number
  request_bytes?: number
  response_bytes?: number
  duration_ms: number | null
  run_id?: string
  operation_id?: string
  phase?: 'request' | 'result' | 'error'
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
  const trace = event.trace_id || event.http_request_id
  if (trace) refs.push({ label: 'trace_id', value: trace })
  if (event.job_id) refs.push({ label: 'job_id', value: event.job_id })
  return refs
}

export function diagnosticPrompt(detail: RuntimeLogDetail, pageUrl: string, jsonUrl: string) {
  const e = detail.event
  const trace = e.trace_id || e.http_request_id
  const rawUrls = e.payload_bytes != null && jsonUrl.includes('/runtime-logs/')
    ? [
      '此事件详情 ' + jsonUrl + '/payload',
      '详情存在下一页时，将 next_offset 作为 offset 继续读取。',
    ]
    : []
  const facts = [
    e.timestamp || '时间未知', e.module, e.stage, e.event, e.summary, e.provider, e.model, e.error_type, e.business_status,
    e.http_status != null && 'HTTP ' + e.http_status,
    e.error_code,
    e.count != null && '处理数量 ' + e.count,
    e.duration_ms != null && e.duration_ms + ' ms',
    e.step && '步骤 ' + e.step,
    e.step_during_ms != null && '单步 ' + e.step_during_ms + ' ms',
    e.total_during_ms != null && '累计 ' + e.total_during_ms + ' ms',
  ].filter(Boolean).join(' · ')
  return [
    '请在本机仓库 ' + detail.repository_path + ' 排查这一次故障。',
    '事件页面 ' + pageUrl,
    '只读 JSON ' + jsonUrl,
    ...(trace ? ['同链路运行日志 ' + jsonUrl.replace(/\/[^/]+$/, '') + '?trace_id=' + encodeURIComponent(trace),
      '同链路列表用 next_cursor 分页。请关联相同 trace_id 的请求和后台步骤。'] : []),
    ...rawUrls,
    '工作台记录 ' + facts,
    ...eventReferences(e).map(ref => ref.label + ' ' + ref.value),
    '请先核对该事件和有关联编号的步骤。若链接已过期，请用上述摘要说明证据缺口。',
    '如果是代码缺陷，请修复并用测试输入运行针对性回归。如果是配置或外部服务问题，请给出原因和恢复办法。请回报证据、改动和验证结果。',
  ].join('\n')
}
