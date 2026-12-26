import { existsSync, realpathSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { findExport, findFolderExport, sendExport } from './download.js'
import { copyExportFolder, isSaveDirectory } from './folder-save.js'
import { WorkbenchService } from './service.js'
import { AgentRuns } from '../dist/agent/runs.js'
import { letterModel, letterModelName } from '../dist/agent/letter.js'
import { DEBUG_SESSION_PREFIX, type DshRuntime } from '../dist/agent/runtime.js'

export const name = 'wechat-workbench-host'
export const inject = ['webServer', 'agents', 'agentDefaultModel', 'sessionLogDeepSeek']

const PATH = '/wechat-workbench'
const LOOPBACK = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i
const MAX_BODY_BYTES = 1024
type Peer = { principal: { kind: string } }
type Handler = (request: IncomingMessage, response: ServerResponse, peer?: Peer) => Promise<void>
type Service = Pick<WorkbenchService, 'start' | 'stop' | 'status' | 'logs'> & Partial<Pick<WorkbenchService, 'nativeSave' | 'letter'>>
type Context = DshRuntime & {
  sessionLogDeepSeek: {
    registerExclusion(exclude: (request: { sessionId: string }) => boolean): () => Promise<void>
  }
  provide(name: 'wechatWorkbench', value: Pick<Service, 'status'>): void
  webServer: {
    register(route: { kind: 'prefix'; path: string; auth: 'required'; handler: Handler }): () => void
  }
  effect(setup: () => () => Promise<void>): void
}
type Config = { dataDir?: string; runtimeDir?: string }

function httpError(status: number, error: string) {
  return Object.assign(new Error(error), { status })
}

function checkRequest(request: IncomingMessage) {
  const peer = request.socket.remoteAddress?.replace(/^::ffff:/, '')
  const { host, origin } = request.headers
  if (!host || !LOOPBACK.test(host) || (peer !== '127.0.0.1' && peer !== '::1')) {
    throw httpError(403, '仅支持本机 DSH 访问')
  }
  const parsedOrigin = origin === undefined ? undefined : URL.parse(origin)
  if (request.headers['sec-fetch-site'] === 'cross-site'
      || (origin !== undefined && (!parsedOrigin || parsedOrigin.host !== host.toLowerCase()
        || !['http:', 'https:'].includes(parsedOrigin.protocol)))) {
    throw httpError(403, '请从 DSH 的微信工作台面板操作')
  }
}

function json(response: ServerResponse, status: number, payload: unknown) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  response.end(JSON.stringify(payload))
}

async function readControl(request: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<Record<string, unknown>> {
  if (request.headers['x-wechat-workbench'] !== '1') throw httpError(403, '缺少工作台控制请求标记')
  if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw httpError(415, '请提交 JSON 请求')
  }
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    bytes += buffer.length
    if (bytes > maxBytes) throw httpError(413, '工作台控制请求过大')
    chunks.push(buffer)
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error()
    return value as Record<string, unknown>
  } catch {
    throw httpError(400, '无效的工作台控制请求')
  }
}

