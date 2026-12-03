import 'reflect-metadata'
import { ArgumentsHost, Catch, Module, type DynamicModule, type ExceptionFilter } from '@nestjs/common'
import { NestFactory } from '@nestjs/core'
import type { NestExpressApplication } from '@nestjs/platform-express'
import express, { type NextFunction, type Request, type Response } from 'express'
import { existsSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { McpController } from './mcp-controller.js'
import { MomentsController } from './moments.js'
import { MessageImageController } from './message-image.js'
import { StickerImageController } from './sticker-image.js'
import { UserPluginsController } from './user-plugins.js'
import { ChatExportController, ChatExportService } from './chat-exports.js'
import { AutomationConfigController } from './automation-config.js'
import { adbLocator, adbRunner, DeviceBridge, DeviceController, executeAdb, locateAdb } from './device-bridge.js'
import { AndroidSender } from './android-sender.js'
import { SenderJobsController, SenderJobsService } from './sender-jobs.js'
import { MAX_SENDER_ASSET } from './sender-job-types.js'
import { AutomationMonitoringController } from './automation-monitor.js'
import { ReaderAvatarController } from './reader-avatar.js'
import { TextEmojisController } from './text-emojis.js'
import { ReaderController } from './reader-controller.js'
import { ReaderState, serverSettings, type ServerSettings } from './reader-state.js'
import { RuntimeLogsModule, installRuntimeLogging } from './runtime-logs.js'
import { RosterExportController } from './roster-export.js'
import { ReportPreviewsController } from './report-previews.js'
import { LegacySendLogsController } from './legacy-send-logs.js'
import { ReaderError, closeAllMessageConnections } from './sqlcipher-reader.js'

const LOOPBACK = '127.0.0.1'
const LOOPBACK_AUTHORITY = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i
const SPA_ROUTES = new Set([
  '/', '/setup', '/history', '/history-check', '/moments', '/troubleshooting', '/rules', '/group', '/plugins',
  '/sender', '/sender-history', '/runtime-logs', '/wireless-debug',
])

@Catch(ReaderError)
class ReaderErrors implements ExceptionFilter<ReaderError> {
  catch(error: ReaderError, host: ArgumentsHost) {
    host.switchToHttp().getResponse<Response>().status(error.status).json({ detail: error.message })
  }
}

@Module({})
class AppModule {
  onApplicationShutdown() { closeAllMessageConnections() }

  static forSettings(settings: ServerSettings): DynamicModule {
    return {
      module: AppModule,
      imports: [RuntimeLogsModule.forDirectory(settings.dataDir)],
      providers: [
        { provide: serverSettings, useValue: settings }, ReaderState, ChatExportService,
        DeviceBridge, { provide: adbRunner, useValue: executeAdb }, { provide: adbLocator, useValue: locateAdb },
        AndroidSender, SenderJobsService,
      ],
      controllers: [
        ReaderController, McpController, RosterExportController, MomentsController, MessageImageController,
        UserPluginsController, ChatExportController, AutomationConfigController, AutomationMonitoringController,
        DeviceController, SenderJobsController, ReaderAvatarController, TextEmojisController, ReportPreviewsController,
        LegacySendLogsController, StickerImageController,
      ],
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
  const candidate = resolve(dirname(fileURLToPath(import.meta.url)), '../../../web/dist')
  return {
    dataDir: resolve(process.env.WECHAT_BOT_DATA_DIR || defaultData),
    webDist: process.env.WECHAT_BOT_WEB_DIST ? resolve(process.env.WECHAT_BOT_WEB_DIST) : existsSync(candidate) ? candidate : undefined,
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

export async function startServer(settings = environmentSettings()) {
  mkdirSync(settings.dataDir, { recursive: true })
  const app = await NestFactory.create<NestExpressApplication>(AppModule.forSettings(settings), {
    bodyParser: false, logger: ['error', 'warn'], abortOnError: false,
  })
  app.disable('x-powered-by')
  installRuntimeLogging(app)
  app.use(loopbackOnly)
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
  app.useGlobalFilters(new ReaderErrors())
  try {
    await app.listen(settings.port, LOOPBACK)
    return app
  } catch (error) {
    await app.close()
    throw error
  }
}

type ParentPort = {
  postMessage(message: unknown): void
  on(event: 'message', fn: (event: { data?: { type?: string } }) => void): void
}
const parent = (process as typeof process & { parentPort?: ParentPort }).parentPort

async function main() {
  try {
    const app = await startServer()
    const address = app.getHttpServer().address() as { port: number }
    if (parent) parent.postMessage({ type: 'ready', port: address.port })
    console.log(`wechat-bot listening on http://${LOOPBACK}:${address.port}`)
    let stopping = false
    const close = async () => {
      if (stopping) return
      stopping = true
      try {
        await app.close()
      } finally {
        process.exit(0)
      }
    }
    process.once('SIGINT', close)
    process.once('SIGTERM', close)
    parent?.on('message', event => {
      if (event.data?.type === 'shutdown') void close()
    })
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    const message = code === 'EADDRINUSE' ? '本机服务端口已被占用' : '无法启动本机服务，请检查运行环境与数据目录'
    parent?.postMessage({ type: 'error', message })
    console.error(message)
    process.exitCode = 1
  }
}

if (parent || (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url)) await main()
