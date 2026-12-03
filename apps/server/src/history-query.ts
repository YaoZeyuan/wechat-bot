import { createHash } from 'node:crypto'
import { ReaderError, type CursorPosition, type SqlcipherReader } from './sqlcipher-reader.js'

export const MAX_TIMESTAMP = 253_402_300_799_999
export const MCP_PAGE_SIZE = 100
export const MAX_CURSOR = 256
const MAX_INT64 = (1n << 63n) - 1n

export function boundedText(input: unknown, name: string, max: number, emptyAllowed = false) {
  if (typeof input !== 'string' || input.length > max || (!emptyAllowed && !input.length)) {
    throw new ReaderError(422, `${name} 不符合输入约束`)
  }
  return input
}

export function boundedInt(input: unknown, name: string, min: number, max: number, parseString = false) {
  const value = parseString && typeof input === 'string' && /^[+-]?\d+$/.test(input) ? Number(input) : input
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new ReaderError(422, `${name} 必须是 ${min} 到 ${max} 之间的整数`)
  }
  return value
}

function decodeCursor(cursor: string, scope: string): CursorPosition {
  const decoded = /^[A-Za-z0-9_-]+$/.test(cursor) ? Buffer.from(cursor, 'base64url').toString('utf8') : ''
  const match = /^\["([a-f0-9]{64})",(-?\d+),(-?\d+),"(message_\d+)"\]$/.exec(decoded)
  if (!match) throw new ReaderError(422, '分页游标格式无效')
  const [ordering, id] = [BigInt(match[2]), BigInt(match[3])]
  if ([ordering, id].some(value => value < -MAX_INT64 - 1n || value > MAX_INT64)) {
    throw new ReaderError(422, '分页游标格式无效')
  }
  if (match[1] !== scope) throw new ReaderError(409, '账号、会话或查询条件已变化，请重新查询')
  return [ordering, id, match[4]]
}

export function queryHistory(reader: SqlcipherReader, parameters: {
  sessionId: string; memberId?: string; start?: number; end?: number; limit: number; offset?: number; cursor?: string
  measure?: (step: string, started: number) => void
}) {
  const { sessionId, memberId, start, end, limit, offset = 0, cursor } = parameters
  if (memberId !== undefined && !sessionId.endsWith('@chatroom')) {
    throw new ReaderError(422, '成员查询需要提供群 ID 和成员 ID')
  }
  if (start !== undefined && end !== undefined && start >= end) {
    throw new ReaderError(422, '结束时间必须晚于开始时间')
  }
  const scope = createHash('sha256').update(JSON.stringify([reader.accountRef, sessionId, memberId ?? null, start ?? null, end ?? null])).digest('hex')
  const page = reader.history(sessionId, {
    limit, memberId, offset, before: cursor === undefined ? undefined : decodeCursor(cursor, scope),
    startSeconds: start === undefined ? undefined : Math.ceil(start / 1000),
    endSeconds: end === undefined ? undefined : Math.ceil(end / 1000),
    measure: parameters.measure,
  })
  const last = page.last
  const next = page.has_more && last
    ? Buffer.from(`["${scope}",${last[0]},${last[1]},"${last[2]}"]`).toString('base64url') : null
  return { account_ref: reader.accountRef, items: page.items, has_more: page.has_more, next_cursor: next }
}
