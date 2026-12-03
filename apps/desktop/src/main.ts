import { mkdirSync } from 'node:fs'
import { access, mkdir } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  app, BrowserWindow, dialog, ipcMain, session, shell, utilityProcess,
  type IpcMainInvokeEvent, type OpenDialogOptions, type UtilityProcess, type WebContents,
} from 'electron'

const START_TIMEOUT_MS = 20_000
const STOP_TIMEOUT_MS = 8_000
const windowPreferences = { nodeIntegration: false, contextIsolation: true, sandbox: true }

let mainWindow: BrowserWindow | undefined
let service: UtilityProcess | undefined
let serviceOrigin: string | undefined
let quitting = false
let stopTimer: NodeJS.Timeout | undefined

function locateFiles() {
  if (app.isPackaged) {
    return {
      entry: join(process.resourcesPath, 'server', 'dist', 'main.js'),
      web: join(process.resourcesPath, 'web'),
      plugins: join(process.resourcesPath, 'plugins'),
    }
  }
  const root = resolve(app.getAppPath(), '..', '..')
  return {
    entry: join(root, 'apps', 'server', 'dist', 'main.js'),
    web: join(root, 'web', 'dist'),
    plugins: join(root, 'plugins'),
  }
}

function startService(files: ReturnType<typeof locateFiles>, data: string): Promise<string> {
  const requestedPort = process.env.WECHAT_BOT_PORT ?? '8000'
  if (!/^\d{1,5}$/.test(requestedPort) || Number(requestedPort) > 65_535) {
    throw new Error('WECHAT_BOT_PORT 应设置为 0 到 65535 之间的端口。')
  }

  const running = utilityProcess.fork(files.entry, [], {
    cwd: dirname(files.entry),
    serviceName: 'wechat-bot NestJS',
    env: {
      ...process.env,
      WECHAT_BOT_DATA_DIR: data,
      WECHAT_BOT_WEB_DIST: files.web,
      WECHAT_BOT_BUNDLED_PLUGINS_DIR: files.plugins,
      WECHAT_BOT_PORT: requestedPort,
    },
  })
  service = running

  return new Promise((resolveStart, rejectStart) => {
    const timeout = setTimeout(() => {
      rejectStart(new Error('本机服务启动超时。'))
    }, START_TIMEOUT_MS)
    const onMessage = (message: unknown) => {
      if (!message || typeof message !== 'object' || !('type' in message)) return
      if (message.type === 'error') {
        clearTimeout(timeout)
        running.off('message', onMessage)
        const reason = 'message' in message && typeof message.message === 'string' ? message.message : '本机服务启动失败。'
        rejectStart(new Error(reason))
        return
      }
      if (message.type !== 'ready' || !('port' in message)) return
      const port = message.port
      if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65_535) return
      if (Number(requestedPort) !== 0 && Number(requestedPort) !== port) return
      clearTimeout(timeout)
      running.off('message', onMessage)
      serviceOrigin = `http://127.0.0.1:${port}`
      resolveStart(serviceOrigin)
    }
    running.on('message', onMessage)
    running.once('exit', (code) => {
      clearTimeout(timeout)
      if (stopTimer) clearTimeout(stopTimer)
      service = undefined
      running.off('message', onMessage)
      const wasReady = Boolean(serviceOrigin)
      serviceOrigin = undefined
      if (!wasReady) {
        rejectStart(new Error(`本机服务未能启动，退出码 ${code}。请检查端口 ${requestedPort} 和运行日志。`))
      } else if (!quitting) {
        dialog.showErrorBox('本机服务已退出', `退出码 ${code}。请重新打开微信工作台。`)
      }
      if (wasReady || quitting) app.quit()
    })
  })
}

function stopService(event: Electron.Event) {
  quitting = true
  const running = service
  if (!running) return
  event.preventDefault()
  if (stopTimer) return
  stopTimer = setTimeout(() => {
    if (!running.kill()) app.exit(1)
  }, STOP_TIMEOUT_MS)
  try {
    running.postMessage({ type: 'shutdown' })
  } catch {
    if (!running.kill()) app.exit(1)
  }
}

function acceptsWorkbenchUrl(url: string, origin: string) {
  if (!URL.canParse(url)) return false
  const parsed = new URL(url)
  return ['http:', 'https:', 'blob:'].includes(parsed.protocol) && parsed.origin === origin
}

