import { open, unlink } from 'node:fs/promises'
import { withSqlReadTrace, type SqlReadTraceEvent } from '../observability/sql-trace.js'
import { closeAllMessageConnections, SqlcipherReader, type CursorPosition, type MessageShardCoverage } from '../reader/sqlcipher-reader.js'
import { ReaderError } from '../shared/input.js'
import type { AnnualBounds, AnnualExportStep, AnnualSession, AnnualWorkerInput } from './annual-export-worker.js'
import { planGroupPositions, scanGroupShard, type PositionShard } from './annual-positions.js'
import {
  annualOwnWindowRows, annualRows, planAnnualOwnWindows, readAnnualGroupSeeds, locateAnnualGroupWindows, locateAnnualReferences,
  finishAnnualGroupPlan,
  type AnnualGroupSeeds, type AnnualPlanningStatus, type AnnualQueryEvent, type AnnualReadStrategy, type AnnualWindowPlan,
  type AnnualWindowSpan,
} from './annual-material.js'

type Destination = { path: string; planned: boolean; offset: number }
type Work = { index: number; session: AnnualSession; bounds: AnnualBounds }
export type SessionWork =
  | (Work & { type: 'plan' })
  | (Work & { type: 'find_anchors' })
  | (Work & { type: 'scan_positions'; shard: string; anchors: CursorPosition[]; references: CursorPosition[] })
  | (Work & { type: 'locate_windows'; anchors: CursorPosition[]; coverage?: MessageShardCoverage[] })
  | (Work & { type: 'locate_references'; quoteIds: string[] })
  | (Work & { type: 'finish_plan'; spans: AnnualWindowSpan[]; resolvedMissing?: number; candidates?: PositionShard[] })
  | (Work & { type: 'write' } & Destination)
export type SessionEvent = { type: 'own' | 'written'; count: number } | AnnualExportStep
  | { type: 'strategy'; strategy: AnnualReadStrategy }
  | { type: 'plan_status'; status: AnnualPlanningStatus }
  | { type: 'query'; query: AnnualQueryEvent }
  | { type: 'sql'; event: SqlReadTraceEvent }
  | { type: 'anchors'; anchors: CursorPosition[]; quoteIds: string[]; coverage?: MessageShardCoverage[]
      scan?: { shards: string[]; references: CursorPosition[] } }
  | { type: 'position_candidates'; candidates: PositionShard }
  | { type: 'window_spans'; spans: AnnualWindowSpan[] }
  | { type: 'reference_spans'; spans: AnnualWindowSpan[]; missing: number }
export type SessionLane = {
  run(work: SessionWork, emit: (event: SessionEvent) => void, signal: AbortSignal): Promise<number>
  close(force: boolean): Promise<void>
}

export type SessionWorkerInput = Pick<AnnualWorkerInput, 'account' | 'databasePath' | 'manifestPath'>
export type SessionRequest = { type: 'run'; id: number; work: SessionWork } | { type: 'close' }
  | { type: 'init'; input: SessionWorkerInput }
export type SessionReply = { type: 'event'; id: number; event: SessionEvent }
  | { type: 'complete'; id: number; count: number } | { type: 'error'; id?: number; message: string }

const writeAt = 64 * 1024
export const publishEvery = 1000

async function writeRows(path: string, rows: ReturnType<typeof annualRows>, offset: number, signal: AbortSignal,
                         progress: (count: number) => void) {
  const file = await open(path, 'wx', 0o600)
  let count = 0
  let buffer = ''
  async function flush() {
    if (!buffer) return
    await file.writeFile(buffer)
    buffer = ''
    progress(count)
  }
  try {
    for await (const row of rows) {
      signal.throwIfAborted()
      buffer += row.text
      count += row.count
      if (buffer.length >= writeAt || (row.count > 0 && (offset + count) % publishEvery === 0)) await flush()
    }
    signal.throwIfAborted()
    await flush()
  } finally {
    await file.close()
  }
  return count
}

