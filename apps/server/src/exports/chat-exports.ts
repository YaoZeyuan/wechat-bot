import {
  Body, Controller, Get, Headers, HttpCode, Inject, Injectable, Param, Post, Query, Res,
  type OnApplicationShutdown,
} from '@nestjs/common'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Worker } from 'node:worker_threads'
import type { Response } from 'express'
import { ReaderState } from '../reader/reader-state.js'
import { serverSettings, type ServerSettings } from '../shared/server-settings.js'
import { boundedText, ReaderError, record } from '../shared/input.js'
import type { ChatExportStep, ChatWorkerInput } from './chat-export-worker.js'
import { RuntimeLogService } from '../observability/runtime-logs.js'
import { requestNativeSave, requireNativeSaveGrant } from './native-save.js'

type ExportStatus = 'queued' | 'running' | 'cancelling' | 'cancelled' | 'completed' | 'failed'
type Format = 'txt' | 'html' | 'markdown'
type Job = {
  id: string; account_ref: string
  session_id: string; session_name: string; scope: string; created_at: string
  status: ExportStatus; count: number; total_count: number | null; missing_media: number
  startSeconds?: number; endSeconds?: number; error?: string; path?: string; request_id?: string
  first_date?: string; last_date?: string
  image_progress?: object
} & ({ kind: 'chat' | 'moments'; format: Format } | { kind: 'roster'; format: 'csv'; download_name: string })
type WorkerResult = {
  type: 'progress' | 'complete' | 'error'; count?: number; total_count?: number; missing_media?: number; image_progress?: object
  first_date?: string; last_date?: string; message?: string
}
const CHAT_EXPORT_STEPS: Record<ChatExportStep['step'], string> = {
  prepare: '准备导出工作线程',
  read_decode: '查询与解码消息批次',
  media_metadata: '批量读取媒体索引',
  media_files: '处理图片、头像与卡片',
  render_write: '渲染与写入消息批次',
  write_output: '合并文本文件',
  archive: '压缩 HTML 归档',
}
const MOMENTS_PHASES = {
  scanning: '查询动态与检查图片缓存',
  downloading: '下载朋友圈图片',
  done: '渲染与压缩朋友圈归档',
} as const
const ROOT = 'exports'
const DATE = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', dateStyle: 'short' })
const units = { day: 0, week: 0, month: 1, quarter: 3, halfyear: 6, year: 12 } as const
const FILES: Record<Job['format'], { mime: string; extension: string }> = {
  txt: { mime: 'text/plain; charset=utf-8', extension: 'txt' },
  html: { mime: 'application/zip', extension: 'zip' },
  markdown: { mime: 'text/markdown; charset=utf-8', extension: 'md' },
  csv: { mime: 'text/csv; charset=utf-8', extension: 'csv' },
}
const ACTIVE = "status IN ('queued','running','cancelling')"

function accountRef(value: unknown) {
  if (typeof value !== 'string' || !/^[0-9a-f]{24}$/.test(value)) throw new ReaderError(422, '账号引用无效')
  return value
}

function jobId(value: string) {
  if (!/^[0-9a-f]{32}$/.test(value)) throw new ReaderError(404, '导出任务不存在')
  return value
}

function date(value: unknown) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new ReaderError(422, '请填写有效日期')
  const ms = Date.parse(value + 'T00:00:00Z')
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== value) throw new ReaderError(422, '请填写有效日期')
  return ms
}

