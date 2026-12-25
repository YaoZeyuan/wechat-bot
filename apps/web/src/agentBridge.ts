import { requestDshService, watchDshService } from './dshService'

export type AgentInput = {
  accountRef: string
  groupId: string
  memberId: string
  memberName: string
  text: string
  quotedMessageId?: string
}
export type AgentEvent = {
  seq: number
  phase: string
  summary: string
  details?: unknown
  comparison?: { before: number; after: number }
  durationMs?: number
  tool?: string
}
export type AgentSnapshot = {
  runId: string
  status: 'running' | 'completed' | 'cancelled' | 'failed'
  events: AgentEvent[]
  reply?: string
  error?: string
  queried: boolean
}

type Run = { runId: string }
type AgentActions = {
  start: [AgentInput, Run]
  poll: [Run & { after: number }, AgentSnapshot]
  cancel: [Run, Run]
  export: [Run & { file: Blob }, Run & { status: 'saved' | 'requested' | 'cancelled' }]
}

// Only the service status probe goes to '*'. Pin the verified parent origin
// before sending anything containing a member, message or run ID.
let hostOrigin = ''
export function requestAgent<A extends keyof AgentActions>(
  action: A,
  payload: AgentActions[A][0],
): Promise<AgentActions[A][1]> {
  return requestPanel<AgentActions[A][1]>({ type: 'wechat-workbench:agent', action, payload }, action === 'export' ? 180000 : 10000)
    .then(result => {
      if (!result || typeof result.runId !== 'string' || !/^[a-f0-9]{32}$/.test(result.runId)
          || ('runId' in payload && result.runId !== payload.runId)
          || (action === 'export' && (!('status' in result) || !['saved', 'requested', 'cancelled'].includes(result.status)))
          || (action === 'poll' && (!('events' in result) || !Array.isArray(result.events)
            || !['running', 'completed', 'cancelled', 'failed'].includes(result.status)))) {
        throw new Error('DSH 返回的调试数据无效。')
      }
      return result
    })
}

export function requestPanel<T>(
  envelope: { type: 'wechat-workbench:agent' | 'wechat-workbench:letter'; action?: string; payload: object },
  timeoutMs: number, signal?: AbortSignal,
): Promise<T> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted()
    const requestId = crypto.randomUUID()
    const parent = window.parent
    let stopWatching: (() => void) | undefined
    const timeout = window.setTimeout(() => {
      cleanup()
      reject(new Error('DSH 工作台响应超时，请检查插件连接。'))
    }, timeoutMs)
    function abort() {
      cleanup()
      reject(signal?.reason)
    }
    signal?.addEventListener('abort', abort, { once: true })
    function cleanup() {
      window.clearTimeout(timeout)
      stopWatching?.()
      signal?.removeEventListener('abort', abort)
      window.removeEventListener('message', receive)
    }
    function receive(event: MessageEvent) {
      if (event.source !== parent || event.origin !== hostOrigin) return
      const message = event.data
      if (message?.type !== envelope.type + '-result' || message.requestId !== requestId) return
      cleanup()
      if (message.error) return reject(new Error(String(message.error)))
      resolve(message.result)
    }
    function send() {
      stopWatching?.()
      window.addEventListener('message', receive)
      try {
        parent.postMessage({ ...envelope, requestId }, hostOrigin)
      } catch (error) {
        cleanup()
        reject(error)
      }
    }
    if (hostOrigin) return send()
    stopWatching = watchDshService((_, origin) => {
      hostOrigin = origin
      send()
    })
    requestDshService('status')
  })
}
