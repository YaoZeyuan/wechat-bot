import { setTimeout as delay } from 'node:timers/promises'
import type { GroupOrderStore, UserPluginEvent } from '@wechat-bot/builtin-plugins'
import type { RuntimeLogService } from '../observability/runtime-logs.js'
import type { ReaderState } from '../reader/reader-state.js'
import type { SqlcipherReader } from '../reader/sqlcipher-reader.js'
import { buildAutomaticTrial, trialTranscript } from '../reports/report-previews.js'
import type { SenderJobsService } from '../sender/sender-jobs.js'
import type { SenderJob } from '../sender/sender-job-types.js'
import { ReaderError } from '../shared/input.js'
import { createAutomationDatabase, type inheritedSettings } from './automation-config.js'
import { stableJobId } from './automation-job-id.js'

export const automaticTrial = Symbol('automaticTrial')
export const trialPlugin = 'chat_trial'
const reportFilename = '群聊审判.html'
const validTrialGroup = /^\d+@chatroom$/
type TrialSettings = ReturnType<typeof inheritedSettings>
type TrialInput = ReturnType<typeof trialTranscript>
type TrialReport = Awaited<ReturnType<typeof buildAutomaticTrial>>
type StoredReport = Omit<TrialReport, 'html'> & { html?: string }
type BuildCache = NonNullable<Parameters<typeof buildAutomaticTrial>[7]>

interface TrialContext {
  event: UserPluginEvent
  settings: TrialSettings
  target: SenderJob['target']
  mode: SenderJob['mode']
  initiator: string
}

interface TrialRecord {
  id: string
  account_ref: string
  group_id: string
  status: 'running' | 'completed' | 'failed'
  time: number
  context: string
  evidence: string | null
  report: string | null
}

const schema = `
CREATE TABLE IF NOT EXISTS trial_runs (
  id TEXT PRIMARY KEY, account_ref TEXT NOT NULL, group_id TEXT NOT NULL,
  status TEXT NOT NULL, time INTEGER NOT NULL, context TEXT NOT NULL, evidence TEXT, report TEXT
);
CREATE INDEX IF NOT EXISTS trial_runs_group ON trial_runs(account_ref, group_id, time DESC);
CREATE TABLE IF NOT EXISTS trial_model_results (
  trial_id TEXT NOT NULL, key TEXT NOT NULL, result TEXT NOT NULL, PRIMARY KEY(trial_id, key)
);
CREATE TABLE IF NOT EXISTS trial_warning_numbers (
  trial_id TEXT NOT NULL, member TEXT NOT NULL, number INTEGER NOT NULL, PRIMARY KEY(trial_id, member)
);
CREATE TABLE IF NOT EXISTS trial_delivery_messages (
  trial_id TEXT NOT NULL, phase TEXT NOT NULL, messages TEXT NOT NULL, PRIMARY KEY(trial_id, phase)
);`

function trialInput(reader: SqlcipherReader, event: UserPluginEvent, settings: TrialSettings) {
  const end = Math.floor(event.timestamp_ms / 1_000)
  const limit = Number(settings.trial_limit)
  const page = reader.history(event.group_id, {
    offset: 0, limit, startSeconds: end - Number(settings.trial_hours) * 3600, endSeconds: end,
  })
  if (!page.items.length) throw new ReaderError(422, '指定范围内没有群聊记录')
  return trialTranscript(page.items.reverse())
}

export class AutomationTrial {
  readonly #db: ReturnType<typeof createAutomationDatabase>
  readonly #manual = new Map<string, { cancel: AbortController; done: Promise<void> }>()
  #initialized = false

  constructor(
    private readonly dataDir: string,
    private readonly readers: ReaderState,
    private readonly sender: SenderJobsService,
    private readonly order: GroupOrderStore,
    private readonly logs: RuntimeLogService | undefined,
    private readonly dryRun: () => boolean,
    private readonly build = buildAutomaticTrial,
  ) {
    this.#db = createAutomationDatabase(dataDir)
  }