async function nativeSaveControl(action: string, service: Service, request: IncomingMessage, response: ServerResponse) {
  const body = await readControl(request, action === 'result' ? 16 * 1024 : MAX_BODY_BYTES)
  const bridge = service.nativeSave?.()
  if (action === 'claim') {
    const url = service.status().url
    const pending = url && bridge?.claim()
    if (!bridge || !pending || !url) return json(response, 200, { request: null })
    const controller = new AbortController()
    const close = () => controller.abort()
    response.once('close', close)
    try {
      const { account, item } = await findExport(url, pending.id, controller.signal)
      if (service.nativeSave?.() === bridge && bridge.isClaimed(pending.requestId)) {
        bridge.bind(pending.requestId, item.format === 'folder' ? account : undefined)
        return json(response, 200, { request: { requestId: pending.requestId, item } })
      }
      bridge.finish(pending.requestId, 'cancelled')
    } catch {
      bridge.finish(pending.requestId, 'failed')
    } finally {
      response.off('close', close)
    }
    if (response.destroyed) return
    return json(response, 200, { request: null })
  }
  if (!bridge) throw httpError(409, '请先启动微信工作台')
  if (action === 'session') return json(response, 200, { grant: bridge.grant, url: service.status().url })
  const { requestId, status, directory, reason } = body
  if (typeof requestId !== 'string' || !/^[a-f0-9]{32}$/.test(requestId)
    || (status !== 'saved' && status !== 'cancelled' && status !== 'failed')) {
    throw httpError(400, '无效的文件保存结果')
  }
  if (directory === undefined) {
    if (!bridge.finishSelection(requestId, status, status === 'failed' && reason === 'directory-unavailable' ? reason : undefined)) {
      throw httpError(404, '文件保存请求已结束')
    }
    return json(response, 200, { ok: true })
  }
  if (status !== 'saved' || !isSaveDirectory(directory)) throw httpError(400, '无效的保存目录')
  const folder = bridge.beginFolderCopy(requestId)
  if (!folder) throw httpError(404, '文件夹保存请求已结束')
  const controller = new AbortController()
  const close = () => controller.abort()
  const url = service.status().url
  const check = () => {
    if (!url || service.status().url !== url || service.nativeSave?.() !== bridge
        || !bridge.isClaimed(requestId) || controller.signal.aborted) {
      throw httpError(409, '文件夹保存请求已取消')
    }
  }
  response.once('close', close)
  if (response.destroyed) close()
  try {
    check()
    const source = await findFolderExport(url!, folder.account, folder.id, bridge.grant, controller.signal)
    const path = await copyExportFolder(source, directory, check)
    bridge.finish(requestId, 'saved', { path })
  } catch {
    bridge.finish(requestId, 'failed')
  } finally {
    response.off('close', close)
  }
  if (response.destroyed) return
  return json(response, 200, { ok: true })
}

export function createWorkbenchRoute(service: Service, runs?: AgentRuns): Handler {
  return async (request, response, peer) => {
    try {
      checkRequest(request)
      if (peer?.principal?.kind !== 'owner') {
        throw httpError(403, '仅允许 DSH 所有者操作微信工作台')
      }
      const url = new URL(request.url ?? '/', 'http://127.0.0.1')
      const path = url.pathname
      if (path === PATH + '/letter' && request.method === 'POST' && service.letter) {
        const input = await readControl(request, 1024 * 1024)
        return json(response, 200, await service.letter(input))
      }
      if (runs && path === PATH + '/agent/skills/refresh' && request.method === 'POST') {
        await readControl(request)
        try {
          return json(response, 200, await runs.refresh())
        } catch (error) {
          throw httpError(422, error instanceof Error ? error.message : '读取本地技能失败')
        }
      }
      if (runs && path === PATH + '/agent/runs' && request.method === 'POST') {
        const input = await readControl(request, 32 * 1024)
        const current = service.status()
        if (current.status !== 'running' || !current.url) throw httpError(409, '请先启动微信工作台')
        try {
          return json(response, 202, runs.start(current.url, input))
        } catch (error) {
          throw httpError(400, error instanceof Error ? error.message : '调试输入无效')
        }
      }
      const run = /^\/wechat-workbench\/agent\/runs\/([a-f0-9]{32})(\/cancel)?$/.exec(path)
      if (runs && run && request.method === (run[2] ? 'POST' : 'GET')) {
        const after = Number(url.searchParams.get('after') ?? 0)
        if (!Number.isSafeInteger(after) || after < 0) throw httpError(400, '事件序号无效')
        if (run[2]) await readControl(request)
        const result = run[2] ? runs.cancel(run[1]) : runs.poll(run[1], after)
        if (!result) throw httpError(404, '调试记录已过期')
        return json(response, 200, result)
      }
      if (request.method === 'GET' && path === PATH + '/status') {
        json(response, 200, service.status())
        return
      }
      if (request.method === 'GET' && path === PATH + '/logs') {
        json(response, 200, await service.logs())
        return
      }
      if (request.method === 'POST' && (path === PATH + '/start' || path === PATH + '/stop')) {
        const { port } = await readControl(request)
        if (port !== undefined && (typeof port !== 'number' || !Number.isInteger(port) || port < 0 || port > 65535)) {
          throw httpError(400, '端口须为 0 到 65535 之间的整数')
        }
        if (path.endsWith('/stop')) runs?.clear()
        const snapshot = path.endsWith('/start') ? await service.start(port) : await service.stop()
        json(response, 200, snapshot)
        return
      }
      const native = /^\/wechat-workbench\/native-save\/(session|claim|result)$/.exec(path)
      if (native && request.method === 'POST') {
        await nativeSaveControl(native[1], service, request, response)
        return
      }
      const file = /^\/wechat-workbench\/exports\/([a-f0-9]{32})\/download$/.exec(path)
      if (request.method === 'GET' && file) {
        const snapshot = service.status()
        if (snapshot.status !== 'running' || !snapshot.url) throw httpError(409, '请先启动微信工作台')
        await sendExport(snapshot.url, file[1], request, response)
        return
      }
      throw httpError(404, '未找到微信工作台接口')
    } catch (error) {
      if (response.headersSent) {
        response.destroy()
        return
      }
      const status = error instanceof Error && 'status' in error ? error.status : undefined
      if (typeof status === 'number' && status >= 400 && status <= 599 && error instanceof Error) {
        json(response, status, { error: error.message })
      } else {
        json(response, 500, { error: '微信工作台操作失败，请查看服务状态或运行日志' })
      }
    }
  }
}

