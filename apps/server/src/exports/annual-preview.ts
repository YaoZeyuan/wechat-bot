import { fork, type ChildProcess } from 'node:child_process'
import type { SqlReadTraceEvent } from '../observability/sql-trace.js'
import type { ReaderState } from '../reader/reader-state.js'
import { ReaderError } from '../shared/input.js'
import type { AnnualBounds, AnnualSession } from './annual-export-worker.js'
import type { AnnualRankInput, AnnualRankMessage, AnnualRankPlan, RankShard } from './annual-rank-worker.js'
import { maxAnnualReadProcesses, reserveAnnualReadSlots } from './annual-read-slots.js'

type Credentials = ReturnType<ReaderState['workerCredentials']>
type Start = () => ChildProcess
type WorkerReply = Exclude<AnnualRankMessage, { type: 'error' }>
type Reply = Exclude<WorkerReply, { type: 'sql' }>
export type AnnualPreviewProgress = { checked: number; total: number; session_total: number }

const defaultStart: Start = () => {
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => !/^WECHAT_BOT_/i.test(name) && name.toUpperCase() !== 'NODE_OPTIONS'))
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1'
  return fork(new URL('./annual-rank-worker.js', import.meta.url), ['--annual-rank'], {
    execArgv: [], env, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], serialization: 'advanced',
  })
}

function runWorker(input: AnnualRankInput, start: Start, signal: AbortSignal, abort: (error: unknown) => void,
                   receive: (message: WorkerReply) => void) {
  signal.throwIfAborted()
  return new Promise<void>((resolve, reject) => {
    const child = start()
    const interrupted = () => new ReaderError(502, '本机统计进程已中断，请重新统计')
    const stop = () => {
      if (child.exitCode == null && child.signalCode == null) child.kill()
    }
    child.on('error', () => abort(interrupted()))
    // A failed spawn has no exit event. Close also waits for the IPC channel.
    child.once('close', code => {
      signal.removeEventListener('abort', stop)
      if (signal.aborted) reject(signal.reason)
      else if (code !== 0) reject(interrupted())
      else resolve()
    })
    child.on('message', (message: AnnualRankMessage) => {
      if (signal.aborted) return
      try {
        if (message.type === 'error') throw new ReaderError(502, message.message)
        receive(message)
      } catch (error) { abort(error) }
    })
    signal.addEventListener('abort', stop, { once: true })
    if (signal.aborted) {
      stop()
      return
    }
    try {
      child.send(input, error => { if (error) abort(interrupted()) })
    } catch { abort(interrupted()) }
  })
}

/** Count only owner messages with disjoint shards, sharing the supplied snapshot of account and dates. */
export async function runAnnualPreview(credentials: Credentials, bounds: AnnualBounds,
                                       onProgress: (progress: AnnualPreviewProgress) => void,
                                       signal: AbortSignal, start: Start = defaultStart,
                                       onSql?: (scope: string, event: SqlReadTraceEvent) => void) {
  const cancel = new AbortController()
  const active = AbortSignal.any([signal, cancel.signal])
  const abort = (error: unknown) => cancel.abort(error)
  const run = async (input: AnnualRankInput, scope: string, receive: (message: Reply) => void) => {
    try {
      await runWorker(onSql ? { ...input, traceSql: true } : input, start, active, abort, message => {
        if (message.type === 'sql') onSql?.(scope, message.event)
        else receive(message)
      })
    }
    catch (error) { abort(error); throw error }
  }

  let plan: AnnualRankPlan | undefined
  const discovery = await reserveAnnualReadSlots(1, active)
  try {
    await run({ ...credentials, mode: 'plan' }, 'plan', message => {
      if (message.type !== 'plan' || plan) throw new ReaderError(502, '本机统计范围无效，请重新统计')
      plan = message.plan
    })
  } finally {
    discovery.release()
  }
  active.throwIfAborted()
  if (!plan) throw new ReaderError(502, '未能获取本机会话和消息库，请重新统计')
  const { sessions, memberId, businessSessions } = plan
  const business = new Set(businessSessions)
  const ordinarySessions = sessions.map(({ id }) => id).filter(id => !business.has(id))
  const shards: RankShard[] = [
    ...(ordinarySessions.length ? plan.ordinary.map(shard => ({ shard, business: false })) : []),
    ...(businessSessions.length ? plan.business.map(shard => ({ shard, business: true })) : []),
  ]
  const totals = new Map(sessions.map(({ id }) => [id, 0]))
  const progress = { checked: 0, total: shards.length, session_total: sessions.length }
  onProgress({ ...progress })
  active.throwIfAborted()

  if (shards.length) {
    const slots = await reserveAnnualReadSlots(Math.min(maxAnnualReadProcesses, shards.length), active)
    try {
      const range = { startSeconds: Math.ceil(bounds.start / 1000), endSeconds: Math.ceil(bounds.end / 1000), memberId }
      const parts = Array.from({ length: slots.size }, (_, lane) =>
        shards.filter((_, index) => index % slots.size === lane))
      const runners = parts.map(async (assigned, lane) => {
        try {
          const pending = new Set(assigned.map(({ shard }) => shard))
          await run({ ...credentials, mode: 'rank', range, shards: assigned, ordinarySessions, businessSessions }, 'rank-' + (lane + 1), message => {
            if (message.type !== 'shard' || !pending.delete(message.shard) || !(message.counts instanceof Map)) {
              throw new ReaderError(502, '本机统计分库与请求不一致')
            }
            for (const [id, count] of message.counts) {
              const previous = totals.get(id)
              if (previous === undefined || !Number.isSafeInteger(count) || count < 0) {
                throw new ReaderError(502, '本机会话统计结果有误')
              }
              totals.set(id, previous + count)
            }
            progress.checked++
            onProgress({ ...progress })
          })
          if (pending.size) throw new ReaderError(502, '部分本地消息库未完成统计')
        } catch (error) {
          abort(error)
          throw error
        }
      })
      await Promise.allSettled(runners)
      active.throwIfAborted()
    } finally {
      slots.release()
    }
  }
  const ranked = sessions.map(session => ({ ...session, count: totals.get(session.id)! }))
    .filter(session => session.count > 0)
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh-CN') || a.id.localeCompare(b.id))
  return { ...progress, sessions: ranked }
}
