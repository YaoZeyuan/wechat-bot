import {
  Body, Controller, Get, HttpCode, Inject, Injectable, Param, Post, Query, Res,
  type OnApplicationShutdown,
} from '@nestjs/common'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs'
import { basename, isAbsolute, join, relative, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Worker } from 'node:worker_threads'
import type { Response } from 'express'
import { ReaderState, serverSettings, type ServerSettings } from './reader-state.js'
import { ReaderError, record } from './sqlcipher-reader.js'
import { boundedText } from './history-query.js'
import type { ChatWorkerInput } from './chat-export-worker.js'
import { RuntimeLogService } from './runtime-logs.js'

type ExportStatus = 'queued' | 'running' | 'cancelling' | 'cancelled' | 'completed' | 'failed'
type Format = 'txt' | 'html' | 'markdown'
type Job = {
  id: string; account_ref: string; kind: 'chat' | 'moments'; format: Format
  session_id: string; session_name: string; scope: string; created_at: string
  status: ExportStatus; count: number; total_count: number | null; missing_media: number
  startSeconds?: number; endSeconds?: number; error?: string; path?: string; request_id?: string
  first_date?: string; last_date?: string
  image_progress?: object
}
type WorkerMessage = {
  type: 'progress' | 'complete' | 'error'; count?: number; missing_media?: number; image_progress?: object
  first_date?: string; last_date?: string; message?: string
}
const ROOT = 'exports'
const DATE = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', dateStyle: 'short' })
const units = { day: 0, week: 0, month: 1, quarter: 3, halfyear: 6, year: 12 } as const
const FILES: Record<Format, { mime: string; extension: string }> = {
  txt: { mime: 'text/plain; charset=utf-8', extension: 'txt' },
  html: { mime: 'application/zip', extension: 'zip' },
  markdown: { mime: 'text/markdown; charset=utf-8', extension: 'md' },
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

function visibleJob(job: Job) {
  const { account_ref, startSeconds, endSeconds, ...result } = job
  return { ...result, can_cancel: job.status === 'queued' || job.status === 'running' }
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

function filenameHeader(name: string, kind: Job['kind'], format: Format) {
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
        if (job.status === 'running' && existsSync(artifact)) this.save({ ...job, path: artifact, status: 'completed' })
        else this.save({ ...job, status: job.status === 'cancelling' ? 'cancelled' : 'failed', error: '上次导出中断，可重新发起。' })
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
    const archive = job.kind === 'chat' ? (job.format === 'html' ? 'wechat-chat.zip' : 'chat.txt')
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

  private get(id: string, account?: string) {
    const row = this.index().prepare('SELECT metadata, account_ref FROM jobs WHERE id=?').get(jobId(id))
    if (!row || (account !== undefined && row.account_ref !== account)) throw new ReaderError(404, '导出任务不存在')
    return JSON.parse(String(row.metadata)) as Job
  }

  create(kind: Job['kind'], body: unknown, traceId?: string) {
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

  list(reference: unknown) {
    const account = accountRef(reference)
    this.readers.selected(account)
    return this.index().prepare('SELECT metadata FROM jobs WHERE account_ref=? ORDER BY created_at DESC,id DESC LIMIT 100')
      .all(account).map(row => visibleJob(JSON.parse(String(row.metadata)) as Job))
  }

  detail(reference: unknown, id: string) {
    const account = accountRef(reference)
    this.readers.selected(account)
    return visibleJob(this.get(id, account))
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
      if (!allowedChild(root, file) || !statSync(file).isFile() || !['chat.txt', 'moments.md', 'wechat-chat.zip', 'wechat-moments.zip'].includes(basename(file))) {
        throw new Error()
      }
    } catch {
      throw new ReaderError(404, '导出文件已移走或不可读取')
    }
    const owner = validName(reader.conversation(reader.account).original_name || reader.account) || '当前账号'
    const title = validName(job.session_name) || '聊天记录'
    const days = [...job.scope.matchAll(/\d{4}-\d{2}-\d{2}/g)].map(match => match[0])
    const range = days.length === 2 ? days.join('~') : job.first_date && job.last_date
      ? job.first_date + '~' + job.last_date : '全部记录'
    const filename = `${owner}-${title}-${range}-${job.created_at.slice(0, 10)}.${info.extension}`
    res.set({ 'Content-Type': info.mime, 'Content-Disposition': filenameHeader(filename, job.kind, job.format),
      'Cache-Control': 'no-store' })
    return res.sendFile(file)
  }

  private schedule() {
    if (this.#closed || this.#active || this.#scheduled) return
    this.#scheduled = true
    setImmediate(() => {
      this.#scheduled = false
      if (this.#closed || this.#active) return
      try {
        this.startNext()
      } catch {
        // Endpoints report storage failures independently. No background attempt should crash the UI.
      }
    })
  }

  private startNext() {
    const row = this.index().prepare("SELECT metadata FROM jobs WHERE status='queued' ORDER BY created_at,id LIMIT 1").get()
    if (!row) return
    const job = JSON.parse(String(row.metadata)) as Job
    try {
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
      let result: WorkerMessage | undefined
      worker.on('message', (message: WorkerMessage) => {
        if (message.type !== 'progress') {
          result = message
          return
        }
        try {
          const live = this.get(job.id)
          if (live.status === 'running') this.save({ ...live, count: message.count ?? live.count, image_progress: message.image_progress })
        } catch {
          void worker.terminate()
        }
      })
      worker.on('error', () => { result = { type: 'error' } })
      worker.on('exit', () => {
        try {
          const live = this.get(job.id)
          if (live.status === 'cancelling') {
            this.transition(live, 'cancelled')
          } else if (result?.type === 'complete' && existsSync(partial)) {
            renameSync(partial, target)
            this.transition({ ...live, path: target, count: result.count ?? live.count,
              total_count: result.count ?? live.count, missing_media: result.missing_media ?? 0,
              first_date: result.first_date, last_date: result.last_date }, 'completed')
          } else {
            this.transition({ ...live, error: result?.message || '导出任务中断，可重新发起。' }, 'failed')
          }
          const canonical = realpathSync(folder)
          if (allowedChild(realpathSync(this.#root), canonical) && canonical === folder) {
            rmSync(partial, { force: true })
            if (existsSync(scratch) && realpathSync(scratch) === scratch) rmSync(scratch, { recursive: true, force: true })
          }
        } catch {
          // Recovery on startup reconciles the index with any completed output.
        } finally {
          this.#active = undefined
          this.schedule()
        }
      })
    } catch (error) {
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

  @Get('chat')
  list(@Query('account_ref') ref: unknown) { return this.exports.list(ref) }

  @Get('chat/:id')
  detail(@Param('id') id: string, @Query('account_ref') ref: unknown) { return this.exports.detail(ref, id) }

  @Post('chat/:id/cancel')
  @HttpCode(200)
  cancel(@Param('id') id: string, @Query('account_ref') ref: unknown) { return this.exports.cancel(ref, id) }

  @Get(['chat/:id/txt', 'chat/:id/md', 'chat/:id/zip'])
  download(@Param('id') id: string, @Query('account_ref') ref: unknown, @Res() res: Response) {
    const extension = res.req.path.split('/').at(-1) ?? ''
    return this.exports.download(ref, id, extension, res)
  }
}
