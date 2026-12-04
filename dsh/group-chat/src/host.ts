import { readFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { errorDetails } from './contracts.js'
import { createGroupChatDebug, type DebugOptions, type WorkbenchStatus } from './debug.js'
import { createDshGenerator, DEBUG_SESSION_PREFIX, type DshRuntime } from './runtime.js'

export const name = 'wechat-group-chat-host'
export const inject = ['webServer', 'connection', 'agents', 'agentDefaultModel', 'commands', 'sessionLogDeepSeek']

const BASE_PATH = '/group-chat'
const PAGES = new Set(['trial', 'dialogue', 'memory'])
const ASSETS = new Map([
  ['index.html', 'text/html; charset=utf-8'],
  ['app.js', 'text/javascript; charset=utf-8'],
  ['styles.css', 'text/css; charset=utf-8'],
])
const MAX_REQUEST_BYTES = 4 * 1024 * 1024
const LOCAL_HOST = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i

type GroupChatDebug = ReturnType<typeof createGroupChatDebug>
type RouteHandler = (request: IncomingMessage, response: ServerResponse) => Promise<void>
type Authorize = (request: IncomingMessage) => 401 | 403 | undefined
type HostConfig = Pick<DebugOptions, 'dataRoot' | 'realBaseUrl' | 'fixtureBaseUrl'>
type AvailableSessions = (ids: string[]) => Promise<string[]>

interface CommandRegistry {
  register(command: {
    name: string
    description: string
    handler(): { kind: 'success' | 'error'; text: string }
  }): () => void
}

interface HostContext extends DshRuntime {
  provide(service: 'groupChatDebug', value: GroupChatDebug): void
  effect(setup: () => () => void | Promise<void>): void
  commands: CommandRegistry
  connection: { requestRejection: Authorize }
  sessionLogDeepSeek: {
    registerExclusion(exclude: (request: { sessionId: string }) => boolean): () => Promise<void>
  }
  webServer: {
    getOrigin(): string | undefined
    register(route: { kind: 'prefix'; path: string; auth: 'required'; handler: RouteHandler }): () => void
  }
}

function readUrl(request: IncomingMessage): URL {
  return new URL(request.url ?? BASE_PATH, 'http://127.0.0.1')
}

function checkLocalRequest(request: IncomingMessage): void {
  const host = request.headers.host ?? ''
  const peer = request.socket?.remoteAddress?.replace(/^::ffff:/, '')
  if (!LOCAL_HOST.test(host) || (peer !== '127.0.0.1' && peer !== '::1')) {
    throw httpError(403, '群聊调试只接受本机访问')
  }
  if (request.headers['sec-fetch-site'] === 'cross-site') {
    throw httpError(403, '请从本机 DSH 的同源验证页面访问')
  }
  if (!request.headers.origin) return
  const origin = URL.parse(request.headers.origin)
  if (origin?.host === host.toLowerCase() && ['http:', 'https:'].includes(origin.protocol)) return
  throw httpError(403, '请从本机 DSH 的同源验证页面访问')
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  response.end(JSON.stringify(value))
}

function httpError(status: number, message: string) {
  return Object.assign(new Error(message), { status })
}

async function requestJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw httpError(415, '请使用 application/json 提交验证请求')
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const value of request as AsyncIterable<Buffer | string>) {
    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value)
    size += chunk.byteLength
    if (size > MAX_REQUEST_BYTES) throw httpError(413, '调试请求过大，请缩短模拟对话')
    chunks.push(chunk)
  }
  let value: unknown
  try {
    value = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw httpError(400, '请求体不是有效的 JSON')
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw httpError(400, '请求体需要是 JSON 对象')
  }
  return value as Record<string, unknown>
}

async function sendAsset(response: ServerResponse, file: string, method: string): Promise<void> {
  const contentType = ASSETS.get(file)
  if (!contentType) throw httpError(404, '没有这个调试页面资源')
  const content = await readFile(new URL(`./web/${file}`, import.meta.url))
  response.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': content.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  response.end(method === 'HEAD' ? undefined : content)
}

