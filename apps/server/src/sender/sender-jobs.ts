import {
  Body, Controller, Get, Header, HttpCode, Inject, Injectable, Optional, Param, Post, Put, Query, Req, Res,
  type BeforeApplicationShutdown,
} from '@nestjs/common'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Request, Response } from 'express'
import { AndroidSender } from './android-sender.js'
import { DeviceBridge } from './device-bridge.js'
import { ReaderState } from '../reader/reader-state.js'
import { serverSettings, type ServerSettings } from '../shared/server-settings.js'
import { RuntimeLogService } from '../observability/runtime-logs.js'
import { trialTemplate } from '../reports/report-trial-template.js'
import { ReaderError, record } from '../shared/input.js'
import { MAX_SENDER_ASSET, senderJob, senderUuid, type SenderJob, type SenderResult, type SenderTarget, type SenderTextSend } from './sender-job-types.js'
import { senderTextPreview } from './sender-text.js'

const IMAGE_FORMATS = new Set(['.png', '.jpg', '.jpeg'])
const FILE_FORMATS = new Set(['.txt', '.pdf', '.html'])
const AUTH_UPLOADS = new Set([...IMAGE_FORMATS, '.txt', '.pdf'])
const HISTORY_LIMIT = 100
const AI_SOURCES = new Set(['ai_chat', 'chat_summary', 'member_review', 'chat_trial'])
const PNG = Buffer.from('89504e470d0a1a0a', 'hex')
const trialScript = /<script>([\s\S]*?)<\/script>/.exec(trialTemplate)?.[1] ?? ''
const trialPolicy = "sandbox allow-scripts; default-src 'none'; style-src 'unsafe-inline'; img-src data:; script-src 'sha256-"
  + createHash('sha256').update(trialScript).digest('base64') + "'"
type SendState = { payload: string; result: string; source?: string }
type ActiveSend = { id: string; traceId: string | undefined; startedAt: number; queuedAt: number }
type TrialResume = (id: string) => Promise<{ request_id: string }> | { request_id: string }
type SenderReport = 'pdf' | 'trial-html'

const DEVICE_STEPS = new Map([
  ['手机已息屏，正在唤醒', '唤醒手机'],
  ['正在打开手机微信', '打开手机微信'],
  ['已校验手机端附件，正在准备微信分享', '校验手机附件'],
  ['手机上的临时分享附件未能清理', '清理手机附件失败'],
  ['演练步骤已完成', '完成演练步骤'],
  ['手机已确认发送', '手机确认发送'],
])

function template(id: string, name: string, text: string, mode: 'send' | 'dry_run', kind: SenderTarget['kind'] = 'contact') {
  return senderJob({ version: 1, request_id: randomUUID(), mode, target: { id, name, kind }, messages: [{ type: 'text', text }] })
}

@Injectable()
export class SenderJobsService implements BeforeApplicationShutdown {
  readonly #dir: string
  #db?: DatabaseSync
  #active: ActiveSend | null = null
  #scheduled = false
  #stopped = false
  #resumeTrial?: TrialResume

  constructor(
    @Inject(serverSettings) private readonly settings: ServerSettings,
    @Inject(ReaderState) private readonly readers: ReaderState,
    @Inject(DeviceBridge) private readonly device: DeviceBridge,
    @Inject(AndroidSender) private readonly android: AndroidSender,
    @Optional() @Inject(RuntimeLogService) private readonly logs?: RuntimeLogService,
  ) {
    this.#dir = join(settings.dataDir, 'sender')
  }

