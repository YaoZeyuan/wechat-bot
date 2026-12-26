import { Worker } from 'node:worker_threads'
import type { ReaderState } from '../reader/reader-state.js'
import { ReaderError } from '../shared/input.js'
import type { AnnualBounds, AnnualSession } from './annual-export-worker.js'
import type { AnnualRankInput, AnnualRankMessage, AnnualRankPlan, RankShard } from './annual-rank-worker.js'

type Credentials = ReturnType<ReaderState['workerCredentials']>
type Start = (input: AnnualRankInput) => Worker
type Reply = Exclude<AnnualRankMessage, { type: 'error' }>
export type AnnualPreviewProgress = { checked: number; total: number; session_total: number }

const defaultStart: Start = input => new Worker(new URL('./annual-rank-worker.js', import.meta.url), { workerData: input })

function runWorker(input: AnnualRankInput, start: Start, signal: AbortSignal, abort: (error: unknown) => void,
                   receive: (message: Reply) => void) {
  signal.throwIfAborted()
  return new Promise<void>((resolve, reject) => {
    const worker = start(input)
    const stop = () => {
      // Exit is the completion boundary, including when SQLite is still unwinding.
      void worker.terminate().catch(reject)
    }
    worker.once('error', () => abort(new ReaderError(502, '本机统计线程已中断，请重新统计')))
    worker.once('exit', code => {
      signal.removeEventListener('abort', stop)
      if (signal.aborted) reject(signal.reason)
      else if (code !== 0) reject(new ReaderError(502, '本机统计线程已中断，请重新统计'))
      else resolve()
    })
    worker.on('message', (message: AnnualRankMessage) => {
      if (signal.aborted) return
      try {
        if (message.type === 'error') throw new ReaderError(502, message.message)
        receive(message)
      } catch (error) { abort(error) }
    })
    signal.addEventListener('abort', stop, { once: true })
    if (signal.aborted) stop()
  })
}

/** Count only owner messages with disjoint shards, sharing the supplied snapshot of account and dates. */
export async function runAnnualPreview(credentials: Credentials, bounds: AnnualBounds,
                                       onProgress: (progress: AnnualPreviewProgress) => void,
                                       signal: AbortSignal, start: Start = defaultStart) {
  const cancel = new AbortController()
  const active = AbortSignal.any([signal, cancel.signal])
  const abort = (error: unknown) => cancel.abort(error)
  const run = async (input: AnnualRankInput, receive: (message: Reply) => void) => {
    try { await runWorker(input, start, active, abort, receive) }
    catch (error) { abort(error); throw error }
  }

  let plan: AnnualRankPlan | undefined
  await run({ ...credentials, mode: 'plan' }, message => {
    if (message.type !== 'plan' || plan) throw new ReaderError(502, '本机统计范围无效，请重新统计')
    plan = message.plan
  })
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
  const range = { startSeconds: Math.ceil(bounds.start / 1000), endSeconds: Math.ceil(bounds.end / 1000), memberId }
  const parts = Array.from({ length: Math.min(2, shards.length) }, (_, lane) =>
    shards.filter((_, index) => index % 2 === lane))
  const runners = parts.map(async assigned => {
    try {
      const pending = new Set(assigned.map(({ shard }) => shard))
      await run({ ...credentials, mode: 'rank', range, shards: assigned, ordinarySessions, businessSessions }, message => {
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
    } catch (error) { abort(error); throw error }
  })
  await Promise.allSettled(runners)
  active.throwIfAborted()
  const ranked = sessions.map(session => ({ ...session, count: totals.get(session.id)! }))
    .filter(session => session.count > 0)
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh-CN') || a.id.localeCompare(b.id))
  return { ...progress, sessions: ranked }
}
