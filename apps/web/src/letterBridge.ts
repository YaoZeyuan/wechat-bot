import { requestPanel } from './agentBridge'
import { isDshWorkbenchPanel } from './dshWorkbench'

export type LetterScope = { year: number; excluded: string[]; scopeToken: string }
export type LetterPreview = {
  model: string; until: number; scopeToken: string
  sessions: Array<{ id: string; name: string; kind: 'group' | 'private' }>
}
export type LetterQueue = {
  total: number; queued: number; running: number; succeeded: number; failed: number; cancelled: number
  active: number; queueDepth: number; limit: number
}
export type LetterReadingProgress = {
  total: number; completed: number; active: number; queued: number; failed: number
  limit: number; max: number; retryAfterMs?: number
}
export type SessionCoverage = {
  name: string; status: 'pending' | 'running' | 'completed' | 'failed'
  unknown: number; placeholders: number; indexed: number; error?: string
}
export type LetterTask = {
  id: string
  year: number
  model: string
  status: 'running' | 'paused' | 'completed' | 'failed'
  stage: string
  updatedAt: number
  startedAt: number
  scopeCount: number
  excludedCount: number
  batches: number
  read: number
  scanned: number
  indexed: number
  totalBatches: number
  scannedSessions: number
  currentSession?: number
  selectedCount?: number
  elapsedMs?: number
  queue?: LetterQueue
  lookup?: LetterQueue
  reading?: LetterReadingProgress
  recentRate?: number
  sampled?: boolean
  localFallback?: boolean
  months: number[]
  gaps: string[]
  error?: string
  letter?: string
  refs?: string[]
  coverage?: Record<string, number>
}
export type LetterNote = {
  kind: 'scene' | 'theme' | 'plan' | 'withdrawn' | 'draft' | 'revise' | 'final' | 'read' | 'review'
  title: string; text: string; refs: string[]; next?: string
}
type Entry = { seq: number; time: number; label: string; ref?: string }
type Profile = { currentRemark?: string; nickname?: string; currentGroupNickname?: string }
export type LetterSource = {
  sessionId: string; messageId: string; time: number; mine: boolean; text: string; author?: string; source: string
  conversation: { title?: string; kind: string; currentRemark?: string; peer?: string }
  people: Record<string, Profile>
}
export type LetterEvent = Entry & (
  | { type: 'note'; data: LetterNote }
  | { type: 'trace'; data: unknown }
  | { type: 'source'; data: LetterSource }
  | { type: 'coverage'; data: SessionCoverage }
)
export type LetterPage = { task: LetterTask; events: LetterEvent[]; hasPrevious: boolean; hasMore: boolean }
type TaskId = { id: string }
type Actions = {
  preview: [{ year: number }, LetterPreview]
  sample: [LetterScope, { sample: unknown }]
  start: [LetterScope & { model: string }, TaskId]
  list: [Record<string, never>, { items: LetterTask[] }]
  detail: [TaskId & { after?: number; before?: number; limit?: number; type: LetterEvent['type']; ref?: string; status?: 'failed' }, LetterPage]
  resume: [TaskId, TaskId]
  pause: [TaskId, TaskId]
  export: [TaskId & { file: Blob }, { status: 'saved' | 'requested' | 'cancelled' }]
}

export function requestLetter<A extends keyof Actions>(
  accountRef: string, action: A, input: Actions[A][0], signal?: AbortSignal,
): Promise<Actions[A][1]> {
  if (!isDshWorkbenchPanel || !accountRef) return Promise.reject(new Error('请从 DSH 工作台打开岁末来信并选择账号。'))
  const payload = { ...input, action, accountRef }
  return requestPanel<Actions[A][1]>({ type: 'wechat-workbench:letter', payload },
    action === 'export' ? 180000 : 60000, signal)
    .then(result => {
      if (!result || ('id' in input && 'id' in result && input.id !== result.id)
          || (action === 'list' && (!('items' in result) || !Array.isArray(result.items)))
          || (action === 'preview' && (!('sessions' in result) || !Array.isArray(result.sessions)))
          || (action === 'detail' && (!('task' in result) || !('id' in input) || result.task?.id !== input.id || !Array.isArray(result.events)))) {
        throw new Error('DSH 返回的岁末来信数据无效，请刷新后重试。')
      }
      return result
    })
}

export const letterStatus = { running: '写作中', paused: '已暂停', failed: '已中断', completed: '已成信' }
export const dateTime = (time: number) => new Date(time).toLocaleString('zh-CN', { hour12: false })
export const errorText = (error: unknown) => error instanceof Error ? error.message : String(error)