export function exportScope(request: Record<string, unknown>, moments: boolean, now = Date.now()) {
  const right = DATE.format(now)
  const cutoff = Math.floor(now / 1000) + 1
  const range = request.range ?? (moments ? 'all' : undefined)
  const allowed = moments ? ['all', 'year', 'halfyear', 'month', 'custom'] : ['all', 'day', 'week', 'month', 'quarter', 'custom']
  if (typeof range !== 'string' || !allowed.includes(range)) throw new ReaderError(422, '导出范围无效')
  if (range !== 'custom' && (request.start != null || request.end != null)) throw new ReaderError(422, '起止日期只用于自选范围')
  if (range === 'all') return { endSeconds: cutoff, scope: moments ? '本机可读的全部本人动态' : '本机可读的全部聊天记录', right }
  let startMs = date(right)
  let endMs = startMs
  if (range === 'custom') {
    startMs = date(request.start)
    endMs = date(request.end)
    if (startMs > endMs) throw new ReaderError(422, '结束日期不能早于开始日期')
  } else if (range === 'week') {
    startMs -= 6 * 86_400_000
  } else if (range !== 'day') {
    const day = new Date(startMs)
    const months = units[range as keyof typeof units]
    const target = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth() - months, 1))
    const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate()
    target.setUTCDate(Math.min(day.getUTCDate(), last))
    startMs = target.getTime()
  }
  const left = new Date(startMs).toISOString().slice(0, 10)
  const end = new Date(endMs).toISOString().slice(0, 10)
  return {
    startSeconds: startMs / 1000 - 8 * 3600,
    endSeconds: Math.min(endMs / 1000 + 16 * 3600, cutoff),
    scope: `北京时间 ${left} 至 ${end}`, left, right: end,
  }
}

function visibleJob(job: Job, owner?: () => string) {
  const { account_ref, startSeconds, endSeconds, ...result } = job
  const name = owner && momentsDownloadName(job, owner)
  return { ...result, ...(name ? { download_name: name } : {}), can_cancel: job.status === 'queued' || job.status === 'running' }
}

function allowedChild(root: string, path: string) {
  const child = relative(root, path)
  return !!child && child !== '..' && !child.startsWith('..' + sep) && !isAbsolute(child)
}

function validName(value: string) {
  const chars = '<>:"/\\|?*'
  const replacements = '＜＞：＂／＼｜？＊'
  return [...value].slice(0, 40).map(character => {
    const index = chars.indexOf(character)
    const code = character.codePointAt(0)!
    return index >= 0 ? replacements[index] : code < 32 ? String.fromCodePoint(0x2400 + code) : code === 127 ? '␡' : character
  }).join('').replace(/^[ .]+|[ .]+$/g, '')
}

function exportDates(job: Job) {
  const days = [...job.scope.matchAll(/\d{4}-\d{2}-\d{2}/g)].map(match => match[0])
  if (days.length === 2) return days.join('~')
  if (job.first_date && job.last_date) return `${job.first_date}~${job.last_date}`
}

function momentsDownloadName(job: Job, owner: () => string) {
  if (job.kind !== 'moments' || job.status !== 'completed') return
  const day = job.created_at.slice(0, 10)
  const dates = exportDates(job) ?? `${day}~${day}`
  return `${owner()}-朋友圈记录-${dates}-共${job.count}条.${FILES[job.format].extension}`
}

