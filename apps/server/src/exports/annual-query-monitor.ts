import type { AnnualQueryEvent, AnnualQueryOperation } from './annual-material.js'

export type AnnualQueryDetails = {
  operation: AnnualQueryOperation
  session_index: number
  session_total: number
  query_index: number
  limit?: number
  ranges?: number
  rows?: number
}

export type AnnualQueryLog = {
  type: 'annual_query_log'
  query: AnnualQueryDetails
  status: 'running' | 'completed' | 'failed'
  durationMs: number
  count?: number
  total?: number
}

type Progress = { checked?: number; total?: number }
type Pending = { query: AnnualQueryDetails; startedAt: number; progress?: Progress; reported: boolean }
export const annualSlowReadMs = 60_000

export function monitorAnnualQueries(sessionTotal: number, report: (message: AnnualQueryLog) => void,
                                     now: () => number = () => performance.now()) {
  const pending = new Map<string, Pending>()
  const calls = new Map<number, number>()
  return {
    observe(index: number, event: AnnualQueryEvent, progress?: Progress, laneKey = String(index)) {
      if (event.phase === 'start') {
        const queryIndex = (calls.get(index) ?? 0) + 1
        calls.set(index, queryIndex)
        pending.set(laneKey, { startedAt: now(), progress, reported: false, query: {
          operation: event.operation, session_index: index + 1, session_total: sessionTotal,
          query_index: queryIndex, limit: event.limit, ranges: event.ranges,
        } })
        return
      }
      const current = pending.get(laneKey)
      if (!current || current.query.operation !== event.operation) return
      pending.delete(laneKey)
      if (!current.reported && !event.failed && event.durationMs < annualSlowReadMs) return
      report({
        type: 'annual_query_log', query: { ...current.query, rows: event.rows },
        status: event.failed ? 'failed' : 'completed', durationMs: Math.round(event.durationMs),
        count: current.progress?.checked, total: current.progress?.total,
      })
    },
    sample() {
      const time = now()
      for (const current of pending.values()) {
        const elapsed = time - current.startedAt
        if (current.reported || elapsed < annualSlowReadMs) continue
        current.reported = true
        report({
          type: 'annual_query_log', query: current.query, status: 'running', durationMs: Math.round(elapsed),
          count: current.progress?.checked, total: current.progress?.total,
        })
      }
      return pending.size > 0
    },
  }
}
