import { existsSync, realpathSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { findExport, sendExport } from './download.js'
import { WorkbenchService } from './service.js'

export const name = 'wechat-workbench-host'
export const inject = ['webServer', 'connection']

const PATH = '/wechat-workbench'
const LOOPBACK = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i
const MAX_BODY_BYTES = 1024
type Peer = { principal: { kind: string } }
type Handler = (request: IncomingMessage, response: ServerResponse, peer?: Peer) => Promise<void>
type Authorize = (request: IncomingMessage) => 401 | 403 | undefined
type Service = Pick<WorkbenchService, 'start' | 'stop' | 'status' | 'logs'> & Partial<Pick<WorkbenchService, 'nativeSave'>>
type Context = {
  connection: { requestRejection?: Authorize }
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

async function readControl(request: IncomingMessage): Promise<Record<string, unknown>> {
  if (request.headers['x-wechat-workbench'] !== '1') throw httpError(403, '缺少工作台控制请求标记')
  if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw httpError(415, '请提交 JSON 请求')
  }
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    bytes += buffer.length
    if (bytes > MAX_BODY_BYTES) throw httpError(413, '工作台控制请求过大')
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
  const body = await readControl(request)
  const bridge = service.nativeSave?.()
  if (action === 'claim') {
    const pending = bridge?.claim()
    const url = service.status().url
    if (!bridge || !pending || !url) return json(response, 200, { request: null })
    const controller = new AbortController()
    const close = () => controller.abort()
    response.once('close', close)
    try {
      const { item } = await findExport(url, pending.id, controller.signal)
      if (service.nativeSave?.() === bridge && bridge.isClaimed(pending.requestId)) {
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
  const { requestId, status } = body
  if (typeof requestId !== 'string' || !/^[a-f0-9]{32}$/.test(requestId)
    || (status !== 'saved' && status !== 'cancelled' && status !== 'failed')) {
    throw httpError(400, '无效的文件保存结果')
  }
  if (!bridge.finish(requestId, status)) throw httpError(404, '文件保存请求已结束')
  return json(response, 200, { ok: true })
}

export function createWorkbenchRoute(service: Service, legacyAuthorize?: Authorize): Handler {
  return async (request, response, peer) => {
    try {
      checkRequest(request)
      // Older DSH hosts authenticate inside the handler and don't pass a Peer.
      if (peer === undefined && legacyAuthorize) {
        const rejection = legacyAuthorize(request)
        if (rejection) throw httpError(rejection, '请在 DSH 中打开微信工作台面板')
      } else if (peer?.principal?.kind !== 'owner') {
        throw httpError(403, '仅允许 DSH 所有者操作微信工作台')
      }
      const path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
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
  if (runtimeDir === undefined && existsSync(join(directory, 'src', 'host.ts'))) {
    const workspace = resolve(directory, '../..')
    if (existsSync(join(workspace, 'pnpm-workspace.yaml'))) {
      return {
        entry: join(workspace, 'apps', 'server', 'dist', 'main.js'),
        webDist: join(workspace, 'web', 'dist'),
        pluginsDir: join(workspace, 'plugins'),
      }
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
  const service = new WorkbenchService({ ...workbenchRuntime(pluginDirectory, runtimeDir), dataDir })
  ctx.provide('wechatWorkbench', { status: () => service.status() })
  ctx.effect(() => {
    const unregister = ctx.webServer.register({
      kind: 'prefix', path: PATH, auth: 'required',
      handler: createWorkbenchRoute(service, ctx.connection.requestRejection?.bind(ctx.connection)),
    })
    return async () => {
      unregister()
      await service.dispose()
    }
  })
}
