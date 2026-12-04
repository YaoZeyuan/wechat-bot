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
  type INestApplication,
  type OnApplicationShutdown,
} from '@nestjs/common'
import { createHash, randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { appendFile, mkdir, open, rename, rm, stat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import type { NextFunction, Request, Response } from 'express'
import { BUSINESS_EVENT, BusinessLogReader } from './business-log-reader.js'

const LOG_LIMIT = 5 * 1024 * 1024
const LOG_COPIES = 4
const LEVELS = ['debug', 'info', 'warning', 'error', 'critical']
const trace = new AsyncLocalStorage<{ id: string; start: number }>()
const knownSteps = new Map([
  ['account_source', '确认读取账号'], ['message_query', '查询消息'],
  ['shard_query_decode', '分库查询与解码'], ['sender_profiles', '读取发送者资料'],
  ['verify_query_account', '核对查询账号'], ['media', '解析媒体'],
  ['avatar_links', '生成头像链接'], ['verify_response_account', '核对响应账号'],
  ['key_refresh', '准备账号密钥'],
])
const exportStages = { queued: '已排队', running: '开始导出', completed: '导出完成', cancelled: '导出已取消', failed: '导出失败' } as const
type ExportStage = keyof typeof exportStages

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
  model: null
  provider: null
  delivery_id: null
  error_type: null
  duration_ms: number | null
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

export class BatchedRuntimeLog {
  #timer: ReturnType<typeof setTimeout> | undefined
  #pending: string[] = []
  #writes = Promise.resolve()
  #closed = false
  lastError: string | null = null

  constructor(readonly path: string, readonly batchSize = 1000, readonly intervalMs = 5000) {}

  record(entry: TraceEntry) {
    if (this.#closed) return
    this.#pending.push(JSON.stringify(entry) + '\n')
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
    this.#writes = this.#writes.then(() => this.writeBatch(batch)).then(
      () => { this.lastError = null },
      () => { this.lastError = '运行日志写入失败，请检查数据目录和磁盘空间。' },
    )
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
  module?: string; event?: string; trace_id?: string; reference?: string; failed_only?: string; limit?: string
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
    const tr = [raw.trace_id, raw.http_request_id, raw.request_id].find(value => /^[0-9a-f]{32}$/.test(value))
    const result = { ...traceFields(tr ?? ''), timestamp: raw.timestamp, level: raw.level }
    result.id = /^[a-f0-9]{32}$/.test(raw.id) ? raw.id : createHash('sha256').update(line).digest('hex').slice(0, 32)
    result.trace_id = tr ?? null
    result.http_request_id = tr ?? null
    const longNumber = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : null
    result.total_during_ms = longNumber(raw.total_during_ms)
    result.step_during_ms = longNumber(raw.step_during_ms)
    result.duration_ms = longNumber(raw.duration_ms)
    result.http_status = longNumber(raw.http_status ?? raw.status)
    result.job_id = typeof raw.job_id === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(raw.job_id) ? raw.job_id : null
    result.failed = ['error', 'critical'].includes(result.level) || (result.http_status ?? 0) >= 400
    if (raw.event === 'chat_history_step' && knownSteps.has(raw.step)) {
      result.event = 'chat_history_step'
      result.module = '读取与监听'
      result.stage = '读取步骤'
      result.step = raw.step
      result.summary = knownSteps.get(raw.step)!
    } else if (raw.event === 'http_request') {
      const method = /^(GET|POST|PUT|PATCH|DELETE|OPTIONS|HEAD)$/.test(raw.method) ? raw.method : ''
      const route = typeof raw.route === 'string' && /^\/(?:api(?:\/[a-z0-9_.{}:*\/-]+)?|mcp)$/i.test(raw.route)
        && raw.route.length < 124 ? raw.route : '<unmatched>'
      result.summary = [method, route].filter(Boolean).join(' ')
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

  constructor(dataDir: string) {
    this.writer = new BatchedRuntimeLog(join(dataDir, 'logs', 'server.log'))
    this.business = new BusinessLogReader(join(dataDir, 'logs', 'business'))
  }

  readonly middleware = (req: Request, res: Response, next: NextFunction) => {
    const id = randomUUID().replaceAll('-', '')
    const start = performance.now()
    res.setHeader('X-Trace-ID', id)
    res.setHeader('X-Request-ID', id)
    const url = req.path
    if ((url.startsWith('/api/') || url === '/mcp') && !/^\/api\/runtime-logs(?:\/|$)/.test(url)) {
      res.once('finish', () => {
        const duration = elapsedSince(start)
        const route = req.route?.path
        const status = res.statusCode
        const entry = {
          ...traceFields(id), event: 'http_request', failed: status >= 400,
          level: status >= 500 ? 'error' : 'info', http_status: status,
          duration_ms: duration, total_during_ms: duration,
        }
        this.writer.record(Object.assign(entry, {
          method: req.method, route: typeof route === 'string' ? route : '<unmatched>',
        }))
      })
    }
    trace.run({ id, start }, next)
  }

  step(name: string, start: number) {
    const ctx = trace.getStore()
    const label = knownSteps.get(name)
    if (!ctx || !label) return
    this.writer.record({
      ...traceFields(ctx.id), module: '读取与监听', event: 'chat_history_step', stage: '读取步骤',
      summary: label, step: name, step_during_ms: elapsedSince(start), total_during_ms: elapsedSince(ctx.start),
    })
  }

  exportJob(id: string | undefined, jobId: string, kind: 'chat' | 'moments', state: ExportStage, createdAt: string) {
    if (!id || !/^[0-9a-f]{32}$/.test(id)) return
    const duration = Math.max(0, Date.now() - Date.parse(createdAt))
    this.writer.record(Object.assign(traceFields(id), {
      event: 'export_job', level: state === 'failed' ? 'error' : 'info',
      kind, job_id: jobId, business_status: state,
      total_during_ms: Number.isFinite(duration) ? duration : null,
    }))
  }

  async events() {
    const collected: TraceEntry[] = []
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
        for (const line of lines.reverse()) {
          const entry = decodeEntry(line)
          if (entry) collected.push(entry)
        }
      } finally {
        await fd.close()
      }
    }
    return collected
  }

  onApplicationShutdown() {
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
        || (query.level && !LEVELS.includes(query.level)) || (query.trace_id && !/^[a-f0-9]{32}$/.test(query.trace_id))) {
      throw new BadRequestException('运行日志查询参数无效')
    }
    if (query.source === 'business') {
      if (query.trace_id && query.reference && query.trace_id !== query.reference) {
        throw new BadRequestException('业务记录的链路编号与其他关联编号请分别查询')
      }
      return this.logs.business.list({
        cursor: query.cursor, limit, start, end, level: query.level, module: query.module, event: query.event,
        reference: query.trace_id || query.reference, failedOnly: ['true', '1'].includes(query.failed_only ?? ''),
      })
    }
    if (query.source && query.source !== 'system') throw new BadRequestException('不支持此日志来源')
    const events = await this.logs.events()
    const offset = query.cursor ? events.findIndex(event => event.id === query.cursor) + 1 : 0
    if (query.cursor && !offset) throw new GoneException('对应日志已轮转清理')
    const lowerModule = query.module?.toLowerCase() ?? ''
    const lowerEvent = query.event?.toLowerCase() ?? ''
    const matches = events.slice(offset).filter(event => {
      const time = Date.parse(event.timestamp)
      return (start == null || time >= start) && (end == null || time <= end)
        && (!query.trace_id || event.trace_id === query.trace_id) && (!query.level || event.level === query.level)
        && (!query.reference || event.trace_id === query.reference || event.job_id === query.reference)
        && (!['true', '1'].includes(query.failed_only ?? '') || event.failed)
        && event.module.toLowerCase().includes(lowerModule) && event.event.toLowerCase().includes(lowerEvent)
    })
    return { items: matches.slice(0, limit), next_cursor: matches.length > limit ? matches[limit - 1]!.id : null,
      recording_error: this.logs.writer.lastError }
  }

  @Get(':id')
  async detail(@Param('id') id: string, @Res({ passthrough: true }) res: Response) {
    res.setHeader('Cache-Control', 'no-store')
    const repository_path = resolve(dirname(process.argv[1] || process.cwd()), '..')
    if (BUSINESS_EVENT.test(id)) return { ...this.logs.business.detail(id), repository_path }
    const events = await this.logs.events()
    const event = events.find(candidate => candidate.id === id)
    if (!event) throw new GoneException('对应日志已轮转清理')
    return {
      event, repository_path,
      related: events.filter(candidate => candidate.id !== id && event.trace_id && candidate.trace_id === event.trace_id).slice(0, 20),
      recording_error: this.logs.writer.lastError,
    }
  }

  @Get('runs/:id')
  run(@Param('id') id: string, @Query('cursor') cursor: string | undefined, @Query('limit') rawLimit: string | undefined,
    @Res({ passthrough: true }) res: Response) {
    res.setHeader('Cache-Control', 'no-store')
    const limit = Number(rawLimit ?? 50)
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new BadRequestException('业务日志分页参数无效')
    return { run_id: id, ...this.logs.business.list({ runId: id, limit, cursor }) }
  }

  @Get(':id/payload')
  payload(@Param('id') id: string, @Query('offset') offset: string | undefined, @Query('limit') limit: string | undefined,
    @Res({ passthrough: true }) res: Response) {
    res.setHeader('Cache-Control', 'no-store')
    return this.logs.business.payload(id, Number(offset ?? 0), Number(limit ?? 65536))
  }
}

@Module({ controllers: [RuntimeLogController] })
export class RuntimeLogsModule {
  static forDirectory(dataDir: string): DynamicModule {
    return {
      module: RuntimeLogsModule,
      providers: [{ provide: RuntimeLogService, useFactory: () => new RuntimeLogService(dataDir) }],
      exports: [RuntimeLogService],
    }
  }
}

export function installRuntimeLogging(app: INestApplication) {
  app.use(app.get(RuntimeLogService).middleware)
}
