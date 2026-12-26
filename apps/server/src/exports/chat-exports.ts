import {
  Body, Controller, Get, Header, Headers, HttpCode, Inject, Injectable, Param, Post, Query, Res,
  type OnApplicationShutdown, type OnModuleInit,
} from '@nestjs/common'
import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Worker } from 'node:worker_threads'
import type { Response } from 'express'
import { ReaderState } from '../reader/reader-state.js'
import { serverSettings, type ServerSettings } from '../shared/server-settings.js'
import { boundedInt, boundedText, ReaderError, record } from '../shared/input.js'
import type { ChatExportStep, ChatWorkerInput } from './chat-export-worker.js'
import { runAnnualExport, type AnnualBounds, type AnnualExportActivity, type AnnualExportStep,
  type AnnualProgress, type AnnualSession, type AnnualWorkerInput, type AnnualWorkerMessage } from './annual-export-worker.js'
import type { AnnualQueryDetails } from './annual-query-monitor.js'
import { runAnnualPreview } from './annual-preview.js'
import { RuntimeLogService, type AnnualReadMetrics } from '../observability/runtime-logs.js'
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
  annual_progress?: AnnualProgress
  processed_sessions?: number; total_sessions?: number; current_session?: string
  annual_bounds?: AnnualBounds; annual_sessions?: AnnualSession[]
  annual_ranking_scope?: string; annual_contents?: 'own-windows'
} & ({ kind: 'chat' | 'moments'; format: Format }
  | { kind: 'annual'; format: 'folder' | 'html' }
  | { kind: 'roster'; format: 'csv'; download_name: string })
