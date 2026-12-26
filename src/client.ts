type WechatWorkbenchStatus = 'stopped' | 'starting' | 'running' | 'stopping' | 'failed'

interface WechatWorkbenchSnapshot {
  status: WechatWorkbenchStatus
  requestedPort: number
  url?: string
  error?: string
  checks: { listenerReady: boolean }
}

interface WechatWorkbenchLog {
  timestamp: string
  level: string
  source: 'panel' | 'plugin' | 'server'
  message: string
}

interface WechatWorkbenchLogs {
  items: WechatWorkbenchLog[]
  error?: string
}

interface WechatWorkbenchExport {
  id: string
  title: string
  format: 'TXT' | 'HTML · ZIP' | 'Markdown' | 'CSV'
  extension: 'txt' | 'zip' | 'md' | 'csv'
  filename?: string
}

interface WechatWorkbenchContext {
  effect(setup: () => () => void): void
  slots: {
    inject(name: 'sidebar.right.pane.tab' | 'sidebar.footer.action', register: () => () => void): void
    register(
      options: { name: 'sidebar.right.pane.tab'; key: string } | { name: 'sidebar.footer.action'; id: string },
      component: (props: { wide: boolean; sessionId?: string }) => unknown,
    ): () => void
  }
  sidebarRightTabs: {
    register(definition: {
      id: string
      kind: string
      title(): string
      guide: { id: string; order: number; title(): string; description(): string }[]
    }): () => void
  }
  sidebarRight: {
    openTab(kind: 'wechat-workbench'): void
  }
  fileActions: {
    canSaveAs: boolean
    save(
      source: { url: string; name: string; read(signal: AbortSignal): Promise<Blob> },
      mode: 'saveAs' | 'download',
    ): Promise<{ status: 'cancelled' | 'requested' | 'saved' }>
  }
}

interface WechatWorkbenchReact {
  createElement(type: string, props: Record<string, unknown> | null, ...children: unknown[]): unknown
  useState<T>(initial: T): [T, (next: T) => void]
  useEffect(effect: () => void | (() => void), dependencies: readonly unknown[]): void
  useRef<T>(initial: T): { current: T }
}

interface WechatWorkbenchLoader {
  load(entry: {
    id: string
    factory(require: (id: 'react') => unknown): {
      inject: string[]
      apply(context: WechatWorkbenchContext): void
    }
  }): void
}

const wechatWorkbenchTab = 'wechat-workbench'
const wechatWorkbenchTitle = '微信工作台'
const wechatWorkbenchPath = '/wechat-workbench'
const wechatWorkbenchMessages: Record<WechatWorkbenchStatus, string> = {
  stopped: '已停止',
  starting: '启动中',
  running: '运行中',
  stopping: '停止中',
  failed: '启动或运行失败',
}
const wechatWorkbenchFormats = {
  txt: { format: 'TXT', extension: 'txt' },
  html: { format: 'HTML · ZIP', extension: 'zip' },
  markdown: { format: 'Markdown', extension: 'md' },
  csv: { format: 'CSV', extension: 'csv' },
} as const

function wechatWorkbenchRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function wechatWorkbenchServiceUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const url = URL.parse(value)
  if (!url || url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password) return undefined
  if (url.pathname !== '/' || url.search || url.hash) return undefined
  return url.origin
}

function wechatWorkbenchSnapshot(value: unknown): WechatWorkbenchSnapshot | undefined {
  const payload = wechatWorkbenchRecord(value)
  if (!payload || typeof payload.status !== 'string' || !Object.hasOwn(wechatWorkbenchMessages, payload.status)
      || !Number.isInteger(payload.requestedPort) || Number(payload.requestedPort) < 0
      || Number(payload.requestedPort) > 65535) return undefined
  const checks = wechatWorkbenchRecord(payload.checks)
  if (typeof checks?.listenerReady !== 'boolean') return undefined
  return {
    status: payload.status as WechatWorkbenchStatus,
    requestedPort: Number(payload.requestedPort),
    url: wechatWorkbenchServiceUrl(payload.url),
    error: typeof payload.error === 'string' ? payload.error : undefined,
    checks: { listenerReady: checks.listenerReady },
  }
}

