import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Body, Controller, Get, HttpCode, Inject, Optional, Param, Post, Query, Res } from '@nestjs/common'
import type { Response } from 'express'
import {
  ChatError, completeModel, formatElapsed, isSettings, judgePrompt, restoreNames, summaryCommand, summaryFilename, validateDecision,
} from '@wechat-bot/builtin-plugins'
import { createAutomationDatabase, inheritedSettings, storedModel } from './automation-config.js'
import { boundedText } from './history-query.js'
import { ReaderState, serverSettings, type ServerSettings } from './reader-state.js'
import { escapeReportHtml as escapeHtml, renderReportMarkdown as markdown, renderSummaryPdf, summaryPage } from './report-rendering.js'
import { trialTemplate } from './report-trial-template.js'
import { RuntimeLogService } from './runtime-logs.js'
import { ReaderError, type SqlcipherReader } from './sqlcipher-reader.js'

const reportId = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i
const modelFallback = '汇总法官裁决，用 Markdown 表格对照，保留成员代号并给出处理建议。'
const penaltyPrompt = `仅返回 JSON 对象，例如 {"verdicts":[{"uid":"U07","notify_content":"被裁定人：@U07\\n违规动作：……\\n警告原因：……"}]}。
归纳所有法官一致认定的违规。每位违规成员只返回一条，uid 使用原始发言中的成员代号，notify_content 是可以直接发到群里的完整文案。
将同一成员的多条违规集中说明。引用或准确转述涉及发言，说明判定依据及执行类型。可以写明已提供的群规和有效期，不得猜测历史次数或编造处罚机制。
没有一致认定的违规时返回 {"verdicts":[]}。`
const sample = `M001 @U01：这份统计只覆盖一所学校，能代表整个城市吗？
M002 @U02：我觉得能。你要反对就拿全市数据来。
M003 @U01：是你先说它有代表性，可以先给出抽样依据吗？
M004 @U02：你他妈就是个蠢货，别在这儿丢人了。`
const cacheTtl = 30 * 24 * 60 * 60 * 1000

type Model = ReturnType<typeof storedModel>
type ReportModel = (settings: Model, prompt: string, options: {
  model?: string; system?: string; json?: boolean; signal?: AbortSignal
}) => Promise<{ answer: string; model: string; seconds: number }>
type PdfRenderer = (html: string, dataDir: string, signal?: AbortSignal) => Promise<Buffer>
type TrialRun = { id: string; status: 'running' | 'completed' | 'failed'; steps: string[]; url?: string }
type Message = ReturnType<SqlcipherReader['history']>['items'][number]
type TrialSetting = ReturnType<typeof inheritedSettings>
type ReportStep = (stage: string, fields?: {
  status?: string; startedAt?: number; error?: unknown; count?: number
}) => void

export const reportModel = Symbol('reportModel')
export const reportPdfRenderer = Symbol('reportPdfRenderer')

const defaultModel: ReportModel = (settings, prompt, options) => completeModel(
  { base_url: settings.base_url, api_key: settings.api_key, timeout_seconds: settings.timeout_seconds },
  { id: options.model || settings.model,
    thinking: settings.thinking === 'enabled' || settings.thinking === 'disabled' ? settings.thinking : null },
  settings.provider, prompt, options.system ?? '',
  { ...(options.json ? { response_format: { type: 'json_object' } } : {}), signal: options.signal },
)

function traceReportModel(logs: RuntimeLogService | undefined, source: string, generate: ReportModel, jobId?: string): ReportModel {
  if (!logs) return generate
  return (settings, prompt, options) => logs.model({
    source, jobId, provider: settings.provider, model: options.model || settings.model, prompt,
    systemPrompt: options.system, responseFormat: options.json ? 'json_object' : undefined,
  }, () => generate(settings, prompt, options))
}

function reportSteps(logs: RuntimeLogService | undefined, module: string, jobId?: string): ReportStep {
  return (stage, fields) => logs?.lifecycle({ module, event: 'report.generate', stage, jobId, ...fields })
}

function groupId(value: unknown) {
  const id = boundedText(value, '群聊 ID', 256)
  if (!/^[^\s]+@chatroom$/.test(id)) throw new ReaderError(422, '无效的群聊 ID')
  return id
}

