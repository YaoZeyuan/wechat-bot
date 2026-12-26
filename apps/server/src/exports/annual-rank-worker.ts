import { parentPort, workerData } from 'node:worker_threads'
import { LetterMaterial } from '../letter/material.js'
import { closeAllMessageConnections, SqlcipherReader } from '../reader/sqlcipher-reader.js'
import { ReaderError } from '../shared/input.js'
import type { AnnualSession, AnnualWorkerInput } from './annual-export-worker.js'

type Credentials = Pick<AnnualWorkerInput, 'account' | 'databasePath' | 'manifestPath'>
type Candidate = Omit<AnnualSession, 'count'>
export type AnnualRankPlan = {
  sessions: Candidate[]
  memberId: string
  ordinary: string[]
  business: string[]
  businessSessions: string[]
}
export type RankShard = { shard: string; business: boolean }
type Range = { startSeconds: number; endSeconds: number; memberId: string }
export type AnnualRankInput = Credentials & ({ mode: 'plan' } | {
  mode: 'rank'; shards: RankShard[]; ordinarySessions: string[]; businessSessions: string[]; range: Range
})
export type AnnualRankMessage = { type: 'plan'; plan: AnnualRankPlan }
  | { type: 'shard'; shard: string; counts: Map<string, number> } | { type: 'error'; message: string }

function planAnnual(reader: SqlcipherReader): AnnualRankPlan {
  const memberId = reader.ownerUsername()
  if (!memberId) throw new ReaderError(409, '当前读取账号无法确认本人身份')
  const sessions = LetterMaterial.sessions(reader)
  const inventory = sessions.length ? reader.historyCountSources(sessions.map(({ id }) => id))
    : { ordinary: [], business: [], businessSessions: [] }
  return { memberId, sessions, ...inventory }
}

if (parentPort) {
  const emit = (result: AnnualRankMessage) => parentPort!.postMessage(result)
  const input = workerData as AnnualRankInput
  try {
    const reader = new SqlcipherReader(input.account, input.databasePath, input.manifestPath)
    if (input.mode === 'plan') emit({ type: 'plan', plan: planAnnual(reader) })
    else {
      for (const { shard, business } of input.shards) {
        const sessions = business ? input.businessSessions : input.ordinarySessions
        emit({ type: 'shard', shard, counts: reader.historyCountsInShard(shard, sessions, input.range) })
      }
    }
  } catch (error) {
    emit({ type: 'error', message: error instanceof ReaderError ? error.message : '统计会话失败，请核对本机读取状态' })
  } finally {
    closeAllMessageConnections()
  }
}
