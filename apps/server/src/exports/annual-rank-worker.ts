import { LetterMaterial } from '../letter/material.js'
import { withSqlReadTrace, type SqlReadTraceEvent } from '../observability/sql-trace.js'
import { closeAllMessageConnections, SqlcipherReader } from '../reader/sqlcipher-reader.js'
import { ReaderError, record } from '../shared/input.js'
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
export type AnnualRankInput = Credentials & { traceSql?: boolean } & ({ mode: 'plan' } | {
  mode: 'rank'; shards: RankShard[]; ordinarySessions: string[]; businessSessions: string[]; range: Range
})
export type AnnualRankMessage = { type: 'plan'; plan: AnnualRankPlan }
  | { type: 'shard'; shard: string; counts: Map<string, number> } | { type: 'error'; message: string }
  | { type: 'sql'; event: SqlReadTraceEvent }

function planAnnual(reader: SqlcipherReader): AnnualRankPlan {
  const memberId = reader.ownerUsername()
  if (!memberId) throw new ReaderError(409, '当前读取账号无法确认本人身份')
  const sessions = LetterMaterial.sessions(reader)
  const inventory = sessions.length ? reader.historyCountSources(sessions.map(({ id }) => id))
    : { ordinary: [], business: [], businessSessions: [] }
  return { memberId, sessions, ...inventory }
}

function send(result: AnnualRankMessage) {
  return new Promise<void>((resolve, reject) => {
    if (!process.connected || !process.send) {
      reject(new Error('年度统计进程连接已关闭'))
      return
    }
    process.send(result, error => { if (error) reject(error); else resolve() })
  })
}

async function run(input: AnnualRankInput) {
  try {
    const reader = new SqlcipherReader(input.account, input.databasePath, input.manifestPath)
    const read = async () => {
      if (input.mode === 'plan') await send({ type: 'plan', plan: planAnnual(reader) })
      else {
        for (const { shard, business } of input.shards) {
          if (!process.connected) break
          const sessions = business ? input.businessSessions : input.ordinarySessions
          await send({ type: 'shard', shard, counts: reader.historyCountsInShard(shard, sessions, input.range) })
        }
      }
    }
    if (input.traceSql) {
      await withSqlReadTrace(event => {
        if (!process.connected || !process.send) return
        process.send({ type: 'sql', event } satisfies AnnualRankMessage, error => {
          if (error && process.connected) process.disconnect()
        })
      }, read)
    } else await read()
  } catch (error) {
    await send({ type: 'error', message: error instanceof ReaderError ? error.message : '统计会话失败，请核对本机读取状态' })
  } finally {
    try { closeAllMessageConnections() }
    finally { if (process.connected) process.disconnect() }
  }
}

if (process.argv[2] === '--annual-rank' && process.connected && process.send) {
  process.once('message', input => {
    if (!record(input) || (input.mode !== 'plan' && input.mode !== 'rank')) {
      process.exitCode = 1
      if (process.connected) process.disconnect()
      return
    }
    void run(input as AnnualRankInput).catch(() => { process.exitCode = 1 })
  })
}
