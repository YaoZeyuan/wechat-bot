import {
  Controller,
  BadRequestException,
  Get,
  GoneException,
  Inject,
  Injectable,
  Module,
  Query,
  Param,
  Res,
  type DynamicModule,
  type OnApplicationShutdown,
} from '@nestjs/common'
import { createHash, randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { appendFile, mkdir, open, rename, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { NextFunction, Request, Response } from 'express'
import { pino, type Logger } from 'pino'
import { serverDirectory } from '../paths.js'
import { BUSINESS_EVENT, BusinessLogReader } from './business-log-reader.js'
import { BusinessJournal, type BusinessJournalFilter } from './business-journal.js'
import type { AnnualQueryDetails } from '../exports/annual-query-monitor.js'
import { clipSqlField, type SqlReadTraceEvent } from './sql-trace.js'

const LOG_LIMIT = 5 * 1024 * 1024
const LOG_COPIES = 4
const LEVELS = ['debug', 'info', 'warning', 'error', 'critical']
const TRACE_ID = /^[a-f0-9]{32}$/
const MAX_RECENT_TRACES = 12
const MAX_TRACE_DETAIL_LENGTH = 2_000_000
const MAX_BLOCK_LENGTH = 240_000
const MAX_RECENT_EVENTS = 1_000
type TraceContext = { id: string; start: number; http: boolean; logger: RuntimeLogService }
const trace = new AsyncLocalStorage<TraceContext>()
const annualReadKeys = ['sessions', 'exact_sessions', 'coarse_sessions', 'mixed_sessions',
  'spans', 'coarseClusters', 'batches', 'scanned', 'written'] as const
const annualQueryOperations = ['owner_page', 'position_scan', 'window_neighbors', 'window_page', 'quote_lookup',
  'quote_context', 'window_count', 'transcript_page'] as const
export type AnnualReadMetrics = Record<(typeof annualReadKeys)[number], number>
const knownSteps = new Map([
  ['account_source', '确认读取账号'], ['message_query', '查询消息'],
  ['shard_query_decode', '分库查询与解码'], ['sender_profiles', '读取发送者资料'],
  ['verify_query_account', '核对查询账号'], ['media', '解析媒体'],
  ['avatar_links', '生成头像链接'], ['verify_response_account', '核对响应账号'],
  ['key_refresh', '准备账号密钥'],
  ['conversation_details', '读取会话详情'], ['conversation_list', '查询会话列表'],
  ['roster_contacts', '导出联系人'], ['roster_members', '导出群成员'],
  ['moments_query', '查询朋友圈动态'], ['moments_render', '整理动态及互动'],
])
const exportStages = { queued: '已排队', running: '开始导出', completed: '导出完成', cancelled: '导出已取消', failed: '导出失败' } as const
type ExportStage = keyof typeof exportStages
const businessPhases = { request: '开始调用', result: '调用完成', error: '调用失败' } as const
type BusinessPhase = keyof typeof businessPhases

type DetailBlock = { label: string; text: string }
type BusinessInput<T> = {
  operation: string
  source: string
  request?: readonly DetailBlock[]
  jobId?: string
  result?: (value: T) => readonly DetailBlock[]
  provider?: string
  model?: string
}

type TraceEntry = {
  id: string
  timestamp: string
  level: string
  module: string
  event: string
  stage: string
  summary: string
  failed: boolean
  http_status: number | null
  business_status: string | null
  http_request_id: string | null
  trace_id: string | null
  total_during_ms: number | null
  step_during_ms: number | null
  step?: string
  job_id: string | null
  model_request_id: null
  model: string | null
  provider: string | null
  delivery_id: null
  error_type: string | null
  duration_ms: number | null
  operation_id?: string
  payload_bytes?: number
  count?: number
  total_count?: number
  annual_read?: AnnualReadMetrics
  annual_query?: AnnualQueryDetails
  request_bytes?: number
  response_bytes?: number
  error_code?: string
}

type BusinessEntry = TraceEntry & { phase: BusinessPhase; operation: string; source: string }
type BusinessRecordingOptions = { operationId: string; durationMs?: number; journalOnly: boolean }

export function readBusinessSql<T>(sql: string, bindings: readonly unknown[], work: () => T,
  inspect: (result: T) => unknown) {
  const context = trace.getStore()
  return context ? context.logger.sqlQuery(context, sql, bindings, work, inspect) : work()
}

type LifecycleInput = {
  module: string
  event: string
  stage: string
  status?: string
  level?: 'debug' | 'warning'
  traceId?: string
  jobId?: string
  startedAt?: number
  durationMs?: number
  totalDurationMs?: number
  count?: number
  totalCount?: number
  annualRead?: AnnualReadMetrics
  annualQuery?: AnnualQueryDetails
  error?: unknown
}

function elapsedSince(start: number) {
  return Math.round((performance.now() - start) * 10) / 10
}

function traceFields(id: string): TraceEntry {
  return {
    id: randomUUID().replaceAll('-', ''), timestamp: new Date().toISOString(),
    level: 'info', module: 'HTTP 请求', event: 'http_request', stage: '请求',
    summary: '', failed: false, http_status: null, business_status: null,
    http_request_id: id, trace_id: id, duration_ms: null, step_during_ms: null,
    total_during_ms: null, job_id: null, model_request_id: null, model: null,
    provider: null, delivery_id: null, error_type: null,
  }
}

function safeIdentifier(value: unknown) {
  return typeof value === 'string' && value.length <= 120 && /^(?:[a-z0-9_.:-]+\/)*[a-z0-9_.:-]+$/i.test(value) ? value : null
}

function safeLabel(value: unknown) {
  return typeof value === 'string' && /^[\p{L}\p{N} _./·（）()-]{1,80}$/u.test(value) ? value : null
}

function safeJobId(value: unknown) {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(value) ? value : null
}

function safeCount(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function safeAnnualRead(value: unknown): AnnualReadMetrics | undefined {
  if (!value || typeof value !== 'object') return
  const metrics = {} as AnnualReadMetrics
  for (const key of annualReadKeys) {
    const count = safeCount(Reflect.get(value, key))
    if (count === undefined) return
    metrics[key] = count
  }
  return metrics
}

function safeAnnualQuery(value: unknown): AnnualQueryDetails | undefined {
  if (!value || typeof value !== 'object') return
  const operation = Reflect.get(value, 'operation')
  const sessionIndex = safeCount(Reflect.get(value, 'session_index'))
  const sessionTotal = safeCount(Reflect.get(value, 'session_total'))
  const queryIndex = safeCount(Reflect.get(value, 'query_index'))
  if (!annualQueryOperations.includes(operation) || !sessionIndex || !sessionTotal || sessionIndex > sessionTotal || !queryIndex) return
  return {
    operation, session_index: sessionIndex, session_total: sessionTotal, query_index: queryIndex,
    limit: safeCount(Reflect.get(value, 'limit')), ranges: safeCount(Reflect.get(value, 'ranges')), rows: safeCount(Reflect.get(value, 'rows')),
  }
}

function declaredBytes(value: unknown) {
  return typeof value === 'string' && /^\d{1,15}$/.test(value) ? safeCount(Number(value)) : safeCount(value)
}

function decodeBusiness(entry: TraceEntry, raw: Partial<BusinessEntry>): BusinessEntry {
  const phase = raw.phase!
  const operation = safeIdentifier(raw.operation) ?? 'business'
  const source = safeIdentifier(raw.source) ?? 'server'
  return {
    ...entry, phase, operation, source, event: operation + '.' + phase, module: source,
    stage: businessPhases[phase], summary: [source, entry.model, businessPhases[phase]].filter(Boolean).join(' · '),
    operation_id: typeof raw.operation_id === 'string' && TRACE_ID.test(raw.operation_id) ? raw.operation_id : undefined,
    business_status: phase === 'request' ? 'running' : phase === 'result' ? 'succeeded' : 'failed',
  }
}

function isBusiness(entry: TraceEntry): entry is BusinessEntry {
  return 'phase' in entry
}

function errorDetails(error: unknown) {
  const name = error instanceof Error ? safeIdentifier(error.constructor.name) : null
  const status = error instanceof Error && 'status' in error ? error.status
    : error instanceof Error ? Number(/^模型接口返回 HTTP (\d{3})$/.exec(error.message)?.[1]) : null
  const code = error instanceof Error && 'code' in error && typeof error.code === 'string'
    && /^(?:E[A-Z]{2,24}|(?:ERR|SQLITE)_[A-Z0-9_]{1,60})$/.test(error.code) ? error.code : undefined
  return { name: name ?? 'Error', code, status: typeof status === 'number' && status >= 400 && status <= 599 ? status : null }
}

export class BatchedRuntimeLog {
  readonly #logger: Logger
  #timer: ReturnType<typeof setTimeout> | undefined
  #pending: string[] = []
  readonly #writing = new Set<string[]>()
  #writes = Promise.resolve()
  #closed = false
  lastError: string | null = null

  constructor(readonly path: string, readonly batchSize = 1000, readonly intervalMs = 5000) {
    this.#logger = pino({
      base: null,
      level: 'debug',
      timestamp: false,
      formatters: { level: label => ({ level: label === 'warn' ? 'warning' : label === 'fatal' ? 'critical' : label }) },
    }, { write: (line: string) => this.enqueue(line) })
  }

  record(entry: TraceEntry) {
    if (this.#closed) return
    const { level, ...fields } = entry
    const method = level === 'warning' ? 'warn' : level === 'critical' ? 'fatal'
      : level === 'debug' || level === 'error' ? level : 'info'
    this.#logger[method](fields)
  }

  bufferedLines() {
    return [...this.#writing, this.#pending].flat()
  }

  private enqueue(line: string) {
    this.#pending.push(line)
    if (this.#pending.length >= this.batchSize) {
      this.startWrite()
    } else if (!this.#timer) {
      this.#timer = setTimeout(() => this.startWrite(), this.intervalMs)
      this.#timer.unref()
    }
  }

  private startWrite() {
    clearTimeout(this.#timer)
    this.#timer = undefined
    const batch = this.#pending
    this.#pending = []
    if (!batch.length) return
    this.#writing.add(batch)
    this.#writes = this.#writes.then(() => this.writeBatch(batch)).then(
      () => { this.lastError = null },
      () => { this.lastError = '运行日志写入失败，请检查数据目录和磁盘空间。' },
    ).finally(() => { this.#writing.delete(batch) })
  }

  private async writeBatch(batch: string[]) {
    await mkdir(dirname(this.path), { recursive: true })
    const payload = batch.join('')
    const size = await stat(this.path).then(file => file.size, error => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      return 0
    })
    if (size > 0 && size + Buffer.byteLength(payload) > LOG_LIMIT) {
      await rm(this.path + '.' + LOG_COPIES, { force: true })
      for (let copy = LOG_COPIES - 1; copy >= 0; copy--) {
        try {
          await rename(copy ? this.path + '.' + copy : this.path, this.path + '.' + (copy + 1))
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
      }
    }
    await appendFile(this.path, payload, 'utf8')
  }

  async close() {
    this.#closed = true
    this.startWrite()
    await this.#writes
  }
}

type SearchQuery = {
  source?: string; cursor?: string; start?: string; end?: string; level?: string
  module?: string; event?: string; trace_id?: string; reference?: string; operation_id?: string; failed_only?: string; limit?: string
}

function searchedTime(value: string | undefined): number | undefined {
  if (!value) return undefined
  const time = Date.parse(value)
  if (!/(?:Z|[+-]\d\d:\d\d)$/i.test(value) || !Number.isFinite(time)) {
    throw new BadRequestException('请指定有效的带时区时间范围')
  }
  return time
}

function decodeEntry(line: string): TraceEntry | undefined {
  try {
    const raw = JSON.parse(line)
    if (!raw || typeof raw !== 'object' || typeof raw.timestamp !== 'string'
        || !Number.isFinite(Date.parse(raw.timestamp)) || !LEVELS.includes(raw.level)) return
    const tr = [raw.trace_id, raw.http_request_id, raw.request_id].find(value => typeof value === 'string' && TRACE_ID.test(value))
    const result = { ...traceFields(tr ?? ''), timestamp: raw.timestamp, level: raw.level }
    result.id = /^[a-f0-9]{32}$/.test(raw.id) ? raw.id : createHash('sha256').update(line).digest('hex').slice(0, 32)
    result.trace_id = tr ?? null
    result.http_request_id = tr ?? null
    const longNumber = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : null
    result.total_during_ms = longNumber(raw.total_during_ms)
    result.step_during_ms = longNumber(raw.step_during_ms)
    result.duration_ms = longNumber(raw.duration_ms)
    result.http_status = longNumber(raw.http_status ?? raw.status)
    result.job_id = safeJobId(raw.job_id)
    result.failed = raw.failed === true || ['error', 'critical'].includes(result.level) || (result.http_status ?? 0) >= 400
    if (raw.event === 'business_operation' && Object.hasOwn(businessPhases, raw.phase) && tr) {
      result.http_request_id = raw.http_request_id === tr ? tr : null
      result.model = safeIdentifier(raw.model)
      result.provider = safeIdentifier(raw.provider)
      result.error_type = safeIdentifier(raw.error_type)
      return decodeBusiness(result, raw)
    } else if (raw.event === 'chat_history_step' && knownSteps.has(raw.step)) {
      result.http_request_id = raw.http_request_id === tr ? tr : null
      result.event = 'chat_history_step'
      result.module = '读取与监听'
      result.stage = '读取步骤'
      result.step = raw.step
      result.summary = knownSteps.get(raw.step)!
      result.business_status = safeIdentifier(raw.business_status)
      result.error_type = safeIdentifier(raw.error_type)
      result.count = safeCount(raw.count)
    } else if (raw.record_kind === 'lifecycle' && tr) {
      result.http_request_id = raw.http_request_id === tr ? tr : null
      result.event = safeIdentifier(raw.event) ?? 'runtime_event'
      result.module = safeLabel(raw.module) ?? '服务运行'
      result.stage = safeLabel(raw.stage) ?? '运行'
      result.summary = result.stage
      result.business_status = safeIdentifier(raw.business_status)
      result.error_type = safeIdentifier(raw.error_type)
      result.error_code = safeIdentifier(raw.error_code) ?? undefined
      result.count = safeCount(raw.count)
      if (result.event === 'annual_export_progress' || result.event === 'annual_export_query') {
        result.total_count = safeCount(raw.total_count)
      }
      if (result.event === 'annual_export_query') result.annual_query = safeAnnualQuery(raw.annual_query)
      if (result.event === 'annual_read_strategy') result.annual_read = safeAnnualRead(raw.annual_read)
    } else if (raw.event === 'http_request') {
      const method = /^(GET|POST|PUT|PATCH|DELETE|OPTIONS|HEAD)$/.test(raw.method) ? raw.method : ''
      const route = typeof raw.route === 'string' && /^\/(?:api(?:\/[a-z0-9_.{}:*\/-]+)?|mcp)$/i.test(raw.route)
        && raw.route.length < 124 ? raw.route : '<unmatched>'
      result.summary = [method, route].filter(Boolean).join(' ')
      result.business_status = safeIdentifier(raw.business_status)
      result.request_bytes = safeCount(raw.request_bytes)
      result.response_bytes = safeCount(raw.response_bytes)
    } else if (raw.event === 'export_job' && Object.hasOwn(exportStages, raw.business_status)) {
      const state = raw.business_status as ExportStage
      result.event = 'export_job'
      result.module = '导出'
      result.stage = exportStages[state]
      result.business_status = state
      result.summary = (raw.kind === 'moments' ? '朋友圈' : '聊天记录') + ' · ' + exportStages[state]
    } else {
      result.event = 'runtime_event'
      result.module = '服务运行'
      result.stage = '运行'
      result.summary = '服务运行事件'
    }
    return result
  } catch {
    return undefined
  }
}

@Injectable()
export class RuntimeLogService implements OnApplicationShutdown {
  readonly writer: BatchedRuntimeLog
  readonly business: BusinessLogReader
  readonly #recentBusiness = new Map<string, BusinessEntry>()
  readonly #details = new Map<string, { remaining: number; records: Map<string, Buffer> }>()
  readonly #journal: BusinessJournal<BusinessEntry>

  constructor(dataDir: string) {
    this.writer = new BatchedRuntimeLog(join(dataDir, 'logs', 'server.log'))
    this.business = new BusinessLogReader(join(dataDir, 'logs', 'business'))
    this.#journal = new BusinessJournal(join(dataDir, 'logs', 'node-business', 'index.sqlite'))
  }

  get recordingError() { return this.writer.lastError || this.#journal.lastError }

  readonly middleware = (req: Request, res: Response, next: NextFunction) => {
    const id = randomUUID().replaceAll('-', '')
    const start = performance.now()
    res.setHeader('X-Trace-ID', id)
    res.setHeader('X-Request-ID', id)
    const url = req.path
    if ((url.startsWith('/api/') || url === '/mcp') && !/^\/api\/runtime-logs(?:\/|$)/.test(url)) {
      const completed = () => {
        res.off('close', aborted)
        record(false)
      }
      const aborted = () => {
        res.off('finish', completed)
        record(true)
      }
      const record = (aborted: boolean) => {
        const duration = elapsedSince(start)
        const route = req.route?.path
        const status = aborted && !res.headersSent ? null : res.statusCode
        const entry = {
          ...traceFields(id), failed: aborted || (status ?? 0) >= 400,
          business_status: aborted ? 'aborted' : (status ?? 0) >= 400 ? 'failed' : 'completed',
          level: aborted ? 'warning' : (status ?? 0) >= 500 ? 'error' : 'info', http_status: status,
          duration_ms: duration, total_during_ms: duration,
        }
        this.writer.record(Object.assign(entry, {
          method: req.method, route: typeof route === 'string' ? route : '<unmatched>',
          request_bytes: declaredBytes(req.headers['content-length']),
          response_bytes: aborted ? undefined : declaredBytes(res.getHeader('Content-Length')),
        }))
      }
      res.once('finish', completed)
      res.once('close', aborted)
    }
    trace.run({ id, start, http: true, logger: this }, next)
  }

  currentTraceId() {
    return trace.getStore()?.id
  }

  withBusinessTrace<T>(action: () => T, options: { fresh?: boolean; traceId?: string } = {}): T {
    const context = trace.getStore()
    const id = options.traceId && TRACE_ID.test(options.traceId) ? options.traceId : undefined
    if (!options.fresh && context && (!id || id === context.id)) return action()
    return trace.run({ id: id ?? randomUUID().replaceAll('-', ''), start: performance.now(), http: false, logger: this }, action)
  }

  lifecycle(input: LifecycleInput) {
    const { traceId, error, startedAt, durationMs, totalDurationMs } = input
    const current = trace.getStore()
    const id = traceId && TRACE_ID.test(traceId) ? traceId : current?.id ?? randomUUID().replaceAll('-', '')
    const context = current?.id === id ? current : undefined
    const status = safeIdentifier(input.status) ?? (error === undefined ? 'completed' : 'failed')
    const failed = status === 'failed' || (error !== undefined && status !== 'cancelled')
    const failure = error === undefined ? undefined : errorDetails(error)
    const duration = durationMs !== undefined && Number.isFinite(durationMs) && durationMs >= 0
      ? durationMs : startedAt !== undefined ? elapsedSince(startedAt) : null
    const total = totalDurationMs !== undefined && Number.isFinite(totalDurationMs) && totalDurationMs >= 0
      ? totalDurationMs : context ? elapsedSince(context.start) : duration
    const entry = {
      ...traceFields(id), record_kind: 'lifecycle', event: safeIdentifier(input.event) ?? 'runtime_event',
      module: safeLabel(input.module) ?? '服务运行', stage: safeLabel(input.stage) ?? '运行',
      level: failed ? 'error' : status === 'uncertain' ? 'warning' : input.level ?? 'info', failed, business_status: status,
      http_request_id: context?.http ? id : null, job_id: safeJobId(input.jobId),
      step_during_ms: duration, duration_ms: duration, total_during_ms: total,
      error_type: failure?.name ?? null, error_code: failure?.code, http_status: failure?.status ?? null,
      count: safeCount(input.count),
      total_count: input.event === 'annual_export_progress' || input.event === 'annual_export_query'
        ? safeCount(input.totalCount) : undefined,
      annual_read: input.event === 'annual_read_strategy' ? safeAnnualRead(input.annualRead) : undefined,
      annual_query: input.event === 'annual_export_query' ? safeAnnualQuery(input.annualQuery) : undefined,
    }
    this.writer.record(entry)
  }

  model<T extends { answer: string; model: string }>(input: {
    source: string; provider: string; model: string; prompt: string; systemPrompt?: string; responseFormat?: string; jobId?: string
  }, action: () => Promise<T>): Promise<T> {
    const { source, provider, model, prompt, systemPrompt, responseFormat, jobId } = input
    const request: DetailBlock[] = [{ label: '输入消息', text: prompt }]
    if (systemPrompt) request.unshift({ label: '系统提示', text: systemPrompt })
    if (responseFormat) request.push({ label: '输出格式', text: responseFormat })
    return this.businessOperation({
      operation: 'model.complete', source, provider, model, jobId, request,
      result: value => [{ label: '模型输出', text: value.answer }],
    }, action)
  }

  businessOperation<T>(input: BusinessInput<T>, action: () => Promise<T>): Promise<T> {
    return this.withBusinessTrace(async () => {
      const context = trace.getStore()!
      const start = performance.now()
      const { request, record } = this.#businessRecorder(context, start, input)
      record(request, 'request', input.request)
      let result: T
      try {
        result = await action()
      } catch (error) {
        const failure = errorDetails(error)
        const message = [failure.name, failure.status === null ? null : 'HTTP ' + failure.status].filter(Boolean).join(' · ')
        record({ ...traceFields(context.id), level: 'error', failed: true, error_type: failure.name, http_status: failure.status },
          'error', [{ label: '错误', text: message }])
        throw error
      }
      let details: readonly DetailBlock[] | undefined
      try {
        details = input.result?.(result)
      } catch {
        // A diagnostic formatter must not alter a successful business response.
      }
      record(traceFields(context.id), 'result', details)
      return result
    })
  }

  #businessRecorder(context: TraceContext, start: number,
    { operation, source, jobId, provider, model }: Pick<BusinessInput<unknown>, 'operation' | 'source' | 'jobId' | 'provider' | 'model'>,
    options?: BusinessRecordingOptions) {
    const request = traceFields(context.id)
    const record = (entry: TraceEntry, phase: BusinessPhase, details?: readonly DetailBlock[]) => {
      const duration = phase === 'request' ? null : options?.durationMs ?? elapsedSince(start)
      const fields = {
        ...entry, event: 'business_operation', phase, operation_id: options?.operationId ?? request.id,
        operation: safeIdentifier(operation) ?? 'business', source: safeIdentifier(source) ?? 'server',
        http_request_id: context.http ? context.id : null, job_id: safeIdentifier(jobId),
        model: safeIdentifier(model), provider: safeIdentifier(provider),
        duration_ms: duration, step_during_ms: duration, total_during_ms: elapsedSince(context.start),
      }
      if (!options?.journalOnly) this.writer.record(fields)
      const event = decodeBusiness(fields, fields)
      this.#recentBusiness.set(entry.id, event)
      if (this.#recentBusiness.size > MAX_RECENT_EVENTS) {
        this.#recentBusiness.delete(this.#recentBusiness.keys().next().value!)
      }
      const payload = details?.length
        ? (options?.journalOnly ? Buffer.from(details.map(block => block.label + '\n' + block.text).join('\n\n'), 'utf8')
          : this.#rememberDetail(context.id, entry.id, details))
        : undefined
      this.#journal.add(event, payload)
    }
    return { request, record }
  }

  annualSql(traceId: string | undefined, jobId: string, scope: string, taskStartedAt: number, event: SqlReadTraceEvent) {
    if (!traceId || !TRACE_ID.test(traceId) || !safeJobId(jobId) ||
        !/^(?:plan|rank-(?:[1-9]|10)|session-[1-9]\d{0,5}\.(?:plan|write|anchors|(?:windows|references|positions)-[1-9]\d{0,5}|finish))$/.test(scope) ||
        !safeCount(event.sequence)) return
    const operationId = createHash('sha256').update(jobId + '\0' + scope + '\0' + event.sequence).digest('hex').slice(0, 32)
    const now = performance.now()
    const context: TraceContext = { id: traceId, http: false, logger: this,
      start: Number.isFinite(taskStartedAt) ? now - Math.max(0, Date.now() - taskStartedAt) : now }
    const durationMs = event.phase === 'request' ? undefined
      : Number.isFinite(event.durationMs) && event.durationMs >= 0 ? Math.round(event.durationMs * 10) / 10 : 0
    const { request, record } = this.#businessRecorder(context, now, {
      operation: 'sql.query', source: 'annual_export', jobId,
    }, { operationId, durationMs, journalOnly: true })
    const position = { label: '读取编号', text: scope + ' / ' + event.sequence }
    if (event.phase === 'request') {
      // Only configured business readers can send these events. No paths or connection settings are accepted here.
      const database = /^(?:message|contact|session)\/[a-z0-9_]+\.db$/i.test(event.database) ? event.database : '本机数据分库'
      record({ ...request, level: 'debug' }, 'request', [
        position, { label: '分库', text: database },
        { label: 'SQL', text: clipSqlField(event.sql) }, { label: '绑定参数', text: clipSqlField(event.bindings) },
      ])
      return
    }
    const rows = safeCount(event.rows)
    if (event.phase === 'error') {
      const code = /^SQLITE_[A-Z0-9_]+$/.test(event.errorCode ?? '') ? event.errorCode : undefined
      record({ ...request, level: 'error', failed: true, error_type: 'SqliteError', error_code: code }, 'error',
        [position, ...(code ? [{ label: '错误代码', text: code }] : [])])
      return
    }
    record({ ...request, level: 'debug', count: rows }, 'result', [
      position,
      { label: '返回摘要', text: rows === undefined ? '查询完成'
        : '已读取 ' + rows + ' 行' + (event.partial ? '（调用方提前结束读取）' : '') },
      ...(typeof event.result === 'string' ? [{ label: '原始返回', text: clipSqlField(event.result) }] : []),
    ])
  }

  sqlQuery<T>(context: TraceContext, sql: string, bindings: readonly unknown[], work: () => T,
    inspect: (result: T) => unknown) {
    const { request, record } = this.#businessRecorder(context, performance.now(), { operation: 'sql.query', source: 'reader' })
    const json = (value: unknown) => JSON.stringify(value, (_key, entry) => typeof entry === 'bigint' ? entry.toString() : entry)
    record(request, 'request', [{ label: 'SQL', text: clipSqlField(sql.trim()) }, { label: '参数', text: clipSqlField(json(bindings)) }])
    let result: T
    try { result = work() }
    catch (error) {
      const failure = errorDetails(error)
      record({ ...traceFields(context.id), failed: true, level: 'error', error_type: failure.name }, 'error')
      throw error
    }
    let details: DetailBlock[] | undefined
    try { details = [{ label: '查询结果', text: clipSqlField(json(inspect(result))) }] } catch { /* Diagnostics never block a read. */ }
    record(traceFields(context.id), 'result', details)
    return result
  }

  #rememberDetail(traceId: string, eventId: string, blocks: readonly DetailBlock[]) {
    const existing = this.#details.get(traceId)
    const details = existing ?? { remaining: MAX_TRACE_DETAIL_LENGTH, records: new Map<string, Buffer>() }
    const captured: string[] = []
    for (const { label, text } of blocks) {
      if (!text || typeof text !== 'string') continue
      const title = label.slice(0, 120)
      const size = Math.min(MAX_BLOCK_LENGTH, text.length, details.remaining - title.length - 80)
      if (size <= 0) break
      const content = text.slice(0, size)
      const block = `${title}\n${content}${size < text.length ? '\n［详情已截断］' : ''}`
      captured.push(block)
      details.remaining -= block.length + 2
    }
    if (!captured.length) return
    const payload = Buffer.from(captured.join('\n\n'), 'utf8')
    details.records.set(eventId, payload)
    this.#details.set(traceId, details)
    if (this.#details.size > MAX_RECENT_TRACES) this.#details.delete(this.#details.keys().next().value!)
    return payload
  }

  #payloadFor(event: TraceEntry) {
    return (event.trace_id ? this.#details.get(event.trace_id)?.records.get(event.id) : undefined) ?? this.#journal.detail(event.id)
  }

  payload(event: TraceEntry, offset: number, limit: number) {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 4 || limit > 262_144) {
      throw new BadRequestException('业务事件分页参数无效')
    }
    const data = this.#payloadFor(event)
    if (!data) throw new GoneException('业务详情已过期，仍可查看保留的事件摘要')
    if (offset > data.length) throw new BadRequestException('分页位置超出日志长度')
    const end = Math.min(data.length, offset + limit)
    try {
      const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
      const text = decoder.decode(data.subarray(offset, end), { stream: end < data.length })
      const next = offset + Buffer.byteLength(text)
      return { text, next_offset: next < data.length ? next : null, total_bytes: data.length }
    } catch {
      throw new BadRequestException('分页位置无效，请使用上页返回的字节偏移')
    }
  }

  step(name: string, start: number, options: { failed?: boolean; error?: unknown; count?: number } = {}) {
    const ctx = trace.getStore()
    const label = knownSteps.get(name)
    if (!ctx || !label) return
    const failure = options.failed ? errorDetails(options.error) : undefined
    this.writer.record({
      ...traceFields(ctx.id), module: '读取与监听', event: 'chat_history_step', stage: '读取步骤',
      http_request_id: ctx.http ? ctx.id : null, level: failure ? 'error' : 'info', failed: !!failure,
      business_status: failure ? 'failed' : 'completed', error_type: failure?.name ?? null, http_status: failure?.status ?? null,
      count: safeCount(options.count),
      summary: label, step: name, step_during_ms: elapsedSince(start), total_during_ms: elapsedSince(ctx.start),
    })
  }

  readStep<T>(name: string, action: () => T, count?: (value: T) => number) {
    const start = performance.now()
    try {
      const result = action()
      this.step(name, start, { count: count?.(result) })
      return result
    } catch (error) {
      this.step(name, start, { failed: true, error })
      throw error
    }
  }

  exportJob(id: string | undefined, jobId: string, kind: 'chat' | 'moments' | 'roster', state: ExportStage, createdAt: string) {
    if (!id || !/^[0-9a-f]{32}$/.test(id)) return
    const duration = Math.max(0, Date.now() - Date.parse(createdAt))
    this.writer.record(Object.assign(traceFields(id), {
      event: 'export_job', level: state === 'failed' ? 'error' : 'info',
      kind, job_id: jobId, business_status: state,
      total_during_ms: Number.isFinite(duration) ? duration : null,
    }))
  }

  async events(filter: BusinessJournalFilter = {}) {
    const collected: TraceEntry[] = []
    const reference = filter.reference ? JSON.stringify(filter.reference) : undefined
    const operation = filter.operationId ? JSON.stringify(filter.operationId) : undefined
    const collectLine = (line: string) => {
      if ((reference && !line.includes(reference)) || (operation && !line.includes(operation))) return
      const entry = decodeEntry(line)
      if (entry) collected.push(entry)
    }
    // Include entries waiting for the disk batch so the task log and its
    // on-screen progress do not differ for the duration of the flush interval.
    for (const line of this.writer.bufferedLines().reverse()) collectLine(line)
    for (let copy = 0; copy <= LOG_COPIES; copy++) {
      const path = copy ? this.writer.path + '.' + copy : this.writer.path
      const fd = await open(path, 'r').catch(error => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        return undefined
      })
      if (!fd) continue
      try {
        const { size } = await fd.stat()
        const length = Math.min(size, 6 * 1024 * 1024)
        if (!length) continue
        const tail = Buffer.alloc(length)
        const { bytesRead } = await fd.read(tail, 0, length, size - length)
        const lines = tail.subarray(0, bytesRead).toString('utf8').split('\n')
        if (size > length) lines.shift()
        lines.pop()
        for (const line of lines.reverse()) collectLine(line)
      } finally {
        await fd.close()
      }
    }
    const events = new Map(collected.map(event => [event.id, event]))
    for (const event of this.#journal.events(filter)) events.set(event.id, event)
    for (const event of Array.from(this.#recentBusiness.values()).reverse()) {
      if ((filter.id && event.id !== filter.id) || (filter.traceId && event.trace_id !== filter.traceId) ||
          (filter.reference && event.job_id !== filter.reference && event.trace_id !== filter.reference) ||
          (filter.operationId && event.operation_id !== filter.operationId)) continue
      if (!events.has(event.id)) events.set(event.id, event)
    }
    return [...events.values()].sort((first, second) => second.timestamp.localeCompare(first.timestamp)).map(event => {
      const bytes = event.payload_bytes ?? this.#journal.pendingBytes(event.id)
      return bytes === undefined ? event : { ...event, payload_bytes: bytes }
    })
  }

  onApplicationShutdown() {
    this.#journal.close()
    return this.writer.close()
  }
}

@Controller('api/runtime-logs')
class RuntimeLogController {
  constructor(@Inject(RuntimeLogService) private readonly logs: RuntimeLogService) {}

  @Get()
  async list(@Query() query: SearchQuery, @Res({ passthrough: true }) res: Response) {
    res.setHeader('Cache-Control', 'no-store')
    if (Object.values(query).some(value => typeof value !== 'string')) {
      throw new BadRequestException('运行日志查询参数无效')
    }
    const limit = Number(query.limit ?? 50)
    const start = searchedTime(query.start)
    const end = searchedTime(query.end)
    if (!Number.isInteger(limit) || limit < 1 || limit > 100 || (start != null && end != null && start > end)
        || (query.level && !LEVELS.includes(query.level)) || (query.trace_id && !TRACE_ID.test(query.trace_id))
        || (query.operation_id && !TRACE_ID.test(query.operation_id))) {
      throw new BadRequestException('运行日志查询参数无效')
    }
    if (query.source && !['system', 'business'].includes(query.source)) throw new BadRequestException('不支持此日志来源')
    const business = query.source === 'business'
    const events = await this.logs.events(business ? {
      cursor: query.cursor, start, end, traceId: query.trace_id, reference: query.reference,
      operationId: query.operation_id,
      event: query.event, module: query.module, level: query.level, failedOnly: ['true', '1'].includes(query.failed_only ?? ''),
    } : { reference: query.reference })
    const sourceEvents = events.filter(event => isBusiness(event) === business)
    if (business && !query.operation_id && (!sourceEvents.length && !query.cursor || query.cursor && BUSINESS_EVENT.test(query.cursor))) {
      return this.logs.business.list({
        cursor: query.cursor, limit, start, end, level: query.level, module: query.module, event: query.event,
        reference: query.trace_id || query.reference, failedOnly: ['true', '1'].includes(query.failed_only ?? ''),
      })
    }
    const offset = query.cursor ? sourceEvents.findIndex(event => event.id === query.cursor) + 1 : 0
    if (query.cursor && !offset) throw new GoneException('对应日志已轮转清理')
    const lowerModule = query.module?.toLowerCase() ?? ''
    const lowerEvent = query.event?.toLowerCase() ?? ''
    const matches = sourceEvents.slice(offset).filter(event => {
      const time = Date.parse(event.timestamp)
      return (start == null || time >= start) && (end == null || time <= end)
        && (!query.trace_id || event.trace_id === query.trace_id) && (!query.level || event.level === query.level)
        && (!query.reference || event.trace_id === query.reference || event.job_id === query.reference)
        && (!query.operation_id || event.operation_id === query.operation_id)
        && (!['true', '1'].includes(query.failed_only ?? '') || event.failed)
        && event.module.toLowerCase().includes(lowerModule) && event.event.toLowerCase().includes(lowerEvent)
    })
    return { items: matches.slice(0, limit), next_cursor: matches.length > limit ? matches[limit - 1]!.id : null,
      recording_error: this.logs.recordingError }
  }

  @Get(':id')
  async detail(@Param('id') id: string, @Res({ passthrough: true }) res: Response) {
    res.setHeader('Cache-Control', 'no-store')
    const repository_path = serverDirectory
    if (BUSINESS_EVENT.test(id)) return { ...this.logs.business.detail(id), repository_path }
    const events = await this.logs.events({ id })
    const event = events.find(candidate => candidate.id === id)
    if (!event) throw new GoneException('对应日志已轮转清理')
    const related = event.trace_id ? await this.logs.events({
      traceId: event.trace_id,
      operationId: isBusiness(event) && event.operation === 'sql.query' ? event.operation_id : undefined,
    }) : []
    return {
      event, repository_path,
      related: related.filter(candidate => candidate.id !== id && candidate.trace_id === event.trace_id).slice(0, 20),
      recording_error: this.logs.recordingError,
    }
  }

  @Get('runs/:id')
  async run(@Param('id') id: string, @Query('cursor') cursor: string | undefined, @Query('limit') rawLimit: string | undefined,
    @Res({ passthrough: true }) res: Response) {
    res.setHeader('Cache-Control', 'no-store')
    const limit = Number(rawLimit ?? 50)
    if (!TRACE_ID.test(id) || !Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new BadRequestException('业务日志分页参数无效')
    }
    const items = (await this.logs.events({ traceId: id, cursor, ascending: true }))
      .filter(event => isBusiness(event) && event.trace_id === id).reverse()
    if (!items.length) return { run_id: id, ...this.logs.business.list({ runId: id, limit, cursor }) }
    const offset = cursor ? items.findIndex(event => event.id === cursor) + 1 : 0
    if (cursor && !offset) throw new GoneException('对应日志已轮转清理')
    const page = items.slice(offset, offset + limit)
    return { run_id: id, items: page, next_cursor: offset + limit < items.length ? page.at(-1)!.id : null }
  }

  @Get(':id/payload')
  async payload(@Param('id') id: string, @Query('offset') offset: string | undefined, @Query('limit') limit: string | undefined,
    @Res({ passthrough: true }) res: Response) {
    res.setHeader('Cache-Control', 'no-store')
    const start = Number(offset ?? 0)
    const length = Number(limit ?? 65536)
    if (BUSINESS_EVENT.test(id)) return this.logs.business.payload(id, start, length)
    if (!TRACE_ID.test(id)) throw new BadRequestException('业务事件编号无效')
    const event = (await this.logs.events({ id })).find(candidate => candidate.id === id && isBusiness(candidate))
    if (!event) throw new GoneException('对应日志已轮转清理')
    return this.logs.payload(event, start, length)
  }
}

@Module({ controllers: [RuntimeLogController] })
export class RuntimeLogsModule {
  static withService(logs: RuntimeLogService): DynamicModule {
    return {
      module: RuntimeLogsModule,
      providers: [{ provide: RuntimeLogService, useValue: logs }],
      exports: [RuntimeLogService],
    }
  }
}