export function localSessionLane(reader: SqlcipherReader, legacyRows = annualRows): SessionLane {
  const plans = new Map<number, AnnualWindowPlan>()
  const groupSeeds = new Map<number, {
    sessionId: string; bounds: AnnualBounds; seeds: AnnualGroupSeeds; references?: CursorPosition[]
  }>()
  const lane: SessionLane = {
    async run(work, emit, signal) {
      signal.throwIfAborted()
      const started = performance.now()
      const { index, session, bounds } = work
      const step = (step: AnnualExportStep['step'], durationMs: number, count: number, failed: boolean) => {
        emit({ type: 'annual_step', step, durationMs: Math.max(0, durationMs), count, failed })
      }
      const query = (query: AnnualQueryEvent) => {
        if (query.phase === 'start') signal.throwIfAborted()
        emit({ type: 'query', query })
      }
      const own = (count: number) => {
        signal.throwIfAborted()
        emit({ type: 'own', count })
      }
      const stage = (status: AnnualPlanningStatus) => {
        signal.throwIfAborted()
        emit({ type: 'plan_status', status })
      }
      if (work.type === 'find_anchors' || work.type === 'locate_windows' || work.type === 'locate_references'
          || work.type === 'scan_positions') {
        let failed = true
        try {
          if (session.kind !== 'group') throw new ReaderError(502, '会话不是群聊，无法定位群聊窗口')
          if (work.type === 'find_anchors') {
            const { anchors, ...seeds } = await readAnnualGroupSeeds(reader, session, bounds, own, stage, query)
            signal.throwIfAborted()
            const dates = { startSeconds: Math.ceil(bounds.start / 1000), endSeconds: Math.ceil(bounds.end / 1000) }
            if (anchors.length >= 64 || seeds.quoteIds.length >= 16) {
              const shards = reader.historyCountSources([session.id]).ordinary
              let references: CursorPosition[] = []
              if (seeds.quoteIds.length) {
                const total = seeds.quoteIds.length
                stage({ stage: 'references', checked: 0, total })
                const lookupStart = performance.now()
                query({ phase: 'start', operation: 'quote_lookup', limit: total })
                let lookupFailed = true
                try {
                  references = reader.annualQuotePositions(session.id, dates, seeds.quoteIds)
                  lookupFailed = false
                } finally {
                  query({ phase: 'end', operation: 'quote_lookup', durationMs: performance.now() - lookupStart,
                    rows: references.length, failed: lookupFailed })
                }
                stage({ stage: 'references', checked: total, total })
              }
              groupSeeds.set(index, { sessionId: session.id, bounds, seeds: { ...seeds, anchors }, references })
              emit({ type: 'anchors', anchors, quoteIds: seeds.quoteIds, scan: { shards, references } })
              failed = false
              return anchors.length
            }
            const coverage = anchors.length > 1 ? reader.historyWindowCoverage?.(session.id, dates) : undefined
            // This lane retains the final plan for ordered writing.
            groupSeeds.set(index, { sessionId: session.id, bounds, seeds: { ...seeds, anchors: [] } })
            emit({ type: 'anchors', anchors, quoteIds: seeds.quoteIds, coverage })
            failed = false
            return anchors.length
          }
          if (work.type === 'scan_positions') {
            let scanned = 0
            query({ phase: 'start', operation: 'position_scan' })
            try {
              const result = scanGroupShard(reader, session.id, bounds, work.shard, work.anchors, work.references)
              scanned = result.scanned
              emit({ type: 'position_candidates', candidates: result.candidates })
              failed = false
              return 1
            } finally {
              query({ phase: 'end', operation: 'position_scan', durationMs: performance.now() - started, rows: scanned, failed })
            }
          }
          if (work.type === 'locate_references') {
            const result = await locateAnnualReferences(reader, session, bounds, work.quoteIds, checked => {
              stage({ stage: 'references', checked, total: work.quoteIds.length })
            }, query)
            signal.throwIfAborted()
            emit({ type: 'reference_spans', ...result })
            failed = false
            return work.quoteIds.length
          }
          const spans = await locateAnnualGroupWindows(reader, session, bounds, work.anchors, checked => {
            stage({ stage: 'windows', checked, total: work.anchors.length })
          }, query, work.coverage)
          signal.throwIfAborted()
          emit({ type: 'window_spans', spans })
          failed = false
          return work.anchors.length
        } finally {
          // Only the final plan counts as one completed conversation in the metrics.
          step('find_windows', performance.now() - started, 0, failed)
        }
      }
      if (work.type === 'plan' || work.type === 'finish_plan') {
        let countMs = 0
        let plan: AnnualWindowPlan | undefined
        const measuredCount = (duration: number) => { countMs += duration }
        try {
          if (work.type === 'finish_plan') {
            const source = groupSeeds.get(index)
            if (!source || source.sessionId !== session.id || source.bounds.start !== bounds.start
                || source.bounds.end !== bounds.end || session.kind !== 'group') {
              throw new ReaderError(502, '待合并的本机群聊窗口已失效')
            }
            if (work.candidates && source.references) {
              stage({ stage: 'counting', checked: 0 })
              plan = planGroupPositions(source.seeds, source.references, work.candidates, measuredCount)
              step('merge_windows', performance.now() - started - countMs, plan.spans.length, false)
              stage({ stage: 'counting', checked: plan.spans.length, total: plan.spans.length })
            } else {
              plan = await finishAnnualGroupPlan(reader, session, bounds, source.seeds, work.spans, stage, measuredCount, query,
                (duration, count) => step('merge_windows', duration, count, false), work.resolvedMissing)
            }
          } else plan = await planAnnualOwnWindows(reader, session, bounds, own, measuredCount, stage, query)
          signal.throwIfAborted()
          plans.set(index, plan)
          return plan.count
        } finally {
          if (work.type === 'finish_plan') groupSeeds.delete(index)
          step('find_windows', performance.now() - started - countMs, Number(!!plan), !plan)
          step('count_windows', countMs, plan?.count ?? 0, !plan)
        }
      }

      const plan = plans.get(index)
      if (work.planned && !plan) throw new ReaderError(502, '待写会话的本机导出范围已失效')
      let readMs = 0
      let count = 0
      let failed = true
      const readTime = (duration: number) => { readMs += duration }
      try {
        const rows = plan ? annualOwnWindowRows(reader, session, bounds, plan, readTime,
          strategy => emit({ type: 'strategy', strategy }), query) : legacyRows(reader, session, bounds, readTime, query)
        count = await writeRows(work.path, rows, work.offset, signal, n => emit({ type: 'written', count: n }))
        if (plan && count !== plan.count) throw new ReaderError(409, '导出期间会话内容发生变化，请重新导出')
        if (!count) await unlink(work.path)
        failed = false
        return count
      } finally {
        plans.delete(index)
        step('read_decode', readMs, count, failed)
        step('render_write', performance.now() - started - readMs, count, failed)
      }
    },
    async close() { plans.clear(); groupSeeds.clear() },
  }
  return {
    run: (work, emit, signal) => withSqlReadTrace(event => emit({ type: 'sql', event }), () => lane.run(work, emit, signal)),
    close: lane.close,
  }
}

