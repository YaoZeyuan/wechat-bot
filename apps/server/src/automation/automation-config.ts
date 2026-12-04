import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Patch, Post, Put, Query } from '@nestjs/common'
import {
  aiChatMetadata, chatSummaryMetadata, groupOrderMetadata, memberReviewMetadata, selfIntroMetadata, isSettings,
} from '@wechat-bot/builtin-plugins'
import { defaultAiRoutes, defaultSenderConfig, defaultSummaryPrompt,
  defaultTrialIntro, defaultTrialPrompt, defaultTrialSummary } from './automation-defaults.js'
import { ReaderState } from '../reader/reader-state.js'
import { serverSettings, type ServerSettings } from '../shared/server-settings.js'
import { boundedText, ReaderError } from '../shared/input.js'

type Json = Record<string, unknown>

const tables = `
CREATE TABLE IF NOT EXISTS robot_identity (id INTEGER PRIMARY KEY CHECK(id=1), wxid TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS plugin_defaults (plugin_id TEXT PRIMARY KEY, settings TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS group_plugin_settings (group_id TEXT NOT NULL, plugin_id TEXT NOT NULL,
  settings TEXT NOT NULL, PRIMARY KEY(group_id, plugin_id));
CREATE TABLE IF NOT EXISTS group_model_routes (group_id TEXT NOT NULL, route_id TEXT NOT NULL,
  settings TEXT NOT NULL, PRIMARY KEY(group_id, route_id));
CREATE TABLE IF NOT EXISTS model_connections (purpose TEXT PRIMARY KEY CHECK(purpose IN ('default','trial')),
  settings TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS rules (
  group_id TEXT NOT NULL, keyword TEXT NOT NULL, config TEXT NOT NULL, PRIMARY KEY(group_id, keyword)
);
CREATE TABLE IF NOT EXISTS monitored_groups (group_id TEXT PRIMARY KEY, name TEXT NOT NULL, enabled INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS group_plugins (group_id TEXT NOT NULL, plugin_id TEXT NOT NULL, enabled INTEGER NOT NULL,
  PRIMARY KEY(group_id, plugin_id));
CREATE TABLE IF NOT EXISTS reader_cursors (group_id TEXT PRIMARY KEY, message_id TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS reader_settings (id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS reader_interval (id INTEGER PRIMARY KEY CHECK(id=1),
  seconds INTEGER NOT NULL CHECK(seconds BETWEEN 1 AND 100));
CREATE TABLE IF NOT EXISTS automation_migrations (name TEXT PRIMARY KEY);
INSERT OR IGNORE INTO monitored_groups (group_id, name, enabled)
  SELECT group_id, group_id, 1 FROM rules
  WHERE NOT EXISTS (SELECT 1 FROM automation_migrations WHERE name='separate_monitored_groups')
    AND json_extract(config, '$.enabled') = 1 AND group_id LIKE '%@chatroom'
  GROUP BY group_id ORDER BY group_id LIMIT 50;
INSERT OR IGNORE INTO automation_migrations VALUES ('separate_monitored_groups');
UPDATE monitored_groups SET enabled=0 WHERE group_id IN (
  SELECT group_id FROM monitored_groups WHERE enabled=1 ORDER BY group_id LIMIT -1 OFFSET 50
);
`

const trialFields = [
  { key: 'trial_hours', label: '审判范围（小时）', type: 'number', max: 24 },
  { key: 'trial_limit', label: '消息条数上限', type: 'number', max: 5000 },
  { key: 'trial_cooldown', label: '冷却时间（分钟）', type: 'number', max: 60 },
  { key: 'trial_intro', label: '审判引导词', type: 'textarea', max_length: 16000 },
  { key: 'trial_summary', label: '书记官汇总规则', type: 'textarea', max_length: 16000 },
  { key: 'trial_judges', label: '法官模型 ID（每行一个，最多三个）', type: 'textarea', max_length: 768 },
  { key: 'trial_warning_hours', label: '警告有效期（小时）', type: 'number' },
  { key: 'trial_auto_warn', label: '群内审判自动警告', type: 'switch' },
  { key: 'trial_clerk', label: '书记官模型 ID', type: 'input', max_length: 256 },
  { key: 'trial_prompt', label: '审判规则', type: 'textarea', max_length: 16000 },
]

interface PluginMetadata {
  name: string
  description: string
  version: string
  capability: string
  default_enabled: boolean
  group: string
  order?: number
  fields?: readonly { key: string }[]
}

