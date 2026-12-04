type WechatWorkbenchStatus = 'stopped' | 'starting' | 'running' | 'stopping' | 'failed'

interface WechatWorkbenchSnapshot {
  status: WechatWorkbenchStatus
  requestedPort: number
  url?: string
  error?: string
  checks: { listenerReady: boolean }
}

interface WechatWorkbenchExport {
  id: string
  title: string
  format: 'TXT' | 'HTML · ZIP' | 'Markdown' | 'CSV'
  extension: 'txt' | 'zip' | 'md' | 'csv'
  filename?: string
}

interface WechatWorkbenchContext {
  slots: {
    inject(name: 'main' | 'sidebar.footer.action', register: () => () => void): void
    register(
      options: { name: 'main'; key: string } | { name: 'sidebar.footer.action'; id: string },
      component: (props: { wide: boolean }) => unknown,
    ): () => void
  }
  layout: { selectPanel(id: string | null): void }
  sidebarRight: { openTab(kind: 'browser', options: { params: { url: string } }): void }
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

const wechatWorkbenchPanelId = 'wechat-workbench'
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
    throw new Error(typeof error === 'string' ? error : 'DSH 插件接口暂不可用。')
  }
  return payload
}

function wechatWorkbenchExports(value: unknown): WechatWorkbenchExport[] {
  const items = wechatWorkbenchRecord(value)?.items
  if (!Array.isArray(items)) throw new Error('导出记录响应格式不正确。')
  return items.flatMap((item) => {
    const record = wechatWorkbenchRecord(item)
    if (!record || typeof record.id !== 'string' || !/^[a-f0-9]{32}$/.test(record.id)
        || typeof record.title !== 'string' || typeof record.format !== 'string'
        || !Object.hasOwn(wechatWorkbenchFormats, record.format)) return []
    const format = wechatWorkbenchFormats[record.format as keyof typeof wechatWorkbenchFormats]
    if (record.extension !== format.extension) return []
    return [{ id: record.id, title: record.title, ...format,
      filename: format.extension === 'csv' && typeof record.filename === 'string' ? record.filename : undefined }]
  })
}

const wechatWorkbenchCss = `
.wxwb-panel{--wxwb-canvas:#141919;--wxwb-surface:#1b2322;--wxwb-border:#3a4b44;--wxwb-text:#e9f2ef;--wxwb-muted:#a1b8b0;--wxwb-accent:#8fe2bb;--wxwb-on-accent:#112c20;--wxwb-error:#ffb9ae;box-sizing:border-box;height:100%;overflow:auto;background:var(--wxwb-canvas);color:var(--wxwb-text);padding:calc(var(--dsh-frame-top-clearance,0px) + 24px) 28px 36px;font-family:inherit;font-size:14px;line-height:1.5}
.wxwb-body{max-width:940px;margin:0 auto;display:grid;gap:18px}
.wxwb-panel h1,.wxwb-panel h2,.wxwb-panel p,.wxwb-panel dl{margin:0}
.wxwb-panel h1{font-size:26px;line-height:1.25;font-weight:700}
.wxwb-panel h2{font-size:17px;font-weight:650}
.wxwb-card{min-width:0;background:var(--wxwb-surface);border:1px solid var(--wxwb-border);border-radius:18px;padding:18px 20px;display:grid;gap:14px}
.wxwb-row{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px}
.wxwb-actions{display:flex;align-items:center;flex-wrap:wrap;gap:8px}
.wxwb-panel button,.wxwb-panel input{font:inherit}
.wxwb-button{display:inline-flex;align-items:center;justify-content:center;gap:8px;border:1px solid var(--wxwb-border);border-radius:9px;min-height:38px;padding:6px 12px;color:var(--wxwb-text);background:var(--wxwb-canvas);font-weight:600;cursor:pointer}
.wxwb-button:not(:disabled):hover{border-color:var(--wxwb-accent)}
.wxwb-button--primary{color:var(--wxwb-on-accent);background:var(--wxwb-accent);border-color:var(--wxwb-accent)}
.wxwb-button:focus-visible,.wxwb-panel input:focus-visible{outline:2px solid var(--wxwb-accent);outline-offset:2px}
.wxwb-button:disabled{opacity:.48;cursor:default}
.wxwb-switch-track{position:relative;width:34px;height:19px;border-radius:12px;background:var(--wxwb-border)}
.wxwb-switch-track::after{content:"";position:absolute;left:3px;top:3px;width:13px;height:13px;border-radius:50%;background:var(--wxwb-text)}
.wxwb-button[aria-checked="true"] .wxwb-switch-track{background:var(--wxwb-accent)}
.wxwb-button[aria-checked="true"] .wxwb-switch-track::after{left:18px;background:var(--wxwb-on-accent)}
.wxwb-dot{width:9px;height:9px;border-radius:50%;background:var(--wxwb-muted)}
.wxwb-dot--running{background:var(--wxwb-accent)}
.wxwb-dot--failed{background:var(--wxwb-error)}
.wxwb-status{display:inline-flex;align-items:center;gap:7px;font-weight:600}
.wxwb-input{display:inline-flex;align-items:center;gap:8px}
.wxwb-input input{color:var(--wxwb-text);background:var(--wxwb-canvas);border:1px solid var(--wxwb-border);border-radius:8px;padding:7px 9px;max-width:108px}
.wxwb-subtle{color:var(--wxwb-muted);line-height:1.55}
.wxwb-address{overflow-wrap:anywhere}
.wxwb-error{color:var(--wxwb-error)}
.wxwb-validation{display:grid;gap:9px;line-height:1.5}
.wxwb-validator{display:grid;grid-template-columns:126px minmax(0,1fr);gap:10px;border-top:1px solid var(--wxwb-border);padding-top:9px}
.wxwb-panel dd{margin:0}
.wxwb-exports{list-style:none;padding:0;margin:0;display:grid;gap:8px}
.wxwb-exports li{border-top:1px solid var(--wxwb-border);padding-top:8px}
.wxwb-exports strong{overflow-wrap:anywhere}
@media(max-width:620px){.wxwb-panel{padding-right:14px;padding-left:14px}.wxwb-card{padding:14px}.wxwb-validator{grid-template-columns:minmax(0,1fr);gap:2px}}
`