function dayStart(value: unknown) {
  const day = boundedText(value, '梳理日期', 10)
  const utc = Date.parse(`${day}T00:00:00Z`)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day.startsWith('0000') || !Number.isFinite(utc)
    || new Date(utc).toISOString().slice(0, 10) !== day) throw new ReaderError(422, '梳理日期无效')
  return { day, start: utc / 1000 - 8 * 3600 }
}

function atomicReport(path: string, contents: Buffer | string) {
  mkdirSync(dirname(path), { recursive: true })
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, contents, { mode: 0o600, flag: 'wx' })
    renameSync(temporary, path)
  } finally {
    rmSync(temporary, { force: true })
  }
}

function messageText(row: Message) {
  return row.text || ('file_name' in row ? String(row.file_name ?? '') : '')
    || ('link' in row && isSettings(row.link) ? String(row.link.title ?? '') : '')
    || `[${row.message_label || '非文本消息'}]`
}

function nameOf(row: Message) {
  if (row.is_system_notice) return '系统消息'
  const sender = row.sender
  return ('group_nickname' in sender ? sender.group_nickname : '')
    || ('original_name' in sender ? sender.original_name : '') || sender.display_name || '未知成员'
}

export function trialTranscript(rows: Message[]) {
  const people = new Map<string, string>()
  const names: Record<string, string> = {}
  const evidence: Record<string, { user_id: string; text: string; wechat_user_id: string; source_message_id: string }> = {}
  const lines = rows.map((row, index) => {
    const sender = row.sender.username ?? ''
    const token = people.get(sender) ?? `@U${String(people.size + 1).padStart(2, '0')}`
    if (!people.has(sender)) people.set(sender, token)
    names[token] = nameOf(row)
    const messageId = `M${String(index + 1).padStart(3, '0')}`
    const text = messageText(row)
    if (sender) evidence[messageId] = { user_id: token.slice(1), text, wechat_user_id: sender,
      source_message_id: row.messageId }
    return `${messageId} ${token}：${text}`
  })
  return { transcript: lines.join('\n'), names, evidence }
}

function trialHtml(output: Record<'original' | 'cards' | 'clerk' | 'seconds' | 'summary' | 'penalty', string>) {
  const nonce = randomUUID()
  return trialTemplate
    .replace(/\$(original|cards|clerk|seconds|summary|penalty)\b/g, (_, key: keyof typeof output) => output[key])
    .replace('<title>', `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'"><title>`)
    .replace('<script>', `<script nonce="${nonce}">`)
}

export function summaryMessage(row: Message) {
  const message = messageText(row)
  const stamp = new Date(row.timestampMs + 8 * 3600 * 1000).toISOString().slice(0, 19).replace('T', ' ')
  const detail = 'link' in row && isSettings(row.link)
    ? [`[链接] ${row.link.title || '网页链接'}`, '', String(row.link.description ?? ''), '', `<${row.link.url}>`].join('\n')
    : 'file_name' in row && row.file_name ? `[文件] ${row.file_name}`
      : row.message_label && row.text ? `[${row.message_label}] ${message}` : message
  const quotes = row.quotes.slice(0, 3).flatMap((item, index) => {
    const label = item.sender ? item.sender + '：' : ''
    const marker = '>'.repeat(index + 1)
    return (label + item.text).split('\n').map(line => `${marker} ${line}`)
  }).join('\n')
  return `### ${nameOf(row)} · ${stamp}\n\n${detail}${quotes ? '\n\n' + quotes : ''}\n`
}

type SummaryTools = {
  model: Model; generate: ReportModel; pdf: PdfRenderer; dataDir: string; step: ReportStep; signal?: AbortSignal
}