const catalog: Record<string, PluginMetadata> = {
  chat_trial: { name: '审判', description: '配置群内审判、警告和本地报告预览',
    default_enabled: false, version: '0.1.0', capability: '本地 HTML', group: '群聊工具', fields: trialFields },
  group_order: groupOrderMetadata,
  member_review: { group: 'AI', order: 0, ...memberReviewMetadata },
  ai_chat: { group: 'AI', order: 0, ...aiChatMetadata },
  chat_summary: { group: 'AI', order: 0, ...chatSummaryMetadata },
  self_intro: { group: '群聊工具', order: 0, ...selfIntroMetadata },
  activity_stats: { name: '活跃统计', description: '支持活跃日榜、活跃总榜和潜水总榜',
    default_enabled: false, version: '1.0.0', capability: '手机发送', group: '群聊工具', order: 0 },
}

const initialPluginSettings = {
  enabled: false, global_enabled: true, admin_ids: [] as string[],
  history_count: 300, max_chars: 300, assistant_name: null as string | null, intro_reply: null as string | null,
  trial_hours: 1, trial_limit: 300, trial_cooldown: 3, trial_warning_hours: 24, trial_auto_warn: false,
  trial_intro: defaultTrialIntro, trial_summary: defaultTrialSummary, trial_prompt: defaultTrialPrompt,
  trial_judges: 'qwen3.7-flash\ndeepseek-v4.1-flash\nqwen3.7-flash', trial_clerk: 'qwen3.7-flash',
}

const rankingPlugins = ['daily_activity', 'total_activity', 'total_lurkers']
const writableConfigKeys = ['default_target', 'serial', 'dry_run', 'step_delay', 'wait_timeout', 'verify_timeout']
const trialText = ['trial_intro', 'trial_summary', 'trial_prompt'] as const

function object(value: unknown): Json {
  if (!isSettings(value)) throw new ReaderError(422, '配置必须是 JSON 对象')
  return value
}

function text(value: unknown, field: string, limit = 256, empty = true): string {
  return boundedText(value, field, limit, empty)
}

function trimmed(value: unknown, field: string, limit = 256): string {
  return text(typeof value === 'string' ? value.trim() : value, field, limit, false)
}

function flag(value: unknown, field = 'enabled'): boolean {
  if (typeof value !== 'boolean') throw new ReaderError(422, `${field} 必须是布尔值`)
  return value
}

function numeric(value: unknown, field: string, min: number, max: number, integer = false): number {
  const valid = typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
    && (!integer || Number.isSafeInteger(value))
  if (!valid) throw new ReaderError(422, `${field} 不符合数值约束`)
  return value
}

function strings(value: unknown, field: string): string[] {
  if (!Array.isArray(value)) throw new ReaderError(422, `${field} 必须是列表`)
  return value.map(item => text(item, field))
}