type WorkerResult = {
  type: 'progress' | 'complete' | 'error'; count?: number; total_count?: number; missing_media?: number; image_progress?: object
  annual_progress?: AnnualProgress
  first_date?: string; last_date?: string; message?: string
  processed_sessions?: number; total_sessions?: number; current_session?: string
}
const ANNUAL_EXPORT_STEPS: Record<AnnualExportStep['step'], string> = {
  find_windows: '圈定年度导出范围',
  locate_windows: '查询群聊窗口位置',
  merge_windows: '合并群聊窗口范围',
  count_windows: '统计待导出消息数',
  read_decode: '读取与解码年度消息',
  render_write: '格式化并写入年度 TXT',
}
const ANNUAL_EXPORT_ACTIVITY: Record<AnnualExportActivity['stage'], string> = {
  waiting: '等待可用的读取进程',
  starting: '启动年度读取进程',
  anchors: '查询本人发言',
  positions: '读取分库消息位置',
  windows: '定位对话窗口',
  references: '查找引用原文',
  counting: '统计范围内的消息条数',
  writing: '读取消息并写入年度 TXT',
  finalizing: '整理年度导出文件',
}
const ANNUAL_QUERY_LABELS: Record<AnnualQueryDetails['operation'], string> = {
  owner_page: '读取本人发言位置',
  position_scan: '读取分库消息位置',
  window_neighbors: '查询群聊前文',
  window_page: '批量定位对话窗口',
  quote_lookup: '查找引用原文位置',
  quote_context: '读取引用上下文',
  window_count: '统计待导出消息',
  transcript_page: '读取导出正文',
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
type FileFormat = Exclude<Job['format'], 'folder'>
const FILES: Record<FileFormat, { mime: string; extension: string }> = {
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

type AnnualPreview = {
  id: string; account: string; scope: string; bounds: AnnualBounds; finished?: number
  status: 'queued' | 'running' | 'completed' | 'failed'
  checked: number; total: number; session_total?: number; sessions?: AnnualSession[]; error?: string
}
const ANNUAL_PREVIEW_TTL = 30 * 60_000

export function annualExportScope(input: Record<string, unknown>, now = Date.now()) {
  const today = DATE.format(now)
  const day = date(today)
  const lastYear = Number(today.slice(0, 4))
  const rolling = input.range === 'last365'
  if (input.range != null && !rolling) throw new ReaderError(422, '请核对年度导出范围')
  const year = rolling ? undefined : boundedInt(input.year ?? lastYear, '年份', 2011, lastYear)
  const firstDay = year == null ? day - 364 * 86_400_000 : Date.UTC(year, 0, 1)
  const lastDay = year == null || year === lastYear ? day : Date.UTC(year, 11, 31)
  const start = firstDay - 8 * 3_600_000
  const end = Math.min(lastDay + 16 * 3_600_000, Math.floor(now / 1000) * 1000 + 1000)
  const dateLabel = (ms: number) => new Date(ms).toISOString().slice(0, 10)
  return { bounds: { start, end }, scope: '北京时间 ' + dateLabel(firstDay) + ' 至 ' + dateLabel(lastDay) }
}

function visiblePreview(preview: AnnualPreview) {
  const { id, status, checked, total, session_total, sessions, error, scope } = preview
  return { id, status, checked, total, session_total, sessions, error, scope }
}

function visibleJob(job: Job, owner?: () => string) {
  const { account_ref, startSeconds, endSeconds, annual_bounds, annual_sessions, annual_ranking_scope, annual_contents,
    path, ...result } = job
  const name = owner && momentsDownloadName(job, owner)
  return { ...result, ...(path && job.format !== 'folder' ? { path } : {}),
    ...(name ? { download_name: name } : {}), can_cancel: job.status === 'queued' || job.status === 'running' }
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

function filenameHeader(name: string, kind: Job['kind'], format: FileFormat) {
  const extension = FILES[format].extension
  const encoded = encodeURIComponent(name).replace(/[!'()*]/g, char => '%' + char.charCodeAt(0).toString(16))
  return `attachment; filename="wechat-${kind}.${extension}"; filename*=UTF-8''${encoded}`
}

function endOfError(error: unknown) {
  return error instanceof ReaderError ? error.message : '无法完成导出，请检查本机数据和磁盘空间。'
}

@Injectable()
export class ChatExportService implements OnApplicationShutdown, OnModuleInit {
  readonly #root: string
  #database?: DatabaseSync
  #active?: { stop: () => Promise<void>; id: string }
  readonly #annualPreviews = new Map<string, AnnualPreview>()
  #annualCounting?: { abort: AbortController; task: AnnualPreview; done: Promise<void> }
  #unsubscribeAnnual?: () => void
  #scheduled = false
  #closed = false

  constructor(
    @Inject(serverSettings) private readonly settings: ServerSettings,
    @Inject(ReaderState) private readonly readers: ReaderState,
    @Inject(RuntimeLogService) private readonly logs: RuntimeLogService,
  ) {
    this.#root = join(settings.dataDir, ROOT)
  }

  onModuleInit() {
    this.#unsubscribeAnnual = this.readers.onSelectionChanged(() => {
      this.stopAnnualPreview('当前读取账号已切换，请重新统计')
      this.#annualPreviews.clear()
    })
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
        const present = job.format === 'folder' ? this.annualFolder(artifact) !== undefined : existsSync(artifact)
        const recovered: Job = job.status === 'running' && present
          ? { ...job, path: artifact, status: 'completed',
            ...(job.format === 'folder' ? { total_count: job.count, processed_sessions: job.total_sessions,
              current_session: undefined, annual_progress: undefined } : {}) }
          : { ...job, status: job.status === 'cancelling' ? 'cancelled' : 'failed', error: '上次导出中断，可重新发起。' }
        this.save(recovered)
        if (job.format === 'folder') this.cleanStaging(job, artifact)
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
    const archive = job.kind === 'annual' ? (job.format === 'folder' ? 'wechat-annual' : 'wechat-annual.zip')
      : job.kind === 'roster' ? 'roster.csv' : job.kind === 'chat' ? (job.format === 'html' ? 'wechat-chat.zip' : 'chat.txt')
      : job.format === 'html' ? 'wechat-moments.zip' : 'moments.md'
    return join(this.#root, day + '-' + jobId(job.id), archive)
  }

  private annualFolder(expected: string) {
    try {
      const root = realpathSync(this.#root)
      const canonical = join(root, basename(dirname(expected)), basename(expected))
      const index = join(canonical, '导出索引.txt')
      if (realpathSync(expected) === canonical && statSync(canonical).isDirectory()
          && realpathSync(index) === index && statSync(index).isFile()) return canonical
    } catch { /* A complete index and its directory are both required. */ }
  }

  private cleanStaging(job: Job, target: string) {
    const folder = dirname(target)
    try {
      const root = realpathSync(this.#root)
      const canonical = realpathSync(folder)
      if (!allowedChild(root, canonical) || canonical !== join(root, basename(folder))) return
      const partial = join(canonical, basename(target) + '.partial')
      const stat = lstatSync(partial, { throwIfNoEntry: false })
      if (stat) rmSync(partial, { recursive: job.format === 'folder' && stat.isDirectory() && !stat.isSymbolicLink(), force: true })
      const scratch = join(canonical, '.partial-files')
      if (job.format !== 'folder' && existsSync(scratch) && realpathSync(scratch) === scratch) {
        rmSync(scratch, { recursive: true, force: true })
      }
    } catch (error) {
      this.logStep(job, '清理导出临时文件', { error })
    }
  }

  private save(job: Job) {
    this.index().prepare(`INSERT INTO jobs(id, account_ref, status, created_at, metadata) VALUES (?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET status=excluded.status, metadata=excluded.metadata`)
      .run(job.id, job.account_ref, job.status, job.created_at, JSON.stringify(job))
  }

  private transition(job: Job, status: Exclude<ExportStatus, 'cancelling'>) {
    this.save({ ...job, status })
    this.logs.exportJob(job.request_id, job.id, job.kind === 'annual' ? 'chat' : job.kind, status, job.created_at)
  }

  private logStep(job: Job, stage: string, step: {
    status?: string; startedAt?: number; durationMs?: number; count?: number; totalCount?: number; error?: unknown
    annualRead?: AnnualReadMetrics; annualQuery?: AnnualQueryDetails
    sumOfWorkers?: boolean; annualProgress?: boolean; level?: 'debug' | 'warning'
  } = {}) {
    if (!job.request_id) return
    const { sumOfWorkers, annualProgress, ...data } = step
    const duration = data.durationMs ?? (data.startedAt === undefined ? undefined : performance.now() - data.startedAt)
    const sinceCreation = Date.now() - Date.parse(job.created_at)
    this.logs.lifecycle({
      ...data, module: job.kind === 'roster' ? '名单导出' : job.kind === 'moments' ? '朋友圈导出' : job.kind === 'annual' ? '岁末来信导出' : '聊天导出',
      event: data.annualQuery ? 'annual_export_query'
        : annualProgress ? 'annual_export_progress' : data.annualRead ? 'annual_read_strategy' : 'export_step',
      stage: sumOfWorkers ? stage + '（各进程累计）' : stage, jobId: job.id, traceId: job.request_id,
      durationMs: duration, totalDurationMs: Math.max(sumOfWorkers ? 0 : duration ?? 0, sinceCreation),
    })
  }

  private publish(job: Job, result: WorkerResult, partial: string, target: string) {
    const startedAt = performance.now()
    let moved = false
    try {
      if (job.format === 'folder' && (!this.annualFolder(partial) || existsSync(target))) {
        throw new ReaderError(409, '年度导出目录未准备好，请重新发起。')
      }
      renameSync(partial, target)
      moved = true
      this.transition({ ...job, path: target, count: result.count ?? job.count,
        total_count: result.count ?? job.count, missing_media: result.missing_media ?? 0,
        first_date: result.first_date, last_date: result.last_date,
        total_sessions: result.total_sessions ?? job.total_sessions, processed_sessions: result.processed_sessions ?? job.processed_sessions,
        current_session: undefined, annual_progress: undefined }, 'completed')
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

  annualPreview(reference: unknown, id: string) {
    const ref = accountRef(reference)
    this.readers.selected(ref)
    const task = this.#annualPreviews.get(jobId(id))
    if (!task || task.account !== ref || (task.finished !== undefined && Date.now() - task.finished >= ANNUAL_PREVIEW_TTL)) {
      throw new ReaderError(404, '年度会话清单已失效，请重新统计')
    }
    return visiblePreview(task)
  }

  private stopAnnualPreview(error: string) {
    const running = this.#annualCounting
    if (!running || running.task.finished !== undefined) return
    Object.assign(running.task, { status: 'failed', error, finished: Date.now() })
    running.abort.abort()
  }

  previewAnnual(body: unknown, traceId?: string) {
    if (!record(body)) throw new ReaderError(422, '导出参数无效')
    if (this.#closed) throw new ReaderError(503, '服务正在退出')
    const ref = accountRef(body.account_ref)
    // Local exports use the selected readable account, including offline history.
    this.readers.selected(ref)
    const { bounds, scope } = annualExportScope(body)
    const previous = this.#annualCounting
    if (previous && previous.task.finished === undefined && previous.task.account === ref && previous.task.scope === scope) {
      return visiblePreview(previous.task)
    }
    const credentials = this.readers.workerCredentials(ref)
    const started = Date.now()
    this.stopAnnualPreview('已按新范围重新统计')
    const recent = [...this.#annualPreviews.values()].reverse()
    for (const [index, task] of recent.entries()) {
      if (index >= 7 || (task.finished !== undefined && started - task.finished >= ANNUAL_PREVIEW_TTL)) {
        this.#annualPreviews.delete(task.id)
      }
    }
    const task: AnnualPreview = { id: randomUUID().replaceAll('-', ''), account: ref,
      bounds, scope, status: previous ? 'queued' : 'running', checked: 0, total: 0 }
    this.#annualPreviews.set(task.id, task)
    const abort = new AbortController()
    const done = (previous?.done ?? Promise.resolve()).then(async () => {
      abort.signal.throwIfAborted()
      task.status = 'running'
      const result = await runAnnualPreview(credentials, bounds, progress => {
        if (!abort.signal.aborted) Object.assign(task, progress)
      }, abort.signal, undefined, (sqlScope, event) => {
        if (!abort.signal.aborted) this.logs.annualSql(traceId || task.id, task.id, sqlScope, started, event)
      })
      abort.signal.throwIfAborted()
      Object.assign(task, result, { status: 'completed', finished: Date.now() })
    }).catch((error: unknown) => {
      if (abort.signal.aborted) return
      task.status = 'failed'
      task.error = error instanceof ReaderError ? error.message : '会话统计中断，请重新统计'
      task.finished = Date.now()
    }).finally(() => {
      if (this.#annualCounting?.task === task) this.#annualCounting = undefined
    })
    this.#annualCounting = { abort, task, done }
    return visiblePreview(task)
  }

  createAnnual(body: unknown, traceId?: string) {
    if (!record(body)) throw new ReaderError(422, '导出参数无效')
    if (this.#closed) throw new ReaderError(503, '服务正在退出')
    const ref = accountRef(body.account_ref)
    const preview = this.annualPreview(ref, boundedText(body.preview_id, '会话清单编号', 32))
    if (preview.status !== 'completed' || !preview.sessions) throw new ReaderError(409, '请等会话统计完再导出')
    if (!Array.isArray(body.session_ids) || !body.session_ids.length || body.session_ids.length > preview.sessions.length) {
      throw new ReaderError(422, '请选中需要导出的会话')
    }
    const selected = new Set(body.session_ids.map(id => boundedText(id, '会话 ID', 256)))
    const sessions = preview.sessions.filter(session => selected.has(session.id))
    if (sessions.length !== selected.size) throw new ReaderError(409, '会话与本次统计范围不一致，请重新选取')
    if (Number(this.index().prepare(`SELECT count(*) AS n FROM jobs WHERE ${ACTIVE}`).get()?.n) >= 10) {
      throw new ReaderError(429, '导出队列已满，请稍后再试')
    }
    const task = this.#annualPreviews.get(preview.id)!
    const range = body.year != null || body.range != null ? annualExportScope(body) : task
    const now = new Date(Date.now() + 8 * 3_600_000).toISOString().replace('Z', '+08:00')
    const job: Job = {
      id: randomUUID().replaceAll('-', ''), account_ref: ref, kind: 'annual', format: 'folder',
      session_id: '', session_name: '岁末来信聊天文本', scope: range.scope, created_at: now, request_id: traceId,
      status: 'queued', count: 0, total_count: null, missing_media: 0, processed_sessions: 0, total_sessions: sessions.length,
      annual_bounds: range.bounds, annual_sessions: sessions, annual_contents: 'own-windows',
      ...(range.scope !== task.scope ? { annual_ranking_scope: task.scope } : {}),
    }
    this.transition(job, 'queued')
    this.schedule()
    return visibleJob(job)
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
      this.logStep(job, '请求停止导出', { status: 'cancelling', count: job.count })
      await this.#active.stop()
      return visibleJob(this.get(id, account))
    }
    return visibleJob(job)
  }

  download(reference: unknown, id: string, extension: string, res: Response) {
    const account = accountRef(reference)
    const reader = this.readers.selected(account)
    const job = this.get(id, account)
    if (job.format === 'folder') throw new ReaderError(404, '请通过 DSH 复制导出文件夹')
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
    const range = exportDates(job) ?? '全部记录'
    let filename = job.kind === 'annual' ? '岁末来信聊天文本-' + range + '.zip'
      : job.kind === 'roster' ? job.download_name : momentsDownloadName(job, () => this.momentsOwnerName(account))
    if (filename === undefined) {
      const owner = validName(reader.conversation(reader.account).original_name || reader.account) || '当前账号'
      const title = validName(job.session_name) || '聊天记录'
      filename = `${owner}-${title}-${range}-${job.created_at.slice(0, 10)}.${info.extension}`
    }
    res.set({ 'Content-Type': info.mime, 'Content-Disposition': filenameHeader(filename, job.kind === 'annual' ? 'chat' : job.kind, job.format),
      'Cache-Control': 'no-store' })
    return res.sendFile(file)
  }

  folderSource(reference: unknown, id: string) {
    const account = accountRef(reference)
    this.readers.selected(account)
    const job = this.get(id, account)
    if (job.kind !== 'annual' || job.format !== 'folder' || job.status !== 'completed' || !job.path) {
      throw new ReaderError(404, '导出文件夹不可用')
    }
    const expected = this.output(job)
    const path = job.path === expected ? this.annualFolder(expected) : undefined
    if (!path) throw new ReaderError(404, '导出文件夹已移走或不可读取')
    const filename = '岁末来信聊天文本-' + (exportDates(job) ?? job.created_at.slice(0, 10))
    return { id: job.id, path, filename }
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
    let job = JSON.parse(String(row.metadata)) as Job
    // A queued legacy task has never published a ZIP. Keep its scope and produce a folder.
    if (job.kind === 'annual' && job.format === 'html') job = { ...job, format: 'folder' }
    const started = performance.now()
    try {
      if (job.kind === 'roster') throw new ReaderError(503, '名单导出中断，可重新发起。')
      const target = this.output(job)
      const folder = join(target, '..')
      mkdirSync(folder, { recursive: true })
      const root = realpathSync(this.#root)
      const canonical = realpathSync(folder)
      if (!allowedChild(root, canonical) || (job.format === 'folder' && canonical !== join(root, basename(folder)))) {
        throw new ReaderError(503, '导出目录无效')
      }
      const scratch = join(folder, '.partial-files')
      const partial = target + '.partial'
      // Recheck the selected account at dequeue in case it changed while waiting.
      const credentials = this.readers.workerCredentials(job.account_ref)
      let annualInput: AnnualWorkerInput | undefined
      if (job.kind === 'annual') {
        if (!job.annual_bounds || !job.annual_sessions?.length) throw new ReaderError(503, '年度导出任务缺少范围，请重新发起')
        annualInput = { ...credentials, mode: 'export', bounds: job.annual_bounds, sessions: job.annual_sessions,
          target: partial, scope: job.scope, rankingScope: job.annual_ranking_scope, contents: job.annual_contents }
        job.annual_progress = { phase: 'planning', current_stage: 'starting', planned_count: 0,
          planned_sessions: 0, current_own: 0 }
      }
      this.transition(job, 'running')
      let result: WorkerResult | undefined
      let momentsPhase: keyof typeof MOMENTS_PHASES = 'scanning'
      let momentsStarted = performance.now()
      let momentsCount = 0
      const logMomentsPhase = (status: string) => this.logStep(job,
        job.format === 'markdown' ? '查询动态与写入 Markdown' : MOMENTS_PHASES[momentsPhase],
        { status, startedAt: momentsStarted, count: momentsCount })
      const receive = (message: WorkerResult | ChatExportStep | AnnualWorkerMessage) => {
        if (message.type === 'annual_sql') {
          this.logs.annualSql(job.request_id || job.id, job.id, message.sqlScope, Date.parse(job.created_at), message.event)
          return
        }
        if (message.type === 'annual_query_log') {
          const label = ANNUAL_QUERY_LABELS[message.query.operation]
          const summary = message.status === 'running' ? '长时间未返回' : message.status === 'completed' ? '已返回' : '失败'
          this.logStep(job, label + ' · ' + summary, {
            status: message.status, count: message.count, totalCount: message.total, durationMs: message.durationMs,
            annualQuery: message.query, level: message.status === 'running' ? 'warning' : undefined,
          })
          return
        }
        if (message.type === 'annual_activity') {
          const label = ANNUAL_EXPORT_ACTIVITY[message.stage]
          const stage = message.waitingMs === undefined ? (message.sampled ? label + ' · 处理进度' : label)
            : message.stage === 'waiting' ? '仍在等待可用的读取进程' : '暂无新进度 · ' + label
          this.logStep(job, stage, {
            status: 'running', annualProgress: true, count: message.count, totalCount: message.total,
            durationMs: message.waitingMs, level: message.sampled ? 'debug' : undefined,
          })
          return
        }
        if (message.type === 'annual_strategy') {
          this.logStep(job, '年度正文读取策略', {
            durationMs: message.sampleMs, count: message.written, annualRead: message,
            status: message.failed ? 'failed' : 'completed',
            sumOfWorkers: message.timeBasis === 'worker-sum',
          })
          return
        }
        if (message.type === 'annual_step') {
          this.logStep(job, ANNUAL_EXPORT_STEPS[message.step], {
            durationMs: message.durationMs, count: message.count, status: message.failed ? 'failed' : 'completed',
            sumOfWorkers: message.timeBasis === 'worker-sum',
          })
          return
        }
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
        const imageProgress = 'image_progress' in message ? message.image_progress : undefined
        if (job.kind === 'moments') {
          const progress = record(imageProgress) ? imageProgress : undefined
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
            total_count: message.total_count ?? live.total_count, image_progress: imageProgress,
            annual_progress: message.annual_progress,
            processed_sessions: message.processed_sessions ?? live.processed_sessions,
            total_sessions: message.total_sessions ?? live.total_sessions, current_session: message.current_session })
        } catch (error) {
          this.logStep(job, '保存导出进度', { error })
          void this.#active?.stop().catch(error => this.logStep(job, '停止导出', { error }))
        }
      }
      const finish = () => {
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
        } catch (error) {
          this.logStep(job, '结束导出与清理临时文件', { error })
        } finally {
          this.cleanStaging(job, target)
          this.#active = undefined
          this.schedule()
        }
      }
      if (annualInput) {
        const controller = new AbortController()
        this.logStep(job, '启动年度导出', { startedAt: started })
        const done = runAnnualExport(annualInput, receive, controller.signal).catch(error => {
          if (!controller.signal.aborted) this.logStep(job, '年度导出异常', { error })
          result = { type: 'error', message: error instanceof ReaderError ? error.message : undefined }
        }).finally(finish)
        this.#active = { id: job.id, stop: () => { controller.abort(); return done } }
      } else {
        const script = job.kind === 'moments' ? './moments-export-worker.js' : './chat-export-worker.js'
        const workerData = {
          ...credentials, sessionId: job.session_id, title: job.session_name, scope: job.scope,
          format: job.format, scratch, target: partial, dataDir: this.settings.dataDir,
          startSeconds: job.startSeconds, endSeconds: job.endSeconds,
        } satisfies Omit<ChatWorkerInput, 'format'> & { format: Format | 'folder' }
        const worker = new Worker(new URL(script, import.meta.url), { workerData })
        const done = new Promise<void>(resolve => worker.once('exit', () => { finish(); resolve() }))
        this.#active = { id: job.id, stop: async () => { await worker.terminate(); await done } }
        this.logStep(job, '启动导出工作线程', { startedAt: started })
        worker.on('message', receive)
        worker.on('error', error => {
          this.logStep(job, '导出工作线程异常', { error })
          result = { type: 'error' }
        })
      }
    } catch (error) {
      this.logStep(job, '启动导出', { startedAt: started, error })
      this.transition({ ...job, error: endOfError(error) }, 'failed')
      this.schedule()
    }
  }

  async onApplicationShutdown() {
    this.#closed = true
    this.#unsubscribeAnnual?.()
    const counting = this.#annualCounting
    counting?.abort.abort()
    await counting?.done
    this.#annualPreviews.clear()
    await this.#active?.stop()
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

  @Post('annual/preview')
  @HttpCode(202)
  previewAnnual(@Body() payload: unknown, @Res({ passthrough: true }) response: Response) {
    return this.exports.previewAnnual(payload, String(response.getHeader('X-Trace-ID') ?? ''))
  }

  @Get('annual/preview/:id')
  annualPreview(@Param('id') id: string, @Query('account_ref') ref: unknown) {
    return this.exports.annualPreview(ref, id)
  }

  @Post('annual')
  @HttpCode(202)
  createAnnual(@Body() payload: unknown, @Res({ passthrough: true }) response: Response) {
    return this.exports.createAnnual(payload, String(response.getHeader('X-Trace-ID') ?? ''))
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
    const job = this.exports.detail(payload.account_ref, id)
    if (job.status !== 'completed') {
      throw new ReaderError(409, '请等待导出完成再保存文件。')
    }
    const lifecycle = new AbortController()
    const closed = () => lifecycle.abort()
    if (response.destroyed) closed()
    response.once('close', closed)
    try {
      return await requestNativeSave(id, lifecycle.signal, job.format === 'folder')
    } finally {
      response.off('close', closed)
    }
  }

  @Get('chat')
  list(@Query('account_ref') ref: unknown) { return this.exports.list(ref) }

  @Get('chat/:id')
  detail(@Param('id') id: string, @Query('account_ref') ref: unknown) { return this.exports.detail(ref, id) }

  @Get('chat/:id/folder')
  @Header('Cache-Control', 'no-store')
  folder(@Param('id') id: string, @Query('account_ref') ref: unknown, @Headers('x-wechat-workbench-grant') grant: unknown) {
    requireNativeSaveGrant(grant)
    return this.exports.folderSource(ref, id)
  }

  @Post('chat/:id/cancel')
  @HttpCode(200)
  cancel(@Param('id') id: string, @Query('account_ref') ref: unknown) { return this.exports.cancel(ref, id) }

  @Get(['chat/:id/txt', 'chat/:id/md', 'chat/:id/zip', 'chat/:id/csv'])
  download(@Param('id') id: string, @Query('account_ref') ref: unknown, @Res() res: Response) {
    const extension = res.req.path.split('/').at(-1) ?? ''
    return this.exports.download(ref, id, extension, res)
  }
}