async function renderSummary(reader: SqlcipherReader, group: string, rows: Message[], scope: string, tools: SummaryTools) {
  const title = reader.conversation(group).original_name || '聊天记录'
  const transcript = [`# ${title}`, '', `${scope} · ${rows.length} 条`, '', ...rows.reverse().map(summaryMessage)].join('\n')
  const reply = await tools.generate(tools.model, transcript, { system: tools.model.summary_prompt, signal: tools.signal })
  tools.signal?.throwIfAborted()
  const startedAt = performance.now()
  try {
    const bytes = await tools.pdf(summaryPage(markdown(reply.answer)), tools.dataDir, tools.signal)
    if (!bytes.subarray(0, 5).equals(Buffer.from('%PDF-'))) throw new ReaderError(502, '浏览器未生成 PDF')
    tools.step('render_pdf', { status: 'completed', startedAt })
    return bytes
  } catch (error) {
    tools.step('render_pdf', { status: tools.signal?.aborted ? 'cancelled' : 'failed', startedAt, error })
    throw error
  }
}

async function daySummary(reader: SqlcipherReader, group: string, day: string, start: number, tools: SummaryTools, refresh = false) {
  const key = createHash('sha256').update(`${reader.account}\0${group}`).digest('hex')
  const path = join(tools.dataDir, 'chat-summary', key, `${day}-mobile-long.pdf`)
  const startedAt = performance.now()
  if (!refresh && existsSync(path) && Date.now() - statSync(path).mtimeMs < cacheTtl) {
    const bytes = readFileSync(path)
    tools.step('read_cache', { status: 'hit', startedAt })
    return bytes
  }
  const rows: Message[] = []
  let before: Parameters<SqlcipherReader['history']>[1]['before']
  for (;;) {
    tools.signal?.throwIfAborted()
    const page = reader.history(group, { offset: 0, limit: 1000, before, startSeconds: start, endSeconds: start + 86400 })
    rows.push(...page.items)
    if (!page.has_more || !page.last) break
    before = page.last
  }
  tools.step('read_history', { status: 'completed', startedAt, count: rows.length })
  const bytes = await renderSummary(reader, group, rows, `北京时间 ${day} 至 ${day}`, tools)
  tools.signal?.throwIfAborted()
  const saveStartedAt = performance.now()
  atomicReport(path, bytes)
  tools.step('write_cache', { status: 'completed', startedAt: saveStartedAt })
  return bytes
}

async function runSummary<T>(step: ReportStep, work: () => Promise<T>, signal?: AbortSignal) {
  const startedAt = performance.now()
  try {
    const result = await work()
    step('run', { status: 'completed', startedAt })
    return result
  } catch (error) {
    step('run', { status: signal?.aborted ? 'cancelled' : 'failed', startedAt, error })
    throw error
  }
}

type SummaryTrigger = { group_id: string; message_id: string; timestamp_ms: number; text: string }
type SummaryOptions = { generate?: ReportModel; pdf?: PdfRenderer; logs?: RuntimeLogService; jobId?: string }

export async function groupSummaryAttachment(reader: SqlcipherReader, dataDir: string, event: SummaryTrigger,
  signal?: AbortSignal, options: SummaryOptions = {},
) {
  const command = summaryCommand(event.text, event.timestamp_ms)
  if (!command) return null
  const step = reportSteps(options.logs, 'chat_summary', options.jobId)
  const summarize = () => runSummary(step, () => buildGroupSummary(reader, dataDir, event, command, step, options, signal), signal)
  return options.logs ? options.logs.withBusinessTrace(summarize) : summarize()
}

