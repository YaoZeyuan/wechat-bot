import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync, lstatSync, mkdirSync, mkdtempDisposableSync, readFileSync, readdirSync, realpathSync,
  renameSync, statSync, writeFileSync,
} from 'node:fs'
import { basename, extname, join, resolve, win32 } from 'node:path'
import { EOL } from 'node:os'
import type { GroupEvent } from './group-events.mts'

type Settings = Record<string, unknown>

export interface UserPluginManifest {
  version: 1
  id: string
  name: string
  runtime: 'node'
  entry: string
  triggers: string[]
  timeout_seconds: number
  settings: Settings
}

export interface InstalledUserPlugin {
  manifest: UserPluginManifest
  directory: string
}

export interface UserPluginEvent extends GroupEvent {
  version: 1
  author: { user_id: string; group_nickname: string | null; username: string | null; remark: string | null } | null
}

interface FileAttachment {
  path: string
  name: string
  bytes: number
  sha256: string
  media_type: string
}

type Operation = { type: 'text'; text: string } | { type: 'file'; path: string }

interface TaskBase {
  version: 1
  batch_id: string
  task_id: string
  sequence: number
  account_ref: string
  plugin_id: string
  source_message_id: string
  group_id: string
}

type Task = TaskBase & ({ type: 'text'; text: string } | { type: 'file'; attachment: FileAttachment })

export interface UserPluginResult {
  run_id: string
  account_ref?: string
  plugin_id?: string
  group_id?: string
  preview: boolean
  matched_trigger: string | null
  operations: Task[]
  path?: string
}

interface RunnerOptions {
  executable?: string
  electron?: boolean
}

const maxOutput = 1024 * 1024
const maxAttachment = 32 * 1024 * 1024
const utf8 = new TextDecoder('utf-8', { fatal: true })
const urlNamespace = '6ba7b8119dad11d180b400c04fd430c8'
export const pluginIdentifier = /^[a-z][a-z0-9_]{1,63}$/
const accountIdentifier = /^[a-f0-9]{24}$/

export class UserPluginError extends Error {}

export function isSettings(value: unknown): value is Settings {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validatedShortText(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || Array.from(value.trim()).length > 256) {
    throw new UserPluginError('插件清单的文本字段无效')
  }
  return value.trim()
}

function samePath(first: string, second: string) {
  return process.platform === 'win32' ? first.toLowerCase() === second.toLowerCase() : first === second
}

export function containedPluginFile(directory: string, relative: string) {
  const parts = relative.split(/[/\\]/)
  if (!relative || win32.parse(relative).root || parts.some(part => part === '..' || /[:\0]/.test(part))) {
    throw new UserPluginError('文件引用必须位于当前插件目录内')
  }
  const target = resolve(directory, ...parts)
  try {
    if (!lstatSync(target).isFile() || !samePath(realpathSync(target), target)) throw new Error()
  } catch {
    throw new UserPluginError('未找到普通文件，或文件引用经过链接')
  }
  return target
}

function parseManifest(value: unknown): UserPluginManifest {
  const fields = ['version', 'id', 'name', 'runtime', 'entry', 'triggers', 'timeout_seconds', 'settings']
  if (!isSettings(value) || value.version !== 1 || typeof value.id !== 'string' || !pluginIdentifier.test(value.id)
    || Object.keys(value).some(field => !fields.includes(field))) {
    throw new UserPluginError('插件清单不符合 version 1 格式')
  }
  if (value.runtime !== 'node') throw new UserPluginError('请将插件迁移为 TypeScript 或 JavaScript 并配置 node 运行时')
  const entry = validatedShortText(value.entry)
  if (!['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts'].includes(extname(entry).toLowerCase())) {
    throw new UserPluginError('插件入口必须是 TypeScript 或 JavaScript 文件')
  }
  if (!Array.isArray(value.triggers) || !value.triggers.length || value.triggers.length > 30) {
    throw new UserPluginError('插件触发词须包含 1 至 30 项')
  }
  const timeout = value.timeout_seconds ?? 15
  if (typeof timeout !== 'number' || !Number.isInteger(timeout) || timeout < 1 || timeout > 60) {
    throw new UserPluginError('插件执行时间须在 1 至 60 秒之间')
  }
  const settings = value.settings ?? {}
  if (!isSettings(settings)) throw new UserPluginError('插件设置须为 JSON 对象')
  return { version: 1, id: value.id, name: validatedShortText(value.name), runtime: 'node', entry,
    triggers: value.triggers.map(validatedShortText), timeout_seconds: timeout, settings }
}

