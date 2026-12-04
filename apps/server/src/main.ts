import 'reflect-metadata'
import { ArgumentsHost, Catch, HttpException, type HttpServer } from '@nestjs/common'
import { BaseExceptionFilter, NestFactory } from '@nestjs/core'
import type { NestExpressApplication } from '@nestjs/platform-express'
import express, { type NextFunction, type Request, type Response } from 'express'
import { existsSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { pino } from 'pino'
import { AppModule } from './app.module.js'
import { RuntimeLogService } from './observability/runtime-logs.js'
import { workspaceWebDist } from './paths.js'
import { MAX_SENDER_ASSET } from './sender/sender-job-types.js'
import { ReaderError } from './shared/input.js'
import { verificationRoute } from './reader/recent-history-routes.js'
import type { ServerSettings } from './shared/server-settings.js'

const LOOPBACK = '127.0.0.1'
const LOOPBACK_AUTHORITY = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i
const SPA_ROUTES = new Set([
  '/', '/setup', '/service', '/history', '/history-check', '/moments', '/troubleshooting', '/rules', '/group', '/plugins',
  '/sender', '/sender-history', '/runtime-logs', '/wireless-debug',
])

@Catch()
class ServerErrors extends BaseExceptionFilter {
  constructor(adapter: HttpServer, private readonly logs: RuntimeLogService) {
    super(adapter)
  }

  catch(error: unknown, host: ArgumentsHost) {
    const http = host.switchToHttp()
    const request = http.getRequest<Request>()
    if ((error instanceof ReaderError || !(error instanceof HttpException) || error.getStatus() >= 500)
        && !/^\/api\/runtime-logs(?:\/|$)/.test(request.path)) {
      this.logs.lifecycle({ module: 'HTTP 请求', event: 'http_error', stage: '处理请求失败', status: 'failed', error })
    }
    if (error instanceof ReaderError) {
      const response = http.getResponse<Response>()
      if (!response.headersSent) response.status(error.status).json({ detail: error.message })
      else response.end()
    } else {
      super.catch(error, host)
    }
  }
}

function readPort(value: string | undefined) {
  if (value === undefined) return 8000
  const port = Number(value)
  if (!/^\d+$/.test(value) || !Number.isInteger(port) || port > 65535) throw new Error('invalid port')
  return port
}

export function environmentSettings(): ServerSettings {
  const defaultData = resolve(process.env.LOCALAPPDATA || join(homedir(), '.local', 'share'), 'wechat-bot')
  return {
    dataDir: resolve(process.env.WECHAT_BOT_DATA_DIR || defaultData),
    webDist: process.env.WECHAT_BOT_WEB_DIST ? resolve(process.env.WECHAT_BOT_WEB_DIST)
      : existsSync(workspaceWebDist) ? workspaceWebDist : undefined,
    port: readPort(process.env.WECHAT_BOT_PORT),
  }
}

function loopbackOnly(request: Request, response: Response, next: NextFunction) {
  const address = request.socket.remoteAddress
  const origin = request.get('Origin')
  const host = request.get('Host')
  if ((address !== LOOPBACK && address !== '::ffff:127.0.0.1' && address !== '::1') || !host
      || !LOOPBACK_AUTHORITY.test(host)
      || (origin !== undefined && (!/^https?:\/\//i.test(origin) || !LOOPBACK_AUTHORITY.test(origin.replace(/^https?:\/\//i, ''))))) {
    response.status(403).json({ detail: '服务仅接受本机回环请求' })
    return
  }
  response.set('X-Content-Type-Options', 'nosniff')
  if (request.path.startsWith('/api/') || request.path === '/mcp') response.set('Cache-Control', 'no-store')
  next()
}

export async function startServer(settings = environmentSettings(), { forceCloseConnections = false, verificationOnly = false } = {}) {
  mkdirSync(settings.dataDir, { recursive: true })
  const logs = new RuntimeLogService(settings.dataDir)
  const startedAt = performance.now()
  const startupTraceId = logs.withBusinessTrace(() => logs.currentTraceId(), { fresh: true })
  const startup = { module: '服务运行', event: 'server_startup', traceId: startupTraceId, startedAt }
  logs.lifecycle({ ...startup, stage: '开始启动服务', status: 'running' })
  let app: NestExpressApplication
  try {
    app = await NestFactory.create<NestExpressApplication>(AppModule.forSettings(settings, logs, verificationOnly), {
      bodyParser: false, logger: false, abortOnError: false, forceCloseConnections,
    })
  } catch (error) {
    logs.lifecycle({ ...startup, stage: '初始化服务失败', status: 'failed', error })
    await logs.onApplicationShutdown()
    throw error
  }
  app.disable('x-powered-by')
  app.use(logs.middleware)
  app.use(loopbackOnly)
  if (verificationOnly) {
    app.use((request: Request, response: Response, next: NextFunction) => {
      if (!verificationRoute(request.method, request.path)) {
        response.status(404).json({ detail: '此入口只提供本机读取验证' })
      } else if (request.path === '/') {
        response.redirect('/history-check')
      } else next()
    })
  }
  app.use('/mcp', express.raw({ type: 'application/json', limit: 64 * 1024 }))
  const rawAsset = express.raw({ type: () => true, limit: MAX_SENDER_ASSET })
  const senderJson = express.json({ limit: '6mb' })
  const apiJson = express.json({ limit: '1mb' })
  app.use('/api', (request: Request, response: Response, next: NextFunction) => {
    if (request.method === 'PUT' && /^\/sender\/assets\/[^/]+$/.test(request.path)) {
      rawAsset(request, response, next)
    } else if (request.method === 'POST' && request.path === '/sender/jobs') {
      senderJson(request, response, next)
    } else {
      apiJson(request, response, next)
    }
  })
  app.use((error: { status?: number }, _req: Request, response: Response, next: NextFunction) => {
    if (error.status === 413) response.status(413).json({ detail: '请求超出大小限制' })
    else if (error.status === 400 || error.status === 415) response.status(error.status).json({ detail: '无法读取请求正文' })
    else next(error)
  })
  if (settings.webDist && existsSync(join(settings.webDist, 'index.html'))) {
    const root = settings.webDist
    const serveStatic = express.static(root, { index: false, redirect: false, dotfiles: 'deny' })
    app.use((request: Request, response: Response, next: NextFunction) => {
      if (request.path === '/mcp' || request.path.startsWith('/api/')) return next()
      if ((request.method === 'GET' || request.method === 'HEAD') && SPA_ROUTES.has(request.path.replace(/\/$/, '') || '/')) {
        response.set('Cache-Control', 'no-cache').sendFile('index.html', { root })
        return
      }
      serveStatic(request, response, next)
    })
  }
  app.useGlobalFilters(new ServerErrors(app.getHttpAdapter(), logs))
  try {
    await app.listen(settings.port, LOOPBACK)
    logs.lifecycle({ ...startup, stage: '服务已开始监听', status: 'completed' })
    return app
  } catch (error) {
    logs.lifecycle({ ...startup, stage: '监听端口失败', status: 'failed', error })
    try {
      await app.close()
    } catch (closeError) {
      logs.lifecycle({ ...startup, stage: '清理启动失败的服务', status: 'failed', error: closeError })
    } finally {
      await logs.onApplicationShutdown()
    }
    throw error
  }
}

type ParentPort = {
  postMessage(message: unknown): void
  on(event: 'message', fn: (event: { data?: { type?: string } }) => void): void
}
const parent = (process as typeof process & { parentPort?: ParentPort }).parentPort
type ParentNotice = { type: 'ready'; port: number } | { type: 'error'; code?: string; message: string }

function notifyParent(message: ParentNotice) {
  if (parent) {
    parent.postMessage(message)
  } else if (process.connected) {
    process.send?.(message, error => {
      if (error && process.connected) process.disconnect?.()
    })
  }
}

function ownerExited(pid: number) {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

async function main() {
  const dshOwner = process.env.WECHAT_BOT_DSH_PARENT_PID
  const managedByDsh = dshOwner !== undefined
  const ownerPid = Number(dshOwner)
  if (managedByDsh && (!Number.isSafeInteger(ownerPid) || ownerPid < 1 || !process.connected || ownerExited(ownerPid))) {
    process.exit()
  }
  const managedByNode = !parent && process.connected === true
  let close: (() => Promise<void>) | undefined
  let ownerWatch: ReturnType<typeof setInterval> | undefined
  let stopRequested = false
  const stop = () => {
    if (stopRequested) return
    stopRequested = true
    if (managedByDsh) {
      clearInterval(ownerWatch)
      // A vanished DSH host can no longer enforce its shutdown deadline.
      setTimeout(() => process.exit(1), 5000).unref()
    }
    if (close) void close()
  }
  function onMessage(message: unknown) {
    if (message && typeof message === 'object' && 'type' in message && message.type === 'shutdown') stop()
  }
  parent?.on('message', event => onMessage(event.data))
  if (managedByNode) {
    process.on('message', onMessage)
    process.once('disconnect', stop)
  }
  if (managedByDsh) {
    // Windows can leave the child's IPC channel connected after a forced host exit.
    ownerWatch = setInterval(() => { if (ownerExited(ownerPid)) stop() }, 1000).unref()
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)

  try {
    const app = await startServer(environmentSettings(), { forceCloseConnections: managedByDsh })
    const address = app.getHttpServer().address() as { port: number }
    const logs = app.get(RuntimeLogService)
    let stopping = false
    close = async () => {
      if (stopping) return
      stopping = true
      try {
        await app.close()
      } catch (error) {
        logs.lifecycle({ module: '服务运行', event: 'server_shutdown', stage: '关闭服务失败', error })
        process.exitCode = 1
      } finally {
        await logs.onApplicationShutdown()
        process.exit()
      }
    }
    if (stopRequested) await close()
    else if (parent || managedByNode) notifyParent({ type: 'ready', port: address.port })
    else pino({ base: null }).info({ port: address.port }, `wechat-bot listening on http://${LOOPBACK}:${address.port}`)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    const message = code === 'EADDRINUSE' ? '本机服务端口已被占用' : '无法启动本机服务，请检查运行环境与数据目录'
    notifyParent({ type: 'error', code: code === 'EADDRINUSE' ? code : undefined, message })
    if (managedByNode) process.off('message', onMessage)
    pino({ base: null }, process.stderr).error(message)
    process.exitCode = 1
  }
}

if (parent || (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url)) await main()
