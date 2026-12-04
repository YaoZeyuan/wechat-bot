const launchMarker = '#dsh-workbench'
const storageKey = 'wechat-workbench:dsh-embedded'

export let isDshWorkbench = false

export const dshExportGuidance = '打开 DSH 侧栏的「微信工作台」，在「导出取件」中保存文件。'

export function initializeDshWorkbench() {
  const url = new URL(window.location.href)
  const launchedInDsh = url.hash === launchMarker
  isDshWorkbench = launchedInDsh
  try {
    if (launchedInDsh) window.sessionStorage.setItem(storageKey, '1')
    else isDshWorkbench = window.sessionStorage.getItem(storageKey) === '1'
  } catch {
    // A browser that blocks session storage can still use the current launch marker.
  }
  if (launchedInDsh) {
    // The toolbar's external-open action needs the same address without the launch marker.
    url.hash = ''
    window.history.replaceState(window.history.state, '', url)
  }
}