async function buildGroupSummary(reader: SqlcipherReader, dataDir: string, event: SummaryTrigger,
  [when, refresh]: NonNullable<ReturnType<typeof summaryCommand>>, step: ReportStep, options: SummaryOptions, signal?: AbortSignal,
) {
  signal?.throwIfAborted()
  const group = groupId(event.group_id)
  const model = createAutomationDatabase(dataDir)(db => storedModel(db, 'default'))
  const generate = traceReportModel(options.logs, 'chat_summary', options.generate ?? defaultModel, options.jobId)
  const tools = { model, dataDir, signal, generate, pdf: options.pdf ?? renderSummaryPdf, step }
  if (typeof when === 'string') {
    const { day, start } = dayStart(when)
    const bytes = await daySummary(reader, group, day, start, tools, refresh)
    return { filename: summaryFilename(group, reader.conversation(group).original_name, day), bytes }
  }
  if (when < 50) throw new ReaderError(422, '最小梳理50条，请检查后重试')
  let before: Parameters<SqlcipherReader['history']>[1]['before']
  let reachedTrigger = false
  const rows: Message[] = []
  const startedAt = performance.now()
  while (rows.length < when) {
    signal?.throwIfAborted()
    const page = reader.history(group, { offset: 0, limit: 1000, before, endSeconds: Math.floor(event.timestamp_ms / 1000) + 1 })
    for (const row of page.items) {
      if (reachedTrigger) rows.push(row)
      else reachedTrigger = row.messageId === event.message_id || event.message_id.endsWith(':' + row.messageId)
      if (rows.length === when) break
    }
    if (!page.has_more || !page.last) break
    before = page.last
  }
  if (!rows.length) throw new ReaderError(422, '未找到指令之前的聊天记录')
  step('read_history', { status: 'completed', startedAt, count: rows.length })
  const bytes = await renderSummary(reader, group, rows, '指令前的聊天记录（北京时间）', tools)
  return { filename: `群聊梳理-最近${rows.length}条.pdf`, bytes }
}

export async function generateTrial(
  rows: Message[], settings: TrialSetting, model: Model, executor: ReportModel,
  progress: (message: string) => void, step?: ReportStep,
) {
  if (!rows.length) throw new ReaderError(422, '指定范围内没有群聊记录')
  const { transcript, names, evidence } = trialTranscript(rows)
  const original = judgePrompt(transcript, String(settings.trial_intro), String(settings.trial_prompt))
  const judges = String(settings.trial_judges).split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  if (judges.length > 3) throw new ReaderError(422, '法官模型最多配置三个')
  const roles = { judge: '法官', clerk: '书记官', penalty: '处罚书记官' }
  const call = async (role: keyof typeof roles, prompt: string, selected?: string, json = false) => {
    const label = `${roles[role]} · ${selected || '默认模型'}`
    progress(`${label} 正在调用`)
    const startedAt = performance.now()
    try {
      const result = await executor(model, prompt, { model: selected, json })
      step?.(role, { status: 'completed', startedAt })
      progress(`${label} 已返回 · ${formatElapsed(result.seconds)} 秒`)
      return result
    } catch (error) {
      step?.(role, { status: 'failed', startedAt, error })
      throw error
    }
  }
  const parallel = await Promise.allSettled((judges.length ? judges : [undefined]).map(judge => call('judge', original, judge)))
  const results = parallel.map(result => {
    if (result.status === 'rejected') throw result.reason
    return result.value
  })
  if (!judges.length) results.push(results[0]!, results[0]!)
  const judgeText = results.map((result, index) => `法官 ${index + 1}\n${result.answer}`).join('\n\n')
  const clerk = String(settings.trial_clerk)
  const summarize = call('clerk', `${settings.trial_summary || modelFallback}\n\n${judgeText}`, clerk)
  const penalty = settings.trial_auto_warn
    ? renderPenalty(original, judgeText, names, evidence, (prompt) => call('penalty', prompt, clerk, true), progress, step)
    : Promise.resolve('')
  const [summary, warningSection] = await Promise.all([summarize, penalty])
  const cards = results.map((result, index) =>
    `<details><summary>裁决 ${index + 1}<small>${escapeHtml(result.model)} · ${formatElapsed(result.seconds)} 秒</small></summary>`
    + `<article>${markdown(restoreNames(result.answer, names))}</article></details>`).join('\n')
  progress('正在生成 HTML')
  return trialHtml({
    original: escapeHtml(restoreNames(original, names)), cards, clerk: escapeHtml(summary.model),
    seconds: formatElapsed(summary.seconds), summary: markdown(restoreNames(summary.answer, names)), penalty: warningSection,
  })
}