function wechatWorkbenchError(error: unknown): string {
  return error instanceof Error && error.name !== 'AbortError' && error.name !== 'TimeoutError'
    ? error.message
    : '操作暂未完成，请刷新状态后重试。'
}

const wechatWorkbenchLoader = (window as Window & { __ModuleLoader__?: WechatWorkbenchLoader }).__ModuleLoader__
if (!wechatWorkbenchLoader) throw new Error('微信工作台需要在 DSH 客户端内打开。')

wechatWorkbenchLoader.load({
  id: 'dsh-wechat-workbench-desktop',
  factory(require) {
    const { createElement: h, useEffect, useRef, useState } = require('react') as WechatWorkbenchReact

    return {
      inject: ['layout', 'slots', 'sidebarRight', 'fileActions'],
      apply(context) {
        let openingWorkbench = false
        let browserError: string | undefined
        let disposed = false
        context.slots.inject('main', () => {
          disposed = false
          const dispose = context.slots.register({ name: 'main', key: wechatWorkbenchPanelId }, WorkbenchPanel)
          return () => { disposed = true; dispose() }
        })
        context.slots.inject('sidebar.footer.action', () => context.slots.register({
          name: 'sidebar.footer.action', id: wechatWorkbenchPanelId,
        }, ({ wide }) => h('button', {
          type: 'button',
          title: '微信工作台',
          'aria-label': '微信工作台',
          onClick: () => context.layout.selectPanel(wechatWorkbenchPanelId),
          style: {
            display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
            boxSizing: 'border-box', minHeight: '26px', padding: wide ? '3px 9px' : '3px 6px',
            marginInlineStart: wide ? '6px' : undefined, borderRadius: '7px',
            backgroundColor: 'light-dark(#e8f5ee, #233b30)',
            border: '1px solid light-dark(#a6c9b6, #557c66)',
            color: 'light-dark(#245540, #bcf0d2)',
            font: 'inherit', fontWeight: 600, lineHeight: '1.2', whiteSpace: 'nowrap', cursor: 'pointer',
          },
        }, wide ? '微信工作台' : '微信')))

        async function openEmbeddedWorkbench(url: string) {
          if (openingWorkbench) return
          openingWorkbench = true
          browserError = undefined
          try {
            const embeddedUrl = new URL(url)
            embeddedUrl.hash = 'dsh-workbench'
            context.layout.selectPanel(null)
            // The foreground session mounts its sidebar after the global panel closes.
            for (let attempt = 0; attempt < 12; attempt++) {
              await new Promise<void>((resolve) => window.setTimeout(resolve, 75))
              if (disposed) return
              try {
                context.sidebarRight.openTab('browser', { params: { url: embeddedUrl.href } })
                return
              } catch {
                // DSH needs a mounted foreground session before opening a sidebar tab.
              }
            }
            browserError = '请先打开一个 DSH 会话，并确认右侧浏览器可用，再重新打开内嵌工作台。'
            context.layout.selectPanel(wechatWorkbenchPanelId)
          } finally {
            openingWorkbench = false
          }
        }

        function WorkbenchPanel() {
          const [state, setState] = useState<WechatWorkbenchSnapshot | undefined>(undefined)
          const [port, setPort] = useState('')
          const [connectionError, setConnectionError] = useState<string | undefined>(undefined)
          const [actionError, setActionError] = useState<string | undefined>(browserError)
          const [action, setAction] = useState<'start' | 'stop' | undefined>(undefined)
          const [items, setItems] = useState<WechatWorkbenchExport[] | undefined>(undefined)
          const [fetchingExports, setFetchingExports] = useState(false)
          const [savingId, setSavingId] = useState<string | undefined>(undefined)
          const [exportNotice, setExportNotice] = useState<{ text: string; error?: boolean } | undefined>(undefined)
          const editedPort = useRef(false)
          const inFlight = useRef(false)
          const generation = useRef(0)
          const exportsRequest = useRef<AbortController | undefined>(undefined)

          function showSnapshot(next: WechatWorkbenchSnapshot) {
            setState(next)
            if (!editedPort.current) setPort(String(next.requestedPort))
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
                  setConnectionError(wechatWorkbenchError(error))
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
            browserError = undefined
            setAction(command)
            setActionError(undefined)
            try {
              const body = command === 'start' ? { port: requestedPort } : {}
              const next = wechatWorkbenchSnapshot(await wechatWorkbenchRequest('/' + command, AbortSignal.timeout(60000), body))
              if (!next) throw new Error('操作完成，但未收到有效的服务状态。')
              showSnapshot(next)
              if (next.status !== 'running') setItems(undefined)
            } catch (error) {
              setActionError(wechatWorkbenchError(error))
            } finally {
              inFlight.current = false
              setAction(undefined)
            }
          }

          async function refreshExports() {
            if (exportsRequest.current) return
            const request = new AbortController()
            exportsRequest.current = request
            setFetchingExports(true)
            setExportNotice(undefined)
            try {
              const signal = AbortSignal.any([request.signal, AbortSignal.timeout(8000)])
              const rows = wechatWorkbenchExports(await wechatWorkbenchRequest('/exports', signal))
              if (!request.signal.aborted) setItems(rows)
            } catch (error) {
              if (!request.signal.aborted) {
                setItems(undefined)
                setExportNotice({ text: wechatWorkbenchError(error), error: true })
              }
            } finally {
              if (exportsRequest.current === request) {
                exportsRequest.current = undefined
                setFetchingExports(false)
              }
            }
          }

          async function saveExport(item: WechatWorkbenchExport) {
            if (savingId) return
            setSavingId(item.id)
            setExportNotice(undefined)
            try {
              const download = new URL(wechatWorkbenchPath + '/exports/' + encodeURIComponent(item.id) + '/download', window.location.href)
              const name = item.filename ?? item.title.replace(new RegExp('\\.' + item.extension + '$', 'i'), '') + '.' + item.extension
              const result = await context.fileActions.save({
                url: download.href,
                name,
                async read(signal) {
                  const response = await fetch(download, { signal, credentials: 'same-origin', cache: 'no-store' })
                  if (!response.ok) throw new Error('读取导出文件失败，请刷新导出记录后重试。')
                  return response.blob()
                },
              }, context.fileActions.canSaveAs ? 'saveAs' : 'download')
              if (result.status === 'saved') setExportNotice({ text: '文件已保存。' })
              if (result.status === 'requested') setExportNotice({ text: '已交给浏览器保存，请在下载列表里确认。' })
            } catch (error) {
              setExportNotice({ text: wechatWorkbenchError(error), error: true })
            } finally {
              setSavingId(undefined)
            }
          }

          const status = action === 'start' ? 'starting' : action === 'stop' ? 'stopping' : state?.status
          const running = status === 'running'
          const ready = Boolean(running && state?.checks.listenerReady && state.url && !connectionError)
          useEffect(() => {
            if (!ready) {
              setFetchingExports(false)
              return
            }
            void refreshExports()
            return () => {
              exportsRequest.current?.abort()
              exportsRequest.current = undefined
            }
          }, [ready, state?.url])
          const busy = status === 'starting' || status === 'stopping'
          const statusText = connectionError ? '状态暂不可读' : status ? wechatWorkbenchMessages[status] : '正在读取状态'
          const details = actionError ?? connectionError ?? state?.error
          const command = running ? 'stop' : 'start'
          const validation = (title: string, detail: string) => h('div', { className: 'wxwb-validator', key: title },
            h('dt', null, title), h('dd', { className: 'wxwb-subtle' }, detail))

          return h('section', { className: 'wxwb-panel', 'aria-label': '微信工作台控制面板' },
            h('style', null, wechatWorkbenchCss),
            h('div', { className: 'wxwb-body' },
              h('h1', null, '微信工作台'),
              h('section', { className: 'wxwb-card', 'aria-labelledby': 'wxwb-service-title' },
                h('div', { className: 'wxwb-row' },
                  h('h2', { id: 'wxwb-service-title' }, '服务控制'),
                  h('span', { className: 'wxwb-status', role: 'status' },
                    h('span', { className: 'wxwb-dot' + (ready ? ' wxwb-dot--running' : status === 'failed' ? ' wxwb-dot--failed' : ''), 'aria-hidden': 'true' }),
                    statusText)),
                h('div', { className: 'wxwb-row' },
                  h('label', { className: 'wxwb-input' }, '监听端口',
                    h('input', { type: 'number', min: 0, max: 65535, step: 1, value: port,
                      disabled: !state || busy || running || Boolean(connectionError),
                      onChange: (event: { currentTarget: { value: string } }) => {
                        editedPort.current = true
                        setActionError(undefined)
                        setPort(event.currentTarget.value)
                      },
                    })),
                  h('div', { className: 'wxwb-actions' },
                    h('button', {
                      type: 'button', role: 'switch', 'aria-checked': running || status === 'starting',
                      'aria-label': '微信工作台服务', className: 'wxwb-button',
                      disabled: !state || busy || Boolean(connectionError),
                      onClick: () => { void control(command) },
                    }, h('span', { className: 'wxwb-switch-track', 'aria-hidden': 'true' }),
                    busy ? statusText : running ? '停止服务' : '启动服务'),
                    h('button', { type: 'button', className: 'wxwb-button wxwb-button--primary', disabled: !ready,
                      onClick: () => { if (state?.url) void openEmbeddedWorkbench(state.url) },
                    }, '打开内嵌工作台'))),
                state?.url && ready ? h('p', { className: 'wxwb-subtle wxwb-address' }, '本机地址 ', state.url) : null,
                details ? h('p', { role: 'alert', className: 'wxwb-error' }, details) : null),
              h('section', { className: 'wxwb-card', 'aria-labelledby': 'wxwb-exports-title' },
                h('div', { className: 'wxwb-row' },
                  h('h2', { id: 'wxwb-exports-title' }, '导出取件'),
                  h('button', { type: 'button', className: 'wxwb-button', disabled: !ready || fetchingExports,
                    onClick: () => { void refreshExports() },
                  }, fetchingExports ? '正在读取' : '刷新导出记录')),
                ready && items?.length ? h('ul', { className: 'wxwb-exports' },
                  ...items.map((item) => h('li', { className: 'wxwb-row', key: item.id },
                    h('div', null, h('strong', null, item.title), h('p', { className: 'wxwb-subtle' }, item.format)),
                    h('button', { type: 'button', className: 'wxwb-button', disabled: Boolean(savingId),
                      onClick: () => { void saveExport(item) },
                    }, savingId === item.id ? '正在保存' : '保存文件'))))
                  : h('p', { className: 'wxwb-subtle', role: 'status' },
                      !ready ? '启动服务后可读取当前账号的导出记录。'
                        : exportNotice?.error ? '可刷新后重新读取导出记录。'
                        : items ? '当前账号暂无已完成的导出。' : '正在读取已完成的导出记录。'),
                exportNotice ? h('p', { role: exportNotice.error ? 'alert' : 'status',
                  className: exportNotice.error ? 'wxwb-error' : 'wxwb-subtle',
                }, exportNotice.text) : null),
              h('section', { className: 'wxwb-card', 'aria-labelledby': 'wxwb-validation-title' },
                h('h2', { id: 'wxwb-validation-title' }, '验证点'),
                h('dl', { className: 'wxwb-validation' },
                  validation('服务状态 · 自动', connectionError ? '状态暂不可读。'
                    : ready ? '本机监听和健康检查已通过。'
                    : status === 'stopped' ? '当前未运行。安装后应保持关闭，直到手动开启。' : statusText + '。'),
                  validation('内嵌浏览 · 人工', '启动后打开内嵌工作台，在 DSH 右侧选中已有账号和会话，核对聊天记录与图片。'),
                  validation('文件交付 · 人工', '内嵌工作台生成导出后，返回本面板，在「导出取件」选择「保存文件」。'),
                  validation('停止服务 · 人工', '关闭服务后确认状态变为已停止，内嵌入口随即不可用。')))))
        }
      },
    }
  },
})
