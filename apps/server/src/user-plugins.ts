import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempDisposableSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { Body, Controller, Get, HttpCode, Inject, Optional, Param, Post, Put, Query, Res } from '@nestjs/common'
import type { Response } from 'express'
import {
  containedPluginFile, discoverUserPlugins, isSettings, pluginIdentifier, UserPluginError, UserPluginRunner, userPluginRunId,
  type InstalledUserPlugin,
} from '@wechat-bot/builtin-plugins'
import { boundedText } from './history-query.js'
import { ReaderState, serverSettings, type ServerSettings } from './reader-state.js'
import { RuntimeLogService } from './runtime-logs.js'
import { ReaderError } from './sqlcipher-reader.js'

type PluginSettings = { enabled: boolean; settings: Record<string, unknown> }

const settingsTable = `CREATE TABLE IF NOT EXISTS workspace_plugin_settings (
  account_ref TEXT, group_id TEXT, plugin_id TEXT, enabled INTEGER NOT NULL, settings TEXT NOT NULL,
  PRIMARY KEY (account_ref, group_id, plugin_id)
)`
const defaultSettings = (): PluginSettings => ({ enabled: false, settings: {} })

function accountRef(input: unknown) {
  if (typeof input !== 'string' || !/^[a-f0-9]{24}$/.test(input)) throw new ReaderError(422, '无效的读取账号')
  return input
}

function groupId(input: unknown) {
  return boundedText(typeof input === 'string' ? input.trim() : input, '群聊 ID', 256)
}

function pluginId(input: string) {
  if (!pluginIdentifier.test(input)) throw new ReaderError(422, '无效的插件 ID')
  return input
}

function previewUuid(value: unknown) {
  if (typeof value !== 'string') throw new ReaderError(422, '无效的预览编号')
  const raw = value.toLowerCase().replaceAll('-', '')
  if (!/^[a-f0-9]{32}$/.test(raw)) throw new ReaderError(422, '无效的预览编号')
  return `${raw.slice(0, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}-${raw.slice(16, 20)}-${raw.slice(20)}`
}

function readPluginSettings(db: DatabaseSync, account: string, group: string) {
  const query = db.prepare('SELECT plugin_id, enabled, settings FROM workspace_plugin_settings WHERE account_ref=? AND group_id=?')
  const settings = new Map<string, PluginSettings>()
  for (const row of query.all(account, group)) {
    if (typeof row.plugin_id !== 'string' || typeof row.settings !== 'string') continue
    const value: unknown = JSON.parse(row.settings)
    if (isSettings(value)) settings.set(row.plugin_id, { enabled: Boolean(row.enabled), settings: value })
  }
  return settings
}

function installExample(directory: string) {
  const target = join(directory, 'example_receipt')
  if (existsSync(target)) return
  const source = process.env.WECHAT_BOT_BUNDLED_PLUGINS_DIR
    || fileURLToPath(new URL('../../../plugins', import.meta.url))
  const bundled = discoverUserPlugins(source).plugins.get('example_receipt')
  if (!bundled) return
  mkdirSync(directory, { recursive: true })
  const stage = mkdtempDisposableSync(join(directory, 'bundled-'))
  try {
    const manifest = existsSync(join(bundled.directory, 'plugin.node.json')) ? 'plugin.node.json' : 'plugin.json'
    mkdirSync(join(stage.path, 'sample'))
    copyFileSync(containedPluginFile(bundled.directory, manifest), join(stage.path, 'sample', 'plugin.json'))
    copyFileSync(containedPluginFile(bundled.directory, 'run.mts'), join(stage.path, 'sample', 'run.mts'))
    renameSync(join(stage.path, 'sample'), target)
  } finally {
    stage.remove()
  }
}

export function runLoggedUserPlugin(logs: RuntimeLogService | undefined, runner: UserPluginRunner,
  ...args: Parameters<UserPluginRunner['execute']>
) {
  const execute = async () => runner.execute(...args)
  if (!logs) return execute()
  const [plugin, account, event, , preview] = args
  const pluginId = plugin.manifest.id
  return logs.businessOperation({
    operation: preview ? 'user_plugin.preview' : 'user_plugin.execute', source: pluginId,
    jobId: userPluginRunId(account, event, pluginId, preview),
    request: [{ label: preview ? '模拟消息' : '触发消息', text: event.text }],
    result: result => [
      { label: '执行结果', text: result.matched_trigger ? `生成 ${result.operations.length} 项操作` : '未匹配触发词' },
      ...result.operations.map(operation => operation.type === 'text'
        ? { label: '文本回复', text: operation.text }
        : { label: '附件', text: `[${operation.attachment.media_type} · ${operation.attachment.bytes} 字节]` }),
    ],
  }, execute)
}

@Controller('api/reader/user-plugins')
export class UserPluginsController {
  readonly #directory: string
  readonly #settingsFile: string
  readonly #runner: UserPluginRunner