function filenameHeader(name: string, kind: Job['kind'], format: Job['format']) {
  const extension = FILES[format].extension
  const encoded = encodeURIComponent(name).replace(/[!'()*]/g, char => '%' + char.charCodeAt(0).toString(16))
  return `attachment; filename="wechat-${kind}.${extension}"; filename*=UTF-8''${encoded}`
}

function endOfError(error: unknown) {
  return error instanceof ReaderError ? error.message : '无法完成导出，请检查本机数据和磁盘空间。'
}

@Injectable()
export class ChatExportService implements OnApplicationShutdown {
  readonly #root: string
  #database?: DatabaseSync
  #active?: { worker: Worker; id: string }
  #scheduled = false
  #closed = false

  constructor(
    @Inject(serverSettings) private readonly settings: ServerSettings,
    @Inject(ReaderState) private readonly readers: ReaderState,
    @Inject(RuntimeLogService) private readonly logs: RuntimeLogService,
  ) {
    this.#root = join(settings.dataDir, ROOT)
  }

  private index() {
    if (this.#database) return this.#database
    mkdirSync(this.#root, { recursive: true })
    const db = new DatabaseSync(join(this.#root, '.jobs.sqlite'))
    try {
      db.exec(`PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, account_ref TEXT NOT NULL,
        status TEXT NOT NULL, created_at TEXT NOT NULL, metadata TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS jobs_account ON jobs(account_ref, created_at DESC);
      CREATE INDEX IF NOT EXISTS jobs_status ON jobs(status)`)
      this.#database = db
      const prior = db.prepare(`SELECT metadata FROM jobs WHERE ${ACTIVE}`).all()
      for (const row of prior) {
        const job = JSON.parse(String(row.metadata)) as Job
        if (job.status === 'queued') continue
        const artifact = this.output(job)
        const recovered: Job = job.status === 'running' && existsSync(artifact)
          ? { ...job, path: artifact, status: 'completed' }
          : { ...job, status: job.status === 'cancelling' ? 'cancelled' : 'failed', error: '上次导出中断，可重新发起。' }
        this.save(recovered)
        this.logStep(job, '恢复上次导出', { status: recovered.status, count: job.count })
      }
      if (prior.some(row => (JSON.parse(String(row.metadata)) as Job).status === 'queued')) this.schedule()
      return db
    } catch (error) {
      this.#database = undefined
      db.close()
      throw error
    }
  }

  private output(job: Job) {
    const day = job.created_at.slice(0, 10).replaceAll('-', '')
    if (!/^\d{8}$/.test(day)) throw new ReaderError(503, '导出任务日期无效')
    const archive = job.kind === 'roster' ? 'roster.csv' : job.kind === 'chat' ? (job.format === 'html' ? 'wechat-chat.zip' : 'chat.txt')
      : job.format === 'html' ? 'wechat-moments.zip' : 'moments.md'
    return join(this.#root, day + '-' + jobId(job.id), archive)
  }

  private save(job: Job) {
    this.index().prepare(`INSERT INTO jobs(id, account_ref, status, created_at, metadata) VALUES (?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET status=excluded.status, metadata=excluded.metadata`)
      .run(job.id, job.account_ref, job.status, job.created_at, JSON.stringify(job))
  }

  private transition(job: Job, status: Exclude<ExportStatus, 'cancelling'>) {
    this.save({ ...job, status })
    this.logs.exportJob(job.request_id, job.id, job.kind, status, job.created_at)
  }

  private logStep(job: Job, stage: string, step: {
    status?: string; startedAt?: number; durationMs?: number; count?: number; error?: unknown
  } = {}) {
    if (!job.request_id) return
    const duration = step.durationMs ?? (step.startedAt === undefined ? undefined : performance.now() - step.startedAt)
    this.logs.lifecycle({
      ...step, module: job.kind === 'roster' ? '名单导出' : job.kind === 'moments' ? '朋友圈导出' : '聊天导出',
      event: 'export_step', stage, jobId: job.id, traceId: job.request_id,
      durationMs: duration, totalDurationMs: Math.max(duration ?? 0, Date.now() - Date.parse(job.created_at)),
    })
  }

  private publish(job: Job, result: WorkerResult, partial: string, target: string) {
    const startedAt = performance.now()
    let moved = false
    try {
      renameSync(partial, target)
      moved = true
      this.transition({ ...job, path: target, count: result.count ?? job.count,
        total_count: result.count ?? job.count, missing_media: result.missing_media ?? 0,
        first_date: result.first_date, last_date: result.last_date }, 'completed')
      this.logStep(job, '发布导出文件', { startedAt, count: result.count })
    } catch (error) {
      this.logStep(job, '发布导出文件', { startedAt, error })
      // If the file moved successfully, startup recovery can reconcile the job index.
      if (!moved) this.transition({ ...job, error: endOfError(error) }, 'failed')
    }
  }

  private get(id: string, account?: string) {
    const row = this.index().prepare('SELECT metadata, account_ref FROM jobs WHERE id=?').get(jobId(id))
    if (!row || (account !== undefined && row.account_ref !== account)) throw new ReaderError(404, '导出任务不存在')
    return JSON.parse(String(row.metadata)) as Job
  }

  create(kind: 'chat' | 'moments', body: unknown, traceId?: string) {
    if (!record(body)) throw new ReaderError(422, '导出参数无效')
    const ref = accountRef(body.account_ref)
    const format = body.format
    const moments = kind === 'moments'
    if (format !== 'html' && (moments ? format !== 'markdown' : format !== 'txt')) throw new ReaderError(422, '导出格式无效')
    if (this.#closed) throw new ReaderError(503, '服务正在退出')
    const options = exportScope(body, moments)
    const session = moments ? '' : boundedText(body.session_id, '会话 ID', 256)
    const reader = this.readers.selected(ref)
    const title = moments ? '我的朋友圈' : reader.conversation(session).name
    const db = this.index()
    if (Number(db.prepare(`SELECT count(*) AS n FROM jobs WHERE ${ACTIVE}`).get()?.n) >= 10) {
      throw new ReaderError(429, '导出队列已满，请稍后再试')
    }
    // Range labels and archive folders use the same Beijing calendar day.
    const now = new Date()
    const iso = new Date(now.getTime() + 8 * 3600 * 1000).toISOString().replace('Z', '+08:00')
    const job: Job = {
      id: randomUUID().replaceAll('-', ''), account_ref: ref, kind, format: format as Format,
      session_id: session, session_name: title, scope: options.scope, created_at: iso, request_id: traceId,
      status: 'queued', count: 0, total_count: null, missing_media: 0,
      startSeconds: options.startSeconds, endSeconds: options.endSeconds,
    }
    this.transition(job, 'queued')
    this.schedule()
    return visibleJob(job)
  }

  createRoster(reference: unknown, roster: {
    groupId?: string; title: string; filename: string; count: number; csv: string; createdAt: Date
  }, traceId?: string) {
    if (this.#closed) throw new ReaderError(503, '服务正在退出')
    const account = accountRef(reference)
    const iso = new Date(roster.createdAt.getTime() + 8 * 3600 * 1000).toISOString().replace('Z', '+08:00')
    const job: Job = {
      id: randomUUID().replaceAll('-', ''), account_ref: account, kind: 'roster', format: 'csv', download_name: roster.filename,
      session_id: roster.groupId ?? '', session_name: roster.title, scope: roster.groupId ? '群成员' : '联系人',
      created_at: iso, request_id: traceId, status: 'running', count: roster.count, total_count: roster.count, missing_media: 0,
    }
    this.transition(job, 'running')
    const target = this.output(job)
    const folder = dirname(target)
    const partial = target + '.partial'
    try {
      mkdirSync(folder)
      if (!allowedChild(realpathSync(this.#root), realpathSync(folder))) throw new ReaderError(503, '导出目录无效')
      writeFileSync(partial, roster.csv, { flag: 'wx' })
    } catch (error) {
      this.logStep(job, '写入名单文件', { error })
      this.transition({ ...job, error: endOfError(error) }, 'failed')
      throw new ReaderError(503, endOfError(error))
    }
    this.publish(job, { type: 'complete', count: roster.count }, partial, target)
    const saved = this.get(job.id, account)
    if (saved.status !== 'completed') throw new ReaderError(503, saved.error || '名单暂未能发布，请稍后重试。')
    return visibleJob(saved)
  }

  list(reference: unknown) {
    const account = accountRef(reference)
    this.readers.selected(account)
    let nickname: string | undefined
    const owner = () => nickname ??= this.momentsOwnerName(account)
    return this.index().prepare('SELECT metadata FROM jobs WHERE account_ref=? ORDER BY created_at DESC,id DESC LIMIT 100')
      .all(account).map(row => visibleJob(JSON.parse(String(row.metadata)) as Job, owner))
  }

  detail(reference: unknown, id: string) {
    const account = accountRef(reference)
    this.readers.selected(account)
    return visibleJob(this.get(id, account), () => this.momentsOwnerName(account))
  }

  async cancel(reference: unknown, id: string) {
    const account = accountRef(reference)
    this.readers.selected(account)
    const job = this.get(id, account)
    if (job.status === 'queued') {
      job.status = 'cancelled'
      this.transition(job, 'cancelled')
    } else if (job.status === 'running' && this.#active?.id === id) {
      job.status = 'cancelling'
      this.save(job)
      this.logStep(job, '请求停止工作线程', { status: 'cancelling', count: job.count })
      await this.#active.worker.terminate()
      return visibleJob(this.get(id, account))
    }
    return visibleJob(job)
  }

  download(reference: unknown, id: string, extension: string, res: Response) {
    const account = accountRef(reference)
    const reader = this.readers.selected(account)
    const job = this.get(id, account)
    const info = FILES[job.format]
    if (!info || extension !== info.extension || job.status !== 'completed' || !job.path) {
      throw new ReaderError(404, '导出文件不可用')
    }
    let file: string
    try {
      file = realpathSync(job.path)
      const root = realpathSync(this.#root)
      if (!allowedChild(root, file) || !statSync(file).isFile() || basename(file) !== basename(this.output(job))) {
        throw new Error()
      }
    } catch {
      throw new ReaderError(404, '导出文件已移走或不可读取')
    }
    let filename = job.kind === 'roster' ? job.download_name : momentsDownloadName(job, () => this.momentsOwnerName(account))
    if (filename === undefined) {
      const owner = validName(reader.conversation(reader.account).original_name || reader.account) || '当前账号'
      const title = validName(job.session_name) || '聊天记录'
      const range = exportDates(job) ?? '全部记录'
      filename = `${owner}-${title}-${range}-${job.created_at.slice(0, 10)}.${info.extension}`
    }
    res.set({ 'Content-Type': info.mime, 'Content-Disposition': filenameHeader(filename, job.kind, job.format),
      'Cache-Control': 'no-store' })
    return res.sendFile(file)
  }

  private momentsOwnerName(account: string) {
    return validName(this.readers.selectedNickname(account)) || '当前账号'
  }

  private schedule() {
    if (this.#closed || this.#active || this.#scheduled) return
    this.#scheduled = true
    setImmediate(() => {
      this.#scheduled = false
      if (this.#closed || this.#active) return
      try {
        this.startNext()
      } catch (error) {
        this.logs.withBusinessTrace(() => this.logs.lifecycle({
          module: '导出', event: 'export_scheduler', stage: '读取导出队列', error,
        }), { fresh: true })
      }
    })
  }

  private startNext() {
    const row = this.index().prepare("SELECT metadata FROM jobs WHERE status='queued' ORDER BY created_at,id LIMIT 1").get()
    if (!row) return
    const job = JSON.parse(String(row.metadata)) as Job
    const started = performance.now()
    try {
      if (job.kind === 'roster') throw new ReaderError(503, '名单导出中断，可重新发起。')
      const target = this.output(job)
      const folder = join(target, '..')
      mkdirSync(folder, { recursive: true })
      if (!allowedChild(realpathSync(this.#root), realpathSync(folder))) throw new ReaderError(503, '导出目录无效')
      const scratch = join(folder, '.partial-files')
      const partial = target + '.partial'
      const credentials = this.readers.workerCredentials(job.account_ref)
      const input: Omit<ChatWorkerInput, 'format'> & { format: Format; dataDir: string } = {
        ...credentials, sessionId: job.session_id, title: job.session_name, scope: job.scope,
        format: job.format, scratch, target: partial, dataDir: this.settings.dataDir,
        startSeconds: job.startSeconds, endSeconds: job.endSeconds,
      }
      this.transition(job, 'running')
      const script = job.kind === 'moments' ? './moments-export-worker.js' : './chat-export-worker.js'
      const worker = new Worker(new URL(script, import.meta.url), { workerData: input })
      this.#active = { worker, id: job.id }
      let result: WorkerResult | undefined
      let momentsPhase: keyof typeof MOMENTS_PHASES = 'scanning'
      let momentsStarted = performance.now()
      let momentsCount = 0
      const logMomentsPhase = (status: string) => this.logStep(job,
        job.format === 'markdown' ? '查询动态与写入 Markdown' : MOMENTS_PHASES[momentsPhase],
        { status, startedAt: momentsStarted, count: momentsCount })
      this.logStep(job, '启动导出工作线程', { startedAt: started })
      worker.on('message', (message: WorkerResult | ChatExportStep) => {
        if (message.type === 'step') {
          this.logStep(job, CHAT_EXPORT_STEPS[message.step], {
            durationMs: message.durationMs, count: message.count, status: message.failed ? 'failed' : 'completed',
          })
          return
        }
        if (message.type !== 'progress') {
          result = message
          return
        }
        if (job.kind === 'moments') {
          const progress = record(message.image_progress) ? message.image_progress : undefined
          const phase = progress?.phase
          const finishedImages = ['cached', 'unavailable', 'downloaded', 'failed', 'reused'].reduce((total, key) => {
            const value = progress?.[key]
            return typeof value === 'number' ? total + value : total
          }, 0)
          if ((phase === 'downloading' || phase === 'done') && phase !== momentsPhase) {
            momentsCount = momentsPhase === 'downloading' ? finishedImages : message.count ?? momentsCount
            logMomentsPhase('completed')
            momentsPhase = phase
            momentsStarted = performance.now()
          }
          momentsCount = momentsPhase === 'downloading' ? finishedImages : message.count ?? momentsCount
        }
        try {
          const live = this.get(job.id)
          if (live.status === 'running') this.save({ ...live, count: message.count ?? live.count,
            total_count: message.total_count ?? live.total_count, image_progress: message.image_progress })
        } catch (error) {
          this.logStep(job, '保存导出进度', { error })
          void worker.terminate()
        }
      })
      worker.on('error', error => {
        this.logStep(job, '导出工作线程异常', { error })
        result = { type: 'error' }
      })
      worker.on('exit', () => {
        try {
          const live = this.get(job.id)
          if (job.kind === 'moments') logMomentsPhase(live.status === 'cancelling'
            ? 'cancelled' : result?.type === 'complete' ? 'completed' : 'failed')
          if (live.status === 'cancelling') {
            this.transition(live, 'cancelled')
          } else if (result?.type === 'complete') {
            this.publish(live, result, partial, target)
          } else {
            this.transition({ ...live, error: result?.message || '导出任务中断，可重新发起。' }, 'failed')
          }
          const canonical = realpathSync(folder)
          if (allowedChild(realpathSync(this.#root), canonical) && canonical === folder) {
            rmSync(partial, { force: true })
            if (existsSync(scratch) && realpathSync(scratch) === scratch) rmSync(scratch, { recursive: true, force: true })
          }
        } catch (error) {
          this.logStep(job, '结束导出与清理临时文件', { error })
        } finally {
          this.#active = undefined
          this.schedule()
        }
      })
    } catch (error) {
      this.logStep(job, '启动导出工作线程', { startedAt: started, error })
      this.transition({ ...job, error: endOfError(error) }, 'failed')
      this.schedule()
    }
  }

  async onApplicationShutdown() {
    this.#closed = true
    if (this.#active) await this.#active.worker.terminate()
    this.#database?.close()
  }
}

@Controller('api/reader/exports')
export class ChatExportController {
  constructor(@Inject(ChatExportService) private readonly exports: ChatExportService) {}

  @Post('chat')
  @HttpCode(202)
  createChat(@Body() payload: unknown, @Res({ passthrough: true }) response: Response) {
    return this.exports.create('chat', payload, String(response.getHeader('X-Trace-ID') ?? ''))
  }

  @Post('moments')
  @HttpCode(202)
  createMoments(@Body() payload: unknown, @Res({ passthrough: true }) response: Response) {
    return this.exports.create('moments', payload, String(response.getHeader('X-Trace-ID') ?? ''))
  }

  @Post('native-save')
  @HttpCode(200)
  async nativeSave(@Body() payload: unknown, @Headers('x-wechat-workbench-grant') grant: unknown,
    @Res({ passthrough: true }) response: Response) {
    const origin = response.req.get('origin')
    if (origin && origin !== `http://${response.req.get('host')}`) {
      throw new ReaderError(403, '请从内嵌工作台保存文件。')
    }
    requireNativeSaveGrant(grant)
    if (!record(payload)) throw new ReaderError(422, '导出参数无效')
    const id = jobId(boundedText(payload.id, '导出任务 ID', 32))
    if (this.exports.detail(payload.account_ref, id).status !== 'completed') {
      throw new ReaderError(409, '请等待导出完成再保存文件。')
    }
    const lifecycle = new AbortController()
    const closed = () => lifecycle.abort()
    if (response.destroyed) closed()
    response.once('close', closed)
    try {
      return await requestNativeSave(id, lifecycle.signal)
    } finally {
      response.off('close', closed)
    }
  }

  @Get('chat')
  list(@Query('account_ref') ref: unknown) { return this.exports.list(ref) }

  @Get('chat/:id')
  detail(@Param('id') id: string, @Query('account_ref') ref: unknown) { return this.exports.detail(ref, id) }

  @Post('chat/:id/cancel')
  @HttpCode(200)
  cancel(@Param('id') id: string, @Query('account_ref') ref: unknown) { return this.exports.cancel(ref, id) }

  @Get(['chat/:id/txt', 'chat/:id/md', 'chat/:id/zip', 'chat/:id/csv'])
  download(@Param('id') id: string, @Query('account_ref') ref: unknown, @Res() res: Response) {
    const extension = res.req.path.split('/').at(-1) ?? ''
    return this.exports.download(ref, id, extension, res)
  }
}