  private db() {
    if (this.#db) return this.#db
    mkdirSync(this.#dir, { recursive: true })
    const db = new DatabaseSync(join(this.#dir, 'jobs.sqlite'))
    db.exec(`PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, payload TEXT, result TEXT, trace_id TEXT);
      CREATE TABLE IF NOT EXISTS sender_history (job_id TEXT PRIMARY KEY, source TEXT, created_ms INTEGER)`)
    if (!db.prepare('PRAGMA table_info(jobs)').all().some(column => column.name === 'trace_id')) {
      db.exec('ALTER TABLE jobs ADD COLUMN trace_id TEXT')
    }
    this.#db = db
    db.exec(`INSERT OR IGNORE INTO sender_history SELECT id, '历史任务', NULL FROM
      (SELECT id, rowid FROM jobs ORDER BY rowid DESC LIMIT ${HISTORY_LIMIT})
      WHERE NOT EXISTS(SELECT 1 FROM sender_history) ORDER BY rowid`)
    for (const row of db.prepare(`SELECT result,trace_id FROM jobs WHERE json_extract(result,'$.status') IN ('queued','running')`).all()) {
      const outcome = JSON.parse(String(row.result)) as SenderResult
      outcome.status = outcome.status === 'running' && !outcome.trial_generation ? 'uncertain' : 'failed'
      if (outcome.trial_generation) outcome.trial_resumable = true
      this.step(outcome, outcome.trial_generation
        ? '服务已重启，审判任务可从已保存的步骤继续'
        : '服务已重启，任务中断。请先在手机核对发送结果')
      const traceId = typeof row.trace_id === 'string' ? row.trace_id : undefined
      this.logs?.withBusinessTrace(() => this.logJob('重启后恢复任务状态', outcome.status, { jobId: outcome.request_id }), { traceId, fresh: true })
    }
    return db
  }

  private assetsFolder(id: string) {
    return join(this.#dir, 'assets', senderUuid(id))
  }

  upload(id: string, name: unknown, data: unknown) {
    return this.writeAsset(id, name, data, AUTH_UPLOADS)
  }

  private writeAsset(id: string, name: unknown, data: unknown, formats: ReadonlySet<string>) {
    id = senderUuid(id)
    if (typeof name !== 'string') throw new ReaderError(422, '附件文件名无效')
    const filename = basename(name.replaceAll('\\', '/'))
    const suffix = extname(filename).toLowerCase()
    if (!filename || Buffer.byteLength(filename) > 200 || /[\u0000-\u001f\u007f]/.test(filename)) {
      throw new ReaderError(422, '附件文件名无效')
    }
    if (!formats.has(suffix)) throw new ReaderError(422, '附件类型不受支持')
    if (!Buffer.isBuffer(data) || !data.length) throw new ReaderError(422, '附件不能为空')
    if (data.length > MAX_SENDER_ASSET) throw new ReaderError(413, '附件不能超过 20 MB')
    const folder = this.assetsFolder(id)
    mkdirSync(dirname(folder), { recursive: true })
    try {
      mkdirSync(folder)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new ReaderError(409, '附件 ID 已存在')
      throw new ReaderError(503, '无法创建附件目录')
    }
    try {
      writeFileSync(join(folder, 'asset' + suffix), data, { flag: 'wx' })
      writeFileSync(join(folder, 'filename.json'), JSON.stringify(filename), { flag: 'wx' })
    } catch {
      if (realpathSync(folder) === folder) {
        rmSync(join(folder, 'asset' + suffix), { force: true })
        rmSync(join(folder, 'filename.json'), { force: true })
      }
      throw new ReaderError(503, '无法写入附件')
    }
    return { asset_id: id }
  }

  stageGeneratedPdf(id: string, name: string, data: Buffer) {
    if (!data.subarray(0, 5).equals(Buffer.from('%PDF-'))) throw new ReaderError(502, '梳理结果不是有效的 PDF')
    return this.stageReport(id, name, data, '.pdf')
  }

  stageGeneratedTrialHtml(id: string, name: string, data: Buffer) {
    if (!/<(?:!doctype\s+html|html\b)/i.test(data.subarray(0, 4096).toString('utf8'))) {
      throw new ReaderError(502, '审判结果不是有效的 HTML')
    }
    return this.stageReport(id, name, data, '.html')
  }

  private stageReport(id: string, name: string, data: Buffer, extension: string) {
    try {
      return this.writeAsset(id, name, data, new Set([extension]))
    } catch (error) {
      if (!(error instanceof ReaderError && error.status === 409)) throw error
      const existing = this.asset(id, 'file')
      if (extname(existing.path) !== extension || existing.filename !== name) throw error
      const saved = readFileSync(existing.path)
      if (extension === '.pdf' ? !saved.subarray(0, 5).equals(Buffer.from('%PDF-')) : !saved.equals(data)) throw error
      return { asset_id: id }
    }
  }

  private asset(id: string, kind: 'image' | 'file') {
    const folder = this.assetsFolder(id)
    try {
      const native = realpathSync(folder)
      if (native !== folder) throw new Error()
      const files = readdirSync(folder).filter(name => /^asset\.[a-z]+$/.test(name))
      if (files.length !== 1 || !(kind === 'image' ? IMAGE_FORMATS : FILE_FORMATS).has(extname(files[0]!))) throw new Error()
      const path = join(folder, files[0]!)
      if (realpathSync(path) !== path) throw new Error()
      const info = statSync(path)
      if (!info.isFile() || info.size > MAX_SENDER_ASSET) throw new Error()
      const metadata = join(folder, 'filename.json')
      if (realpathSync(metadata) !== metadata || statSync(metadata).size > 4096) throw new Error()
      const filename: unknown = JSON.parse(readFileSync(metadata, 'utf8'))
      if (typeof filename !== 'string' || basename(filename.replaceAll('\\', '/')) !== filename
          || Buffer.byteLength(filename) > 200 || /[\u0000-\u001f\u007f]/.test(filename)) throw new Error()
      return { type: kind, path, filename }
    } catch {
      throw new ReaderError(422, '附件不存在或类型与消息不匹配')
    }
  }

  private stored(id: string): SendState {
    const result = this.db().prepare(`SELECT j.payload,j.result,h.source FROM jobs j LEFT JOIN sender_history h ON h.job_id=j.id WHERE j.id=?`)
      .get(senderUuid(id)) as SendState | undefined
    if (!result) throw new ReaderError(404, '发送任务不存在')
    return result
  }

  job(id: string) {
    const stored = this.stored(id)
    const result = JSON.parse(stored.result) as SenderResult
    const kind = stored.source === 'chat_summary' ? 'pdf' : stored.source === 'chat_trial' ? 'trial-html' : undefined
    return { ...result, reports: kind && this.reportAsset(id, kind) ? [kind] : [] }
  }

  private reportAsset(id: string, kind: SenderReport) {
    try {
      const found = this.asset(id, 'file')
      return extname(found.path) === (kind === 'pdf' ? '.pdf' : '.html') ? found : undefined
    } catch {
      return undefined
    }
  }

  report(id: string, kind: SenderReport) {
    const source = kind === 'pdf' ? 'chat_summary' : 'chat_trial'
    const asset = this.stored(id).source === source ? this.reportAsset(id, kind) : undefined
    if (!asset) throw new ReaderError(404, kind === 'pdf' ? '梳理 PDF 尚未生成或已不可用' : '审判报告尚未生成')
    return { data: readFileSync(asset.path), name: asset.filename }
  }

  async modelHistory(id: string) {
    id = senderUuid(id)
    const source = this.stored(id).source
    if (!source || !AI_SOURCES.has(source)) throw new ReaderError(404, 'AI 任务不存在')
    if (!this.logs) return []
    const events = (await this.logs.events({ reference: id, event: 'model.complete' })).filter(event => event.job_id === id
      && 'operation' in event && event.operation === 'model.complete' && 'phase' in event)
    return Promise.all(events.reverse().map(async event => {
      const phase = 'phase' in event ? event.phase : undefined
      const result = {
        msg: phase === 'request' ? '模型请求' : phase === 'result' ? '模型响应' : '模型调用失败',
        timestamp: event.timestamp, provider: event.provider ?? undefined, model: event.model ?? undefined,
        status: event.http_status ?? undefined, elapsed_seconds: event.duration_ms === null ? undefined : event.duration_ms / 1000,
      }
      try {
        const { text } = await this.logs!.payload(event, 0, 262_144)
        return { ...result, [phase === 'request' ? 'request_body' : 'response_body']: text }
      } catch {
        return result
      }
    }))
  }

  private screenPath(id: string, step: number) {
    return join(this.#dir, 'screens', senderUuid(id), step + '.png')
  }

  private recordScreen(result: SenderResult, index: number, image: Buffer) {
    if (image.length > MAX_SENDER_ASSET || !image.subarray(0, PNG.length).equals(PNG)) return
    if (!this.db().prepare('SELECT 1 FROM (SELECT job_id FROM sender_history ORDER BY rowid DESC LIMIT ?) WHERE job_id=?')
      .get(HISTORY_LIMIT, result.request_id)) return
    const path = this.screenPath(result.request_id, index)
    try {
      mkdirSync(dirname(path), { recursive: true })
      if (realpathSync(dirname(path)) !== dirname(path)) return
      writeFileSync(path, image, { flag: 'wx' })
      result.screens ??= []
      result.screens.push(index)
    } catch {
      // Screenshots are diagnostic only and must not change delivery status.
    }
  }

  historyScreen(id: string, index: number) {
    const missing = () => new ReaderError(404, '截图不存在')
    if (!Number.isSafeInteger(index) || index < 0) throw missing()
    const result = JSON.parse(this.stored(id).result) as SenderResult
    if (!result.screens?.includes(index)) throw missing()
    const path = this.screenPath(id, index)
    try {
      if (realpathSync(path) !== path || statSync(path).size > MAX_SENDER_ASSET) throw new Error()
      return readFileSync(path)
    } catch {
      throw missing()
    }
  }

  private pruneScreens() {
    const cutoff = this.db().prepare('SELECT job_id FROM sender_history ORDER BY rowid DESC LIMIT 1 OFFSET ?')
      .get(HISTORY_LIMIT)
    if (!cutoff || typeof cutoff.job_id !== 'string') return
    try {
      const path = dirname(this.screenPath(cutoff.job_id, 0))
      if (realpathSync(path) !== path) return
      for (const name of readdirSync(path)) {
        if (/^\d+\.png$/.test(name)) rmSync(join(path, name), { force: true })
      }
      rmdirSync(path)
    } catch {
      // A missing or moved screenshot directory does not affect job history.
    }
  }

  private step(result: SenderResult, message: string, capture?: { image?: Buffer; textSend?: SenderTextSend }) {
    result.step_times_ms ??= Array.from(result.steps, () => null)
    if (capture?.image) this.recordScreen(result, result.steps.length, capture.image)
    if (capture?.textSend) {
      result.text_sends ??= []
      result.text_sends.push(capture.textSend)
    }
    result.steps.push(message)
    result.step_times_ms.push(Date.now())
    this.#db?.prepare('UPDATE jobs SET result=? WHERE id=?').run(JSON.stringify(result), result.request_id)
  }

  private logJob(stage: string, status: SenderResult['status'], details: {
    jobId?: string; startedAt?: number; queuedAt?: number; error?: unknown
  } = {}) {
    if (!this.logs) return
    const { jobId, startedAt, queuedAt, error } = details
    this.logs.lifecycle({
      module: 'sender', event: 'sender_job', stage, status, jobId, startedAt, error,
      totalDurationMs: queuedAt === undefined ? undefined : Math.round((performance.now() - queuedAt) * 10) / 10,
    })
  }

  queue(raw: unknown, source = 'manual') {
    return this.submit(raw, source)
  }

  setTrialResume(resume: TrialResume) { this.#resumeTrial = resume }

  beginTrialHistory(raw: unknown) {
    const job = senderJob(raw)
    if (this.#stopped) throw new ReaderError(503, '服务正在退出')
    const db = this.db()
    const stored = db.prepare('SELECT h.source,j.result FROM jobs j LEFT JOIN sender_history h ON h.job_id=j.id WHERE j.id=?')
      .get(job.request_id)
    if (stored) {
      if (stored.source !== 'chat_trial') throw new ReaderError(409, '任务 ID 已用于其他发送请求')
      return JSON.parse(String(stored.result)) as SenderResult
    }
    return this.enqueue(job, 'chat_trial', performance.now(), undefined, true)
  }

  updateTrialHistory(id: string, status: 'running' | 'completed' | 'failed', step: string) {
    if (this.#stopped) throw new ReaderError(503, '服务正在退出')
    const row = this.stored(id)
    const result = JSON.parse(row.result) as SenderResult
    if (row.source !== 'chat_trial' || !result.trial_generation) throw new ReaderError(409, '审判任务不可更新')
    result.status = status
    result.trial_resumable = status === 'failed'
    this.step(result, step)
    return result
  }

  queueTrialDelivery(raw: unknown) {
    const job = senderJob(raw)
    if (this.#stopped) throw new ReaderError(503, '服务正在退出')
    const db = this.db()
    const stored = db.prepare('SELECT h.source,j.payload,j.result FROM jobs j LEFT JOIN sender_history h ON h.job_id=j.id WHERE j.id=?')
      .get(job.request_id)
    if (!stored) return this.queue(job, 'chat_trial_delivery')
    if (stored.source !== 'chat_trial_delivery' || JSON.stringify(senderJob(JSON.parse(String(stored.payload)))) !== JSON.stringify(job)) {
      throw new ReaderError(409, '任务 ID 已用于另一份发送请求')
    }
    const result = JSON.parse(String(stored.result)) as SenderResult
    if (result.status !== 'failed' || result.items.includes('sent') || result.text_sends?.length) return result
    for (const item of job.messages) if (item.type !== 'text') this.asset(item.asset_id, item.type)
    result.status = 'queued'
    result.items.fill('pending')
    this.step(result, '审判发送任务已重新排队')
    this.schedule()
    return result
  }

  completedTextSends(group: string, start: number, end: number): [string, number, number][] {
    const rows = this.db().prepare("SELECT result FROM jobs WHERE json_extract(payload,'$.target.id')=? AND json_type(result,'$.text_sends')='array'")
      .all(group)
    return rows.flatMap(row => ((JSON.parse(String(row.result)) as SenderResult).text_sends ?? [])
      .filter(([, earliest, latest]) => latest >= start && earliest <= end)
      .map(([, earliest, latest, sent]): [string, number, number] => [sent, earliest - 999, latest + 1000]))
  }

  recordGenerationFailure(raw: unknown, source: string, reason: string) {
    return this.submit(raw, source, reason)
  }

  private submit(raw: unknown, source: string, generationFailure?: string) {
    const submit = () => {
      const start = performance.now()
      let job: SenderJob | undefined
      try {
        if (this.#stopped) throw new ReaderError(503, '服务正在退出')
        job = senderJob(raw)
        return this.enqueue(job, source, start, generationFailure)
      } catch (error) {
        this.logJob('提交任务失败', 'failed', { jobId: job?.request_id, startedAt: start, error })
        throw error
      }
    }
    return this.logs ? this.logs.withBusinessTrace(submit) : submit()
  }

  private enqueue(job: SenderJob, source: string, startedAt: number, generationFailure?: string, trialGeneration = false) {
    const db = this.db()
    const prior = db.prepare('SELECT payload,result FROM jobs WHERE id=?').get(job.request_id)
    if (prior) {
      if (JSON.stringify(senderJob(JSON.parse(String(prior.payload)))) !== JSON.stringify(job)) {
        throw new ReaderError(409, '任务 ID 已用于另一份请求')
      }
      return JSON.parse(String(prior.result)) as SenderResult
    }
    for (const item of job.messages) if (item.type !== 'text') this.asset(item.asset_id, item.type)
    const result: SenderResult = {
      request_id: job.request_id, status: 'queued', steps: [], step_times_ms: [], items: job.messages.map(() => 'pending'),
      ...(job.trigger_text ? { trigger_text: job.trigger_text } : {}),
    }
    if (trialGeneration) {
      result.status = 'running'
      result.trial_generation = true
      result.trial_resumable = false
    } else if (generationFailure) {
      result.status = 'failed'
      result.steps = [generationFailure]
      result.step_times_ms = [Date.now()]
      result.items.fill('failed')
      result.generation_failed = true
    }
    db.exec('BEGIN IMMEDIATE')
    try {
      db.prepare('INSERT INTO jobs(id,payload,result,trace_id) VALUES(?,?,?,?)').run(
        job.request_id, JSON.stringify(job), JSON.stringify(result), this.logs?.currentTraceId() ?? null,
      )
      db.prepare('INSERT INTO sender_history(job_id,source,created_ms) VALUES(?,?,?)').run(job.request_id, source, Date.now())
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    this.logJob(trialGeneration ? '开始生成审判报告' : generationFailure ? '生成回复失败' : '任务已入队',
      result.status, { jobId: job.request_id, startedAt })
    this.pruneScreens()
    if (!generationFailure && !trialGeneration) this.schedule()
    return result
  }

  history(offset: number, limit: number) {
    if (!Number.isInteger(offset) || offset < 0 || offset >= HISTORY_LIMIT || !Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new ReaderError(422, '日志分页参数无效')
    }
    return this.db().prepare(`SELECT h.job_id,h.source,h.created_ms,j.payload,j.result FROM sender_history h
      JOIN jobs j ON j.id=h.job_id ORDER BY h.rowid DESC LIMIT ? OFFSET ?`).all(Math.min(limit, HISTORY_LIMIT - offset), offset)
      .map(row => ({ id: row.job_id, source: row.source, created_ms: row.created_ms,
        target: (JSON.parse(String(row.payload)) as SenderJob).target, status: (JSON.parse(String(row.result)) as SenderResult).status }))
  }

  retry(id: string) {
    const retry = () => {
      const start = performance.now()
      let jobId: string | undefined
      try {
        jobId = senderUuid(id)
        const result = this.retryJob(jobId)
        if (result instanceof Promise) {
          const trialId = jobId
          return result.then(value => {
            this.logJob('已提交审判续跑', 'running', { jobId: trialId, startedAt: start })
            return value
          }, error => {
            this.logJob('续跑审判失败', 'failed', { jobId: trialId, startedAt: start, error })
            throw error
          })
        }
        this.logJob('已提交重试任务', 'queued', { jobId, startedAt: start })
        return result
      } catch (error) {
        this.logJob('重试任务失败', 'failed', { jobId, startedAt: start, error })
        throw error
      }
    }
    return this.logs ? this.logs.withBusinessTrace(retry) : retry()
  }

  private retryJob(id: string) {
    const row = this.stored(id)
    const previous = JSON.parse(row.result) as SenderResult
    if (['queued', 'running'].includes(previous.status)) throw new ReaderError(409, '请等原任务执行结束后再重试')
    if (previous.status === 'uncertain' || (previous.status === 'failed' && previous.items.includes('sent'))) {
      throw new ReaderError(409, '部分消息已发出或结果待核对，请在手机上确认后，重新提交需要发送的内容')
    }
    if (row.source === 'chat_trial') {
      if (previous.status !== 'failed' || !previous.trial_resumable || !this.#resumeTrial) {
        throw new ReaderError(409, '此审判任务没有可复用的续跑上下文')
      }
      return this.#resumeTrial(id)
    }
    if (row.source === 'chat_trial_delivery') throw new ReaderError(409, '请在对应的审判任务中续跑')
    if (previous.generation_failed) throw new ReaderError(409, '回复生成失败，请在群内重新发送指令')
    const result = this.queue({ ...senderJob(JSON.parse(row.payload)), request_id: randomUUID() }, row.source)
    return { request_id: result.request_id }
  }

  private resolveTarget(target: SenderTarget) {
    if (target.kind === 'file_helper') return { ...target, name: '文件传输助手' }
    if (target.kind === 'contact') return target
    if (!/^.+@chatroom$/.test(target.id)) throw new ReaderError(422, '群 ID 无效')
    const reader = this.readers.selected()
    const conversation = reader.conversation(target.id)
    if (conversation.name === target.id || ![conversation.name, conversation.original_name].includes(target.name)) {
      throw new ReaderError(409, '群名称已变化或无法核对，请重新选择群聊')
    }
    const matches = reader.conversations(conversation.name, 'group', 0, 100).items.filter(item => item.name === conversation.name)
    if (matches.length !== 1 || matches[0]!.id !== target.id) throw new ReaderError(409, '群名称无法唯一确认')
    return { ...target, name: conversation.name, originalName: conversation.original_name }
  }

  private schedule() {
    if (this.#scheduled || this.#active || this.#stopped) return
    this.#scheduled = true
    setImmediate(() => {
      this.#scheduled = false
      void this.runNext().catch(error => {
        this.logs?.withBusinessTrace(() => this.logJob('发送队列读取失败', 'failed', { error }), { fresh: true })
      })
    })
  }

  private async runNext() {
    if (this.#active || this.#stopped) return
    const row = this.db().prepare(`SELECT j.payload,j.result,j.trace_id,h.created_ms FROM jobs j
      LEFT JOIN sender_history h ON h.job_id=j.id WHERE json_extract(j.result,'$.status')='queued' ORDER BY j.rowid LIMIT 1`).get()
    if (!row) return
    const job = senderJob(JSON.parse(String(row.payload)))
    const result = JSON.parse(String(row.result)) as SenderResult
    const traceId = typeof row.trace_id === 'string' ? row.trace_id : undefined
    const queueAge = typeof row.created_ms === 'number' ? Math.max(0, Date.now() - row.created_ms) : 0
    const run = () => this.runJob(job, result, queueAge)
    await (this.logs ? this.logs.withBusinessTrace(run, { traceId, fresh: true }) : run())
  }

  private async runJob(job: SenderJob, result: SenderResult, queueAge: number) {
    const startedAt = performance.now()
    const queuedAt = startedAt - queueAge
    const jobId = job.request_id
    this.#active = { id: jobId, traceId: this.logs?.currentTraceId(), startedAt, queuedAt }
    try {
      result.status = 'running'
      this.step(result, '检查任务附件和手机连接')
      this.logJob('开始执行任务', 'running', { jobId, startedAt: queuedAt, queuedAt })
      const target = this.resolveTarget(job.target)
      const messages = job.messages.map(item => item.type === 'text' ? item : this.asset(item.asset_id, item.type))
      this.logJob('通过收件人与附件检查', 'running', { jobId, startedAt, queuedAt })
      let previousStep = performance.now()
      const done = await this.android.send({ target, mode: job.mode, messages, serial: job.serial,
        captureScreens: true, maxChars: this.sendConfig().maxChars },
        (step, capture) => {
          if (this.#stopped) return
          this.step(result, step, capture)
          const stage = DEVICE_STEPS.get(step) ?? (step.startsWith('@成员搜索：') ? '搜索待提及成员' : '收到手机步骤进度')
          this.logJob(stage, 'running', { jobId, startedAt: previousStep, queuedAt })
          previousStep = performance.now()
        })
      if (this.#stopped) return
      for (let index = 0; index < Math.min(done.sent, result.items.length); index++) result.items[index] = 'sent'
      result.status = done.ok ? 'completed' : done.uncertain ? 'uncertain' : 'failed'
      this.step(result, done.ok ? '发送任务完成' : done.error || '发送任务未完成，请核对手机端结果')
      this.logJob(done.ok ? '任务执行完成' : done.uncertain ? '发送结果待核对' : '手机发送失败', result.status, {
        jobId, startedAt: previousStep, queuedAt,
      })
    } catch (error) {
      if (this.#stopped) return
      result.status = 'failed'
      this.step(result, error instanceof ReaderError ? error.message : '发送失败，请检查已连接的手机')
      this.logJob('任务执行失败', 'failed', { jobId, startedAt, queuedAt, error })
    } finally {
      this.#active = null
      this.schedule()
    }
  }

  progress() {
    return this.#active ? { running: true, steps: this.job(this.#active.id).steps } : { running: false, steps: [] }
  }

  async health() {
    let ready = false
    try {
      ready = (await this.device.status()).connected
    } catch {
      ready = false
    }
    const unknown = { status: 'unknown', detail: '' }
    const fallback = { sender: unknown, screen: unknown, talkback: unknown, bridge: unknown, wechat: unknown }
    const device = ready ? await this.android.health().catch(error => ({
      ...fallback,
      sender: { status: 'unknown', detail: error instanceof ReaderError ? error.message : '无法读取手机状态' },
    })) : fallback
    return { adb: { status: ready ? 'ready' : 'failed', detail: ready ? '' : '请连接并授权一台手机' }, ...device }
  }

  screen() { return this.android.screen() }
  prepareDevice() { return this.android.prepare() }

  private sendConfig() {
    let local: unknown
    try {
      local = JSON.parse(readFileSync(join(this.settings.dataDir, 'config.json'), 'utf8'))
    } catch {
      local = {}
    }
    const configured = record(local) ? local : {}
    const target = typeof configured.default_target === 'string' ? configured.default_target.trim() : ''
    const maxChars = typeof configured.max_chars === 'number' && Number.isSafeInteger(configured.max_chars) && configured.max_chars > 0
      ? configured.max_chars : 1800
    const serial = typeof configured.serial === 'string' ? configured.serial.trim() : ''
    return { target: target || '文件传输助手', maxChars, serial }
  }

  preview(raw: unknown, config = this.sendConfig()) {
    if (!record(raw) || typeof raw.text !== 'string' || raw.text.length > 256 * 1024) throw new ReaderError(422, '消息正文无效')
    const target = typeof raw.target === 'string' && raw.target.trim() ? raw.target.trim() : config.target
    return { target, text: raw.text, dry_run: raw.dry_run === true, ...senderTextPreview(raw.text, config.maxChars) }
  }

  draft(raw: unknown) {
    const config = this.sendConfig()
    const { target, text, dry_run } = this.preview(raw, config)
    if (!text.trim()) throw new ReaderError(422, '消息正文无效')
    const job = template(target, target, text, dry_run ? 'dry_run' : 'send',
      target === '文件传输助手' ? 'file_helper' : 'contact')
    const serial = record(raw) && typeof raw.serial === 'string' ? raw.serial.trim() : config.serial
    return serial ? { ...job, serial } : job
  }

  beforeApplicationShutdown() {
    this.#stopped = true
    if (this.#active) {
      const { id, traceId, startedAt, queuedAt } = this.#active
      const current = this.job(id)
      current.status = 'uncertain'
      this.step(current, '服务退出时任务仍在执行，请先在手机核对发送结果')
      this.logs?.withBusinessTrace(() => this.logJob('退出时发送结果待核对', 'uncertain', { jobId: id, startedAt, queuedAt }), { traceId, fresh: true })
    }
    this.#db?.close()
    this.#db = undefined
  }
}

@Controller('api')
export class SenderJobsController {
  constructor(@Inject(SenderJobsService) private readonly sender: SenderJobsService) {}

  @Get('sender/health')
  health() { return this.sender.health() }

  @Post('sender/prepare-device')
  @HttpCode(200)
  prepareDevice(@Body() body: unknown, @Req() request: Request) {
    const origin = request.get('Origin')
    if (origin && origin !== request.protocol + '://' + request.get('Host')) throw new ReaderError(403, '请在当前工作台准备手机')
    if (!request.is('application/json') || !record(body) || body.confirm !== true) {
      throw new ReaderError(422, '请先确认准备手机')
    }
    return this.sender.prepareDevice()
  }

  @Get('sender/screen')
  async screen(@Res() res: Response) {
    const image = await this.sender.screen()
    res.set({ 'Cache-Control': 'no-store', 'Content-Type': 'image/png' }).send(image)
  }

  @Put('sender/assets/:id')
  asset(@Param('id') id: string, @Query('filename') name: unknown, @Req() req: Request) {
    return this.sender.upload(id, name, req.body)
  }

  @Post('sender/jobs')
  @HttpCode(202)
  submit(@Body() body: unknown) { return this.sender.queue(body) }

  @Get('sender/jobs/:id')
  job(@Param('id') id: string) { return this.sender.job(id) }

  @Get('sender/history')
  history(@Query('offset') offset: string | undefined, @Query('limit') limit: string | undefined) {
    return this.sender.history(Number(offset ?? 0), Number(limit ?? 50))
  }

  @Get('sender/history/:id/pdf')
  pdf(@Param('id') id: string, @Res() res: Response) {
    const { data, name } = this.sender.report(id, 'pdf')
    res.set({
      'Content-Type': 'application/pdf', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': "inline; filename*=UTF-8''" + encodeURIComponent(name).replace(/[!'()*]/g, char =>
        '%' + char.charCodeAt(0).toString(16).toUpperCase()),
    }).send(data)
  }

  @Get('sender/history/:id/trial-html')
  trialHtml(@Param('id') id: string, @Res() res: Response) {
    const { data } = this.sender.report(id, 'trial-html')
    res.set({
      'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': trialPolicy,
    }).send(data)
  }

  @Get('sender/history/:id/ai')
  @Header('Cache-Control', 'no-store')
  modelHistory(@Param('id') id: string) { return this.sender.modelHistory(id) }

  @Get('sender/history/:id/screens/:step')
  historyScreen(@Param('id') id: string, @Param('step') step: string, @Res() res: Response) {
    const image = this.sender.historyScreen(id, /^\d+$/.test(step) ? Number(step) : -1)
    res.set({ 'Content-Type': 'image/png', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }).send(image)
  }

  @Post('sender/history/:id/retry')
  @HttpCode(202)
  retry(@Param('id') id: string) { return this.sender.retry(id) }

  @Post('send/preview')
  @HttpCode(200)
  preview(@Body() body: unknown) { return this.sender.preview(body) }

  @Post(['send', 'sender/send'])
  @HttpCode(202)
  send(@Body() body: unknown) { return this.sender.queue(this.sender.draft(body)) }

  @Get('sender/progress')
  progress() { return this.sender.progress() }
}