async function wechatWorkbenchRequest(path: string, signal: AbortSignal, body?: object): Promise<unknown> {
  const response = await fetch(wechatWorkbenchPath + path, {
    signal,
    credentials: 'same-origin',
    cache: 'no-store',
    ...(body === undefined ? {} : {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-Wechat-Workbench': '1' },
      body: JSON.stringify(body),
    }),
  })
  const payload: unknown = await response.json().catch(() => undefined)
  if (!response.ok && !wechatWorkbenchSnapshot(payload)) {
    const error = wechatWorkbenchRecord(payload)?.error
    const message = typeof error === 'string' ? error : 'DSH 插件接口暂不可用。'
    throw new Error(`${message}（HTTP ${response.status}）`)
  }
  return payload
}

function wechatWorkbenchLogs(value: unknown): WechatWorkbenchLogs {
  const logs = wechatWorkbenchRecord(value)
  if (!Array.isArray(logs?.items)) throw new Error('运行日志响应格式不正确。')
  const items = logs.items.filter((item): item is WechatWorkbenchLog =>
    (item?.source === 'plugin' || item?.source === 'server') && typeof item.message === 'string'
    && typeof item.level === 'string' && typeof item.timestamp === 'string' && Number.isFinite(Date.parse(item.timestamp)))
  return { items, error: typeof logs.error === 'string' ? logs.error : undefined }
}

function wechatWorkbenchExport(value: unknown): WechatWorkbenchExport | undefined {
  const record = wechatWorkbenchRecord(value)
  if (!record || typeof record.id !== 'string' || !/^[a-f0-9]{32}$/.test(record.id)
      || typeof record.title !== 'string' || typeof record.format !== 'string'
      || !Object.hasOwn(wechatWorkbenchFormats, record.format)) return undefined
  const format = wechatWorkbenchFormats[record.format as keyof typeof wechatWorkbenchFormats]
  if (record.extension !== format.extension) return undefined
  return { id: record.id, title: record.title, ...format,
    filename: typeof record.filename === 'string' ? record.filename : undefined }
}

const wechatWorkbenchSidebarCss = `
div:has(> [data-slot="sidebar.footer.action"] .wxwb-sidebar-entry[data-wide]){flex-wrap:wrap}
.wxwb-sidebar-entry{box-sizing:border-box;min-width:0;padding-block:4px}
.wxwb-sidebar-entry[data-wide]{flex:0 0 100%;padding-inline:calc(var(--dsh-sidebar-paint-inset,10px) + 1px)}
.wxwb-sidebar-button{display:flex;align-items:center;justify-content:center;box-sizing:border-box;width:100%;min-height:30px;padding:3px 7px;border-radius:var(--dsw-radius-md,8px);background:light-dark(#e8f5ee,#233b30);border:1px solid light-dark(#a6c9b6,#557c66);color:light-dark(#245540,#bcf0d2);font:inherit;font-weight:600;line-height:1.2;white-space:nowrap;cursor:pointer}
.wxwb-sidebar-entry[data-wide] .wxwb-sidebar-button{min-height:38px}
.wxwb-sidebar-button:hover{background:light-dark(#dcefe4,#2d493c)}
.wxwb-sidebar-button:focus-visible{outline:2px solid currentColor;outline-offset:2px}
.wxwb-sidebar-error{margin:4px 0 0;font-size:12px;text-align:center;color:var(--dsw-alias-label-secondary,inherit)}
`

