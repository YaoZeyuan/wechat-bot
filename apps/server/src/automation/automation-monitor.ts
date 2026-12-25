import { Body, Controller, Get, HttpCode, Inject, Optional, Param, Post, Put, type BeforeApplicationShutdown, type OnApplicationBootstrap } from '@nestjs/common'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import {
  ChatError, GroupOrderStore, UserPluginRunner, aiChatTrigger, completeModel, discoverUserPlugins, formatQuestion,
  isSettings, matchesGroupOrder, matchesIntro, replyToReview, reviewCommand, summaryCommand,
  type InstalledUserPlugin, type TextOperation, type UserPluginEvent,
} from '@wechat-bot/builtin-plugins'
import { aiChatConfiguration, createAutomationDatabase, inheritedSettings, storedModel } from './automation-config.js'
import { GroupPoller, PollingScheduler, type DispatchIncoming } from './automation-polling.js'
import { ReaderState } from '../reader/reader-state.js'
import { serverSettings, type ServerSettings } from '../shared/server-settings.js'
import { buildAutomaticTrial, groupSummaryAttachment } from '../reports/report-previews.js'
import { RuntimeLogService } from '../observability/runtime-logs.js'
import { SenderJobsService } from '../sender/sender-jobs.js'
import { ReaderError } from '../shared/input.js'
import { runLoggedUserPlugin } from '../plugins/user-plugins.js'
import { automationBrowser, openRuleBrowser, reserveBrowserDelivery } from './automation-browser.js'
import { activityCommands, activityStart, groupActivity } from './automation-activity.js'
import { stableJobId } from './automation-job-id.js'
import { AutomationTrial, automaticTrial, trialPlugin } from './automation-trial.js'
import { agentDialogueFallback, agentDialoguePlugin, agentQuestion, authorName, automationAgent,
  requestDesktopAgent, type RequestAgent } from './automation-agent-dialogue.js'

const builtinIds = ['chat_trial', 'group_order', 'member_review', 'ai_chat', agentDialoguePlugin, 'chat_summary', 'self_intro', 'activity_stats']
export const automaticSummary = Symbol('automaticSummary')
const monitors = new Map<string, Set<() => boolean>>()

export function monitoringActive(dataDir: string) {
  return [...monitors.get(resolve(dataDir)) ?? []].some(active => active())
}

const queueSchema = `
CREATE TABLE IF NOT EXISTS deliveries (
  id INTEGER PRIMARY KEY, group_id TEXT NOT NULL, message_id TEXT NOT NULL, handler TEXT NOT NULL,
  status TEXT NOT NULL, task TEXT, error TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(group_id, message_id)
);
CREATE TABLE IF NOT EXISTS workspace_plugin_settings (
  account_ref TEXT, group_id TEXT, plugin_id TEXT, enabled INTEGER NOT NULL, settings TEXT NOT NULL,
  PRIMARY KEY (account_ref, group_id, plugin_id)
);`

function taskId(value: string) {
  if (!/^\d+$/.test(value) || Number(value) < 1 || !Number.isSafeInteger(Number(value))) {
    throw new ReaderError(422, '无效的投递编号')
  }
  return Number(value)
}

function dryRun(dataDir: string) {
  try {
    const config: unknown = JSON.parse(readFileSync(join(dataDir, 'config.json'), 'utf8').replace(/^\uFEFF/, ''))
    return !isSettings(config) || config.dry_run !== false
  } catch {
    return true
  }
}