async function renderPenalty(original: string, judgeText: string, names: Record<string, string>,
  evidence: Parameters<typeof validateDecision>[1],
  call: (prompt: string) => ReturnType<ReportModel>, progress: (message: string) => void, step?: ReportStep,
) {
  const prompt = [penaltyPrompt, original, judgeText].join('\n\n')
  let body: string
  const startedAt = performance.now()
  try {
    let response = await call(prompt)
    let verdicts
    try {
      verdicts = validateDecision(response.answer, evidence)
    } catch (error) {
      step?.('validate_penalty', { status: 'retrying', startedAt, error })
      progress('处罚 JSON 解析或校验失败，正在修正（仅一次）')
      response = await call(`${prompt}\n\n前一次结果未通过校验。请仅输出完整 JSON。\n${response.answer}`)
      verdicts = validateDecision(response.answer, evidence)
      progress('处罚 JSON 修正后已通过校验')
    }
    body = verdicts.map(notice => `<article>${markdown(restoreNames(notice.notify_content, names))}</article>`).join('')
      || '<p>没有符合条件的警告建议。</p>'
  } catch (error) {
    step?.('validate_penalty', { status: 'failed', startedAt, error })
    progress('处罚提取失败')
    body = '<p>处罚提取失败。</p>'
  }
  return '<section><div class="penalty-heading"><h2>处罚依据</h2>'
    + '<button type="button" data-copy="penalty-prompt">复制处罚请求</button></div>'
    + `<pre id="penalty-prompt" hidden>${escapeHtml(prompt)}</pre>${body}</section>`
}

@Controller('api/reader')
export class ReportPreviewsController {
  readonly #db: ReturnType<typeof createAutomationDatabase>
  readonly #generate: ReportModel
  readonly #pdf: PdfRenderer
  readonly #reports: string
  readonly #runs = new Map<string, TrialRun>()
  readonly #summary = new Map<string, Promise<Buffer>>()

  constructor(
    @Inject(serverSettings) private readonly settings: ServerSettings,
    @Inject(ReaderState) private readonly readers: ReaderState,
    @Optional() @Inject(reportModel) model?: ReportModel,
    @Optional() @Inject(reportPdfRenderer) renderer?: PdfRenderer,
    @Optional() @Inject(RuntimeLogService) private readonly logs?: RuntimeLogService,
  ) {
    this.#db = createAutomationDatabase(settings.dataDir)
    this.#reports = join(settings.dataDir, 'chat-trial-preview')
    this.#generate = model ?? defaultModel
    this.#pdf = renderer ?? renderSummaryPdf
  }

  @Get('trial-preview/status')
  status(@Query('group_id') raw: unknown) {
    const run = this.#runs.get(groupId(raw))
    return run ? { ...run, steps: [...run.steps] } : { status: 'idle', steps: [] }
  }

  @Get('trial-request-preview')
  requestPreview(@Query('group_id') raw: unknown) {
    const group = groupId(raw)
    const settings = this.#db(db => inheritedSettings(db, group, 'chat_trial'))
    return { text: judgePrompt(sample, String(settings.trial_intro), String(settings.trial_prompt)) }
  }

