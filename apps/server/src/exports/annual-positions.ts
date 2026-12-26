import { comparePositions, type CursorPosition, type SqlcipherReader } from '../reader/sqlcipher-reader.js'
import { ReaderError } from '../shared/input.js'
import type { AnnualGroupSeeds, AnnualWindowPlan } from './annual-material.js'
import type { AnnualBounds } from './annual-export-worker.js'

export type PositionShard = { shard: string; rows: BigInt64Array }

// One extra predecessor distinguishes adjacent selections from a gap in the TXT.
const predecessors = 30
const quoteRadius = 10
const lookback = 1800n

export function scanGroupShard(reader: Pick<SqlcipherReader, 'scanAnnualPositions'>, sessionId: string,
                               bounds: AnnualBounds, shard: string, anchors: readonly CursorPosition[],
                               references: readonly CursorPosition[]) {
  const targets = [
    ...anchors.map(position => ({ position, reference: false })),
    ...references.map(position => ({ position, reference: true })),
  ].sort((a, b) => comparePositions(a.position, b.position))
  const recent: CursorPosition[] = []
  const kept: bigint[] = []
  let next = 0
  let following = 0
  const keep = (row: CursorPosition) => {
    kept.push(row[0], row[1], row[3]!)
  }
  const flush = () => {
    for (const row of recent) keep(row)
    recent.length = 0
  }
  const dates = { startSeconds: Math.ceil(bounds.start / 1000), endSeconds: Math.ceil(bounds.end / 1000) }
  const scanned = reader.scanAnnualPositions(sessionId, dates, shard, row => {
    // A target can be in another shard. Each shard contributes its nearest
    // candidates around the same global cursor, including same-second ties.
    while (next < targets.length) {
      const target = targets[next]!
      const order = comparePositions(row, target.position)
      if (order < 0) break
      flush()
      const includeTarget = order === 0 ? 1 : 0
      following = Math.max(following, includeTarget + (target.reference ? quoteRadius : 0))
      next++
    }
    if (following > 0) {
      keep(row)
      following--
    } else if (next < targets.length) {
      recent.push(row)
      if (recent.length > predecessors + 1) recent.shift()
    }
  })
  if (next < targets.length) flush()
  return { scanned, candidates: { shard, rows: BigInt64Array.from(kept) } }
}

type Interval = { start: number; end: number; main: boolean }

function findPosition(rows: CursorPosition[], target: CursorPosition) {
  let left = 0
  let right = rows.length
  while (left < right) {
    const middle = Math.floor((left + right) / 2)
    const order = comparePositions(rows[middle]!, target)
    if (order === 0) return middle
    if (order < 0) left = middle + 1
    else right = middle
  }
  throw new ReaderError(409, '导出期间消息位置发生变化，请重新导出')
}

export function planGroupPositions(seeds: AnnualGroupSeeds, references: readonly CursorPosition[],
                                   shards: readonly PositionShard[], onCount?: (durationMs: number) => void): AnnualWindowPlan {
  const rows: CursorPosition[] = []
  for (const { shard, rows: packed } of shards) {
    const stem = shard.slice(0, -3)
    for (let i = 0; i < packed.length; i += 3) rows.push([packed[i]!, packed[i + 1]!, stem, packed[i + 2]!])
  }
  rows.sort(comparePositions)
  const ranges: Interval[] = []
  for (const anchor of seeds.anchors) {
    const end = findPosition(rows, anchor)
    let start = end
    const since = anchor[3]! - lookback
    while (start > 0 && end - start < predecessors && rows[start - 1]![3]! >= since) start--
    ranges.push({ start, end, main: true })
  }
  for (const reference of references) {
    const i = findPosition(rows, reference)
    ranges.push({ start: Math.max(0, i - quoteRadius), end: Math.min(rows.length - 1, i + quoteRadius), main: false })
  }

  // Every position inside a selected interval is present, even if the shard
  // containing its anchor differs from the shard containing its neighbours.
  const merged: Interval[] = []
  for (const range of ranges.sort((a, b) => a.start - b.start)) {
    const last = merged.at(-1)
    if (last && range.start <= last.end) {
      last.end = Math.max(last.end, range.end)
      last.main ||= range.main
    } else merged.push(range)
  }
  const countStart = performance.now()
  const selected: CursorPosition[] = []
  const gaps: boolean[] = []
  const spans = []
  const spanCounts = []
  for (const [i, { start, end, main }] of merged.entries()) {
    gaps.push(i > 0 && start > merged[i - 1]!.end + 1)
    spans.push({ start: rows[start]!, end: rows[end]!, main })
    spanCounts.push(end - start + 1)
    for (let j = start; j <= end; j++) selected.push(rows[j]!)
  }
  onCount?.(performance.now() - countStart)
  return { owner: seeds.owner, missing: seeds.quoteIds.length - references.length, unknownId: seeds.unknownId,
    count: selected.length, spans, spanCounts, selected, gaps }
}
