import { fork, type ChildProcess } from 'node:child_process'
import { constants } from 'node:fs'
import { access, mkdir, realpath, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { NativeSaveBridge } from './native-save.js'
import { readServerLogs } from './server-logs.js'
import { AgentIpcBridge } from './agent-ipc.js'
import { LetterBridge } from './letter-bridge.js'

type Status = 'stopped' | 'starting' | 'running' | 'stopping' | 'failed'
type PluginLog = { timestamp: string; level: 'info' | 'error'; message: string }

export interface WorkbenchSnapshot {
  status: Status
  requestedPort: number
  url?: string
  error?: string
  checks: { listenerReady: boolean }
}

interface WorkbenchOptions {
  entry: string
  webDist: string
  dataDir: string
  pluginsDir?: string
  execPath?: string
  startupMs?: number
  shutdownMs?: number
  agentReply?: (base: string, input: Record<string, unknown>, signal: AbortSignal) => Promise<string>
  letterReply?: (input: Record<string, unknown>, signal: AbortSignal,
    onProgress: (event: { type: string; label: string; data: unknown }) => void, base: string) => Promise<string>
}

interface OwnedChild {
  process: ChildProcess
  nativeSave: NativeSaveBridge
  agent: AgentIpcBridge
  letters: LetterBridge
  closed: Promise<void>
  exited: boolean
}

const defaultPort = 8000
const transitions = {
  starting: '开始检查服务入口和数据目录',
  running: '本机服务已就绪',
  stopping: '正在停止本机服务',
  stopped: '本机服务已停止',
  failed: '本机服务运行失败',
}

async function readableFile(path: string) {
  const actual = await realpath(path)
  if (!(await stat(actual)).isFile()) throw Object.assign(new Error(), { code: 'EISDIR' })
  await access(actual, constants.R_OK)
  return actual
}

function startupPathError(action: string, path: string, error: unknown) {
  const code = error instanceof Error && 'code' in error && typeof error.code === 'string'
    && /^E[A-Z0-9_]+$/.test(error.code) ? `（${error.code}）` : ''
  return `${action} ${path}${code}。`
}

function lockDataDirectory(dataDir: string) {
  const lease = new DatabaseSync(join(dataDir, '.dsh-workbench-lease.sqlite'), { timeout: 0 })
  try {
    // The SQLite writer lock survives until this connection closes or its process exits.
    lease.exec('BEGIN IMMEDIATE')
    return lease
  } catch (error) {
    lease.close()
    throw error
  }
}

function lockFailureMessage(error: unknown) {
  const code = error && typeof error === 'object' && 'errcode' in error ? error.errcode : undefined
  return typeof code === 'number' && [5, 6].includes(code & 0xff)
    ? '数据目录已由另一个微信工作台使用。请先停止对应服务。'
    : '无法锁定工作台数据目录。请核对目录权限和磁盘状态。'
}

function waitForExit(child: OwnedChild, durationMs: number): Promise<boolean> {
  if (child.exited) return Promise.resolve(true)
  return new Promise(resolveExit => {
    const timer = setTimeout(() => resolveExit(child.exited), durationMs)
    void child.closed.then(() => {
      clearTimeout(timer)
      resolveExit(true)
    })
  })
}

function readyPort(child: OwnedChild, requestedPort: number, signal: AbortSignal): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const process = child.process
    // Errors loading Node modules can precede server.log. Only report the error code.
    let startupStderr = ''
    function onStderr(chunk: string) {
      if (startupStderr.length < 8192) startupStderr += chunk.slice(0, 8192 - startupStderr.length)
    }
    function cleanup() {
      process.off('message', onMessage)
      process.off('close', onClose)
      process.stderr?.off('data', onStderr).resume()
      signal.removeEventListener('abort', onAbort)
    }
    function fail(message: string) {
      cleanup()
      reject(new Error(message))
    }
    function onClose() {
      const code = /\b(ERR_[A-Z0-9_]{1,60}|MODULE_NOT_FOUND|EACCES|EPERM|ENOENT|SyntaxError)\b/.exec(startupStderr)?.[1]
      const reason = process.signalCode ?? '退出码 ' + process.exitCode
      fail(`本机服务在就绪前退出（${[reason, code].filter(Boolean).join(' · ')}）。请查看运行日志。`)
    }
    function onAbort() {
      fail('等待本机服务就绪超时。')
    }
    function onMessage(message: unknown) {
      if (!message || typeof message !== 'object' || !('type' in message)) return
      if (message.type === 'error') {
        fail('code' in message && message.code === 'EADDRINUSE'
          ? `端口 ${requestedPort} 已被占用，请修改端口后重试。`
          : '无法启动本机服务。请核对插件安装与服务日志。')
      } else if (message.type === 'ready' && 'port' in message) {
        const port = message.port
        if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535
            || (requestedPort !== 0 && port !== requestedPort)) {
          fail('本机服务返回了无效的监听端口。')
          return
        }
        cleanup()
        resolvePort(port)
      }
    }
    if (signal.aborted) return onAbort()
    if (child.exited) return onClose()
    process.stderr?.setEncoding('utf8').on('data', onStderr)
    process.on('message', onMessage)
    process.once('close', onClose)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