function storedPlan(db: DatabaseSync, dataDir: string, accountRef: string, groupId: string, plugins: Map<string, InstalledUserPlugin>) {
  const builtins = new Map(builtinIds.map(id => [id, inheritedSettings(db, groupId, id)]))
  const rows = db.prepare(
    'SELECT plugin_id, settings FROM workspace_plugin_settings WHERE account_ref=? AND group_id=? AND enabled=1',
  ).all(accountRef, groupId)
  const user = rows.map(row => {
    const id = String(row.plugin_id)
    const plugin = plugins.get(id)
    if (!plugin) throw new ReaderError(409, `启用的用户插件 ${id} 缺少有效的 Node 清单`)
    const settings: unknown = JSON.parse(String(row.settings))
    if (!isSettings(settings)) throw new ReaderError(409, `用户插件 ${id} 的配置无效`)
    return { plugin, settings }
  })
  const triggers = new Set<string>()
  for (const { plugin } of user) {
    for (const trigger of new Set(plugin.manifest.triggers)) {
      if (triggers.has(trigger)) throw new ReaderError(409, '多个已启用用户插件匹配同一个触发词')
      triggers.add(trigger)
    }
  }
  const ai = builtins.get('ai_chat')
  const chat = ai?.enabled && ai.global_enabled ? aiChatConfiguration(db, dataDir, groupId) : undefined
  if (chat) {
    chat.routes = chat.routes.filter(route => [...route.prefixes, ...route.strip_prefixes].some(alias => alias.trim()))
    if (!chat.routes.length || chat.routes.some(route => !route.api_key.trim() || !route.model.id.trim())) {
      throw new ReaderError(409, 'AI 问答缺少可用的触发词、API Key 或模型 ID')
    }
  }
  const review = builtins.get('member_review')
  const summary = builtins.get('chat_summary')
  const summaryEnabled = Boolean(summary?.enabled && summary.global_enabled)
  const reviewEnabled = Boolean(review?.enabled && review.global_enabled)
  const model = reviewEnabled || summaryEnabled ? storedModel(db, 'default') : undefined
  const reviewModel = reviewEnabled ? model : undefined
  if (reviewModel && (!reviewModel.api_key.trim() || !reviewModel.model.trim())) {
    throw new ReaderError(409, '群友评价缺少默认模型的 API Key 或模型 ID')
  }
  if (summaryEnabled && (!model?.api_key.trim() || !model.model.trim())) {
    throw new ReaderError(409, '聊天梳理缺少默认模型的 API Key 或模型 ID')
  }
  return { groupId, builtins, user, chat, reviewModel, summaryEnabled }
}

type Plan = ReturnType<typeof storedPlan>
type ChatReader = ReturnType<ReaderState['selected']>
interface AgentDialogueTask {
  eventId: string
  name: string
  controller: AbortController
  done: Promise<void>
}

function* reviewHistory(reader: ChatReader, group: string, endSeconds: number, active: () => boolean) {
  let before: Parameters<ChatReader['history']>[1]['before']
  while (active()) {
    const page = reader.history(group, { offset: 0, limit: 200, before, endSeconds })
    yield* page.items
    if (!page.has_more || !page.last) return
    before = page.last
  }
}