function configureNavigation(contents: WebContents, origin: string) {
  const canNavigate = (url: string) => url === 'about:blank' || acceptsWorkbenchUrl(url, origin)
  contents.on('will-navigate', (event, url) => {
    if (!canNavigate(url)) event.preventDefault()
  })
  contents.on('will-redirect', (event, url) => {
    if (!canNavigate(url)) event.preventDefault()
  })
  contents.setWindowOpenHandler(({ url }) => {
    if (canNavigate(url)) {
      return { action: 'allow', overrideBrowserWindowOptions: { autoHideMenuBar: true, webPreferences: windowPreferences } }
    }
    if (URL.canParse(url)) {
      const destination = new URL(url)
      if (destination.protocol === 'https:' || destination.protocol === 'http:') {
        void shell.openExternal(destination.href).catch(() => undefined)
      }
    }
    return { action: 'deny' }
  })
  contents.on('did-create-window', (popup) => configureNavigation(popup.webContents, origin))
}

async function selectPath(event: IpcMainInvokeEvent, options: OpenDialogOptions): Promise<string | null> {
  const window = mainWindow
  const frame = event.senderFrame
  if (!window || window.isDestroyed() || !serviceOrigin || !frame || event.sender !== window.webContents
    || frame !== event.sender.mainFrame || !acceptsWorkbenchUrl(frame.url, serviceOrigin)) {
    throw new Error('当前页面无权打开本机文件对话框。')
  }
  const result = await dialog.showOpenDialog(window, options)
  return result.canceled ? null : (result.filePaths[0] ?? null)
}

ipcMain.handle('workspace:choose-database-directory', (event) => selectPath(event, {
  title: '选择微信数据库目录',
  properties: ['openDirectory', 'dontAddToRecent'],
}))
ipcMain.handle('workspace:choose-key-manifest', (event) => selectPath(event, {
  title: '选择逐库密钥清单',
  properties: ['openFile', 'dontAddToRecent'],
  filters: [{ name: 'JSON', extensions: ['json'] }],
}))

async function start() {
  const files = locateFiles()
  await Promise.all([access(files.entry), access(join(files.web, 'index.html'))]).catch(() => {
    throw new Error('缺少服务或工作台构建产物。开发环境请先运行 pnpm build。')
  })
  const data = join(app.getPath('userData'), app.isPackaged ? 'workspace' : 'workspace-dev')
  await mkdir(data, { recursive: true })
  const origin = await startService(files, data)
  if (quitting) return

  session.defaultSession.setPermissionRequestHandler((_contents, _permission, respond) => respond(false))
  session.defaultSession.setPermissionCheckHandler(() => false)
  const window = new BrowserWindow({
    title: '微信工作台',
    icon: app.isPackaged ? join(process.resourcesPath, 'icon.png') : join(app.getAppPath(), 'build', 'icon.png'),
    width: 1366,
    height: 900,
    minWidth: 390,
    minHeight: 540,
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      ...windowPreferences,
      preload: fileURLToPath(new URL('./preload.cjs', import.meta.url)),
    },
  })
  mainWindow = window
  configureNavigation(window.webContents, origin)
  window.once('ready-to-show', () => window.show())
  window.once('closed', () => { mainWindow = undefined })
  await window.loadURL(origin)
}

function run() {
  app.setName('wechat-bot')
  app.setAppUserModelId('io.github.yaozeyuan.wechatbot')
  const dataOverride = process.env.WECHAT_BOT_DESKTOP_DATA_DIR
  if (dataOverride) {
    if (!isAbsolute(dataOverride)) throw new Error('WECHAT_BOT_DESKTOP_DATA_DIR 应为绝对路径。')
    mkdirSync(dataOverride, { recursive: true })
    app.setPath('userData', dataOverride)
  }
  if (!app.requestSingleInstanceLock()) {
    app.quit()
    return
  }
  app.on('before-quit', stopService)
  app.on('window-all-closed', () => app.quit())
  app.on('second-instance', () => {
    if (!mainWindow) return
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.focus()
  })
  void app.whenReady().then(start).catch((error: unknown) => {
    if (quitting) return
    reportStartupFailure(error)
  })
}

function reportStartupFailure(error: unknown) {
  dialog.showErrorBox('微信工作台无法启动', error instanceof Error ? error.message : '请检查服务状态。')
  app.quit()
}

try {
  run()
} catch (error: unknown) {
  reportStartupFailure(error)
}