export function discoverUserPlugins(directory: string) {
  const plugins = new Map<string, InstalledUserPlugin>()
  const issues: { directory: string; error: string }[] = []
  if (!existsSync(directory)) return { plugins, issues }
  const root = realpathSync(directory)
  for (const entry of readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue
    const candidate = join(root, entry.name)
    const manifestName = existsSync(join(candidate, 'plugin.node.json')) ? 'plugin.node.json' : 'plugin.json'
    if (!existsSync(join(candidate, manifestName))) continue
    try {
      const path = containedPluginFile(candidate, manifestName)
      if (statSync(path).size > maxOutput) throw new UserPluginError('插件清单超过 1 MiB')
      const manifest = parseManifest(JSON.parse(utf8.decode(readFileSync(path))))
      if (manifest.id !== entry.name) throw new UserPluginError('目录名必须与插件 ID 一致')
      containedPluginFile(candidate, manifest.entry)
      plugins.set(manifest.id, { manifest, directory: candidate })
    } catch (error) {
      issues.push({ directory: entry.name, error: error instanceof UserPluginError ? error.message : '无法读取插件清单' })
    }
  }
  return { plugins, issues }
}

function stableUuid(namespace: string, name: string) {
  const bytes = createHash('sha1').update(Buffer.from(namespace, 'hex')).update(name, 'utf8').digest().subarray(0, 16)
  bytes[6] = (bytes[6] & 0x0f) | 0x50
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  return bytes.toString('hex')
}