const wechatWorkbenchCss = `
.wxwb-shell,.wxwb-frame{box-sizing:border-box;width:100%;height:100%;min-height:0;border:0}
.wxwb-shell{display:grid;grid-template-columns:min(158px,38%) minmax(0,1fr);background:#f4f6f3;color:#22332c;font-size:14px;line-height:1.5}
.wxwb-frame{display:block;background:#f4f6f3}
.wxwb-nav{min-width:0;overflow:auto;padding:22px 8px;background:#173d35;color:#f2f6ef}
.wxwb-brand{display:flex;align-items:center;gap:8px;margin:0 4px 24px;font-size:16px;font-weight:700;letter-spacing:-.5px;flex-wrap:wrap}
.wxwb-nav-group{margin:0 0 20px}
.wxwb-nav-group p{margin:0;padding:0 9px 7px;color:#a7c1b5;font-size:11px;font-weight:600}
.wxwb-nav-item{display:block;padding:8px 9px;border-radius:7px;color:#e3ede6;font-size:13px}
.wxwb-nav button{box-sizing:border-box;width:100%;background:none;border:0;text-align:left;cursor:pointer;font-family:inherit;line-height:inherit}
.wxwb-nav button:hover{background:#295448}
.wxwb-nav button:focus-visible{outline:2px solid #b6e1c6;outline-offset:1px}
.wxwb-nav-item[aria-disabled="true"]{color:#a7bdb3}
.wxwb-nav-item[aria-current="page"]{background:#d9efdf;color:#173f32;font-weight:650}
.wxwb-panel{--wxwb-surface:#fff;--wxwb-border:#d4dfd6;--wxwb-text:#22332c;--wxwb-muted:#576d61;--wxwb-accent:#236750;--wxwb-error:#943932;box-sizing:border-box;overflow:auto;padding:24px 20px}
.wxwb-body{max-width:740px;margin:0 auto;display:grid;gap:14px}
.wxwb-panel h1{margin:0;font-size:23px;font-weight:700}
.wxwb-panel h2,.wxwb-panel p{margin:0}
.wxwb-panel h2{font-size:17px;font-weight:650}
.wxwb-card{min-width:0;background:var(--wxwb-surface);border:1px solid var(--wxwb-border);border-radius:12px;padding:18px 20px;display:grid;gap:14px}
.wxwb-row{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px}
.wxwb-panel button,.wxwb-panel input{font:inherit}
.wxwb-button{display:inline-flex;align-items:center;justify-content:center;gap:8px;border:1px solid var(--wxwb-border);border-radius:8px;min-height:38px;padding:6px 12px;color:var(--wxwb-text);background:var(--wxwb-surface);font-weight:600;cursor:pointer}
.wxwb-button:not(:disabled):hover{border-color:var(--wxwb-accent)}
.wxwb-button:focus-visible,.wxwb-panel input:focus-visible{outline:2px solid var(--wxwb-accent);outline-offset:2px}
.wxwb-button:disabled{opacity:.48;cursor:default}
.wxwb-switch-track{position:relative;width:34px;height:19px;border-radius:12px;background:#82968a}
.wxwb-switch-track::after{content:"";position:absolute;left:3px;top:3px;width:13px;height:13px;border-radius:50%;background:#fff}
.wxwb-button[aria-checked="true"] .wxwb-switch-track{background:var(--wxwb-accent)}
.wxwb-button[aria-checked="true"] .wxwb-switch-track::after{left:18px}
.wxwb-dot{width:9px;height:9px;border-radius:50%;background:var(--wxwb-muted)}
.wxwb-dot--failed{background:var(--wxwb-error)}
.wxwb-status{display:inline-flex;align-items:center;gap:7px;font-weight:600}
.wxwb-input{display:inline-flex;align-items:center;gap:8px}
.wxwb-input input{color:var(--wxwb-text);background:var(--wxwb-surface);border:1px solid var(--wxwb-border);border-radius:8px;padding:7px 9px;width:82px}
.wxwb-subtle{color:var(--wxwb-muted)}
.wxwb-error{color:var(--wxwb-error);overflow-wrap:anywhere}
.wxwb-log-link{color:var(--wxwb-accent);background:none;border:0;padding:0;cursor:pointer;text-decoration:underline;text-underline-offset:3px}
.wxwb-log-list{list-style:none;margin:0;padding:0;min-width:0;user-select:text}
.wxwb-log-list li{padding:12px 0;overflow-wrap:anywhere}
.wxwb-log-list li+li{border-top:1px solid var(--wxwb-border)}
.wxwb-log-list li:first-child{padding-top:0}
.wxwb-log-list li:last-child{padding-bottom:0}
.wxwb-log-meta{display:flex;flex-wrap:wrap;gap:4px 12px;color:var(--wxwb-muted);font-size:12px;font-variant-numeric:tabular-nums;margin-bottom:4px}
.wxwb-log-level{font-weight:600}
.wxwb-log-level[data-level="warning"]{color:#855413}
@media(max-width:620px){.wxwb-panel{padding-right:14px;padding-left:14px}.wxwb-card{padding:14px}}
`

