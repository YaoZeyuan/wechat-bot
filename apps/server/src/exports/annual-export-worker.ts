import { createHash } from 'node:crypto'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { SqlReadTraceEvent } from '../observability/sql-trace.js'
import type { ReaderState } from '../reader/reader-state.js'
import type { CursorPosition, MessageShardCoverage, SqlcipherReader } from '../reader/sqlcipher-reader.js'
import { ReaderError } from '../shared/input.js'
import type { annualRows } from './annual-material.js'
import { localSessionLane, publishEvery, type SessionEvent, type SessionLane } from './annual-session-worker.js'
import { openSessionLane } from './annual-session-pool.js'
import { maxAnnualReadProcesses, reserveAnnualReadSlots } from './annual-read-slots.js'
import type { AnnualPlanningStatus, AnnualQueryEvent, AnnualWindowSpan } from './annual-material.js'
import type { PositionShard } from './annual-positions.js'
import { annualSlowReadMs, monitorAnnualQueries, type AnnualQueryLog } from './annual-query-monitor.js'

export type AnnualBounds = { start: number; end: number }
export type AnnualSession = { id: string; name: string; kind: 'group' | 'private'; count: number }
type Credentials = ReturnType<ReaderState['workerCredentials']>
type Export = {
  bounds: AnnualBounds; mode: 'export'; sessions: AnnualSession[]; target: string
  scope: string; rankingScope?: string; contents?: 'own-windows'
}
export type AnnualWorkerInput = Credentials & Export

type PlanningStage = AnnualPlanningStatus['stage'] | 'starting'
export type AnnualProgress =
  | { phase: 'planning'; planned_sessions: number; planned_count: number; current_own: number; active_sessions?: number
      current_stage?: PlanningStage; current_checked?: number; current_total?: number; current_workers?: number }
  | { phase: 'writing'; session_count: number; session_total: number; active_sessions?: number }
type ExportProgress = {
  count: number; total_count?: number; processed_sessions: number; total_sessions: number; current_session: string
  annual_progress?: AnnualProgress
}
export type AnnualExportStep = {
  type: 'annual_step'
  step: 'find_windows' | 'locate_windows' | 'merge_windows' | 'count_windows' | 'read_decode' | 'render_write'
  durationMs: number
  count: number
  failed: boolean
  timeBasis?: 'worker-sum'
}
export type AnnualExportStrategy = {
  type: 'annual_strategy'
  sessions: number; exact_sessions: number; coarse_sessions: number; mixed_sessions: number
  spans: number; coarseClusters: number; batches: number; scanned: number; written: number; sampleMs: number
  failed: boolean; timeBasis?: 'worker-sum'
}
type ActivityStage = PlanningStage | 'waiting' | 'writing' | 'finalizing'
export type AnnualExportActivity = {
  type: 'annual_activity'; stage: ActivityStage; count?: number; total?: number
  sampled?: boolean; waitingMs?: number
}
export type AnnualExportSql = { type: 'annual_sql'; sqlScope: string; event: SqlReadTraceEvent }
export type AnnualWorkerMessage = { type: 'error'; message: string }
  | ({ type: 'progress' | 'complete' } & ExportProgress)
  | AnnualExportStep | AnnualExportStrategy | AnnualExportActivity | AnnualQueryLog | AnnualExportSql

function displayName(name: string) {
  return Array.from(name, char => {
    const code = char.codePointAt(0)!
    return code < 32 || (code >= 127 && code <= 159) || char === '\u2028' || char === '\u2029' ? ' ' : char
  }).join('').trim() || '未命名会话'
}