export function userPluginRunId(accountRef: string, event: GroupEvent, pluginId: string, preview: boolean) {
  // Preserve the separators and ASCII escaping of the former UUID5 input.
  const name = ['wechat-bot', accountRef, event.group_id, event.message_id, pluginId, preview]
    .map(value => JSON.stringify(value).replace(/[^\x00-\x7e]/g,
      char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`))
    .join(', ')
  return stableUuid(urlNamespace, `[${name}]`)
}

function fetchResult(directory: string): UserPluginResult {
  return JSON.parse(utf8.decode(readFileSync(containedPluginFile(directory, 'result.json'))))
}

function attachmentsType(data: Buffer, path: string) {
  const signatures = [
    ['255044462d', 'application/pdf'], ['89504e470d0a1a0a', 'image/png'],
    ['ffd8ff', 'image/jpeg'], ['474946383761', 'image/gif'], ['474946383961', 'image/gif'],
    ['504b0304', 'application/zip'],
  ]
  for (const [prefix, mime] of signatures) {
    if (data.subarray(0, prefix.length / 2).toString('hex') === prefix) return mime
  }
  if (['.txt', '.csv', '.md', '.html'].includes(extname(path).toLowerCase()) && !data.includes(0)) {
    try {
      utf8.decode(data)
      return 'text/plain'
    } catch {
      return 'application/octet-stream'
    }
  }
  return 'application/octet-stream'
}

function parseOperations(result: Buffer): Operation[] {
  const invalid = () => new UserPluginError('插件 stdout 必须为符合协议的 JSON 对象')
  let json: unknown
  try {
    json = JSON.parse(utf8.decode(result))
  } catch {
    throw invalid()
  }
  if (!isSettings(json) || Object.keys(json).length !== 1 || !Array.isArray(json.operations) || json.operations.length > 20) {
    throw invalid()
  }
  return json.operations.map(value => {
    if (!isSettings(value) || Object.keys(value).length !== 2) throw invalid()
    if (value.type === 'text' && typeof value.text === 'string' && Array.from(value.text).length <= 20_000) {
      if (!value.text.trim()) throw new UserPluginError('发送文本不能为空')
      return { type: 'text', text: value.text }
    }
    if (value.type === 'file' && typeof value.path === 'string' && value.path.trim()
      && Array.from(value.path.trim()).length <= 256) return { type: 'file', path: value.path.trim() }
    throw invalid()
  })
}

async function invoke(plugin: InstalledUserPlugin, request: Settings, options: RunnerOptions) {
  const executable = options.executable ?? process.execPath
  const runAsNode = options.electron ?? Boolean(process.versions.electron)
  const entry = containedPluginFile(plugin.directory, plugin.manifest.entry)
  return new Promise<Buffer>((resolveResult, reject) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      ['PATH', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR'].includes(key.toUpperCase())))
    if (runAsNode) env.ELECTRON_RUN_AS_NODE = '1'
    const child = spawn(executable, [entry], { cwd: plugin.directory, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    const chunks: Buffer[] = []
    let length = 0
    let failure: UserPluginError | undefined
    const timer = setTimeout(() => {
      failure ??= new UserPluginError(`插件超时（${plugin.manifest.timeout_seconds} 秒）`)
      child.kill()
    }, plugin.manifest.timeout_seconds * 1_000)
    child.stdin.on('error', () => undefined)
    child.stdout.on('data', (data: Buffer) => {
      if (failure) return
      length += data.length
      if (length > maxOutput) {
        failure = new UserPluginError('插件输出超过 1 MiB')
        child.kill()
      } else {
        chunks.push(data)
      }
    })
    child.stderr.resume()
    child.on('error', () => {
      clearTimeout(timer)
      reject(new UserPluginError('无法启动 Node 插件'))
    })
    child.once('close', code => {
      clearTimeout(timer)
      if (failure) reject(failure)
      else if (code !== 0) reject(new UserPluginError(`插件退出码 ${code ?? '未知'}`))
      else resolveResult(Buffer.concat(chunks, length))
    })
    child.stdin.end(JSON.stringify(request))
  })
}

export class UserPluginRunner {
  readonly #running = new Map<string, Promise<UserPluginResult>>()
  readonly #dataDir: string
  readonly #options: RunnerOptions

  constructor(dataDir: string, options: RunnerOptions = {}) {
    this.#dataDir = dataDir
    this.#options = options
  }

  execute(plugin: InstalledUserPlugin, accountRef: string, event: UserPluginEvent, settings: Settings, preview: boolean) {
    if (!accountIdentifier.test(accountRef)) throw new UserPluginError('无效的读取账号')
    const id = userPluginRunId(accountRef, event, plugin.manifest.id, preview)
    const trigger = event.text.trim()
    if (!plugin.manifest.triggers.includes(trigger)) {
      return Promise.resolve<UserPluginResult>({ run_id: id, matched_trigger: null, operations: [], preview })
    }
    const existing = this.#running.get(id)
    if (existing) return existing
    const work = this.#publish(id, trigger, plugin, accountRef, event, settings, preview)
      .finally(() => this.#running.delete(id))
    this.#running.set(id, work)
    return work
  }

  async #publish(
    id: string, trigger: string, plugin: InstalledUserPlugin, accountRef: string,
    event: UserPluginEvent, settings: Settings, preview: boolean,
  ): Promise<UserPluginResult> {
    const output = join(this.#dataDir, preview ? 'plugin-previews' : 'plugin-runs')
    mkdirSync(output, { recursive: true })
    const root = realpathSync(output)
    const final = join(root, id)
    if (existsSync(final)) return fetchResult(final)
    const stage = mkdtempDisposableSync(join(root, 'pending-'))
    try {
      const staging = realpathSync(stage.path)
      const assets = join(staging, 'output')
      const batch = join(staging, 'batch')
      mkdirSync(assets)
      const request = { version: 1, run_id: id, account_ref: accountRef, preview, event,
        settings: { ...plugin.manifest.settings, ...settings }, output_directory: assets }
      const operations = parseOperations(await invoke(plugin, request, this.#options))
      mkdirSync(join(batch, 'resource'), { recursive: true })
      const tasks: Task[] = operations.map((operation, index) => {
        const sequence = index + 1
        const common: TaskBase = { version: 1, batch_id: id, task_id: stableUuid(id, String(sequence)), sequence,
          account_ref: accountRef, plugin_id: plugin.manifest.id, source_message_id: event.message_id, group_id: event.group_id }
        if (operation.type === 'text') return { ...common, type: 'text', text: operation.text }
        const path = containedPluginFile(assets, operation.path)
        if (statSync(path).size > maxAttachment) throw new UserPluginError('单个附件超过 32 MiB')
        const data = readFileSync(path)
        if (data.length > maxAttachment) throw new UserPluginError('单个附件超过 32 MiB')
        const name = basename(path)
        const relative = `resource/${String(sequence).padStart(2, '0')}-${name}`
        writeFileSync(join(batch, relative), data)
        return { ...common, type: 'file', attachment: {
          path: relative, name, bytes: data.length, sha256: createHash('sha256').update(data).digest('hex'),
          media_type: attachmentsType(data, path),
        } }
      })
      writeFileSync(join(batch, 'tasks.jsonl'), tasks.map(task => JSON.stringify(task) + EOL).join(''), 'utf8')
      const result: UserPluginResult = { run_id: id, account_ref: accountRef, plugin_id: plugin.manifest.id,
        group_id: event.group_id, preview, matched_trigger: trigger, operations: tasks, path: final }
      writeFileSync(join(batch, 'result.json'), JSON.stringify(result), 'utf8')
      try {
        renameSync(batch, final)
      } catch (error) {
        if (existsSync(final)) return fetchResult(final)
        throw error
      }
      return result
    } finally {
      stage.remove()
    }
  }

  previewFile(runId: string, relative: string, accountRef: string) {
    const id = runId.toLowerCase().replaceAll('-', '')
    if (!/^[a-f0-9]{32}$/.test(id)) throw new UserPluginError('无效的预览任务')
    const directory = join(this.#dataDir, 'plugin-previews', id)
    const result = fetchResult(directory)
    if (result.account_ref !== accountRef) throw new UserPluginError('未找到预览任务')
    const attachment = result.operations
      .find(task => task.type === 'file' && task.attachment.path === relative)
    if (relative !== 'tasks.jsonl' && attachment?.type !== 'file') throw new UserPluginError('未找到附件')
    const path = containedPluginFile(directory, relative)
    return { path, name: attachment?.type === 'file' ? attachment.attachment.name : 'tasks.jsonl' }
  }
}