  @Post('trial-preview')
  @HttpCode(202)
  start(@Query('group_id') raw: unknown) {
    const group = groupId(raw)
    if (this.#runs.get(group)?.status !== 'running') {
      const run: TrialRun = { id: randomUUID(), status: 'running', steps: [] }
      this.#runs.set(group, run)
      const schedule = () => {
        reportSteps(this.logs, 'trial_preview', run.id)('queue', { status: 'queued' })
        setImmediate(() => { void this.#trial(group, run) })
      }
      if (this.logs) this.logs.withBusinessTrace(schedule)
      else schedule()
    }
    return this.status(group)
  }

  async #trial(group: string, run: TrialRun) {
    const progress = (message: string) => { run.steps.push(message) }
    const step = reportSteps(this.logs, 'trial_preview', run.id)
    const startedAt = performance.now()
    let phase = 'read_history'
    let phaseStartedAt = startedAt
    try {
      const { settings, model } = this.#db(db => ({
        settings: inheritedSettings(db, group, 'chat_trial'), model: storedModel(db, 'trial'),
      }))
      const hours = Number(settings.trial_hours)
      const limit = Number(settings.trial_limit)
      if (!Number.isInteger(hours) || hours < 1 || hours > 24 || !Number.isInteger(limit) || limit < 1 || limit > 5000) {
        throw new ReaderError(422, '审判范围配置无效')
      }
      const now = Math.floor(Date.now() / 1000)
      progress(`读取本群最近 ${hours} 小时内最多 ${limit} 条消息`)
      const reader = this.readers.selected()
      const rows = reader.history(group, { limit, offset: 0, startSeconds: now - hours * 3600, endSeconds: now + 1 }).items
      step(phase, { status: 'completed', startedAt: phaseStartedAt, count: rows.length })
      phase = 'generate_html'
      phaseStartedAt = performance.now()
      const generate = traceReportModel(this.logs, 'trial_preview', this.#generate, run.id)
      const html = await generateTrial(rows.reverse(), settings, model, generate, progress, step)
      step(phase, { status: 'completed', startedAt: phaseStartedAt })
      phase = 'write_html'
      phaseStartedAt = performance.now()
      this.readers.selected(reader.accountRef)
      atomicReport(join(this.#reports, `${run.id}.html`), html)
      step(phase, { status: 'completed', startedAt: phaseStartedAt })
      run.url = `/api/reader/trial-preview/${run.id}`
      progress('HTML 报告已生成')
      run.status = 'completed'
      step('run', { status: 'completed', startedAt })
    } catch (error) {
      progress(`审判停止 · ${error instanceof ReaderError || error instanceof ChatError ? error.message : '无法生成报告'}`)
      run.status = 'failed'
      step(phase, { status: 'failed', startedAt: phaseStartedAt, error })
    }
  }

  @Get('trial-preview')
  legacy(@Res() response: Response) {
    this.#serveReport('index', response, '请先生成本地审判预览')
  }

  @Get('trial-preview/:id')
  report(@Param('id') id: string, @Res() response: Response) {
    if (!reportId.test(id)) throw new ReaderError(404, '未找到审判报告')
    this.#serveReport(id.toLowerCase(), response, '未找到审判报告')
  }

  #serveReport(name: string, response: Response, error: string) {
    const path = join(this.#reports, `${name}.html`)
    if (!existsSync(path)) throw new ReaderError(404, error)
    response.set('Cache-Control', 'no-store').type('text/html').sendFile(path)
  }

  @Post('plugins/chat_summary/preview')
  @HttpCode(200)
  async summary(@Body() raw: unknown, @Res() response: Response) {
    if (!isSettings(raw)) throw new ReaderError(422, '梳理预览请求无效')
    const group = groupId(raw.group_id)
    const { day, start } = dayStart(raw.day)
    const model = this.#db(db => {
      if (!db.prepare('SELECT 1 FROM monitored_groups WHERE group_id=?').get(group)) {
        throw new ReaderError(404, '未找到所选监听群')
      }
      return storedModel(db, 'default')
    })
    const reader = this.readers.selected()
    const key = createHash('sha256').update(`${reader.account}\0${group}`).digest('hex')
    const path = join(this.settings.dataDir, 'chat-summary', key, `${day}-mobile-long.pdf`)
    let work = this.#summary.get(path)
    if (!work) {
      work = this.#summarize(reader, group, day, start, model).finally(() => this.#summary.delete(path))
      this.#summary.set(path, work)
    } else {
      reportSteps(this.logs, 'summary_preview')('join_inflight', { status: 'joined' })
    }
    const pdf = await work
    this.readers.selected(reader.accountRef)
    const filename = summaryFilename(group, reader.conversation(group).original_name, day)
    response.set('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(filename)}`)
      .set('Cache-Control', 'no-store').type('application/pdf').send(pdf)
  }

  async #summarize(reader: SqlcipherReader, group: string, day: string, start: number, model: Model) {
    const step = reportSteps(this.logs, 'summary_preview')
    const summarize = () => runSummary(step, () => daySummary(reader, group, day, start, {
      model, generate: traceReportModel(this.logs, 'summary_preview', this.#generate),
      pdf: this.#pdf, dataDir: this.settings.dataDir, step,
    }))
    try {
      return await (this.logs ? this.logs.withBusinessTrace(summarize) : summarize())
    } catch (error) {
      if (error instanceof ReaderError) throw error
      throw new ReaderError(502, error instanceof ChatError ? error.message : '无法生成 PDF，请查看 Server 日志')
    }
  }
}