function apiBase(value: unknown) {
  const url = URL.parse(text(value, 'API 地址', 2048, false))
  if (url?.protocol !== 'https:' || url.username || url.password || /[?#]/.test(url.href)) {
    throw new ReaderError(422, '模型 API 地址应为 HTTPS Base URL')
  }
  return url.href
}

function thinking(value: unknown): 'enabled' | 'disabled' | null {
  if (value !== 'enabled' && value !== 'disabled' && value !== null) {
    throw new ReaderError(422, '无法识别深度思考模式')
  }
  return value
}

function knownPlugin(id: string) {
  if (!Object.hasOwn(catalog, id)) throw new ReaderError(404, '未找到所选插件')
  return catalog[id]
}

function rawObject(value: unknown): Json {
  if (typeof value !== 'string') return {}
  const parsed: unknown = JSON.parse(value)
  if (!isSettings(parsed)) throw new ReaderError(502, '无法读取保存的配置')
  return parsed
}

function parseFile(path: string, fallback: Json): Json {
  try {
    return rawObject(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fallback
    throw new ReaderError(502, '无法读取本机配置文件')
  }
}

function atomicJson(path: string, contents: Json) {
  mkdirSync(dirname(path), { recursive: true })
  const pending = `${path}.${randomUUID()}.tmp`
  try {
    writeFileSync(pending, JSON.stringify(contents, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
    renameSync(pending, path)
  } finally {
    rmSync(pending, { force: true })
  }
}

function settingsRow(db: DatabaseSync, statement: string, ...values: SQLInputValue[]) {
  return rawObject(db.prepare(statement).get(...values)?.settings)
}

function groupOverrides(db: DatabaseSync, group: string, id: string): Json {
  return settingsRow(db, 'SELECT settings FROM group_plugin_settings WHERE group_id=? AND plugin_id=?', group, id)
}

function groupKnown(db: DatabaseSync, group: string) {
  return Boolean(db.prepare('SELECT 1 FROM monitored_groups WHERE group_id=?').get(group))
}

function pluginDefaults(db: DatabaseSync, id: string) {
  return {
    ...initialPluginSettings,
    ...settingsRow(db, 'SELECT settings FROM plugin_defaults WHERE plugin_id=?', id),
  }
}

export function inheritedSettings(db: DatabaseSync, group: string, id: string) {
  const defaults = pluginDefaults(db, id)
  const stored = groupOverrides(db, group, id)
  const legacy = db.prepare('SELECT enabled FROM group_plugins WHERE group_id=? AND plugin_id=?').get(group, id)
  const adminIds = id === 'group_order' && Array.isArray(stored.admin_ids) ? stored.admin_ids : []
  let enabled = legacy ? Boolean(legacy.enabled) : defaults.enabled
  if (id === 'activity_stats' && !legacy) {
    const ranks = rankingPlugins.map(key => groupOverrides(db, group, key).enabled ??
      db.prepare('SELECT enabled FROM group_plugins WHERE group_id=? AND plugin_id=?').get(group, key)?.enabled)
    if (ranks.some(value => value !== undefined)) enabled = ranks.some(Boolean)
  }
  const overrideFields: Json = {}
  for (const field of knownPlugin(id).fields ?? []) {
    const value = stored[field.key]
    if (value !== undefined && (!trialText.some(key => key === field.key) || (typeof value === 'string' && value.trim()))) {
      overrideFields[field.key] = value
    }
  }
  if ('assistant_name' in stored || 'intro_reply' in stored) {
    overrideFields.assistant_name = stored.assistant_name ?? null
    overrideFields.intro_reply = stored.intro_reply ?? null
  }
  return {
    ...defaults, ...overrideFields, admin_ids: adminIds,
    enabled: typeof stored.enabled === 'boolean' ? stored.enabled : enabled,
  }
}

function validatedPluginSettings(value: unknown, defaults = false) {
  const input = object(value)
  const edited: Json = { enabled: input.enabled === undefined && defaults ? false : flag(input.enabled) }
  const numberFields = {
    history_count: Number.MAX_SAFE_INTEGER, max_chars: Number.MAX_SAFE_INTEGER, trial_hours: 24,
    trial_limit: 5000, trial_cooldown: 60, trial_warning_hours: Number.MAX_SAFE_INTEGER,
  }
  for (const [field, limit] of Object.entries(numberFields)) {
    if (input[field] !== undefined) edited[field] = numeric(input[field], field, 1, limit, true)
  }
  const textFields = { assistant_name: 80, intro_reply: 2500, trial_intro: 16000, trial_summary: 16000,
    trial_prompt: 16000, trial_judges: 770, trial_clerk: 256 }
  for (const [field, limit] of Object.entries(textFields)) {
    if (input[field] === undefined) continue
    const value = input[field]
    edited[field] = (field === 'assistant_name' || field === 'intro_reply') && value === null
      ? null : text(value, field, limit)
  }
  if (typeof edited.trial_judges === 'string') {
    const judges = edited.trial_judges.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
    if (judges.length > 3 || judges.some(line => line.length > 256)) {
      throw new ReaderError(422, '最多配置三个法官模型，每个模型 ID 最多 256 字符')
    }
    edited.trial_judges = judges.join('\n')
  }
  if (input.admin_ids !== undefined) edited.admin_ids = strings(input.admin_ids, '管理员')
  if (input.trial_auto_warn !== undefined) edited.trial_auto_warn = flag(input.trial_auto_warn, '自动警告')
  if (defaults) {
    edited.global_enabled = input.global_enabled === undefined ? true : flag(input.global_enabled, '全局启用')
    for (const key of [...trialText, 'trial_clerk'] as const) {
      if (typeof edited[key] === 'string' && !edited[key].trim()) edited[key] = initialPluginSettings[key]
    }
  }
  return edited
}

function rule(value: unknown) {
  const input = object(value)
  const handler = input.handler ?? 'open_baidu'
  if (handler !== 'open_baidu' || (input.url !== undefined && input.url !== null)
      || Object.keys(input).some(key => !['handler', 'url', 'keyword', 'group_id', 'enabled'].includes(key))) {
    throw new ReaderError(422, '触发规则必须使用支持的本地处理器')
  }
  return { group_id: trimmed(input.group_id, '群聊 ID'), keyword: trimmed(input.keyword, '触发词', 4000),
    handler, url: null, enabled: input.enabled === undefined ? true : flag(input.enabled) }
}

function modelDefaults(purpose: 'default' | 'trial') {
  return {
    provider: purpose === 'trial' ? 'compatible' : 'deepseek', base_url: 'https://api.deepseek.com/',
    api_key: '', model: purpose === 'trial' ? 'qwen3.7-flash' : '',
    thinking: purpose === 'trial' ? null : 'disabled', timeout_seconds: 600, summary_prompt: defaultSummaryPrompt,
  }
}

export function storedModel(db: DatabaseSync, purpose: 'default' | 'trial') {
  return { ...modelDefaults(purpose), ...settingsRow(db, 'SELECT settings FROM model_connections WHERE purpose=?', purpose),
    ...(purpose === 'trial' ? { thinking: null } : {}) }
}

function publicModel(model: ReturnType<typeof storedModel>) {
  const { api_key, ...publicFields } = model
  return { ...publicFields, has_api_key: Boolean(api_key) }
}

function validateModel(value: unknown, purpose: 'default' | 'trial') {
  const values = { ...modelDefaults(purpose), ...object(value) }
  if (!['deepseek', 'doubao', 'compatible'].includes(values.provider)) throw new ReaderError(422, '无效的模型服务商')
  return {
    provider: values.provider, base_url: apiBase(values.base_url), api_key: text(values.api_key, 'API Key', 8192),
    model: text(values.model, '模型 ID'), thinking: purpose === 'trial' ? null : thinking(values.thinking),
    timeout_seconds: numeric(values.timeout_seconds, '模型请求超时', Number.MIN_VALUE, 600),
    summary_prompt: text(values.summary_prompt, '梳理提示词', 16000, false),
  }
}

function booleanNumber(value: unknown) {
  return value === true ? 1 : 0
}

function writeTransaction<T>(db: DatabaseSync, action: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = action()
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

const legacyMarker = 'workspace_config_v1'
const legacyFiles = ['group-plugins.json', 'global-ai.json', 'trial-ai.json'] as const

function hasLegacyMarker(db: DatabaseSync) {
  const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='automation_migrations'").get()
  return Boolean(table && db.prepare('SELECT 1 FROM automation_migrations WHERE name=?').get(legacyMarker))
}

function legacyRecord(directory: string, filename: typeof legacyFiles[number]) {
  for (const parent of [join(directory, 'local-data'), directory]) {
    try {
      return readFileSync(join(parent, filename))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  return undefined
}

function routePatch(value: unknown) {
  const values = object(value)
  const model = object(values.model)
  return {
    base_url: apiBase(values.base_url),
    timeout_seconds: numeric(values.timeout_seconds, '模型超时', Number.MIN_VALUE, 600),
    prefixes: strings(values.prefixes, '触发前缀'),
    strip_prefixes: strings(values.strip_prefixes, '移除前缀'),
    model: { id: text(model.id, '模型 ID'), thinking: thinking(model.thinking === undefined ? 'disabled' : model.thinking),
      web_search: flag(model.web_search ?? false, '联网搜索') },
  }
}

export function aiChatConfiguration(db: DatabaseSync, dataDir: string, group: string) {
  const config = parseFile(join(dataDir, 'plugins', 'ai_chat', 'config.json'), defaultAiRoutes)
  const providers = object(config.providers)
  const routes = Object.entries(object(config.routes)).map(([routeId, item]) => {
    const route = object(item)
    const providerId = text(route.provider, '服务商', 256, false)
    const alias = text(route.model, '模型别名', 256, false)
    const provider = object(providers[providerId])
    const rawModel = object(provider.models)[alias]
    const model = typeof rawModel === 'string' ? { id: rawModel } : object(rawModel)
    const saved = settingsRow(db, 'SELECT settings FROM group_model_routes WHERE group_id=? AND route_id=?', group, routeId)
    const baseline = {
      base_url: apiBase(provider.base_url),
      timeout_seconds: numeric(provider.timeout_seconds ?? 600, '模型请求超时', Number.MIN_VALUE, 600),
      prefixes: strings(route.prefixes ?? [routeId], '触发词'),
      strip_prefixes: strings(route.strip_prefixes ?? [], '移除触发词'),
      model: { id: text(model.id, '模型 ID'), thinking: thinking(model.thinking === undefined ? 'disabled' : model.thinking),
        web_search: flag(model.web_search ?? false, '联网搜索') },
    }
    return { id: routeId, provider: providerId, model_alias: alias,
      api_key: text(provider.api_key ?? '', 'API Key', 8192),
      ...(Object.keys(saved).length ? routePatch({ ...baseline, ...saved }) : baseline) }
  })
  return { routes, system: text(config.reply_prefix ?? '', '回复规则', 16000) }
}

type LegacyWrite = [sql: string, params: SQLInputValue[]]

function legacyGroupWrites(value: Json): LegacyWrite[] {
  const result: LegacyWrite[] = []
  for (const [group, setting] of Object.entries(value)) {
    if (group === '_robot_wxid') {
      result.push(['INSERT OR IGNORE INTO robot_identity VALUES (1, ?)', [text(setting, '微信 ID').trim()]])
      continue
    }
    for (const [plugin, payload] of Object.entries(object(setting))) {
      if (group === '_defaults') {
        result.push(['INSERT OR IGNORE INTO plugin_defaults VALUES (?, ?)',
          [plugin, JSON.stringify(validatedPluginSettings(payload, true))]])
      } else if (plugin === 'ai_chat_routes') {
        for (const [route, patch] of Object.entries(object(payload))) {
          result.push(['INSERT OR IGNORE INTO group_model_routes VALUES (?, ?, ?)',
            [group, route, JSON.stringify(routePatch(patch))]])
        }
      } else {
        const original = object(payload)
        const checked = validatedPluginSettings({ enabled: false, ...original })
        const explicit = Object.fromEntries(Object.entries(checked).filter(([key]) => key in original))
        result.push(['INSERT OR IGNORE INTO group_plugin_settings VALUES (?, ?, ?)', [group, plugin, JSON.stringify(explicit)]])
      }
    }
  }
  return result
}

function initializeConfig(db: DatabaseSync, directory: string) {
  const files = new Map<string, Buffer>()
  const writes: LegacyWrite[] = []
  if (!hasLegacyMarker(db)) {
    for (const filename of legacyFiles) {
      const content = legacyRecord(directory, filename)
      if (!content) continue
      files.set(filename, content)
      try {
        const value = object(JSON.parse(content.toString('utf8').replace(/^\uFEFF/, '')))
        if (filename === 'group-plugins.json') writes.push(...legacyGroupWrites(value))
        else {
          const purpose = filename === 'trial-ai.json' ? 'trial' : 'default'
          writes.push(['INSERT OR IGNORE INTO model_connections VALUES (?, ?)',
            [purpose, JSON.stringify(validateModel(value, purpose))]])
        }
      } catch {
        throw new ReaderError(502, `配置迁移失败，请检查 ${filename}`)
      }
    }
  }
  if (files.size) {
    const directoryBackups = join(directory, 'config-backups')
    mkdirSync(directoryBackups, { recursive: true, mode: 0o700 })
    const stage = mkdtempDisposableSync(join(directoryBackups, 'pending-'))
    try {
      const snapshot = join(stage.path, 'snapshot')
      mkdirSync(snapshot)
      for (const [name, contents] of files) writeFileSync(join(snapshot, name), contents, { mode: 0o600 })
      db.prepare('VACUUM INTO ?').run(join(snapshot, 'automation.db'))
      renameSync(snapshot, join(directoryBackups, `before-${legacyMarker}-${randomUUID()}`))
    } finally {
      stage.remove()
    }
  }
  writeTransaction(db, () => {
    db.exec(tables)
    if (files.size && !hasLegacyMarker(db)) {
      for (const [sql, values] of writes) db.prepare(sql).run(...values)
      db.prepare('INSERT INTO automation_migrations (name) VALUES (?)').run(legacyMarker)
    }
  })
}

export function createAutomationDatabase(dataDir: string) {
  const database = join(dataDir, 'automation.db')
  let ready = false
  return <T>(action: (db: DatabaseSync) => T): T => {
    const db = new DatabaseSync(database, { timeout: 2000 })
    try {
      if (!ready) {
        initializeConfig(db, dataDir)
        ready = true
      }
      return action(db)
    } catch (error) {
      if (error instanceof ReaderError) throw error
      throw new ReaderError(502, '无法读取或保存自动化配置')
    } finally {
      db.close()
    }
  }
}

@Controller('api')
export class AutomationConfigController {
  readonly #withDatabase: ReturnType<typeof createAutomationDatabase>
  readonly #senderConfig: string
  readonly #dataDir: string

  constructor(
    @Inject(serverSettings) settings: ServerSettings,
    @Inject(ReaderState) private readonly state: ReaderState,
  ) {
    this.#withDatabase = createAutomationDatabase(settings.dataDir)
    this.#senderConfig = join(settings.dataDir, 'config.json')
    this.#dataDir = settings.dataDir
  }

  @Get('config')
  config() {
    const file = parseFile(this.#senderConfig, defaultSenderConfig)
    return Object.fromEntries(Object.keys(defaultSenderConfig).map(key => [key, file[key] ?? (defaultSenderConfig as Json)[key]]))
  }

  @Patch('config')
  updateConfig(@Body() body: unknown) {
    const input = object(body)
    const changed: Json = {}
    for (const key of writableConfigKeys) {
      const value = input[key]
      if (value == null) continue
      changed[key] = key === 'default_target' || key === 'serial' ? text(value, key, 4096)
        : key === 'dry_run' ? flag(value, key)
        : numeric(value, key, -Number.MAX_VALUE, Number.MAX_VALUE)
    }
    const previous = parseFile(this.#senderConfig, defaultSenderConfig)
    try {
      atomicJson(this.#senderConfig, { ...previous, ...changed })
    } catch {
      throw new ReaderError(500, '写 config.json 失败，请检查应用数据目录')
    }
    return { ok: true, changed, config: this.config() }
  }

  @Get('reader/global-ai')
  globalAi() { return this.#withDatabase(db => publicModel(storedModel(db, 'default'))) }

  @Put('reader/global-ai')
  updateGlobalAi(@Body() body: unknown) { return this.#setModel(body, 'default') }

  @Get('reader/trial-ai')
  trialAi() { return this.#withDatabase(db => publicModel(storedModel(db, 'trial'))) }

  @Put('reader/trial-ai')
  updateTrialAi(@Body() body: unknown) { return this.#setModel(body, 'trial') }

  #setModel(body: unknown, purpose: 'default' | 'trial') {
    const value = validateModel(body, purpose)
    return this.#withDatabase(db => writeTransaction(db, () => {
      const previous = storedModel(db, purpose)
      const merged = { ...value, api_key: value.api_key || previous.api_key }
      db.prepare(`INSERT INTO model_connections VALUES (?, ?) ON CONFLICT(purpose) DO UPDATE SET settings=excluded.settings`)
        .run(purpose, JSON.stringify(merged))
      return publicModel(merged)
    }))
  }

  @Get('reader/robot-account')
  robotAccount() {
    return this.#withDatabase(db => ({ wxid: db.prepare('SELECT wxid FROM robot_identity WHERE id=1').get()?.wxid ?? '' }))
  }

  @Put('reader/robot-account')
  updateRobotAccount(@Body() body: unknown) {
    const value = text(object(body).wxid ?? '', '微信 ID').trim()
    return this.#withDatabase(db => {
      db.prepare('INSERT INTO robot_identity VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET wxid=excluded.wxid').run(value)
      return { wxid: value }
    })
  }

  @Get('reader/robot-contacts')
  robotContacts(@Query('q') search: unknown) {
    const q = text(search ?? '', '搜索词')
    return this.state.selected().open('contact/contact.db', db => db.prepare(`
      SELECT username, nick_name, remark FROM contact
      WHERE username <> '' AND username NOT LIKE '%@chatroom' AND substr(username, 1, 3) <> 'gh_'
        AND (instr(lower(username), lower(?)) OR instr(lower(nick_name), lower(?)) OR instr(lower(remark), lower(?)))
      ORDER BY username = ? DESC, coalesce(nullif(remark, ''), nick_name), username LIMIT 50
    `).all(q, q, q, q).map(value => {
      const row = value as { username: string; nick_name: string | null; remark: string | null }
      return { id: row.username, nickname: row.nick_name ?? '', remark: row.remark ?? '' }
    }))
  }

  @Get('reader/rules')
  rules() {
    return this.#withDatabase(db => ({
      items: db.prepare(`SELECT config FROM rules WHERE json_extract(config,'$.handler')='open_baidu'
        ORDER BY group_id, keyword`).all().map(row => rawObject(row.config)),
      handlers: ['open_baidu'],
    }))
  }

  @Put('reader/rules')
  updateRule(@Body() body: unknown) {
    const next = rule(body)
    this.#withDatabase(db => db.prepare(`INSERT INTO rules VALUES (?, ?, ?)
      ON CONFLICT(group_id, keyword) DO UPDATE SET config=excluded.config`)
      .run(next.group_id, next.keyword, JSON.stringify(next)))
    return next
  }

  @Delete('reader/rules')
  deleteRule(@Query('group_id') group: unknown, @Query('keyword') keyword: unknown) {
    const result = this.#withDatabase(db => db.prepare('DELETE FROM rules WHERE group_id=? AND keyword=?')
      .run(trimmed(group, '群聊 ID'), trimmed(keyword, '触发词', 4000)))
    if (!result.changes) throw new ReaderError(404, '触发规则不存在')
    return { ok: true }
  }

  @Post('reader/rules/preview')
  @HttpCode(200)
  previewRule(@Body() body: unknown) {
    const input = object(body)
    const setting = rule(input.rule)
    return { matched: setting.enabled && text(input.text, '测试消息', 4000).trim() === setting.keyword,
      handler: setting.handler, reply: null }
  }

  @Get('reader/monitored-groups')
  monitoredGroups() {
    const rows = this.#withDatabase(db => db.prepare(
      'SELECT group_id, name, enabled FROM monitored_groups ORDER BY name, group_id',
    ).all().map(row => ({
      group_id: String(row.group_id), name: String(row.name), enabled: Boolean(row.enabled),
      original_name: '', remark: '',
    })))
    if (!rows.length) return rows
    try {
      const reader = this.state.selected()
      const profiles = reader.contacts(rows.map(row => row.group_id))
      for (const group of rows) {
        const contact = profiles.get(group.group_id)
        group.original_name = contact?.original_name ?? ''
        group.remark = contact?.remark ?? ''
        group.name = group.remark || group.original_name || group.name
      }
    } catch {
      return rows
    }
    return rows.sort((a, b) => {
      const valuesA = [a.name.toLowerCase(), a.original_name.toLowerCase(), a.group_id]
      const valuesB = [b.name.toLowerCase(), b.original_name.toLowerCase(), b.group_id]
      for (let i = 0; i < valuesA.length; i++) {
        if (valuesA[i] !== valuesB[i]) return valuesA[i] < valuesB[i] ? -1 : 1
      }
      return 0
    })
  }

  @Put('reader/monitored-groups')
  updateMonitoredGroup(@Body() body: unknown) {
    const input = object(body)
    const group = text(input.group_id, '群聊 ID', 256, false)
    if (!/^[^\s]+@chatroom$/.test(group)) throw new ReaderError(422, '无效的群聊 ID')
    const profile = { group_id: group, name: text(input.name, '群聊名称', 256, false), enabled: flag(input.enabled),
      original_name: text(input.original_name ?? '', '原名称'), remark: text(input.remark ?? '', '群聊备注') }
    return this.#withDatabase(db => writeTransaction(db, () => {
      if (profile.enabled && Number(db.prepare(
        'SELECT count(*) AS count FROM monitored_groups WHERE enabled=1 AND group_id<>?',
      ).get(group)?.count) >= 50) throw new ReaderError(409, '最多同时监听 50 个群，请先暂停一个群')
      db.prepare(`INSERT INTO monitored_groups VALUES (?, ?, ?)
        ON CONFLICT(group_id) DO UPDATE SET name=excluded.name, enabled=excluded.enabled`)
        .run(group, profile.name, booleanNumber(profile.enabled))
      return profile
    }))
  }

  @Delete('reader/monitored-groups/:group')
  deleteMonitoredGroup(@Param('group') group: string) {
    return this.#withDatabase(db => writeTransaction(db, () => {
      if (!db.prepare('DELETE FROM monitored_groups WHERE group_id=?').run(group).changes) {
        throw new ReaderError(404, '未找到监听群')
      }
      for (const table of ['rules', 'group_plugins', 'group_plugin_settings', 'group_model_routes']) {
        db.prepare(`DELETE FROM ${table} WHERE group_id=?`).run(group)
      }
      db.prepare('DELETE FROM reader_cursors WHERE group_id=? OR substr(group_id, -length(?) - 1)=?')
        .run(group, group, ':' + group)
      return { ok: true }
    }))
  }

  @Get('reader/plugins')
  plugins() {
    return this.#withDatabase(db => Object.entries(catalog).map(([id, metadata]) => {
      const { enabled, ...settings } = pluginDefaults(db, id)
      return { id, ...metadata, default_enabled: enabled, ...settings }
    }))
  }

  @Put('reader/plugins/:id')
  updatePluginDefaults(@Param('id') id: string, @Body() body: unknown) {
    const metadata = knownPlugin(id)
    const { enabled, ...settings } = { ...initialPluginSettings, ...validatedPluginSettings(body, true) }
    this.#withDatabase(db => db.prepare(
      'INSERT INTO plugin_defaults VALUES (?, ?) ON CONFLICT(plugin_id) DO UPDATE SET settings=excluded.settings',
    ).run(id, JSON.stringify({ enabled, ...settings })))
    return { id, ...metadata, default_enabled: enabled, ...settings }
  }

  @Get('reader/monitored-groups/:group/plugins')
  groupPlugins(@Param('group') group: string) {
    return this.#withDatabase(db => Object.entries(catalog).map(([id, metadata]) =>
      ({ id, ...metadata, ...inheritedSettings(db, group, id) })))
  }

  @Put('reader/monitored-groups/:group/plugins/:id')
  updateGroupPlugin(@Param('group') group: string, @Param('id') id: string, @Body() body: unknown) {
    const metadata = knownPlugin(id)
    const edited = validatedPluginSettings(body)
    return this.#withDatabase(db => writeTransaction(db, () => {
      if (!groupKnown(db, group)) throw new ReaderError(404, '未找到所选群或插件')
      if (id === 'self_intro' && edited.enabled) {
        const inherited = inheritedSettings(db, group, id)
        const explicit = 'assistant_name' in edited || 'intro_reply' in edited
        const name = explicit ? edited.assistant_name : inherited.assistant_name
        const reply = explicit ? edited.intro_reply : inherited.intro_reply
        if (typeof name !== 'string' || !name.trim() || name.trim().startsWith('@')
          || typeof reply !== 'string' || !reply.trim()) {
          throw new ReaderError(422, '请输入助手名字（无需填写 @）和介绍文案')
        }
      }
      if (id === 'group_order' && Array.isArray(edited.admin_ids)) {
        const members = new Set(this.state.selected().groupMembers(group).map(member => member.id))
        if (edited.admin_ids.some(member => !members.has(member))) throw new ReaderError(422, '管理员必须是当前群成员')
      }
      const accepted = new Set(['enabled', ...(metadata.fields ?? []).map(field => field.key)])
      if (id === 'group_order') accepted.add('admin_ids')
      const next = { ...groupOverrides(db, group, id),
        ...Object.fromEntries(Object.entries(edited).filter(([key]) => accepted.has(key))) }
      db.prepare(`INSERT INTO group_plugin_settings VALUES (?, ?, ?)
        ON CONFLICT(group_id, plugin_id) DO UPDATE SET settings=excluded.settings`)
        .run(group, id, JSON.stringify(next))
      return { id, ...metadata, ...inheritedSettings(db, group, id) }
    }))
  }

  #aiRouteSettings(db: DatabaseSync, group: string) {
    return aiChatConfiguration(db, this.#dataDir, group).routes
      .map(({ api_key, ...route }) => ({ ...route, has_api_key: Boolean(api_key.trim()) }))
  }

  @Get('reader/monitored-groups/:group/plugins/ai_chat/routes')
  aiChatRoutes(@Param('group') group: string) {
    return this.#withDatabase(db => this.#aiRouteSettings(db, group))
  }

  @Put('reader/monitored-groups/:group/plugins/ai_chat/routes/:id')
  updateAiChatRoute(@Param('group') group: string, @Param('id') id: string, @Body() body: unknown) {
    const patch = routePatch(body)
    return this.#withDatabase(db => writeTransaction(db, () => {
      if (!groupKnown(db, group)) throw new ReaderError(404, '未找到监听群')
      if (!this.#aiRouteSettings(db, group).some(route => route.id === id)) {
        throw new ReaderError(404, '未找到 AI 问答路由')
      }
      db.prepare(`INSERT INTO group_model_routes VALUES (?, ?, ?)
        ON CONFLICT(group_id, route_id) DO UPDATE SET settings=excluded.settings`)
        .run(group, id, JSON.stringify(patch))
      return this.#aiRouteSettings(db, group)
    }))
  }
}
