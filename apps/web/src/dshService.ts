import { isDshWorkbenchPanel } from './dshWorkbench'

export type DshServiceState = {
  status: 'running' | 'stopping'
  requestedPort: number
  url: string
  error?: string
}

function isWorkbenchHost(origin: string): boolean {
  return origin === 'dsh-app://app' || /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/.test(origin)
}

export function watchDshService(onState: (state: DshServiceState, hostOrigin: string) => void): () => void {
  if (!isDshWorkbenchPanel) return () => undefined
  const parent = window.parent
  const onMessage = (event: MessageEvent) => {
    if (event.source !== parent || !isWorkbenchHost(event.origin)) return
    const state = event.data
    if (!state || state.type !== 'wechat-workbench:state' || (state.status !== 'running' && state.status !== 'stopping')) return
    if (!Number.isInteger(state.requestedPort) || state.requestedPort < 0 || state.requestedPort > 65535) return
    if (state.url !== window.location.origin && state.url !== `${window.location.origin}/`) return
    if (state.error !== undefined && (typeof state.error !== 'string' || state.error.length > 1000)) return
    onState({ status: state.status, requestedPort: state.requestedPort, url: state.url, error: state.error }, event.origin)
  }
  window.addEventListener('message', onMessage)
  return () => window.removeEventListener('message', onMessage)
}

export function requestDshService(action: 'status' | 'stop') {
  if (isDshWorkbenchPanel) window.parent.postMessage({ type: `wechat-workbench:${action}` }, '*')
}