  constructor(
    @Inject(ReaderState) private readonly readerState: ReaderState,
    @Inject(serverSettings) settings: ServerSettings,
    @Optional() @Inject(RuntimeLogService) private readonly logs?: RuntimeLogService,
  ) {
    this.#directory = join(settings.dataDir, 'plugins')
    this.#settingsFile = join(settings.dataDir, 'automation.db')
    this.#runner = new UserPluginRunner(settings.dataDir)
    installExample(this.#directory)
  }

  #database<T>(action: (db: DatabaseSync) => T): T {
    const db = new DatabaseSync(this.#settingsFile, { timeout: 2000 })
    try {
      db.exec(settingsTable)
      return action(db)
    } finally {
      db.close()
    }
  }

  #find(plugins: Map<string, InstalledUserPlugin>, id: string) {
    const plugin = plugins.get(pluginId(id))
    if (!plugin) throw new ReaderError(404, '插件未安装或清单无效')
    return plugin
  }

  @Get()
  list(@Query('account_ref') ref: unknown, @Query('group_id') groupInput: unknown) {
    const account = accountRef(ref)
    const group = groupId(groupInput)
    this.readerState.selected(account)
    const { plugins, issues } = discoverUserPlugins(this.#directory)
    const settings = this.#database(db => readPluginSettings(db, account, group))
    return { directory: this.#directory, issues, items: [...plugins.values()].map(({ manifest }) => {
      const config = settings.get(manifest.id) ?? defaultSettings()
      return { ...manifest, enabled: config.enabled, settings: { ...manifest.settings, ...config.settings } }
    }) }
  }

  @Put(':id')
  configure(@Param('id') id: string, @Query('account_ref') ref: unknown, @Query('group_id') groupInput: unknown,
            @Body() body: unknown) {
    const account = accountRef(ref)
    const group = groupId(groupInput)
    this.readerState.selected(account)
    if (!isSettings(body) || Object.keys(body).some(key => !['enabled', 'settings'].includes(key))
        || typeof body.enabled !== 'boolean' || (body.settings !== undefined && !isSettings(body.settings))) {
      throw new ReaderError(422, '插件配置必须提供启用状态与可选的设置对象')
    }
    const config: PluginSettings = { enabled: body.enabled, settings: body.settings ?? {} }
    const { plugins } = discoverUserPlugins(this.#directory)
    const current = this.#find(plugins, id).manifest
    return this.#database(db => {
      db.exec('BEGIN IMMEDIATE')
      try {
        if (config.enabled) {
          for (const [other, saved] of readPluginSettings(db, account, group)) {
            if (!saved.enabled || other === id) continue
            if (plugins.get(other)?.manifest.triggers.some(trigger => current.triggers.includes(trigger))) {
              throw new ReaderError(422, `触发词与已启用插件 ${other} 重复`)
            }
          }
        }
        db.prepare(`INSERT INTO workspace_plugin_settings VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(account_ref, group_id, plugin_id) DO UPDATE SET enabled=excluded.enabled, settings=excluded.settings`)
          .run(account, group, id, Number(config.enabled), JSON.stringify(config.settings))
        db.exec('COMMIT')
        return config
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    })
  }

  @Post(':id/preview')
  @HttpCode(200)
  async preview(@Param('id') id: string, @Query('group_id') groupInput: unknown, @Body() body: unknown) {
    const group = groupId(groupInput)
    if (!isSettings(body) || Object.keys(body).some(key => !['account_ref', 'text', 'preview_id'].includes(key))) {
      throw new ReaderError(422, '预览请求不符合输入约束')
    }
    const account = accountRef(body.account_ref)
    const text = boundedText(body.text, '模拟消息', 4000)
    const previewId = previewUuid(body.preview_id)
    this.readerState.selected(account)
    const plugin = this.#find(discoverUserPlugins(this.#directory).plugins, id)
    const config = this.#database(db => readPluginSettings(db, account, group).get(id) ?? defaultSettings())
    const messageId = `preview:${previewId}:${createHash('sha256').update(text, 'utf8').digest('hex')}`
    try {
      const result = await runLoggedUserPlugin(this.logs, this.#runner, plugin, account, {
        version: 1, group_id: group, message_id: messageId, sender_id: 'preview', author: null,
        timestamp_ms: Date.now(), text, mentioned_user_ids: [],
      }, config.settings, true)
      this.readerState.selected(account)
      return result
    } catch (error) {
      if (error instanceof UserPluginError) throw new ReaderError(422, error.message)
      throw error
    }
  }

  @Get('preview-runs/:identity/*path')
  download(@Param('identity') identity: string, @Param('path') pathInput: string | string[],
           @Query('account_ref') ref: unknown, @Res() response: Response) {
    const account = accountRef(ref)
    this.readerState.selected(account)
    const path = Array.isArray(pathInput) ? pathInput.join('/') : pathInput
    let file: { path: string; name: string }
    try {
      file = this.#runner.previewFile(previewUuid(identity), path, account)
    } catch (error) {
      if (error instanceof UserPluginError || error instanceof SyntaxError) throw new ReaderError(404, '未找到预览结果')
      throw error
    }
    response.set('Cache-Control', 'no-store').set('X-Content-Type-Options', 'nosniff').download(file.path, file.name)
  }
}
