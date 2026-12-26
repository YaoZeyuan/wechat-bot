interface AnnualQuery {
  operation: 'owner_page' | 'position_scan' | 'window_neighbors' | 'window_page' | 'quote_lookup' | 'quote_context' | 'window_count' | 'transcript_page'
  session_index: number
  session_total: number
  query_index: number
  limit?: number
  ranges?: number
  rows?: number
}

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
  total_count?: number
  annual_read?: Partial<Record<string, number>>
  annual_query?: AnnualQuery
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

const annualReadLabels: ReadonlyArray<[string, string]> = [
  ['sessions', '已统计会话'],
  ['exact_sessions', '仅按范围读取'],
  ['coarse_sessions', '仅顺序批读'],
  ['mixed_sessions', '混合读取'],
  ['spans', '合并后的范围数'],
  ['coarseClusters', '使用顺序批读的区间'],
  ['batches', '查询批次'],
  ['scanned', '读入消息数'],
  ['written', '命中消息数'],
]

export function annualReadDetails(event: RuntimeLogEvent) {
  const metrics = event.annual_read
  if (!metrics) return []
  return annualReadLabels.flatMap(([key, label]) => metrics[key] == null ? [] : [{ label, value: metrics[key] }])
}

export function eventCount(event: RuntimeLogEvent) {
  if (event.count == null) return
  return (event.event === 'annual_export_progress' || event.event === 'annual_export_query') && event.total_count != null
    ? event.count + ' / ' + event.total_count : String(event.count)
}

const queryOperations: Record<AnnualQuery['operation'], string> = {
  owner_page: '分页读取本人发言',
  position_scan: '读取分库消息位置',
  window_neighbors: '查询前 30 分钟内最近消息',
  window_page: '分页读取对话窗口',
  quote_lookup: '定位被引用消息',
  quote_context: '读取引用前后文',
  window_count: '统计各范围内的消息数',
  transcript_page: '分页读取待写入 TXT 的消息',
}

export function annualQueryDetails(event: RuntimeLogEvent) {
  const query = event.event === 'annual_export_query' ? event.annual_query : undefined
  if (!query) return []
  return [
    { label: '读取操作', value: queryOperations[query.operation] + '（' + query.operation + '）' },
    { label: '会话次序', value: query.session_index + ' / ' + query.session_total },
    { label: '会话内查询次数', value: query.query_index },
    ...(query.limit != null ? [{ label: '读取上限', value: query.limit + ' 条' }] : []),
    ...(query.ranges != null ? [{ label: '查询范围数', value: query.ranges + ' 段' }] : []),
    ...(query.rows != null ? [{ label: '实际返回条数', value: query.rows }] : []),
  ]
}

export function formatAnnualDuration(ms: number) {
  if (ms < 1000) return ms + ' ms'
  const minutes = Math.floor(ms / 60_000)
  const seconds = Math.floor(ms % 60_000 / 100) / 10
  return (minutes ? minutes + ' 分 ' : '') + seconds + ' 秒'
}

export function annualEventTiming(event: RuntimeLogEvent) {
  const ms = event.step_during_ms
  if (ms == null) return
  const label = event.event === 'annual_export_query'
    ? (event.business_status === 'running' ? '已等待' : event.business_status === 'failed' ? '失败前耗时' : '读取耗时')
    : event.event === 'annual_export_progress' && /^(仍在等待|暂无新进度)/.test(event.stage) ? '无新进度' : undefined
  if (label) return { label, value: formatAnnualDuration(ms), ms }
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
  const timing = annualEventTiming(e)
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
    e.count != null && '处理数量 ' + eventCount(e),
    !timing && e.duration_ms != null && e.duration_ms + ' ms',
    e.step && '步骤 ' + e.step,
    timing ? timing.label + ' ' + timing.ms + ' ms' : e.step_during_ms != null && '单步 ' + e.step_during_ms + ' ms',
    e.total_during_ms != null && '累计 ' + e.total_during_ms + ' ms',
    ...annualQueryDetails(e).map(metric => metric.label + ' ' + metric.value),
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