@Controller('api/reader')
export class AutomationMonitoringController implements OnApplicationBootstrap, BeforeApplicationShutdown {
  readonly #db: ReturnType<typeof createAutomationDatabase>
  readonly #scheduler: PollingScheduler
  readonly #poller: GroupPoller
  readonly #order: GroupOrderStore
  readonly #trial: AutomationTrial
  readonly #plugins: UserPluginRunner
  readonly #dataDir: string
  readonly #agentTasks = new Map<string, AgentDialogueTask>()
  #queueReady = false
  #initialized = false
  readonly #isActive = () => {
    const state = this.#scheduler.status()
    return state.enabled || state.running || this.#trial.running || this.#agentTasks.size > 0
  }

  constructor(
    @Inject(serverSettings) settings: ServerSettings,
    @Inject(ReaderState) private readonly readerState: ReaderState,
    @Inject(SenderJobsService) private readonly sender: SenderJobsService,
    @Optional() @Inject(automaticSummary) private readonly buildSummary: typeof groupSummaryAttachment = groupSummaryAttachment,
    @Optional() @Inject(RuntimeLogService) private readonly logs?: RuntimeLogService,
    @Optional() @Inject(automationBrowser) private readonly openBrowser: typeof openRuleBrowser = openRuleBrowser,
    @Optional() @Inject(automaticTrial) buildTrial: typeof buildAutomaticTrial = buildAutomaticTrial,
    @Optional() @Inject(automationAgent) private readonly requestAgent: RequestAgent = requestDesktopAgent,
  ) {
    this.#dataDir = resolve(settings.dataDir)
    this.#db = createAutomationDatabase(settings.dataDir)
    this.#order = new GroupOrderStore(settings.dataDir)
    this.#trial = new AutomationTrial(this.#dataDir, this.readerState, this.sender, this.#order,
      this.logs, () => dryRun(this.#dataDir), buildTrial)
    this.#plugins = new UserPluginRunner(settings.dataDir)
    this.#poller = new GroupPoller({
      cursor: key => this.#db(db => {
        const row = db.prepare('SELECT message_id FROM reader_cursors WHERE group_id=?').get(key)
        return typeof row?.message_id === 'string' ? row.message_id : null
      }),
      saveCursor: (key, value) => this.#db(db => db.prepare(`
        INSERT INTO reader_cursors VALUES (?, ?) ON CONFLICT(group_id) DO UPDATE SET message_id=excluded.message_id
      `).run(key, value)),
    })
    this.#scheduler = new PollingScheduler((active, signal) => this.logs
      ? this.logs.withBusinessTrace(() => this.#runLoggedCycle(active, signal), { fresh: true })
      : this.#runCycle(active, signal))
  }

  #withQueue<T>(action: (db: DatabaseSync) => T) {
    return this.#db(db => {
      if (!this.#queueReady) {
        db.exec(queueSchema)
        db.exec("UPDATE deliveries SET status='failed', error='Interrupted' WHERE status='processing'")
        this.#queueReady = true
      }
      return action(db)
    })
  }

  #init() {
    if (this.#initialized) return
    const { interval, enabled } = this.#withQueue(db => ({
      interval: Number(db.prepare('SELECT seconds FROM reader_interval WHERE id=1').get()?.seconds ?? 5),
      enabled: Number(db.prepare('SELECT enabled FROM reader_settings WHERE id=1').get()?.enabled ?? 0) === 1,
    }))
    this.#initialized = true
    const active = monitors.get(this.#dataDir) ?? new Set()
    active.add(this.#isActive)
    monitors.set(this.#dataDir, active)
    this.#scheduler.configure(enabled, interval)
  }

  #plans(account: string) {
    const { plugins } = discoverUserPlugins(join(this.#dataDir, 'plugins'))
    return this.#withQueue(db => {
      const groups = db.prepare('SELECT group_id FROM monitored_groups WHERE enabled=1 ORDER BY group_id').all()
      return { plans: groups.map(row => storedPlan(db, this.#dataDir, account, String(row.group_id), plugins)),
        bot: String(db.prepare('SELECT wxid FROM robot_identity WHERE id=1').get()?.wxid ?? '') }
    })
  }

  @Get('status')
  status() {
    this.#init()
    return { ...this.#scheduler.status(), mock_enabled: false }
  }

  @Put('status')
  async configure(@Body() body: unknown) {
    const startedAt = performance.now()
    this.#init()
    if (!isSettings(body) || typeof body.enabled !== 'boolean'
      || (body.interval_seconds != null && (typeof body.interval_seconds !== 'number' || !Number.isInteger(body.interval_seconds)
        || body.interval_seconds < 1 || body.interval_seconds > 100))) {
      throw new ReaderError(422, '监听间隔必须是 1 至 100 秒的整数')
    }
    if (body.enabled) {
      const any = this.#db(db => db.prepare('SELECT 1 FROM monitored_groups WHERE enabled=1').get())
      if (!any) throw new ReaderError(409, '请先启用至少一个监听群')
      const reader = this.readerState.selected()
      reader.check()
      this.#plans(reader.accountRef)
    }
    const interval = typeof body.interval_seconds === 'number' ? body.interval_seconds : this.#scheduler.status().interval_seconds
    this.#db(db => {
      db.exec('BEGIN IMMEDIATE')
      try {
        db.prepare('INSERT INTO reader_interval VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET seconds=excluded.seconds').run(interval)
        db.prepare('INSERT INTO reader_settings VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET enabled=excluded.enabled')
          .run(body.enabled ? 1 : 0)
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    })
    this.#scheduler.configure(body.enabled, interval)
    if (!body.enabled) await Promise.all([this.#scheduler.stop(), this.#cancelAgentTasks()])
    this.logs?.lifecycle({ module: 'automation', event: 'automation.poll', stage: 'configure',
      status: body.enabled ? 'enabled' : 'disabled', startedAt })
    return this.status()
  }

  async #runLoggedCycle(active: () => boolean, signal: AbortSignal) {
    const startedAt = performance.now()
    const previousError = this.#scheduler.status().error
    try {
      const succeeded = await this.#runCycle(active, signal)
      if (succeeded && previousError) this.logs?.lifecycle({ module: 'automation', event: 'automation.poll',
        stage: 'cycle', status: 'recovered', startedAt })
      return succeeded
    } catch (error) {
      const currentError = error instanceof ReaderError ? error.message : '监听读取失败'
      if (active() && currentError !== previousError) this.logs?.lifecycle({ module: 'automation',
        event: 'automation.poll', stage: 'cycle', status: 'failed', startedAt, error })
      throw error
    }
  }

  async #runCycle(active: () => boolean, signal: AbortSignal) {
    const credentials = this.readerState.workerCredentials()
    const reader = this.readerState.selected()
    const { plans, bot } = this.#plans(reader.accountRef)
    const stillSelected = () => {
      if (!active()) return false
      try {
        const current = this.readerState.workerCredentials(reader.accountRef)
        return current.manifestPath === credentials.manifestPath
      } catch {
        return false
      }
    }
    for (const plan of plans) {
      if (!stillSelected()) return false
      const suppressSend = dryRun(this.#dataDir)
      const source = {
        accountRef: reader.accountRef,
        page: (groupId: string, offset: number, limit: number) => reader.history(groupId, { offset, limit }).items,
      }
      const traced = (handle: DispatchIncoming): DispatchIncoming => (...args) => this.logs
        ? this.logs.withBusinessTrace(() => handle(...args), { fresh: true })
        : handle(...args)
      const dialogue = plan.builtins.get(agentDialoguePlugin)
      const onBotMention = dialogue?.enabled && dialogue.global_enabled && bot
        ? traced(async (event, quotes, quoteServerId) => {
          this.#agentReply(reader, event, quotes, quoteServerId, bot, stillSelected, suppressSend)
        }) : undefined
      const dispatch: DispatchIncoming = async (event, quotes) => {
        if (quotes === undefined && stillSelected()) await this.#dispatchBrowser(event)
        for (const { plugin, settings } of plan.user) {
          if (!stillSelected()) return
          if (plugin.manifest.triggers.includes(event.text.trim())) {
            await runLoggedUserPlugin(this.logs, this.#plugins, plugin, reader.accountRef, event, settings, false)
          }
        }
        if (!stillSelected()) return
        const trial = plan.builtins.get(trialPlugin)
        if (quotes === undefined && event.text.trim() === '审判' && trial?.enabled && trial.global_enabled) {
          await this.#trial.dispatch(reader, event, trial, bot, stillSelected, signal, suppressSend)
          return
        }
        await this.#modelReply(reader, plan, event, quotes, stillSelected, signal, suppressSend)
        if (!stillSelected() || quotes !== undefined) return
        if (plan.summaryEnabled) await this.#summaryReply(reader, event, stillSelected, signal, suppressSend)
        if (!stillSelected()) return
        const activity = plan.builtins.get('activity_stats')
        if (activity?.enabled && activity.global_enabled && activityCommands.has(event.text)) {
          await this.#activityReply(reader, event, stillSelected, suppressSend)
        }
        const intro = plan.builtins.get('self_intro')
        if (intro?.enabled && intro.global_enabled && typeof intro.assistant_name === 'string'
          && typeof intro.intro_reply === 'string' && intro.intro_reply.trim()
          && matchesIntro(event.text, intro.assistant_name.trim())) {
          this.#queueText(reader, event, 'self_intro', intro.intro_reply, suppressSend)
        }
        const order = plan.builtins.get('group_order')
        if (order?.enabled && order.global_enabled && matchesGroupOrder(event.text)) {
          const text = await this.#order.handle({
            groupMembers: id => new Set(reader.groupMembers(id).map(member => member.id)),
            groupNicknames: id => reader.open('contact/contact.db', db => Object.fromEntries(reader.groupNames(db, id))),
            conversationDetails: ids => Object.fromEntries(reader.contacts(ids)),
          }, event, order.admin_ids.map(String), Date.now() / 1_000)
          if (text !== null && stillSelected()) this.#queueText(reader, event, 'group_order', text, suppressSend)
        }
      }
      const startedAt = performance.now()
      const count = await this.#poller.poll(source, plan.groupId, traced(dispatch), {
        botId: bot, onBotMention, active: stillSelected,
        onRead: (startedAt, count) => this.logs?.lifecycle({ module: 'automation', event: 'automation.poll',
          stage: 'read_history', status: 'completed', startedAt, count }),
        onReset: () => this.logs?.lifecycle({ module: 'automation', event: 'automation.poll',
          stage: 'cursor', status: 'reset', startedAt }),
      })
      if (count) this.logs?.lifecycle({ module: 'automation', event: 'automation.poll',
        stage: 'process_messages', status: 'completed', startedAt, count })
    }
    return plans.length > 0 && stillSelected()
  }

  async #dispatchBrowser(event: UserPluginEvent) {
    const id = this.#withQueue(db => reserveBrowserDelivery(db, event.group_id, event.message_id, event.text.trim()))
    if (id !== undefined) await this.#finishBrowserDelivery(id)
  }

  async #activityReply(reader: ChatReader, event: UserPluginEvent, active: () => boolean, suppressSend: boolean) {
    const plugin = 'activity_stats'
    const id = stableJobId(event.group_id, event.message_id, plugin)
    if (this.#hasJob(id)) return
    let text: string | null
    try {
      const sent = this.sender.completedTextSends(event.group_id, activityStart(event), event.timestamp_ms)
        .map(([text, earliest, latest]) => ({ text, earliest, latest }))
      text = await groupActivity(reader, event, sent, active)
    } catch (error) {
      if (!(error instanceof ReaderError)) throw error
      text = `${event.text}暂不可用：${error.message}`
    }
    if (text && active() && this.#pluginEnabled(event.group_id, plugin)) this.#queueText(reader, event, plugin, text, suppressSend)
  }

  async #finishBrowserDelivery(id: number) {
    const startedAt = performance.now()
    let error: string | null = null
    try {
      await this.openBrowser()
    } catch {
      error = '无法打开电脑默认浏览器'
    }
    const status = error ? 'failed' : 'acknowledged'
    this.#withQueue(db => db.prepare('UPDATE deliveries SET status=?,error=? WHERE id=? AND status=\'processing\'')
      .run(status, error, id))
    this.logs?.lifecycle({ module: 'automation', event: 'automation.dispatch', stage: 'open_baidu',
      status, startedAt, error: error ? new ReaderError(502, error) : undefined })
    return status
  }

  #hasJob(id: string) {
    try {
      this.sender.job(id)
      return true
    } catch (error) {
      if (error instanceof ReaderError && error.status === 404) return false
      throw error
    }
  }

  #pluginEnabled(group: string, plugin: string) {
    return this.#db(db => {
      if (!db.prepare('SELECT 1 FROM monitored_groups WHERE group_id=? AND enabled=1').get(group)) return false
      const settings = inheritedSettings(db, group, plugin)
      return settings.enabled && settings.global_enabled
    })
  }

  #agentReply(reader: ChatReader, event: UserPluginEvent,
    quotes: readonly { sender: string; text: string }[] | undefined, quoteServerId: string | undefined, bot: string,
    active: () => boolean, suppressSend: boolean,
  ) {
    const id = stableJobId(event.group_id, event.message_id, agentDialoguePlugin)
    const key = `${reader.accountRef}:${event.group_id}`
    const running = this.#agentTasks.get(key)
    if (running?.eventId === event.message_id || this.#hasJob(id)) return
    if (running) {
      this.#queueText(reader, event, agentDialoguePlugin, `机器人正忙，请等我处理完@${running.name}的消息吧`, suppressSend)
      return
    }
    const botNames = [bot]
    if (event.text.trimStart().startsWith('@')) {
      try {
        const profile = reader.contacts([bot], event.group_id).get(bot)
        if (profile) botNames.push(profile.group_nickname, profile.original_name, profile.remark)
      } catch { /* The mention metadata already identifies the robot. */ }
    }
    const text = agentQuestion(event.text, botNames)
    if (text.length > 4000) {
      this.#queueText(reader, event, agentDialoguePlugin, '这条提问太长了，请缩短后再 @ 我。', suppressSend)
      return
    }
    if (!text && !quotes?.length) {
      this.#queueText(reader, event, agentDialoguePlugin, '我在，请问需要帮你做什么？', suppressSend)
      return
    }
    const name = authorName(event)
    const controller = new AbortController()
    const signal = controller.signal
    const startedAt = performance.now()
    const details = { module: agentDialoguePlugin, event: 'automation.dispatch', jobId: id, startedAt }
    let quotedMessageId: string | undefined
    if (quoteServerId) {
      try {
        const candidate = reader.localMessageId(event.group_id, quoteServerId)
        if (candidate && !event.message_id.endsWith(':' + candidate)) quotedMessageId = candidate
      } catch { /* Keep the decoded quote preview when the original shard cannot be read. */ }
    }
    const input = {
      accountRef: reader.accountRef, groupId: event.group_id, memberId: event.sender_id, memberName: name,
      text: text || '请问你如何看待我引用的消息？', eventId: event.message_id, nowMs: event.timestamp_ms,
      ...(quotedMessageId ? { quotedMessageId } : {}),
      ...(quotes?.length ? { quotedText: quotes.slice(0, 3).map(quote => `${quote.sender}：${quote.text}`.slice(0, 1000)) } : {}),
    }
    // Commit the busy slot before entering the asynchronous DSH request.
    const done = Promise.resolve().then(async () => {
      let reply: string
      try {
        signal.throwIfAborted()
        this.logs?.lifecycle({ ...details, stage: 'request_desktop_agent', status: 'running' })
        reply = (await this.requestAgent(input, signal)).trim()
        if (!reply) throw new ReaderError(502, 'DSH Agent 未生成答复')
      } catch (error) {
        if (signal.aborted || !active()) return
        this.logs?.lifecycle({ ...details, stage: 'request_desktop_agent', status: 'failed', error })
        reply = agentDialogueFallback
      }
      if (!signal.aborted && active() && this.#pluginEnabled(event.group_id, agentDialoguePlugin)) {
        this.#queueText(reader, event, agentDialoguePlugin, reply, suppressSend)
      }
    }).catch(error => {
      this.logs?.lifecycle({ ...details, stage: 'agent_dialogue', status: 'failed', error })
    }).finally(() => {
      if (this.#agentTasks.get(key)?.controller === controller) this.#agentTasks.delete(key)
    })
    this.#agentTasks.set(key, { eventId: event.message_id, name, controller, done })
  }

  async #cancelAgentTasks() {
    const tasks = [...this.#agentTasks.values()]
    for (const task of tasks) task.controller.abort()
    await Promise.all(tasks.map(task => task.done))
  }

  async #modelReply(reader: ChatReader, plan: Plan, event: UserPluginEvent,
    quotes: readonly { sender: string; text: string }[] | undefined,
    active: () => boolean, signal: AbortSignal, suppressSend: boolean,
  ) {
    if (plan.chat) {
      const routes = Object.fromEntries(plan.chat.routes.map(route => [route.id, route]))
      const matched = aiChatTrigger(event.text, routes)
      const id = stableJobId(event.group_id, event.message_id, 'ai_chat')
      if (matched && !this.#hasJob(id)) {
        const [routeId, question] = matched
        const route = routes[routeId]!
        const name = event.author?.remark || event.author?.username || event.author?.group_nickname || ''
        let text: string
        try {
          const prompt = formatQuestion(question, name, quotes ?? [])
          const systemPrompt = plan.chat.system
          const complete = () => completeModel(route, route.model, route.provider, prompt, systemPrompt, { signal })
          const reply = await (this.logs ? this.logs.model({
            source: 'ai_chat', jobId: id, provider: route.provider, model: route.model.id, prompt, systemPrompt,
          }, complete) : complete())
          text = `${reply.answer}\n\n🕛模型:${reply.model}; 耗时${Math.round(reply.seconds)} 秒`
        } catch (error) {
          if (!(error instanceof ChatError)) throw error
          text = `AI 问答暂不可用：${error.message}`
        }
        if (active() && this.#pluginEnabled(event.group_id, 'ai_chat')) {
          this.#queueText(reader, event, 'ai_chat', text, suppressSend)
        }
      }
    }
    if (!active() || quotes !== undefined || !plan.reviewModel) return
    const command = reviewCommand(event)
    const id = stableJobId(event.group_id, event.message_id, 'member_review')
    if (!command || this.#hasJob(id)) return
    const model = plan.reviewModel
    const thinking = model.thinking === 'enabled' || model.thinking === 'disabled' ? model.thinking : null
    const settings = plan.builtins.get('member_review')!
    const source = {
      conversationDetails: (ids: string[]) => Object.fromEntries(reader.contacts(ids)),
      groupNicknames: (group: string) => reader.open('contact/contact.db', db => Object.fromEntries(reader.groupNames(db, group))),
      iterMessages: (group: string) => reviewHistory(reader, group, Math.floor(event.timestamp_ms / 1000) + 1, active),
    }
    let message: TextOperation | null
    try {
      message = await replyToReview(source, prompt => {
        signal.throwIfAborted()
        const complete = () => completeModel(model, { id: model.model, thinking }, model.provider, prompt, '', { signal })
        return this.logs ? this.logs.model({
          source: 'member_review', jobId: id, provider: model.provider, model: model.model, prompt,
        }, complete) : complete()
      }, event, id, command, settings)
    } catch (error) {
      if (!active()) return
      if (!(error instanceof ChatError || error instanceof ReaderError)) throw error
      if (this.#pluginEnabled(event.group_id, 'member_review')) {
        const reason = error instanceof ChatError ? error.message : '无法读取待评价发言'
        this.#queueText(reader, event, 'member_review', '群友评价生成失败', suppressSend, `群友评价失败：${reason}`)
      }
      return
    }
    if (message && active() && this.#pluginEnabled(event.group_id, 'member_review')) {
      this.#queueText(reader, event, 'member_review', message, suppressSend)
    }
  }

  #queueText(reader: ChatReader, event: UserPluginEvent, plugin: string, reply: string | TextOperation,
    suppressSend = false, generationFailure?: string,
  ) {
    const message = typeof reply === 'string' ? { type: 'text', text: reply } : reply
    const job = this.#delivery(reader, event, plugin, [{ ...message, mentions: 'mentions' in message
      ? message.mentions?.map(member => ({ ...member, remark: member.remark ?? undefined })) : [] }], suppressSend)
    this.#queueJob(job, plugin, generationFailure)
  }

  #queueJob(job: { request_id: string }, plugin: string, generationFailure?: string) {
    const startedAt = performance.now()
    const details = { module: plugin, event: 'automation.dispatch', jobId: job.request_id, startedAt }
    try {
      if (generationFailure) this.sender.recordGenerationFailure(job, plugin, generationFailure)
      else this.sender.queue(job, plugin)
      this.logs?.lifecycle({ ...details, stage: generationFailure ? 'generate_reply' : 'queue_reply',
        status: generationFailure ? 'failed' : 'queued' })
    } catch (error) {
      this.logs?.lifecycle({ ...details, stage: 'queue_reply', status: 'failed', error })
      throw error
    }
  }

  async #summaryReply(reader: ChatReader, event: UserPluginEvent, active: () => boolean, signal: AbortSignal, suppressSend: boolean) {
    const plugin = 'chat_summary'
    const id = stableJobId(event.group_id, event.message_id, plugin)
    const done = () => active() && this.#pluginEnabled(event.group_id, plugin)
    let command: ReturnType<typeof summaryCommand>
    try {
      command = summaryCommand(event.text, event.timestamp_ms)
    } catch (error) {
      if (!(error instanceof RangeError)) throw error
      if (done() && !this.#hasJob(id)) this.#queueText(reader, event, plugin, error.message, suppressSend)
      return
    }
    if (!command || this.#hasJob(id)) return
    if (typeof command[0] === 'number' && command[0] < 50) {
      if (done()) this.#queueText(reader, event, plugin, '最小梳理50条，请检查后重试', suppressSend)
      return
    }
    const startedAt = performance.now()
    try {
      const report = await this.buildSummary(reader, this.#dataDir, event, signal, { logs: this.logs, jobId: id })
      if (!report || !done()) return
      this.sender.stageGeneratedPdf(id, report.filename, report.bytes)
      this.logs?.lifecycle({ module: plugin, event: 'automation.dispatch', stage: 'stage_pdf',
        status: 'completed', jobId: id, startedAt })
    } catch (error) {
      if (done()) {
        const reason = error instanceof ChatError || error instanceof RangeError || error instanceof ReaderError
          ? error.message : '无法准备 PDF'
        this.#queueText(reader, event, plugin, '聊天梳理生成失败', suppressSend, `聊天梳理失败：${reason}`)
      }
      return
    }
    this.#queueJob(this.#delivery(reader, event, plugin, [{ type: 'file', asset_id: id }], suppressSend), plugin)
  }

  #delivery(reader: ChatReader, event: UserPluginEvent, plugin: string, messages: unknown[], suppressSend: boolean) {
    const profile = reader.conversation(event.group_id)
    return {
      version: 1, request_id: stableJobId(event.group_id, event.message_id, plugin),
      mode: suppressSend || dryRun(this.#dataDir) ? 'dry_run' : 'send',
      target: { kind: 'group', id: event.group_id, name: profile.name || event.group_id },
      messages,
      trigger_text: event.text,
    }
  }

  @Get('deliveries')
  deliveries() {
    return this.#withQueue(db => ({ items: db.prepare('SELECT * FROM deliveries ORDER BY id DESC LIMIT 100').all() }))
  }

  @Get('tasks')
  pending() {
    return this.#withQueue(db => db.prepare(
      "SELECT id, task FROM deliveries WHERE status='pending' AND task IS NOT NULL ORDER BY id LIMIT 100",
    ).all().map(row => ({ delivery_id: row.id, task: JSON.parse(String(row.task)) })))
  }

  @Post('tasks/:id/claim')
  @HttpCode(200)
  claim(@Param('id') id: string) {
    const deliveryId = taskId(id)
    return this.#withQueue(db => {
      const row = db.prepare(
        "UPDATE deliveries SET status='sending' WHERE id=? AND status='pending' AND task IS NOT NULL RETURNING task",
      ).get(deliveryId)
      if (!row) throw new ReaderError(409, '任务已被领取或不可领取')
      return { delivery_id: deliveryId, task: JSON.parse(String(row.task)) }
    })
  }

  @Put('tasks/:id/result')
  finish(@Param('id') id: string, @Body() body: unknown) {
    if (!isSettings(body) || (body.status !== 'sent' && body.status !== 'send_failed')) {
      throw new ReaderError(422, '无效的执行结果')
    }
    const status = body.status
    return this.#withQueue(db => {
      if (!db.prepare("UPDATE deliveries SET status=? WHERE id=? AND status IN ('sending', ?)")
        .run(status, taskId(id), status).changes) throw new ReaderError(409, '任务未领取或已有不同执行结果')
      return { status }
    })
  }

  @Post('deliveries/:id/retry')
  @HttpCode(200)
  async retry(@Param('id') id: string) {
    const deliveryId = taskId(id)
    const row = this.#withQueue(db => db.prepare(
      "UPDATE deliveries SET status='processing', error=NULL WHERE id=? AND handler='open_baidu' AND status='failed' RETURNING id",
    ).get(deliveryId))
    if (!row) throw new ReaderError(409, '此投递没有可重试的失败记录')
    return { status: await this.#finishBrowserDelivery(deliveryId) }
  }

  onApplicationBootstrap() {
    this.#trial.start()
    this.#init()
  }

  beforeApplicationShutdown() { return this.onApplicationShutdown() }

  async onApplicationShutdown() {
    try {
      await Promise.all([this.#scheduler.stop(), this.#trial.stop(), this.#cancelAgentTasks()])
    } finally {
      const active = monitors.get(this.#dataDir)
      active?.delete(this.#isActive)
      if (!active?.size) monitors.delete(this.#dataDir)
    }
  }
}