export function createGroupChatRoute(debug: GroupChatDebug, authorize: Authorize, availableSessions?: AvailableSessions): RouteHandler {
  async function withNativeSessions<T extends { dshSessions: string[] }>(run: T) {
    return availableSessions ? { ...run, nativeSessionIds: await availableSessions(run.dshSessions) } : run
  }
  return async (request, response) => {
    try {
      checkLocalRequest(request)
      const rejection = authorize(request)
      if (rejection) throw httpError(rejection, '请在已连接的 DSH 中打开群聊验证')
      const url = readUrl(request)
      const path = url.pathname.slice(BASE_PATH.length)
      const method = request.method
      if (method === 'GET' || method === 'HEAD') {
        if (!path || path === '/') {
          const first = debug.modules().items.find(item => PAGES.has(item.id))
          if (!first) throw httpError(404, '当前没有启用群聊插件')
          response.writeHead(302, { Location: `${BASE_PATH}/${first.id}`, 'Cache-Control': 'no-store' })
          response.end()
          return
        }
        if (PAGES.has(path.slice(1))) {
          if (!debug.modules().items.some(item => item.id === path.slice(1))) {
            throw httpError(404, '该群聊插件未启用')
          }
          await sendAsset(response, 'index.html', method)
          return
        }
        if (path.startsWith('/assets/')) {
          await sendAsset(response, path.slice('/assets/'.length), method)
          return
        }
      }
      if (method === 'GET' && path === '/api/modules') {
        sendJson(response, 200, debug.modules())
        return
      }
      if (method === 'GET' && path === '/api/groups') {
        sendJson(response, 200, await debug.groups(url.searchParams.get('q') ?? '', {
          preferDefaults: url.searchParams.get('defaults') === '1',
        }))
        return
      }
      if (method === 'GET' && path === '/api/members') {
        sendJson(response, 200, await debug.members({
          accountRef: url.searchParams.get('accountRef'),
          groupId: url.searchParams.get('groupId'),
          source: url.searchParams.get('source'),
        }))
        return
      }
      const runPath = path.match(/^\/api\/runs\/([A-Za-z0-9_-]{1,100})$/)
      if (method === 'GET' && runPath) {
        const run = await debug.readRun(runPath[1])
        if (!run) throw httpError(404, '未找到这次运行')
        sendJson(response, 200, await withNativeSessions(run))
        return
      }
      if (method === 'POST' && path === '/api/run') {
        sendJson(response, 200, await withNativeSessions(await debug.run(await requestJson(request))))
        return
      }
      throw httpError(404, '没有这个调试接口')
    } catch (error) {
      if (response.headersSent || response.destroyed) return
      const details = errorDetails(error)
      const candidate = details.status ?? details.statusCode
      const status = typeof candidate === 'number' && Number.isInteger(candidate) && candidate >= 400 && candidate <= 599
        ? candidate
        : 500
      sendJson(response, status, {
        error: details.message || '群聊调试接口调用失败',
        ...(details.code ? { code: details.code } : {}),
        ...(details.runId ? { runId: details.runId } : {}),
      })
    }
  }
}

export function apply(ctx: HostContext, config: HostConfig = {}) {
  const profile = ctx.get('profileContext') as { name?: string } | undefined
  const availableSessions: AvailableSessions | undefined = profile?.name === 'desktop'
    ? async (ids) => {
      const persistence = ctx.get('sessionPersistence') as { stat(id: string): Promise<unknown> } | undefined
      if (!persistence) return []
      const stored = await Promise.all(ids.filter(id => id.startsWith(DEBUG_SESSION_PREFIX)).map(async id => {
        const session = await persistence.stat(id).catch(() => undefined)
        return session ? id : null
      }))
      return stored.filter(id => id !== null)
    }
    : undefined
  const debug = createGroupChatDebug({
    generate: createDshGenerator(ctx),
    desktop: profile?.name === 'desktop',
    dataRoot: config.dataRoot,
    realBaseUrl: config.realBaseUrl,
    workbenchStatus: () => (ctx.get('wechatWorkbench') as { status(): WorkbenchStatus } | undefined)?.status(),
    fixtureBaseUrl: config.fixtureBaseUrl,
  })
  ctx.effect(() => ctx.sessionLogDeepSeek.registerExclusion(({ sessionId }) => sessionId.startsWith(DEBUG_SESSION_PREFIX)))
  ctx.provide('groupChatDebug', debug)
  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: BASE_PATH,
    auth: 'required',
    handler: createGroupChatRoute(debug, request => ctx.connection.requestRejection(request), availableSessions),
  }))
  ctx.effect(() => ctx.commands.register({
    name: 'group-chat',
    description: '获取群聊插件的本机验收入口',
    handler() {
      if (profile?.name === 'desktop') {
        return { kind: 'success', text: '请在 DSH 侧栏底部打开「群聊 Agent 验证」。' }
      }
      const origin = ctx.webServer.getOrigin()
      return origin
        ? { kind: 'success', text: new URL(BASE_PATH, origin).href }
        : { kind: 'error', text: 'DSH Web 服务尚未就绪' }
    },
  }))
}