if (process.argv[2] === '--annual-session-io' && process.connected && process.send) {
  const send = process.send.bind(process)
  const report = (reply: SessionReply) => {
    if (process.connected) {
      send(reply, error => {
        if (error && process.connected) process.disconnect?.()
      })
    }
  }
  const message = (error: unknown) => error instanceof ReaderError ? error.message : '无法完成本机会话读取或写入'
  const signal = new AbortController().signal
  let lane: SessionLane | undefined
  process.once('disconnect', () => {
    closeAllMessageConnections()
    process.exit(0)
  })
  process.on('message', async (request: SessionRequest) => {
    if (request.type === 'init') {
      const { account, databasePath, manifestPath } = request.input
      try {
        lane = localSessionLane(new SqlcipherReader(account, databasePath, manifestPath))
      } catch (error) {
        report({ type: 'error', message: message(error) })
        process.disconnect?.()
      }
      return
    }
    if (request.type === 'close') {
      try { await lane?.close(false) }
      finally { if (process.connected) process.disconnect?.() }
      return
    }
    const { id, work } = request
    try {
      if (!lane) throw new ReaderError(502, '本机会话读取进程尚未初始化')
      const count = await lane.run(work, event => report({ type: 'event', id, event }), signal)
      report({ type: 'complete', id, count })
    } catch (error) {
      report({ type: 'error', id, message: message(error) })
    }
  })
}