  start() {
    this.#ensure()
    this.sender.setTrialResume(id => this.resume(id))
  }

  get running() {
    return this.#manual.size > 0
  }

  async stop() {
    const runs = [...this.#manual.values()]
    for (const run of runs) run.cancel.abort()
    await Promise.allSettled(runs.map(run => run.done))
  }

  #ensure() {
    if (this.#initialized) return
    this.#db(db => {
      db.exec(schema)
      db.exec("UPDATE trial_runs SET status='failed' WHERE status='running'")
    })
    this.#initialized = true
  }

  async dispatch(
    reader: SqlcipherReader, event: UserPluginEvent, settings: TrialSettings, bot: string,
    active: () => boolean, signal: AbortSignal, suppressSend: boolean,
  ) {
    if (!validTrialGroup.test(event.group_id)) return
    this.#ensure()
    const id = stableJobId(event.group_id, event.message_id, trialPlugin)
    if (this.#get(id) || this.#sentJob(stableJobId(event.group_id, event.message_id, 'cooldown'))) return
    const now = Date.now()
    const last = this.#db(db => db.prepare('SELECT time,context FROM trial_runs WHERE account_ref=? AND group_id=? ORDER BY time DESC LIMIT 1')
      .get(reader.accountRef, event.group_id))
    const mode = suppressSend || this.dryRun() ? 'dry_run' : 'send'
    const party = event.author
    const context: TrialContext = {
      event, settings, mode, target: {
        kind: 'group', id: event.group_id, name: reader.conversation(event.group_id).name || event.group_id,
      },
      initiator: party?.group_nickname || party?.username || event.sender_id,
    }
    const minutes = Number(settings.trial_cooldown)
    const wait = last ? minutes * 60_000 - (now - Number(last.time)) : 0
    if (wait > 0 && last) {
      const previous = JSON.parse(String(last.context)) as TrialContext
      this.sender.queue(this.#job(context, 'cooldown', [{ type: 'text', text:
        `距离上轮${previous.initiator} 发起的审判间隔不足${minutes}分钟，请等待${Math.ceil(wait / 60_000)}分钟后再进行` }]), trialPlugin)
      return
    }
    this.sender.beginTrialHistory(this.#job(context, trialPlugin, [{ type: 'text', text: '开始执行审判' }]))
    this.#db(db => db.prepare("INSERT INTO trial_runs (id,account_ref,group_id,status,time,context) VALUES (?,?,?,'running',?,?)")
      .run(id, reader.accountRef, event.group_id, now, JSON.stringify(context)))
    await this.#run(this.#get(id)!, reader, context, bot, active, signal)
  }

  resume(id: string) {
    this.#ensure()
    const saved = this.#get(id)
    if (!saved || saved.status !== 'failed') throw new ReaderError(409, '未找到可续跑的审判')
    const reader = this.readers.selected(saved.account_ref)
    const credentials = this.readers.workerCredentials(saved.account_ref)
    const context = JSON.parse(saved.context) as TrialContext
    const bot = this.#db(db => String(db.prepare('SELECT wxid FROM robot_identity WHERE id=1').get()?.wxid ?? ''))
    if (context.mode === 'send' && this.dryRun()) throw new ReaderError(409, '该审判原为正式发送，请关闭演练模式后续跑')
    this.sender.updateTrialHistory(id, 'running', '正在续跑上次未完成的审判')
    this.#status(id, 'running')
    const cancel = new AbortController()
    const active = () => {
      if (cancel.signal.aborted) return false
      try {
        return this.readers.workerCredentials(saved.account_ref).manifestPath === credentials.manifestPath
      } catch {
        return false
      }
    }
    const resume = () => this.#run(saved, reader, context, bot, active, cancel.signal)
    const done = (this.logs ? this.logs.withBusinessTrace(resume) : resume()).finally(() => this.#manual.delete(id))
    this.#manual.set(id, { cancel, done })
    void done.catch(() => {})
    return { request_id: id }
  }

  #get(id: string) {
    return this.#db(db => db.prepare('SELECT * FROM trial_runs WHERE id=?').get(id)) as TrialRecord | undefined
  }

  #status(id: string, status: TrialRecord['status']) {
    this.#db(db => db.prepare('UPDATE trial_runs SET status=? WHERE id=?').run(status, id))
  }

  #job(context: TrialContext, phase: string, messages: SenderJob['messages'] | unknown[]) {
    const { event, target, mode } = context
    return {
      request_id: stableJobId(event.group_id, event.message_id, phase),
      version: 1, mode, target, trigger_text: event.text, messages,
    }
  }

  #sentJob(id: string) {
    try {
      return this.sender.job(id)
    } catch (error) {
      if (error instanceof ReaderError && error.status === 404) return
      throw error
    }
  }

  #storeReport(id: string, report: StoredReport) {
    this.#db(db => db.prepare('UPDATE trial_runs SET report=? WHERE id=?').run(JSON.stringify(report), id))
  }

  async #run(
    record: TrialRecord, reader: SqlcipherReader, context: TrialContext, bot: string,
    active: () => boolean, signal: AbortSignal,
  ) {
    const ensureActive = () => {
      signal.throwIfAborted()
      if (!active()) throw new ReaderError(409, '读取账号已切换或监听已关闭')
      if (context.mode === 'send' && this.dryRun()) throw new ReaderError(409, '已切换为演练模式')
    }
    const progress = (step: string) => this.sender.updateTrialHistory(record.id, 'running', step)
    const finish = (state: 'completed' | 'failed', step: string, error?: unknown) => {
      this.#status(record.id, state)
      try {
        this.sender.updateTrialHistory(record.id, state, step)
      } catch (updateError) {
        if (!signal.aborted || !(updateError instanceof ReaderError) || updateError.status !== 503) throw updateError
      }
      this.logs?.lifecycle({ module: trialPlugin, event: 'automation.dispatch', stage: 'trial',
        status: state, jobId: record.id, error })
    }
    const deliver = async (phase: string, messages: unknown[]) => {
      ensureActive()
      const saved = this.#db(db => {
        db.prepare('INSERT OR IGNORE INTO trial_delivery_messages VALUES (?,?,?)').run(record.id, phase, JSON.stringify(messages))
        const row = db.prepare('SELECT messages FROM trial_delivery_messages WHERE trial_id=? AND phase=?').get(record.id, phase)!
        return JSON.parse(String(row.messages)) as unknown[]
      })
      const job = this.#job(context, phase, saved)
      let result = this.sender.queueTrialDelivery(job)
      while (result.status === 'queued' || result.status === 'running') {
        await delay(75, undefined, { signal })
        ensureActive()
        result = this.sender.job(job.request_id)
      }
      return result.status === 'completed'
    }
    const deliverText = (phase: string, text: string, mentions?: { group_nickname: string; username: string; remark?: string }[]) =>
      deliver(phase, [{ type: 'text', text, mentions }])
    try {
      ensureActive()
      const { event, settings } = context
      progress('正在读取审判范围内的群聊记录')
      let input: TrialInput
      if (record.evidence) input = JSON.parse(record.evidence) as TrialInput
      else {
        input = trialInput(reader, event, settings)
        this.#db(db => db.prepare('UPDATE trial_runs SET evidence=? WHERE id=?').run(JSON.stringify(input), record.id))
      }
      progress('群聊记录已就绪')
      if (!await deliverText('trial_opening', `开始执行@${context.initiator} 发起的审判`)) {
        throw new ReaderError(502, '审判开场通知未确认送达')
      }
      progress('开场通知已发送')
      let report = record.report ? JSON.parse(record.report) as StoredReport : undefined
      if (!report?.complete && !report?.html) {
        const cache: BuildCache = {
          get: key => this.#db(db => {
            const row = db.prepare('SELECT result FROM trial_model_results WHERE trial_id=? AND key=?').get(record.id, key)
            return row ? JSON.parse(String(row.result)) as ReturnType<BuildCache['get']> : undefined
          }),
          save: (key, result) => this.#db(db => db.prepare('INSERT OR IGNORE INTO trial_model_results VALUES (?,?,?)')
            .run(record.id, key, JSON.stringify(result))),
        }
        const generated = await this.build(input, this.dataDir, settings, record.id, progress, signal, this.logs, cache)
        ensureActive()
        report = { complete: generated.complete, warnings: generated.warnings, ...(report ? {} : { html: generated.html }) }
        this.#storeReport(record.id, report)
      }
      if (report.html) {
        this.sender.stageGeneratedTrialHtml(record.id, reportFilename, Buffer.from(report.html))
        report = { complete: report.complete, warnings: report.warnings }
        this.#storeReport(record.id, report)
      }
      if (!await deliver('trial_report', [{ type: 'file', asset_id: record.id }])) {
        throw new ReaderError(502, 'HTML 报告未确认送达，暂停后续警告')
      }
      progress('HTML 报告已发送到原群')
      const warnings = report.warnings
      if (warnings.length && !bot && context.mode === 'send') throw new ReaderError(409, '报告已生成，未执行警告：请先配置机器人 wxid')
      if (warnings.length && !await deliverText('trial_warning_start', '开始根据审判结果，发送警告')) {
        throw new ReaderError(502, '自动警告开始通知未确认，暂停警告')
      }
      let incomplete = !report.complete
      for (const warning of warnings) {
        const id = warning.wechat_user_id
        ensureActive()
        try {
          if (!id || !await this.#warn(record.id, reader, context, bot, id, warning.notify_content, deliverText)) {
            incomplete = true
          }
        } catch (error) {
          ensureActive()
          this.logs?.lifecycle({ module: trialPlugin, event: 'automation.dispatch', stage: 'warning', status: 'failed',
            jobId: record.id, error })
          incomplete = true
        }
      }
      finish(incomplete ? 'failed' : 'completed', incomplete ? '审判结束，部分步骤未完成' : '审判完成')
    } catch (error) {
      const message = error instanceof ReaderError ? error.message : '请从运行日志查看失败步骤'
      finish('failed', signal.aborted ? '审判已暂停，可在发送记录续跑' : `审判失败 · ${message}`, error)
    }
  }

  async #warn(
    runId: string, reader: SqlcipherReader, context: TrialContext, bot: string, userId: string, reason: string,
    send: (phase: string, text: string, mentions?: { group_nickname: string; username: string; remark?: string }[]) => Promise<boolean>,
  ) {
    const group = context.event.group_id
    const person = reader.contacts([userId], group).get(userId)
    const nickname = person?.group_nickname || ''
    const username = person?.original_name || ''
    if (!await send(`trial_reason:${userId}`, reason) || !(nickname || username)) return false
    const count = this.#db(db => {
      const row = db.prepare('SELECT number FROM trial_warning_numbers WHERE trial_id=? AND member=?').get(runId, userId)
      if (row) return Number(row.number)
      const next = this.order.activeWarningCount(group, userId, Date.now() / 1_000) + 1
      db.prepare('INSERT INTO trial_warning_numbers VALUES (?,?,?)').run(runId, userId, next)
      return next
    })
    const confirmed = await send(`trial_warning:${userId}`, `警告（当前第${count}次警告）`, [{
      group_nickname: nickname || username, username: username || nickname, remark: person?.remark || undefined,
    }])
    if (!confirmed) return false
    if (context.mode === 'send') {
      const issued = Date.now() / 1_000
      const record = {
        id: stableJobId(group, context.event.message_id, `trial_record:${userId}`),
        target: { id: userId, group_nickname: nickname, username },
        issuer: { id: bot, group_nickname: '', username: '机器人' },
        issued_at: issued, expires_at: issued + Number(context.settings.trial_warning_hours) * 3600,
        active: true, ended_at: null, ended_by: null, reason: '未失效', note: '', warning_reason: reason,
      }
      this.order.recordTrialWarning(group, record)
    }
    return true
  }
}