const wechatWorkbenchNavigation = [
  { label: '工作区', items: ['聊天记录', '我的朋友圈', '群机器人', '排障指南'] },
  { label: '设置', items: ['服务控制', '账号与读取', '全局配置', '插件管理'] },
  { label: '调试工具', items: ['发送调试', '发送记录', '运行日志', '设备连接'] },
]

function wechatWorkbenchError(error: unknown): string {
  return error instanceof Error && error.name !== 'AbortError' && error.name !== 'TimeoutError'
    ? error.message
    : '操作暂未完成，请刷新状态后重试。'
}

const wechatWorkbenchLoader = (window as Window & { __ModuleLoader__?: WechatWorkbenchLoader }).__ModuleLoader__
if (!wechatWorkbenchLoader) throw new Error('微信工作台需要在 DSH 客户端内打开。')

wechatWorkbenchLoader.load({
  id: 'dsh-plugin-wechat-bot-desktop',
  factory(require) {
    const { createElement: h, useEffect, useRef, useState } = require('react') as WechatWorkbenchReact

    return {
      inject: ['slots', 'sidebarRight', 'sidebarRightTabs', 'fileActions'],
      apply(context) {
        context.effect(() => context.sidebarRightTabs.register({
          id: wechatWorkbenchTab,
          kind: wechatWorkbenchTab,
          title: () => wechatWorkbenchTitle,
          guide: [{
            id: wechatWorkbenchTab,
            order: 35,
            title: () => wechatWorkbenchTitle,
            description: () => '浏览微信记录或管理本机服务',
          }],
        }))
        context.slots.inject('sidebar.right.pane.tab', () => context.slots.register({
          name: 'sidebar.right.pane.tab', key: wechatWorkbenchTab,
        }, WorkbenchTab))
        context.slots.inject('sidebar.footer.action', () => context.slots.register({
          name: 'sidebar.footer.action', id: wechatWorkbenchTab,
        }, WorkbenchEntry))

        let savingFile = false
        async function saveWorkbenchFile(item: WechatWorkbenchExport) {
          if (savingFile) throw new Error('正在保存另一个文件，请稍后重试。')
          savingFile = true
          try {
            const download = new URL(wechatWorkbenchPath + '/exports/' + encodeURIComponent(item.id) + '/download', window.location.href)
            const name = item.filename ?? item.title.replace(new RegExp('\\.' + item.extension + '$', 'i'), '') + '.' + item.extension
            return await context.fileActions.save({
              url: download.href,
              name,
              async read(signal) {
                const response = await fetch(download, { signal, credentials: 'same-origin', cache: 'no-store' })
                if (!response.ok) throw new Error('读取导出文件失败，请刷新导出任务后重试。')
                return response.blob()
              },
            }, context.fileActions.canSaveAs ? 'saveAs' : 'download')
          } finally {
            savingFile = false
          }
        }

        context.effect(() => {
          const lifetime = new AbortController()
          let polling = false
          async function poll() {
            if (!context.fileActions.canSaveAs || savingFile || polling || lifetime.signal.aborted) return
            polling = true
            try {
              const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(18_000)])
              const response = wechatWorkbenchRecord(await wechatWorkbenchRequest('/native-save/claim', signal, {}))
              const request = wechatWorkbenchRecord(response?.request)
              const requestId = request?.requestId
              if (typeof requestId !== 'string' || !/^[a-f0-9]{32}$/.test(requestId) || lifetime.signal.aborted) return
              let status: 'saved' | 'cancelled' | 'failed' = 'failed'
              let directory: string | undefined
              let reason: 'directory-unavailable' | undefined
              const source = wechatWorkbenchRecord(request?.item)
              const item = wechatWorkbenchExport(source)
              if (source?.format === 'folder' && typeof source.id === 'string' && /^[a-f0-9]{32}$/.test(source.id)) {
                const picker = (window as Window & { __DSH_DIRECTORY_PICKER__?: { pick(): Promise<string | null> } })
                  .__DSH_DIRECTORY_PICKER__
                if (typeof picker?.pick !== 'function') reason = 'directory-unavailable'
                else {
                  savingFile = true
                  try {
                    const selected = await picker.pick()
                    if (selected === null) status = 'cancelled'
                    else if (typeof selected === 'string' && selected.length <= 4096 && selected && !/[\p{Cc}]/u.test(selected)) {
                      directory = selected
                      status = 'saved'
                    }
                  } catch { /* Report picker failures the same way as other native failures. */ }
                  finally { savingFile = false }
                }
              } else if (item) {
                try {
                  const result = await saveWorkbenchFile(item)
                  if (result.status === 'saved' || result.status === 'cancelled') status = result.status
                } catch { /* Report a native failure to the export page. */ }
              }
              const resultSignal = directory ? lifetime.signal : AbortSignal.any([lifetime.signal, AbortSignal.timeout(5000)])
              await wechatWorkbenchRequest('/native-save/result', resultSignal, { requestId, status, directory, reason })
            } catch {
              // Control requests resume after the local DSH connection becomes available.
            } finally {
              polling = false
            }
          }
          const timer = window.setInterval(() => { void poll() }, 750)
          return () => { lifetime.abort(); window.clearInterval(timer) }
        })

        function WorkbenchEntry({ wide }: { wide: boolean }) {
          const [error, setError] = useState('')
          return h('div', { className: 'wxwb-sidebar-entry', 'data-wide': wide ? '' : undefined },
            h('style', null, wechatWorkbenchSidebarCss),
            h('button', {
              type: 'button',
              className: 'wxwb-sidebar-button',
              title: error || wechatWorkbenchTitle,
              'aria-label': wechatWorkbenchTitle,
              onClick() {
                try {
                  context.sidebarRight.openTab(wechatWorkbenchTab)
                  setError('')
                } catch {
                  setError('请先打开一个 DSH 会话。')
                }
              },
            }, wide ? wechatWorkbenchTitle : '微信'),
            error && wide ? h('p', { className: 'wxwb-sidebar-error', role: 'status' }, error) : null)
        }

        async function embeddedWorkbenchUrl(origin: string, signal: AbortSignal) {
          const embeddedUrl = new URL('/history', origin)
          embeddedUrl.hash = 'dsh-workbench-panel'
          if (!context.fileActions.canSaveAs) return embeddedUrl.href
          try {
            const reply = wechatWorkbenchRecord(await wechatWorkbenchRequest('/native-save/session', signal, {}))
            if (typeof reply?.grant === 'string' && /^[a-f0-9]{64}$/.test(reply.grant)
                && (reply.url === undefined || wechatWorkbenchServiceUrl(reply.url) === origin)) {
              embeddedUrl.hash += '=' + reply.grant
            }
          } catch {
            // The web workbench also supports export links for the system browser.
          }
          return embeddedUrl.href
        }

        function WorkbenchTab(props?: { sessionId?: string }) {
          const [state, setState] = useState<WechatWorkbenchSnapshot | undefined>(undefined)
          const [port, setPort] = useState('')
          const [connectionError, setConnectionError] = useState<string | undefined>(undefined)
          const [actionError, setActionError] = useState<string | undefined>(undefined)
          const [action, setAction] = useState<'start' | 'stop' | undefined>(undefined)
          const [frame, setFrame] = useState<{ origin: string; src: string } | undefined>(undefined)
          const [showLogs, setShowLogs] = useState(false)
          const [logRevision, setLogRevision] = useState(0)
          const [logs, setLogs] = useState<WechatWorkbenchLogs | undefined>(undefined)
          const [logError, setLogError] = useState('')
          const [loadingLogs, setLoadingLogs] = useState(false)
          const [panelError, setPanelError] = useState<WechatWorkbenchLog | undefined>(undefined)
          const iframe = useRef<HTMLIFrameElement | null>(null)
          const editedPort = useRef(false)
          const inFlight = useRef(false)
          const generation = useRef(0)

          function showSnapshot(next: WechatWorkbenchSnapshot) {
            setState(next)
            if (next.status === 'running') setShowLogs(false)
            if (!editedPort.current) setPort(String(next.requestedPort))
          }

          function requestFailure(operation: string, error: unknown) {
            const message = wechatWorkbenchError(error)
            setPanelError({ timestamp: new Date().toISOString(), level: 'error', source: 'panel', message: operation + ' · ' + message })
            return message
          }

          useEffect(() => {
            const lifetime = new AbortController()
            let pending = false
            async function poll() {
              if (pending || inFlight.current || lifetime.signal.aborted) return
              pending = true
              const revision = generation.current
              try {
                const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(4500)])
                const next = wechatWorkbenchSnapshot(await wechatWorkbenchRequest('/status', signal))
                if (!next) throw new Error('服务状态响应格式不正确。')
                if (lifetime.signal.aborted || generation.current !== revision) return
                showSnapshot(next)
                setConnectionError(undefined)
              } catch (error) {
                if (!lifetime.signal.aborted && generation.current === revision) {
                  setConnectionError(requestFailure('读取服务状态失败', error))
                }
              } finally {
                pending = false
              }
            }
            void poll()
            const timer = window.setInterval(() => { void poll() }, 2000)
            return () => { lifetime.abort(); window.clearInterval(timer) }
          }, [])

          async function control(command: 'start' | 'stop') {
            if (inFlight.current) return
            const requestedPort = Number(port)
            if (command === 'start' && (!/^\d{1,5}$/.test(port) || requestedPort > 65535)) {
              setActionError('端口须为 0–65535 的整数。0 表示使用空闲端口。')
              return
            }
            inFlight.current = true
            generation.current++
            setAction(command)
            setActionError(undefined)
            try {
              const body = command === 'start' ? { port: requestedPort } : {}
              const next = wechatWorkbenchSnapshot(await wechatWorkbenchRequest('/' + command, AbortSignal.timeout(60_000), body))
              if (!next) throw new Error('操作完成，但未收到有效的服务状态。')
              if (next.status !== 'failed') editedPort.current = false
              showSnapshot(next)
              setConnectionError(undefined)
            } catch (error) {
              setActionError(requestFailure(command === 'start' ? '启动请求失败' : '停止请求失败', error))
            } finally {
              inFlight.current = false
              setAction(undefined)
            }
          }

          const origin = state?.status === 'running' && state.checks.listenerReady ? state.url : undefined
          const status = action === 'start' ? 'starting' : action === 'stop' ? 'stopping' : state?.status
          const details = actionError ?? connectionError ?? state?.error
          useEffect(() => {
            if (!showLogs) return
            const lifetime = new AbortController()
            const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(5000)])
            setLoadingLogs(true)
            setLogError('')
            void wechatWorkbenchRequest('/logs', signal).then(wechatWorkbenchLogs).then(result => {
              if (!lifetime.signal.aborted) setLogs(result)
            }).catch(error => {
              if (!lifetime.signal.aborted) setLogError(wechatWorkbenchError(error))
            }).finally(() => {
              if (!lifetime.signal.aborted) setLoadingLogs(false)
            })
            return () => lifetime.abort()
          }, [showLogs, logRevision, status])

          useEffect(() => {
            if (!origin) {
              setFrame(undefined)
              return
            }
            const lifetime = new AbortController()
            const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(5000)])
            void embeddedWorkbenchUrl(origin, signal).then((src) => {
              if (!lifetime.signal.aborted) setFrame({ origin, src })
            })
            return () => lifetime.abort()
          }, [origin])

          function sendFrameState() {
            if (!origin || !state) return
            iframe.current?.contentWindow?.postMessage({
              type: 'wechat-workbench:state',
              status: status === 'stopping' ? 'stopping' : 'running',
              requestedPort: state.requestedPort,
              url: origin,
              error: details,
            }, origin)
          }

          useEffect(() => {
            if (!origin || frame?.origin !== origin) return
            function receive(event: MessageEvent) {
              if (event.origin !== origin || event.source !== iframe.current?.contentWindow) return
              const data = wechatWorkbenchRecord(event.data)
              const type = data?.type
              if (type === 'wechat-workbench:letter' && data) {
                const { requestId } = data
                const payload = wechatWorkbenchRecord(data.payload)
                if (typeof requestId !== 'string' || requestId.length > 80 || !payload) return
                const target = iframe.current!.contentWindow!
                const reply = { type: 'wechat-workbench:letter-result', requestId }
                const request = async () => {
                  if (payload.action !== 'export') {
                    return wechatWorkbenchRequest('/letter', AbortSignal.timeout(60000), payload)
                  }
                  const { id, file } = payload
                  if (typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id)
                      || !(file instanceof Blob) || file.type !== 'application/x-ndjson') {
                    throw new Error('来信日志格式无效')
                  }
                  return context.fileActions.save({
                    url: wechatWorkbenchPath + '/letter', name: 'year-end-letter-' + id + '.jsonl',
                    read: async () => file,
                  }, context.fileActions.canSaveAs ? 'saveAs' : 'download')
                }
                void request().then(
                  result => target.postMessage({ ...reply, result }, event.origin),
                  error => target.postMessage({ ...reply, error: wechatWorkbenchError(error) }, event.origin),
                )
              }
              if (type === 'wechat-workbench:agent' && data) {
                const { requestId, action } = data
                const payload = wechatWorkbenchRecord(data.payload)
                if (typeof requestId !== 'string' || requestId.length > 80 || !payload) return
                const target = iframe.current!.contentWindow!
                const signal = AbortSignal.timeout(9000)
                let request: Promise<unknown>
                if (action === 'start') {
                  request = wechatWorkbenchRequest('/agent/runs', signal, { ...payload, sessionId: props?.sessionId })
                } else {
                  const { runId, after } = payload
                  if (typeof runId !== 'string' || !/^[0-9a-f]{32}$/.test(runId)) return
                  const path = '/agent/runs/' + runId
                  if (action === 'export') {
                    const { file } = payload
                    if (!(file instanceof Blob) || file.type !== 'application/x-ndjson') return
                    request = context.fileActions.save({
                      url: wechatWorkbenchPath + path,
                      name: 'agent-' + runId + '.jsonl',
                      read: async () => file,
                    }, context.fileActions.canSaveAs ? 'saveAs' : 'download').then(({ status }) => ({ runId, status }))
                  } else if (action === 'cancel') request = wechatWorkbenchRequest(path + '/cancel', signal, {})
                  else if (action === 'poll' && typeof after === 'number' && Number.isSafeInteger(after) && after >= 0) {
                    request = wechatWorkbenchRequest(path + '?after=' + after, signal)
                  } else return
                }
                const reply = { type: 'wechat-workbench:agent-result', requestId }
                void request.then(
                  result => target.postMessage({ ...reply, result }, event.origin),
                  error => target.postMessage({ ...reply, error: wechatWorkbenchError(error) }, event.origin),
                )
              }
              if (type === 'wechat-workbench:status') sendFrameState()
              if (type === 'wechat-workbench:stop') void control('stop')
            }
            window.addEventListener('message', receive)
            sendFrameState()
            return () => window.removeEventListener('message', receive)
          }, [frame, origin, status, state?.requestedPort, details, props?.sessionId])

          if (origin && frame?.origin === origin) {
            return h('div', { className: 'wxwb-frame' },
              h('style', null, wechatWorkbenchCss),
              h('iframe', { ref: iframe, className: 'wxwb-frame', src: frame.src, title: wechatWorkbenchTitle,
                allow: 'clipboard-write',
                sandbox: 'allow-scripts allow-forms allow-same-origin allow-popups allow-popups-to-escape-sandbox',
                onLoad: sendFrameState,
              }))
          }

          const busy = status === 'starting' || status === 'stopping' || Boolean(origin)
          const statusText = connectionError ? '状态暂不可读' : origin ? '正在加载工作台'
            : status ? wechatWorkbenchMessages[status] : '正在读取状态'

          function logPanel() {
            const sources = { panel: '控制页', plugin: '工作台插件', server: '本机服务' }
            const items = logs?.items.slice() ?? []
            if (panelError) {
              items.push(panelError)
              items.sort((a, b) => b.timestamp.localeCompare(a.timestamp))
            }
            return h('section', { className: 'wxwb-card', 'aria-label': '运行日志', 'aria-busy': loadingLogs },
              h('div', { className: 'wxwb-row' },
                h('button', { type: 'button', className: 'wxwb-log-link', onClick: () => setShowLogs(false) }, '返回服务控制'),
                h('button', { type: 'button', className: 'wxwb-button', disabled: loadingLogs,
                  onClick: () => setLogRevision(logRevision + 1) }, loadingLogs ? '刷新中…' : '刷新日志')),
              logError ? h('p', { className: 'wxwb-error', role: 'alert' }, '无法更新日志。' + logError,
                h('br', null), '服务日志默认位置为 %LOCALAPPDATA%\\wechat-bot\\dsh-workbench\\logs\\server.log') : null,
              logs?.error ? h('p', { className: 'wxwb-error', role: 'alert' }, logs.error) : null,
              logError && state?.error ? h('p', { className: 'wxwb-error' }, state.error) : null,
              !items.length && logs && !loadingLogs && !logs.error && !logError
                ? h('p', { className: 'wxwb-subtle' }, '暂无运行日志。') : null,
              h('ol', { className: 'wxwb-log-list' }, ...items.map((item, index) => {
                const failed = item.level === 'error' || item.level === 'critical'
                return h('li', { key: item.timestamp + '-' + index },
                  h('div', { className: 'wxwb-log-meta' },
                    h('time', { dateTime: item.timestamp }, new Date(item.timestamp).toLocaleString('zh-CN', { hour12: false })),
                    h('span', null, sources[item.source]),
                    h('span', { className: 'wxwb-log-level' + (failed ? ' wxwb-error' : ''), 'data-level': item.level },
                      failed ? '错误' : item.level === 'warning' ? '警告' : '信息')),
                  h('p', null, item.message))
              })))
          }

          const pageTitle = showLogs ? '运行日志' : '服务控制'
          return h('div', { className: 'wxwb-shell' },
            h('style', null, wechatWorkbenchCss),
            h('nav', { className: 'wxwb-nav', 'aria-label': '工作台导航' },
              h('div', { className: 'wxwb-brand' }, wechatWorkbenchTitle),
              ...wechatWorkbenchNavigation.map(({ label, items }) => h('section', { className: 'wxwb-nav-group', key: label },
                h('p', null, label),
                ...items.map(item => item === '服务控制' || item === '运行日志'
                  ? h('button', { key: item, className: 'wxwb-nav-item', type: 'button',
                      'aria-current': item === pageTitle ? 'page' : undefined, onClick: () => setShowLogs(item === '运行日志') }, item)
                  : h('span', { key: item, className: 'wxwb-nav-item', role: 'link', 'aria-disabled': true }, item))))),
            h('main', { className: 'wxwb-panel', 'aria-labelledby': 'wxwb-service-title' },
              h('div', { className: 'wxwb-body' },
                h('h1', { id: 'wxwb-service-title' }, pageTitle),
                showLogs ? logPanel() : h('section', { className: 'wxwb-card', 'aria-label': '本机服务' },
                  h('div', { className: 'wxwb-row' },
                    h('h2', null, '本机服务'),
                    h('span', { className: 'wxwb-status', role: 'status' },
                      h('span', { className: 'wxwb-dot' + (status === 'failed' ? ' wxwb-dot--failed' : ''), 'aria-hidden': 'true' }),
                      statusText)),
                  h('div', { className: 'wxwb-row' },
                    h('label', { className: 'wxwb-input' }, '监听端口',
                      h('input', { type: 'number', min: 0, max: 65535, step: 1, value: port,
                        disabled: !state || busy || Boolean(connectionError),
                        onChange: (event: { currentTarget: { value: string } }) => {
                          editedPort.current = true
                          setActionError(undefined)
                          setPort(event.currentTarget.value)
                        },
                      })),
                    h('button', {
                      type: 'button', role: 'switch', 'aria-checked': status === 'starting' || Boolean(origin),
                      'aria-label': '微信工作台服务', className: 'wxwb-button',
                      disabled: !state || busy || Boolean(connectionError),
                      onClick: () => { void control('start') },
                    }, h('span', { className: 'wxwb-switch-track', 'aria-hidden': 'true' }), busy ? statusText : '启动服务')),
                  h('div', { className: 'wxwb-row' },
                    details ? h('p', { role: 'alert', className: 'wxwb-error' }, details)
                      : h('p', { className: 'wxwb-subtle' }, '服务启动后可浏览聊天记录和朋友圈。'),
                    h('button', { type: 'button', className: 'wxwb-log-link', onClick: () => setShowLogs(true) }, '查看运行日志'))))))
        }
      },
    }
  },
})
