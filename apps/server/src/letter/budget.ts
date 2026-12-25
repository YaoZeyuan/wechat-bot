import type { Job, Phase } from './store.js'

const minute = 60_000
export const HOUR = 60 * minute
export const SCAN_MS = 16 * minute
export const FINISH_BY = HOUR - 30_000
const lastTurns: Record<Phase, number> = {
  scan: 0, plan: 6, read: 5, review: 4, draft: 3, revise: 2, final: 1,
}

// The time estimate includes context lookups and committing the last model turn.
// Start conservatively and react quickly to a slower provider.
export function estimateTurn(job: Job) {
  return Math.max(25_000, Math.min(170_000, job.turnMs ?? 72_000))
}

export function maxBatches(job: Job) {
  const available = FINISH_BY - (job.summary.elapsedMs ?? 0)
  const turns = Math.floor(available / estimateTurn(job)) - 4 // plan and three writing passes
  return Math.max(1, Math.min(36, Math.floor(turns * 12 / 13)))
}

export function remaining(job: Job) {
  return FINISH_BY - (job.summary.elapsedMs ?? 0)
}

// A slow read may consume its allocation, never the time set aside for writing.
export function nextPhase(job: Job): Phase | 'finish' {
  const left = remaining(job)
  if (left < 2000) return 'finish'
  const { phase } = job
  if (phase === 'scan' || phase === 'final') return phase
  const affordable = Math.floor(left / estimateTurn(job))
  if (affordable >= lastTurns[phase]) return phase
  if (phase === 'revise' || job.draft) return 'final'
  if (affordable < 2) return 'final'
  if (affordable < 4 || phase === 'review') return 'draft'
  return 'review'
}

export function timeoutOf(job: Job) {
  const reserve = Math.max(0, lastTurns[job.phase] - 1) * Math.min(estimateTurn(job), 95_000)
  const available = remaining(job)
  return Math.max(1, Math.min(175_000, available, Math.max(available - reserve, available / lastTurns[job.phase])))
}