export function workbenchRuntime(pluginDirectory: string, runtimeDir?: string) {
  const directory = realpathSync(pluginDirectory)
  if (runtimeDir === undefined && existsSync(join(directory, 'pnpm-workspace.yaml'))) {
    return {
      entry: join(directory, 'apps', 'server', 'dist', 'main.js'),
      webDist: join(directory, 'apps', 'web', 'dist'),
      pluginsDir: join(directory, 'examples'),
    }
  }
  const runtime = runtimeDir ?? join(directory, 'runtime')
  return {
    entry: join(runtime, 'server', 'dist', 'main.js'),
    webDist: join(runtime, 'web'),
    pluginsDir: join(runtime, 'plugins'),
  }
}

export function apply(ctx: Context, config: Config = {}) {
  const { dataDir = join(process.env.LOCALAPPDATA || join(homedir(), '.local', 'share'), 'wechat-bot', 'dsh-workbench'),
    runtimeDir } = config
  if (!isAbsolute(dataDir) || (runtimeDir !== undefined && !isAbsolute(runtimeDir))) {
    throw new Error('微信工作台需使用绝对的运行与数据目录')
  }
  const pluginDirectory = fileURLToPath(new URL('../', import.meta.url))
  const runs = new AgentRuns(ctx, join(dataDir, 'skills'))
  const service = new WorkbenchService({
    ...workbenchRuntime(pluginDirectory, runtimeDir), dataDir,
    letterReply: async (input, signal, onProgress, base) => input.phase === 'model'
      ? letterModelName(ctx) : letterModel(ctx, input, signal, { base, onProgress }),
    agentReply: (base, input, signal) => runs.reply(base, input, signal),
  })
  ctx.provide('wechatWorkbench', { status: () => service.status() })
  ctx.effect(() => {
    const includeLogs = ctx.sessionLogDeepSeek?.registerExclusion(({ sessionId }) => sessionId.startsWith(DEBUG_SESSION_PREFIX))
    const unregister = ctx.webServer.register({
      kind: 'prefix', path: PATH, auth: 'required',
      handler: createWorkbenchRoute(service, runs),
    })
    return async () => {
      unregister()
      runs.clear()
      await includeLogs?.()
      await service.dispose()
    }
  })
}
