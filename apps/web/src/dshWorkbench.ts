const launchMarker = '#dsh-workbench'
const panelMarker = '#dsh-workbench-panel'
const storageKey = 'wechat-workbench:dsh-embedded'
const grantKey = 'wechat-workbench:dsh-save-grant'
const grantPattern = /^[a-f0-9]{64}$/
let saveGrant = ''

export let isDshWorkbench = false
export let isDshWorkbenchPanel = false
export let hasDshFileSave = false

export const dshExportGuidance = '可在「导出任务」中保存文件。'

export function initializeDshWorkbench() {
  const url = new URL(window.location.href)
  const inFrame = Boolean(window.parent && window.parent !== window)
  const marker = [panelMarker, launchMarker].find(value => url.hash === value || url.hash.startsWith(value + '='))
  const launchedInPanel = marker === panelMarker && inFrame
  const launchMode = launchedInPanel ? 'panel' : marker === launchMarker ? '1' : ''
  const launchGrant = marker ? url.hash.slice(marker.length + 1) : ''
  saveGrant = launchMode && grantPattern.test(launchGrant) ? launchGrant : ''
  isDshWorkbench = Boolean(launchMode)
  isDshWorkbenchPanel = launchedInPanel
  try {
    if (launchMode) {
      window.sessionStorage.setItem(storageKey, launchMode)
      window.sessionStorage.setItem(grantKey, saveGrant)
    } else if (!marker) {
      const savedMode = window.sessionStorage.getItem(storageKey)
      isDshWorkbenchPanel = savedMode === 'panel' && inFrame
      isDshWorkbench = savedMode === '1' || isDshWorkbenchPanel
      if (isDshWorkbench) {
        const savedGrant = window.sessionStorage.getItem(grantKey) ?? ''
        if (grantPattern.test(savedGrant)) saveGrant = savedGrant
      }
    }
  } catch {
    // A browser that blocks session storage can still use the current launch marker.
  }
  hasDshFileSave = Boolean(saveGrant)
  if (marker) {
    // The toolbar's external-open action needs the same address without the launch marker.
    url.hash = ''
    window.history.replaceState(window.history.state, '', url)
  }
}

export type DshSaveResult = { status: 'saved'; path?: string } | { status: 'cancelled' }

export async function requestDshFileSave(id: string, accountRef: string): Promise<DshSaveResult> {
  if (!saveGrant) throw new Error('当前页面无法打开 DSH 保存窗口。')
  if (!/^[a-f0-9]{32}$/.test(id) || !/^[a-f0-9]{24}$/.test(accountRef)) throw new Error('导出任务信息不完整。')
  const response = await fetch('/api/reader/exports/native-save', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Wechat-Workbench-Grant': saveGrant },
    credentials: 'omit', redirect: 'error', cache: 'no-store',
    body: JSON.stringify({ id, account_ref: accountRef }),
  })
  const result = await response.json().catch(() => null)
  if (response.ok && result?.status === 'saved') {
    return typeof result.path === 'string' && result.path ? { status: 'saved', path: result.path } : { status: 'saved' }
  }
  if (response.ok && result?.status === 'cancelled') return { status: 'cancelled' }
  throw new Error(typeof result?.detail === 'string' ? result.detail : '暂时无法打开 DSH 保存窗口。')
}

export async function requestDshDocs(page: 'project' | 'chat-history') {
  if (!saveGrant) throw new Error('请从 DSH 的「微信工作台」重新打开内嵌页面。')
  const endpoint = page === 'chat-history' ? '/api/workspace/docs/chat-history/open' : '/api/workspace/docs/open'
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'X-Wechat-Workbench-Grant': saveGrant },
    credentials: 'omit', redirect: 'error', cache: 'no-store',
  })
  if (response.status === 204) return
  const result = await response.json().catch(() => null)
  throw new Error(typeof result?.detail === 'string' ? result.detail : '无法打开系统浏览器，请复制链接后访问。')
}