function entryName(account: string, session: AnnualSession, name: string) {
  const ref = 'C' + createHash('sha256').update(account).update('\0').update(session.id).digest('hex').slice(0, 14)
  const label = Array.from(name.normalize('NFC')).slice(0, 48).join('')
    .replace(/[<>:"/\\|?*]/g, ' ').replace(/^[. ]+|[. ]+$/g, '') || '未命名会话'
  return [ref, session.kind === 'group' ? '群聊' : '单聊', label].join('-') + '.txt'
}

type Detail = AnnualExportStep | AnnualExportStrategy | AnnualExportSql
type Step = AnnualExportStep['step']
type Input = Export & Pick<Credentials, 'account'>
const beijingMonth = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit' })

function windowBlocks(anchors: readonly CursorPosition[], workers: number) {
  // A single lane cannot overlap blocks. Keep dense runs together for one position read.
  const size = workers === 1 ? 250 : Math.max(1, Math.min(250, Math.ceil(anchors.length / (workers * 2))))
  const blocks: CursorPosition[][] = []
  let month: string | undefined
  let block: CursorPosition[] | undefined
  for (const anchor of anchors) {
    if (anchor[3] === undefined) throw new ReaderError(502, '导出记录缺少时间游标')
    const next = beijingMonth.format(Number(anchor[3]) * 1000)
    if (!block || block.length === size || next !== month) {
      block = []
      blocks.push(block)
      month = next
    }
    block.push(anchor)
  }
  return blocks
}

export async function exportAnnualWithLanes(input: Input, lanes: SessionLane[], report: (value: ExportProgress) => void,
                                            onStep?: (step: Detail) => void, signal = new AbortController().signal,
                                            onStage?: (status: AnnualPlanningStatus) => void,
                                            onQuery?: (index: number, event: AnnualQueryEvent,
                                              progress?: { checked?: number; total?: number }, laneKey?: string) => void) {
  const ownWindows = input.contents === 'own-windows'
  const total = input.sessions.length
  const parallel = lanes.length > 1 && total > 1
  const workerSum = { timeBasis: 'worker-sum' as const }
  const timeBasis = parallel ? workerSum : {}
  let parallelWindows = false
  const names = input.sessions.map(session => displayName(session.name.trim() === session.id ? '' : session.name))
  const entries = input.sessions.map((session, i) => entryName(input.account, session, names[i]!))
  const plans = input.sessions.map(() => 0)
  const counts = input.sessions.map(() => 0)
  const assignments = lanes.map((): number[] => [])
  let plannedCount = 0
  let planned = 0
  let processed = 0
  let written = 0
  let checkpoint = publishEvery
  let created = false

  const running = new Map<number, number>()
  const leader = () => running.size ? Math.min(...running.keys()) : undefined
  const current = () => {
    const i = leader()
    return i === undefined ? '' : names[i]!
  }

  const stop = (force: boolean) => Promise.allSettled(lanes.map(lane => lane.close(force)))
  const cancel = new AbortController()
  const active = AbortSignal.any([signal, cancel.signal])
  const interrupt = () => { void stop(true) }
  active.addEventListener('abort', interrupt, { once: true })
  const run = async (work: (lane: SessionLane, n: number) => Promise<void>) => {
    await Promise.allSettled(lanes.map(async (lane, n) => {
      try { await work(lane, n) } catch (error) { cancel.abort(error) }
    }))
    active.throwIfAborted()
  }

  const steps = new Map<Step, AnnualExportStep>()
  const strategy: AnnualExportStrategy = {
    type: 'annual_strategy', sessions: 0, exact_sessions: 0, coarse_sessions: 0, mixed_sessions: 0,
    spans: 0, coarseClusters: 0, batches: 0, scanned: 0, written: 0, sampleMs: 0, failed: false, ...timeBasis,
  }
  function collect(event: SessionEvent, session: number, phase: string) {
    if (event.type === 'annual_step') {
      const previous = steps.get(event.step)
      if (previous) {
        previous.durationMs += event.durationMs
        previous.count += event.count
        previous.failed ||= event.failed
      } else steps.set(event.step, { ...event })
    } else if (event.type === 'strategy') {
      const value = event.strategy
      strategy.sessions++
      strategy[value.mode + '_sessions' as 'exact_sessions' | 'coarse_sessions' | 'mixed_sessions']++
      for (const key of ['spans', 'coarseClusters', 'batches', 'scanned', 'written', 'sampleMs'] as const) strategy[key] += value[key]
    } else if (event.type === 'sql' && !active.aborted) {
      onStep?.({ type: 'annual_sql', sqlScope: 'session-' + (session + 1) + '.' + phase, event: event.event })
    }
  }

  function emitSteps(stage: Step[], failed: boolean) {
    for (const step of stage) {
      const result = steps.get(step)
      const basis = step === 'find_windows' && parallelWindows ? workerSum : timeBasis
      if (result) onStep?.({ ...result, ...basis, failed: failed || result.failed })
      else onStep?.({ type: 'annual_step', step, durationMs: 0, count: 0, failed, ...basis })
    }
  }

  const workOf = (i: number) => ({ index: i, session: input.sessions[i]!, bounds: input.bounds })
  function checkedCount(value: number) {
    if (!Number.isSafeInteger(value) || value < 0) throw new ReaderError(502, '本机年度导出条数无效')
    return value
  }

  async function planSessions() {
    type Block = { type: 'locate_windows'; anchors: CursorPosition[]; coverage?: MessageShardCoverage[] }
      | { type: 'locate_references'; quoteIds: string[] }
      | { type: 'scan_positions'; shard: string; anchors: CursorPosition[]; references: CursorPosition[] }
    type Group = {
      index: number; lane: number; stage: 'windows' | 'references' | 'positions'; total: number; blocks: Block[]; nextBlock: number
      remaining: number; checked: number; workers: number; fragments: AnnualWindowSpan[][]
      fragmentOffset: number; quoteIds: string[]; missing: number
      candidates?: PositionShard[]
    }
    let next = 0
    let lastReport = -Infinity
    let peak = 0
    let peakWindowWorkers = 0
    let windowStarted: number | undefined
    let windowEnded = 0
    let windowChecked = 0
    const groups = new Map<number, Group>()
    const readyGroups: Group[] = []
    const readyToFinish = lanes.map((): Group[] => [])
    const busy = new Map<number, number>()
    const workInFlight = new Map<number, Promise<void>>()
    const statuses = new Map<number, AnnualPlanningStatus>()
    let pending: ReturnType<typeof setTimeout> | undefined
    const planProgress = (force = false) => {
      const now = performance.now()
      const activeSessions = new Set(busy.values()).size
      const i = leader()
      const windowWorkers = i === undefined ? 0 : groups.get(i)?.workers ?? 0
      if (!force && activeSessions <= peak && windowWorkers <= peakWindowWorkers && now - lastReport < 250) {
        pending ??= setTimeout(() => {
          if (active.aborted) return
          try { planProgress(true) } catch (error) { cancel.abort(error) }
        }, Math.ceil(250 - (now - lastReport)))
        return
      }
      clearTimeout(pending)
      pending = undefined
      peak = Math.max(peak, activeSessions)
      peakWindowWorkers = Math.max(peakWindowWorkers, windowWorkers)
      lastReport = now
      const status = i === undefined ? undefined : statuses.get(i)
      report({ count: 0, processed_sessions: 0, total_sessions: total, current_session: current(), annual_progress: {
        phase: 'planning', planned_sessions: planned, planned_count: plannedCount,
        current_own: i === undefined ? 0 : running.get(i)!, active_sessions: activeSessions,
        current_stage: i === undefined ? undefined : status?.stage ?? 'starting',
        current_checked: status?.checked, current_total: status?.total,
        ...(windowWorkers > 1 ? { current_workers: windowWorkers } : {}),
      } })
    }
    function updateStatus(i: number, status: AnnualPlanningStatus) {
      statuses.set(i, status)
      onStage?.(status)
      planProgress()
    }
    function receive(i: number, phase: string, event: SessionEvent) {
      if (event.type === 'own') {
        running.set(i, event.count)
        planProgress()
      } else if (event.type === 'plan_status') {
        updateStatus(i, event.status)
      } else if (event.type === 'query') {
        onQuery?.(i, event.query, statuses.get(i), (i + 1) + '.' + phase)
      } else collect(event, i, phase)
    }
    function recordPlan(i: number, n: number, count: number) {
      plans[i] = checkedCount(count)
      assignments[n]!.push(i)
      plannedCount += count
      planned++
      running.delete(i)
      statuses.delete(i)
    }

    async function startSession(i: number, lane: SessionLane, n: number) {
      const work = workOf(i)
      running.set(i, 0)
      planProgress()
      if (work.session.kind !== 'group' || (lanes.length === 1 && work.session.count < 16 && !input.rankingScope)) {
        const count = await lane.run({ type: 'plan', ...work }, event => receive(i, 'plan', event), active)
        recordPlan(i, n, count)
        return
      }
      let found: Extract<SessionEvent, { type: 'anchors' }> | undefined
      const anchorCount = await lane.run({ type: 'find_anchors', ...work }, event => {
        if (event.type === 'anchors') found = event
        else receive(i, 'anchors', event)
      }, active)
      if (!found || found.anchors.length !== anchorCount) throw new ReaderError(502, '本机群聊发言位置不完整')
      const { coverage, quoteIds, scan, anchors } = found
      if (scan && !scan.shards.length) throw new ReaderError(502, '找不到群聊的消息分库')
      const blocks: Block[] = scan
        ? scan.shards.map(shard => ({ type: 'scan_positions', shard, anchors, references: scan.references }))
        : windowBlocks(anchors, lanes.length).map(anchors => ({ type: 'locate_windows', anchors, coverage }))
      const group: Group = { index: i, lane: n, stage: scan ? 'positions' : 'windows',
        total: scan ? blocks.length : anchorCount, blocks, nextBlock: 0,
        remaining: blocks.length, checked: 0, workers: 0, fragments: [], fragmentOffset: 0,
        quoteIds: scan ? [] : [...new Set(quoteIds)], missing: 0, candidates: scan ? [] : undefined }
      groups.set(i, group)
      if (blocks.length) {
        readyGroups.push(group)
        reportGroup(group)
      } else readyToFinish[n]!.push(group)
    }

    function reportGroup(group: Group) {
      updateStatus(group.index, { stage: group.stage, checked: group.checked, total: group.total })
    }

    function finishStage(group: Group) {
      const ids = group.quoteIds
      if (group.stage === 'references' || !ids.length) {
        readyToFinish[group.lane]!.push(group)
        return
      }
      // References use the original date bounds, including months skipped by window planning.
      const size = Math.min(16, Math.ceil(ids.length / lanes.length))
      const blocks: Block[] = []
      for (let i = 0; i < ids.length; i += size) blocks.push({ type: 'locate_references', quoteIds: ids.slice(i, i + size) })
      group.fragmentOffset = group.fragments.length
      group.stage = 'references'
      group.total = ids.length
      group.blocks = blocks
      group.nextBlock = 0
      group.remaining = blocks.length
      group.checked = 0
      readyGroups.push(group)
      reportGroup(group)
    }

    async function locateBlock(group: Group, block: number, lane: SessionLane) {
      const i = group.index
      const work = group.blocks[block]!
      const windows = work.type === 'locate_windows'
      const length = windows ? work.anchors.length : work.type === 'scan_positions' ? 1 : work.quoteIds.length
      const phase = group.stage + '-' + (block + 1)
      const fragment = group.fragmentOffset + block
      let checked = 0
      const advance = (count: number) => {
        if (!Number.isSafeInteger(count) || count < checked || count > length) {
          throw new ReaderError(502, '本机群聊读取分块进度无效')
        }
        group.checked += count - checked
        if (windows) windowChecked += count - checked
        checked = count
        reportGroup(group)
      }
      group.workers++
      if (windows || work.type === 'scan_positions') windowStarted ??= performance.now()
      parallelWindows ||= group.workers > 1
      try {
        reportGroup(group)
        // Calendar boundaries constrain anchor assignment. Context may precede the block.
        const count = await lane.run({ ...work, ...workOf(i) }, event => {
          if (event.type === 'position_candidates' && work.type === 'scan_positions') {
            if (!group.candidates || event.candidates.shard !== work.shard || event.candidates.rows.length % 3 !== 0) {
              throw new ReaderError(502, '本机群聊消息位置与分库不匹配')
            }
            group.candidates[block] = event.candidates
          } else if (event.type === 'window_spans' && windows) group.fragments[fragment] = event.spans
          else if (event.type === 'reference_spans' && work.type === 'locate_references') {
            if (checkedCount(event.missing) > length) throw new ReaderError(502, '本机群聊未找到的引用条数无效')
            group.fragments[fragment] = event.spans
            group.missing += event.missing
          } else if (event.type === 'plan_status') advance(event.status.checked ?? checked)
          else receive(i, phase, event)
        }, active)
        const received = group.candidates ? group.candidates[block] : group.fragments[fragment]
        if (!received || count !== length) {
          throw new ReaderError(502, '本机群聊读取分块结果不完整')
        }
        advance(count)
      } finally {
        if (windows || work.type === 'scan_positions') windowEnded = performance.now()
        group.workers--
      }
      if (--group.remaining === 0) {
        if (work.type === 'scan_positions') windowChecked += work.anchors.length
        finishStage(group)
      }
    }

    async function finishGroup(group: Group, lane: SessionLane, n: number) {
      const i = group.index
      const count = await lane.run({ type: 'finish_plan', ...workOf(i), spans: group.fragments.flat(),
        resolvedMissing: group.missing, candidates: group.candidates },
        event => receive(i, 'finish', event), active)
      groups.delete(i)
      recordPlan(i, n, count)
    }

    function take(lane: SessionLane, n: number) {
      // Only finishing the plan and writing need the lane that holds the seed.
      const finished = readyToFinish[n]!.shift()
      if (finished) return { index: finished.index, execute: () => finishGroup(finished, lane, n) }
      const group = readyGroups.shift()
      if (group) {
        const block = group.nextBlock++
        if (group.nextBlock < group.blocks.length) readyGroups.push(group)
        return { index: group.index, execute: () => locateBlock(group, block, lane) }
      }
      if (next >= total) return
      const i = next++
      return { index: i, execute: () => startSession(i, lane, n) }
    }

    let failed = true
    let wake: () => void = () => {}
    try {
      for (;;) {
        active.throwIfAborted()
        for (const [n, lane] of lanes.entries()) {
          if (busy.has(n)) continue
          const task = take(lane, n)
          if (!task) continue
          busy.set(n, task.index)
          workInFlight.set(n, task.execute().catch(error => cancel.abort(error)).finally(() => {
            busy.delete(n)
            workInFlight.delete(n)
            wake()
          }))
        }
        if (!busy.size) break
        planProgress()
        await new Promise<void>(resolve => { wake = resolve })
      }
      planProgress(true)
      failed = false
    } catch (error) {
      cancel.abort(error)
      throw error
    } finally {
      await Promise.allSettled(workInFlight.values())
      clearTimeout(pending)
      if (windowStarted !== undefined) onStep?.({ type: 'annual_step', step: 'locate_windows',
        durationMs: windowEnded - windowStarted, count: windowChecked, failed })
      if (steps.has('merge_windows')) emitSteps(['merge_windows'], failed)
      emitSteps(['find_windows', 'count_windows'], failed)
    }
  }

  function writingProgress(count: number, complete?: number) {
    const i = leader() ?? (parallel ? undefined : complete)
    report({
      count, processed_sessions: processed, total_sessions: total, current_session: current(),
      ...(ownWindows ? { total_count: plannedCount, annual_progress: {
        phase: 'writing' as const,
        session_count: i === undefined ? 0 : counts[i]!,
        session_total: i === undefined ? 0 : plans[i]!,
        active_sessions: running.size,
      } } : {}),
    })
  }

  function committed(i: number, value: number) {
    const previous = counts[i]!
    if (checkedCount(value) < previous || (ownWindows && value > plans[i]!)) {
      throw new ReaderError(409, '导出期间会话内容发生变化，请重新导出')
    }
    counts[i] = value
    written += value - previous
    if (parallel && checkpoint <= written) {
      writingProgress(written)
      checkpoint = (Math.floor(written / publishEvery) + 1) * publishEvery
      return
    }
    while (checkpoint <= written) {
      writingProgress(checkpoint)
      checkpoint += publishEvery
    }
  }

  async function writeSessions() {
    let failed = true
    try {
      await run(async (lane, n) => {
        for (const i of assignments[n]!.sort((a, b) => a - b)) {
          active.throwIfAborted()
          running.set(i, 0)
          writingProgress(written)
          const count = await lane.run({
            type: 'write', ...workOf(i), path: join(input.target, entries[i]!), planned: ownWindows,
            offset: parallel ? 0 : written,
          }, event => {
            if (event.type === 'written') committed(i, event.count)
            else if (event.type === 'query') onQuery?.(i, event.query, { checked: counts[i], total: ownWindows ? plans[i] : undefined })
            else collect(event, i, 'write')
          }, active)
          if (ownWindows && count !== plans[i]) throw new ReaderError(409, '导出期间会话内容发生变化，请重新导出')
          committed(i, count)
          running.delete(i)
          processed++
          writingProgress(written, i)
        }
      })
      failed = false
    } finally {
      emitSteps(['read_decode', 'render_write'], failed)
      if (strategy.sessions) onStep?.({ ...strategy, failed })
    }
  }

  try {
    active.throwIfAborted()
    if (!lanes.length) throw new ReaderError(503, '年度聊天导出读取进程尚未就绪')
    if (ownWindows) await planSessions()
    else {
      assignments[0] = Array.from(input.sessions.keys())
      writingProgress(0)
    }
    active.throwIfAborted()
    // The queue publishes this staging directory only after every TXT and the index are complete.
    await mkdir(input.target, { mode: 0o700 })
    created = true
    await writeSessions()
    await stop(false)
    active.throwIfAborted()

    const index = [
      '岁末来信 · 聊天文本导出',
      '导出筛选范围 · ' + displayName(input.scope),
      ...(input.rankingScope ? ['会话排序范围 · ' + displayName(input.rankingScope)] : []),
      ...(ownWindows
        ? ['导出内容 · 所选时段内的本人发言与对话窗口',
          '以每条本人发言为锚点，合并对应的对话窗口与引用回查窗口。导出条数按去重后的消息计算。']
        : ['本人发言数用于选择会话。导出条数按主窗口和引用回查窗口合计的唯一消息计算。']),
      '',
    ]
    const rankingLabel = input.rankingScope ? '统计范围内本人 ' : '范围内本人 '
    let files = 0
    for (const [i, session] of input.sessions.entries()) {
      const count = counts[i]!
      const ranked = entries[i]! + ' · ' + rankingLabel + session.count + ' 条'
      if (count) files++
      index.push(ranked + (count ? ' · 导出 ' + count + ' 条' : ' · 略过：所选时段没有可确认的本人发言'))
    }
    index.push('', '已处理 ' + processed + ' 个会话，实际导出 ' + files + ' 个会话，共 ' + written + ' 条消息。', '')
    await writeFile(join(input.target, '导出索引.txt'), index.join('\n'), { flag: 'wx', mode: 0o600 })
    active.throwIfAborted()
    const result = { count: written, processed_sessions: processed, total_sessions: total, current_session: '',
      ...(ownWindows ? { total_count: plannedCount } : {}) }
    report(result)
    return result
  } catch (error) {
    cancel.abort(error)
    await stop(true)
    if (created) await rm(input.target, { recursive: true, force: true }).catch(() => {})
    throw error
  } finally {
    active.removeEventListener('abort', interrupt)
  }
}

export function exportAnnual(reader: SqlcipherReader, input: Input, report: (value: ExportProgress) => void,
                             rows?: typeof annualRows, onStep?: (step: Detail) => void, signal?: AbortSignal) {
  return exportAnnualWithLanes(input, [localSessionLane(reader, rows)], report, onStep, signal)
}

export async function runAnnualExport(input: AnnualWorkerInput, report: (message: AnnualWorkerMessage) => void, signal: AbortSignal) {
  // In a different export range the ranking count no longer bounds the number of anchors.
  const work = input.sessions.reduce((sum, session) => sum + (session.kind === 'group'
    ? (input.rankingScope ? maxAnnualReadProcesses : Math.max(1, session.count)) : 1), 0)
  const width = input.contents === 'own-windows' ? Math.max(1, Math.min(maxAnnualReadProcesses, work)) : 1
  const queries = monitorAnnualQueries(input.sessions.length, report)
  const seen = new Set<ActivityStage>()
  const note = (stage: ActivityStage, count?: number, total?: number) => {
    if (seen.has(stage)) return false
    seen.add(stage)
    report({ type: 'annual_activity', stage, count, total })
    return true
  }
  let activity: { stage: ActivityStage; count?: number; total?: number; session?: string; since: number } = {
    stage: 'waiting', since: performance.now(),
  }
  let reportedStall: typeof activity | undefined
  const show = (stage: ActivityStage, count?: number, total?: number, session?: string) => {
    const changed = stage !== activity.stage || count !== activity.count || total !== activity.total || session !== activity.session
    if (changed) activity = { stage, count, total, session, since: performance.now() }
    const started = note(stage, count, total)
    // The task card and the debug log use the same throttled progress snapshot.
    if (!started && changed && count !== undefined) {
      report({ type: 'annual_activity', stage, count, total, sampled: true })
    }
  }
  note('waiting')
  const timer = setInterval(() => {
    if (signal.aborted || queries.sample() || reportedStall === activity) return
    const { stage, count, total, since } = activity
    const waitingMs = Math.round(performance.now() - since)
    if (waitingMs < annualSlowReadMs) return
    reportedStall = activity
    report({ type: 'annual_activity', stage, count, total, sampled: true, waitingMs })
  }, 15_000)
  const watchProgress = (value: ExportProgress) => {
    const progress = value.annual_progress
    if (progress?.phase === 'planning' && progress.current_stage) {
      show(progress.current_stage, progress.current_checked ?? progress.current_own, progress.current_total, value.current_session)
    } else if (progress?.phase === 'writing') {
      show(value.processed_sessions === value.total_sessions ? 'finalizing' : 'writing', value.count, value.total_count)
    }
    report({ type: 'progress', ...value })
  }
  const lanes: SessionLane[] = []
  let release: (() => void) | undefined
  try {
    const slots = await reserveAnnualReadSlots(width, signal)
    release = slots.release
    for (let n = 0; n < slots.size; n++) {
      signal.throwIfAborted()
      lanes.push(openSessionLane(input))
    }
    show('starting', lanes.length)
    if (input.contents !== 'own-windows') show('writing', 0)
    const result = await exportAnnualWithLanes(input, lanes, watchProgress, report, signal,
      status => note(status.stage, status.checked, status.total), queries.observe)
    signal.throwIfAborted()
    report({ type: 'complete', ...result })
  } finally {
    clearInterval(timer)
    await Promise.allSettled(lanes.map(lane => lane.close(true)))
    release?.()
  }
}