async function healthy(url: string, dataDir: string, signal: AbortSignal) {
  try {
    const response = await fetch(`${url}/api/health`, { signal, redirect: 'error' })
    const body: unknown = await response.json()
    return response.ok && !!body && typeof body === 'object'
      && 'ok' in body && body.ok === true
      && 'runtime' in body && body.runtime === 'node'
      && 'database' in body && body.database === dataDir
  } catch {
    return false
  }
}

export class WorkbenchService {
  readonly #options: WorkbenchOptions
  readonly #history: PluginLog[] = []
  readonly #pendingStarts = new Set<AbortController>()
  #queue: Promise<void> = Promise.resolve()
  #child?: OwnedChild
  #disposed = false
  #snapshot: WorkbenchSnapshot = { status: 'stopped', requestedPort: defaultPort, checks: { listenerReady: false } }

  constructor(options: WorkbenchOptions) {
    this.#options = {
      ...options,
      entry: resolve(options.entry),
      webDist: resolve(options.webDist),
      dataDir: resolve(options.dataDir),
      pluginsDir: options.pluginsDir ? resolve(options.pluginsDir) : undefined,
    }
  }

  status(): WorkbenchSnapshot {
    return { ...this.#snapshot, checks: { ...this.#snapshot.checks } }
  }

  #record(message: string, level: PluginLog['level'] = 'info') {
    this.#history.unshift({ timestamp: new Date().toISOString(), level, message })
    if (this.#history.length > 50) this.#history.pop()
  }

  async logs() {
    const server = await readServerLogs(this.#options.dataDir)
    const items = [
      ...this.#history.map(item => ({ ...item, source: 'plugin' })),
      ...server.items.map(item => ({ ...item, source: 'server' })),
    ]
    items.sort((a, b) => b.timestamp.localeCompare(a.timestamp))
    return { items, error: server.error }
  }

  nativeSave() {
    return this.#snapshot.status === 'running' ? this.#child?.nativeSave : undefined
  }

  async letter(input: Record<string, unknown>) {
    if (this.#snapshot.status !== 'running' || !this.#child) {
      throw Object.assign(new Error('请先启动微信工作台'), { status: 409 })
    }
    return this.#child.letters.request(input)
  }

  start(port?: number): Promise<WorkbenchSnapshot> {
    if (this.#disposed) return Promise.reject(new Error('微信工作台插件已卸载。'))
    if (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65535)) {
      return Promise.reject(new RangeError('端口应为 0 到 65535 之间的整数。'))
    }
    const cancellation = new AbortController()
    this.#pendingStarts.add(cancellation)
    return this.#enqueue(() => this.#start(port ?? this.#snapshot.requestedPort, cancellation.signal))
      .finally(() => this.#pendingStarts.delete(cancellation))
  }

  stop(): Promise<WorkbenchSnapshot> {
    for (const pending of this.#pendingStarts) pending.abort()
    return this.#enqueue(() => this.#stop())
  }

  dispose(): Promise<WorkbenchSnapshot> {
    this.#disposed = true
    return this.stop()
  }

  #enqueue(operation: () => Promise<WorkbenchSnapshot>) {
    const result = this.#queue.then(operation)
    this.#queue = result.then(() => undefined, () => undefined)
    return result
  }

  #set(status: Status, fields: { requestedPort?: number; url?: string; error?: string } = {}) {
    if (status !== this.#snapshot.status || fields.error) {
      const port = fields.requestedPort === 0 ? '自动选择端口' : fields.requestedPort && '端口 ' + fields.requestedPort
      const message = [transitions[status], fields.url, port].filter(Boolean).join(' · ')
      this.#record(fields.error ?? message, status === 'failed' ? 'error' : 'info')
    }
    this.#snapshot = {
      status,
      requestedPort: fields.requestedPort ?? this.#snapshot.requestedPort,
      ...(fields.url ? { url: fields.url } : {}),
      ...(fields.error ? { error: fields.error } : {}),
      checks: { listenerReady: status === 'running' },
    }
    return this.status()
  }

  #launch(entry: string, requestedPort: number, lease: DatabaseSync): OwnedChild {
    const { webDist, dataDir, pluginsDir, execPath } = this.#options
    const nativeSave = new NativeSaveBridge()
    const agent = new AgentIpcBridge(async (input, signal, onProgress) => {
      const base = this.#snapshot.status === 'running' && this.#child === child ? this.#snapshot.url : undefined
      if (input.kind === 'year-end-letter' && base && this.#options.letterReply) {
        return this.#options.letterReply(input, signal, onProgress, base)
      }
      if (!base || !this.#options.agentReply) throw new Error('DSH 工作台 Agent 尚未就绪')
      return this.#options.agentReply(base, input, signal)
    })
    const process = fork(entry, [], {
      cwd: dataDir,
      execPath: execPath ?? globalThis.process.execPath,
      execArgv: [],
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      windowsHide: true,
      env: {
        ...globalThis.process.env,
        ...(globalThis.process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
        WECHAT_BOT_DSH_PARENT_PID: String(globalThis.process.pid),
        WECHAT_BOT_DSH_SAVE_GRANT: nativeSave.grant,
        WECHAT_BOT_DATA_DIR: dataDir,
        WECHAT_BOT_WEB_DIST: webDist,
        ...(pluginsDir ? { WECHAT_BOT_BUNDLED_PLUGINS_DIR: pluginsDir } : {}),
        WECHAT_BOT_PORT: String(requestedPort),
      },
    })
    const child: OwnedChild = {
      process,
      letters: new LetterBridge(process),
      nativeSave,
      agent,
      exited: false,
      closed: new Promise(resolveClosed => {
        process.once('close', () => {
          agent.clear()
          lease.close()
          child.exited = true
          if (this.#child === child) {
            this.#child = undefined
            if (this.#snapshot.status === 'running') {
              this.#set('failed', { error: '本机服务意外退出。请查看服务日志后重试。' })
            }
          }
          resolveClosed()
        })
      }),
    }
    process.on('error', (error: NodeJS.ErrnoException) => {
      this.#record('服务子进程异常 · ' + (error.code ?? error.name), 'error')
    })
    const send = (result: object) => {
      if (!process.connected) return
      try {
        process.send(result, () => undefined)
      } catch {
        // The fork can disconnect between checking and sending.
      }
    }
    process.on('disconnect', () => agent.clear())
    process.on('message', message => {
      nativeSave.receive(message, send)
      agent.receive(message, send)
    })
    this.#child = child
    return child
  }

  async #start(requestedPort: number, cancellation: AbortSignal) {
    if (cancellation.aborted || this.#child) return this.status()
    this.#set('starting', { requestedPort })
    const { entry, webDist, dataDir, startupMs = 45000 } = this.#options
    let serverEntry: string
    try {
      serverEntry = await readableFile(entry)
    } catch (error) {
      return this.#set('failed', { error: startupPathError('无法读取服务入口', entry, error) })
    }
    const page = join(webDist, 'index.html')
    try {
      await readableFile(page)
    } catch (error) {
      return this.#set('failed', { error: startupPathError('无法读取工作台页面', page, error) })
    }
    try {
      await mkdir(dataDir, { recursive: true })
    } catch (error) {
      return this.#set('failed', { error: startupPathError('无法创建工作台数据目录', dataDir, error) })
    }
    if (cancellation.aborted) return this.#set('stopped')
    let lease: DatabaseSync
    try {
      lease = lockDataDirectory(dataDir)
    } catch (error) {
      return this.#set('failed', { error: lockFailureMessage(error) })
    }
    let child: OwnedChild
    let signal: AbortSignal
    try {
      signal = AbortSignal.any([cancellation, AbortSignal.timeout(startupMs)])
      this.#record('正在启动本机服务进程')
      child = this.#launch(serverEntry, requestedPort, lease)
    } catch {
      lease.close()
      return this.#set('failed', { error: '无法创建本机服务进程。请核对运行环境。' })
    }
    try {
      const port = await readyPort(child, requestedPort, signal)
      const url = `http://127.0.0.1:${port}`
      this.#record('正在检查服务健康状态 · ' + url)
      if (!(await healthy(url, dataDir, signal)) || child.exited || signal.aborted) {
        throw new Error('本机服务健康检查失败。')
      }
      return this.#set('running', { url })
    } catch (error) {
      this.#set('stopping')
      const exited = await this.#terminate(child)
      if (!exited) return this.#set('failed', { error: '本机服务未能退出，请再次尝试关闭。' })
      return cancellation.aborted ? this.#set('stopped')
        : this.#set('failed', { error: (error as Error).message })
    }
  }

  async #stop() {
    const child = this.#child
    if (!child) return this.#set('stopped')
    this.#set('stopping')
    return await this.#terminate(child)
      ? this.#set('stopped')
      : this.#set('failed', { error: '本机服务未能退出，请再次尝试关闭。' })
  }

  async #terminate(child: OwnedChild) {
    child.agent.clear()
    if (child.exited) return true
    if (child.process.connected) {
      try {
        child.process.send({ type: 'shutdown' }, () => undefined)
      } catch {
        // The IPC channel can close between the connection check and send.
      }
    }
    if (await waitForExit(child, this.#options.shutdownMs ?? 4500)) return true
    try {
      child.process.kill('SIGKILL')
    } catch {
      // A process can exit before the shutdown timeout is observed.
    }
    return waitForExit(child, 1000)
  }
}
