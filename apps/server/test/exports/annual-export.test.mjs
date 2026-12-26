import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { ChatExportService } from '../../dist/exports/chat-exports.js'
import { exportAnnual, exportAnnualWithLanes, runAnnualExport } from '../../dist/exports/annual-export-worker.js'
import { maxAnnualReadProcesses, reserveAnnualReadSlots } from '../../dist/exports/annual-read-slots.js'

const bounds = { start: Date.UTC(2026, 0, 1), end: Date.UTC(2027, 0, 1) }

test('two lanes reuse their plans after the count barrier, report global checkpoints and publish in ranking order', async t => {
  const root = await mkdtemp(join(tmpdir(), 'wechat-annual-pool-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const target = join(root, 'wechat-annual.partial')
  const sessions = ['排序第一', '排序第二', '排序第三'].map((name, i) => ({
    id: 'pool-' + i, name, kind: 'private', count: 10 - i,
  }))
  const plans = [800, 650, 110]
  const planned = new Set()
  const ready = Promise.withResolvers()
  const secondWrote = Promise.withResolvers()
  const firstFlushed = Promise.withResolvers()
  const closures = []
  const progress = []
  const steps = []
  const starts = []
  const request = { phase: 'request', sequence: 1, database: 'message/message_0.db', sql: 'SELECT count(*) FROM fixture', bindings: '[]' }
  const reply = { phase: 'result', sequence: 1, durationMs: 1, rows: 1, result: '{"count":1}' }
  const input = { account: 'fixture', mode: 'export', contents: 'own-windows', bounds, sessions, target, scope: '合成范围' }
  const lanes = [0, 1].map(n => {
    const own = new Set()
    return {
      async run(work, emit) {
        assert.equal(work.bounds, bounds)
        const { index } = work
        const sqlScope = 'session-' + (index + 1) + '.' + work.type
        emit({ type: 'sql', event: request })
        assert.ok(steps.some(value => value.type === 'annual_sql' && value.sqlScope === sqlScope && value.event === request))
        if (work.type === 'plan') {
          assert.deepEqual(await readdir(root), [])
          emit({ type: 'own', count: index + 1 })
          if (index === 0) await ready.promise
          planned.add(index)
          own.add(index)
          if (index === 2) ready.resolve()
          emit({ type: 'sql', event: reply })
          return plans[index]
        }
        assert.equal(planned.size, 3)
        assert.ok(own.has(index), 'the writing lane retains the plan')
        starts.push([index, n])
        await writeFile(work.path, sessions[index].name + '\n')
        if (index === 0) {
          await secondWrote.promise
          emit({ type: 'written', count: 450 })
          firstFlushed.resolve()
        }
        if (index === 1) {
          emit({ type: 'written', count: 650 })
          secondWrote.resolve()
          await firstFlushed.promise
        }
        emit({ type: 'annual_step', step: 'read_decode', durationMs: 400, count: plans[index], failed: false })
        emit({ type: 'strategy', strategy: {
          mode: ['mixed', 'exact', 'coarse'][index], spans: 1, coarseClusters: Number(index !== 1),
          batches: 2, scanned: plans[index] + 10, written: plans[index], sampleMs: 5,
        } })
        emit({ type: 'sql', event: reply })
        return plans[index]
      },
      async close(force) { closures.push([n, force]) },
    }
  })
  const result = await exportAnnualWithLanes(input, lanes, value => progress.push(value), value => steps.push(value))
  assert.deepEqual(starts.slice(0, 2), [[0, 0], [1, 1]])
  assert.deepEqual([...closures].sort(), [[0, false], [1, false]])
  assert.equal(result.count, 1560)
  assert.equal(result.total_count, 1560)
  assert.equal(result.processed_sessions, 3)
  const planning = progress.filter(x => x.annual_progress?.phase === 'planning')
  const writing = progress.filter(x => x.annual_progress?.phase === 'writing')
  assert.ok(planning.some(x => x.annual_progress.active_sessions === 2))
  assert.ok(writing.some(x => x.annual_progress.active_sessions === 2))
  assert.ok(progress.every((event, i) => i === 0 || event.count >= progress[i - 1].count))
  assert.equal(writing.find(x => x.count === 1100).current_session, '排序第一')
  assert.equal(writing.at(-1).current_session, '')
  assert.deepEqual(steps.find(x => x.step === 'read_decode'), {
    type: 'annual_step', step: 'read_decode', durationMs: 1200, count: 1560, failed: false, timeBasis: 'worker-sum',
  })
  assert.deepEqual(steps.find(x => x.type === 'annual_strategy'), {
    type: 'annual_strategy', sessions: 3, exact_sessions: 1, coarse_sessions: 1, mixed_sessions: 1,
    spans: 3, coarseClusters: 2, batches: 6, scanned: 1590, written: 1560, sampleMs: 15, failed: false, timeBasis: 'worker-sum',
  })
  const sql = steps.filter(x => x.type === 'annual_sql')
  assert.equal(sql.length, 12)
  for (const i of [1, 2, 3]) {
    for (const phase of ['plan', 'write']) {
      assert.deepEqual(sql.filter(value => value.sqlScope === 'session-' + i + '.' + phase).map(value => value.event), [request, reply])
    }
  }
  const index = await readFile(join(target, '导出索引.txt'), 'utf8')
  assert.match(index, /排序第一[\s\S]*排序第二[\s\S]*排序第三/)
})

test('nonempty months in both groups feed the same lanes as soon as anchors are ready', { timeout: 5000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'wechat-annual-group-pool-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const target = join(root, 'export.partial')
  const sessions = [0, 1].map(i => ({ id: `group-${i}@chatroom`, name: `合成群 ${i}`, kind: 'group', count: 4 }))
  const positions = [
    [Date.UTC(2026, 0, 31, 15, 59), Date.UTC(2026, 0, 31, 16), Date.UTC(2026, 4, 1), Date.UTC(2026, 8, 1)],
    [Date.UTC(2026, 2, 1), Date.UTC(2026, 5, 1), Date.UTC(2026, 7, 1), Date.UTC(2026, 11, 1)],
  ].map(times => times.map((time, i) => [BigInt(i + 1), BigInt(i + 1), 'message_0', BigInt(time / 1000)]))
  const secondCanScan = Promise.withResolvers()
  const activeBlocks = new Map()
  const seedLane = new Map()
  const seen = [[], []]
  const references = []
  const older = [90n, 90n, 'message_1', BigInt(Date.UTC(2026, 3, 1) / 1000)]
  const progress = []
  let peak = 0
  let crossedGroups = false
  const lanes = Array.from({ length: 4 }, (_, n) => ({
    async run(work, emit) {
      const i = work.index
      if (work.type === 'find_anchors') {
        seedLane.set(i, n)
        if (i === 1) await secondCanScan.promise
        emit({ type: 'anchors', anchors: positions[i], quoteIds: i === 0 ? ['123', '123', '456'] : [] })
        return positions[i].length
      }
      if (work.type === 'locate_windows') {
        assert.equal(activeBlocks.has(n), false)
        assert.equal(work.anchors.length, 1, 'months with no anchors submit no work')
        activeBlocks.set(n, i)
        peak = Math.max(peak, activeBlocks.size)
        crossedGroups ||= new Set(activeBlocks.values()).size === 2
        if (activeBlocks.size >= 2) secondCanScan.resolve()
        const anchor = work.anchors[0]
        seen[i].push(anchor)
        await delay(i === 0 && anchor === positions[0][0] ? 40 : 4)
        activeBlocks.delete(n)
        emit({ type: 'plan_status', status: { stage: 'windows', checked: 1, total: 1 } })
        emit({ type: 'window_spans', spans: [{ start: anchor, end: anchor, main: true }] })
        return 1
      }
      if (work.type === 'locate_references') {
        assert.equal(work.bounds, bounds)
        assert.equal(i, 0)
        assert.equal(seen[0].length, 4)
        const id = work.quoteIds[0]
        references.push(id)
        const missing = id === '456' ? 1 : 0
        emit({ type: 'reference_spans', spans: missing ? [] : [{ start: older, end: older, main: false }], missing })
        return 1
      }
      assert.equal(n, seedLane.get(i))
      if (work.type === 'finish_plan') {
        assert.deepEqual(work.spans.map(span => span.start), i === 0 ? [...positions[i], older] : positions[i])
        assert.equal(work.resolvedMissing, Number(i === 0))
        return work.spans.length
      }
      assert.equal(work.type, 'write')
      await writeFile(work.path, '合成聊天\n')
      return positions[i].length + Number(i === 0)
    },
    async close() {},
  }))
  const result = await exportAnnualWithLanes({ account: 'fixture', mode: 'export', contents: 'own-windows',
    bounds, sessions, target, scope: '合成范围' }, lanes, value => progress.push(value))
  assert.equal(result.count, 9)
  assert.equal(peak, 4)
  assert.equal(crossedGroups, true)
  assert.deepEqual(seen, positions)
  assert.deepEqual(references.sort(), ['123', '456'])
  assert.ok(progress.some(value => value.annual_progress?.active_sessions === 2
    && value.annual_progress.current_workers >= 2))
})

test('cancellation or first lane error waits for both writing lanes before removing the staged directory', async t => {
  const root = await mkdtemp(join(tmpdir(), 'wechat-annual-pool-cancel-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const failed of [true, false]) {
    const target = join(root, failed ? 'failed.partial' : 'cancelled.partial')
    const sessions = [0, 1].map(i => ({ id: 'cancel-' + i, name: '测试会话 ' + i, kind: 'private', count: 4 }))
    const input = { account: 'fixture', mode: 'export', contents: 'own-windows', bounds, sessions, target, scope: '合成范围' }
    const controller = new AbortController()
    const active = new Set()
    const started = Promise.withResolvers()
    const pending = [Promise.withResolvers(), Promise.withResolvers()]
    const cancelled = []
    const steps = []
    const lanes = [0, 1].map(n => {
      let closing
      let report
      return {
        async run(work, emit) {
          if (work.type === 'plan') return 4
          report = emit
          await writeFile(work.path, '尚未发布的文本\n')
          active.add(n)
          if (active.size === 2) started.resolve()
          return pending[n].promise
        },
        close(force) {
          assert.equal(force, true)
          return closing ??= (async () => {
            await delay(5)
            report({ type: 'sql', event: { phase: 'result', sequence: 1, durationMs: 1 } })
            assert.equal((await readdir(target)).length, 2, 'staging remains until the lane exits')
            active.delete(n)
            cancelled.push(n)
            pending[n].reject(new Error('reader stopped'))
          })()
        },
      }
    })
    const outcome = exportAnnualWithLanes(input, lanes, () => {}, step => steps.push(step), controller.signal)
    await started.promise
    if (failed) pending[0].reject(new Error('模拟读取失败'))
    else controller.abort(new Error('用户取消'))
    await assert.rejects(outcome, failed ? /模拟读取失败/ : /用户取消/)
    assert.deepEqual(cancelled.sort(), [0, 1])
    assert.equal(steps.some(step => step.type === 'annual_sql'), false)
    assert.equal(active.size, 0)
    await assert.rejects(readdir(target), { code: 'ENOENT' })
  }
})

test('a failed child-process initialization releases the whole exported process reservation', async t => {
  const root = await mkdtemp(join(tmpdir(), 'wechat-annual-fork-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const sessions = ['a', 'b'].map(id => ({ id, name: id, kind: 'private', count: 1 }))
  const input = { account: 'fixture', databasePath: join(root, 'missing'), manifestPath: join(root, 'missing.json'),
    mode: 'export', contents: 'own-windows', sessions, bounds, target: join(root, 'out.partial'), scope: '合成范围' }
  const signal = AbortSignal.timeout(12_000)
  const updates = []
  await assert.rejects(runAnnualExport(input, event => updates.push(event), signal), /数据库目录/)
  assert.ok(updates.every(event => event.type !== 'complete'))
  assert.deepEqual(await readdir(root), [])
  const slots = await reserveAnnualReadSlots(maxAnnualReadProcesses, signal)
  try { assert.equal(slots.size, maxAnnualReadProcesses) } finally { slots.release() }
})

test('an export waiting for processes reports one prolonged wait and stops reporting after cancellation', async t => {
  const controller = new AbortController()
  const occupied = await reserveAnnualReadSlots(maxAnnualReadProcesses, controller.signal)
  t.after(occupied.release)
  t.after(() => controller.abort())
  let now = 0
  t.mock.method(performance, 'now', () => now)
  t.mock.timers.enable({ apis: ['setInterval'] })
  const updates = []
  const outcome = runAnnualExport({
    account: 'fixture', mode: 'export', contents: 'own-windows', bounds,
    sessions: [{ id: 'fixture', name: 'fixture', kind: 'private', count: 1 }],
  }, event => updates.push(event), controller.signal)
  assert.deepEqual(updates.map(event => event.stage), ['waiting'])
  now = 15_000
  t.mock.timers.tick(15_000)
  assert.equal(updates.length, 1)
  now = 60_000
  t.mock.timers.tick(45_000)
  assert.equal(updates.length, 2)
  assert.equal(updates[1].type, 'annual_activity')
  assert.equal(updates[1].stage, 'waiting')
  assert.equal(updates[1].waitingMs, 60_000)
  now += 120_000
  t.mock.timers.tick(120_000)
  assert.equal(updates.length, 2)

  controller.abort()
  await assert.rejects(outcome, { name: 'AbortError' })
  t.mock.timers.tick(30_000)
  assert.equal(updates.length, 2)
})

test('annual folder holds one UTF-8 TXT per written conversation, with cross-file progress and skipped entries', async t => {
  const root = await mkdtemp(join(tmpdir(), 'wechat-annual-fixture-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const target = join(root, 'wechat-annual.partial')
  const sessions = [
    { id: 'first_fixture_id', name: '../同名:群?✨', kind: 'private', count: 30 },
    { id: 'second_fixture_id', name: '../同名:群?✨', kind: 'private', count: 20 },
    { id: 'empty_fixture_id@chatroom', name: '没有锚点', kind: 'group', count: 2 },
  ]
  const input = { account: 'authorized-account-fixture', mode: 'export', bounds, sessions,
    target, scope: '2026 年 · 合成资料', rankingScope: '2025 年 · 排序' }
  const progress = []
  async function* rows(_reader, session, window) {
    assert.equal(window, bounds)
    if (session.id === sessions[2].id) return
    yield { text: '--- 2026-03-01 ---\n', count: 0 }
    const quantity = session.id === sessions[0].id ? 600 : 500
    for (let n = 0; n < quantity; n++) yield { text: '我 08:00:00:\n合成语料 ' + n + '\n', count: 1 }
    yield { text: '--- 附录 ---\n无其他材料\n', count: 0 }
  }
  const outcome = await exportAnnual({}, input, event => progress.push(event), rows)
  assert.deepEqual(outcome, { count: 1100, processed_sessions: 3, total_sessions: 3, current_session: '' })
  assert.deepEqual([...new Set(progress.map(event => event.count))], [0, 600, 1000, 1100])
  assert.equal(progress.find(event => event.count === 1000).processed_sessions, 1)
  assert.equal(progress.at(-1).count, 1100)
  assert.deepEqual(await readdir(root), ['wechat-annual.partial'])
  const entries = new Map()
  for (const name of await readdir(target)) entries.set(name, await readFile(join(target, name), 'utf8'))
  assert.equal(entries.size, 3)
  const index = entries.get('导出索引.txt')
  assert.match(index, /所选时段没有可确认的本人发言/)
  assert.match(index, /共 1100 条消息/)
  assert.match(index, /会话排序范围 · 2025 年 · 排序/)
  assert.match(index, /统计范围内本人 30 条 · 导出 600 条/)
  assert.doesNotMatch(index, /fixture_id|authorized-account/)
  entries.delete('导出索引.txt')
  for (const [name, content] of entries) {
    assert.match(name, /^C[\da-f]{14}-单聊-/)
    assert.doesNotMatch(name, /[<>:"/\\|?*]/)
    assert.ok(index.includes(name))
    assert.match(content, /^--- 2026-03-01 ---\n我 08:00:00:\n合成语料 0\n/)
    assert.ok(content.endsWith('--- 附录 ---\n无其他材料\n'))
  }
  assert.deepEqual([...entries.values()].map(value => value.match(/合成语料/g).length).sort((a, b) => a - b), [500, 600])
})

test('annual folders merge windows around every owner message and skip chats without an owner message', async t => {
  const root = await mkdtemp(join(tmpdir(), 'wechat-annual-own-windows-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const target = join(root, 'wechat-annual.partial')
  const sessions = [
    { id: 'active@chatroom', name: '测试会话', kind: 'group', count: 17 },
    { id: 'empty@chatroom', name: '空白会话', kind: 'group', count: 3 },
  ]
  const dates = { startSeconds: bounds.start / 1000, endSeconds: bounds.end / 1000 }
  const owner = 'fixture-owner'
  const guest = 'fixture-guest'
  const march = Date.UTC(2026, 2, 1)
  const sample = (date, seconds, username, text, index) => ({
    messageId: 'message_0:' + index, timestampMs: date + seconds * 1000,
    direction: username === owner ? 'out' : 'in', sender: { username, display_name: username === owner ? '我' : '小林' },
    type_code: 1, kind: 'text', text, quotes: [],
  })
  const messages = [
    sample(bounds.start, 30, guest, '一月共同前文', 1),
    sample(bounds.start, 31, owner, '一月本人第一句', 2),
    ...Array.from({ length: 10 }, (_, i) =>
      sample(bounds.start, 32 + i, owner, i === 0 ? '一月本人第二句' : '一月本人密集发言 ' + (i + 1), i + 3)),
    sample(march, 20, guest, '三月前文', 13),
    sample(march, 21, owner, '三月本人发言', 14),
    sample(march, 22, guest, '最后锚点之后的发言', 15),
  ]
  const requested = []
  let denseProbes = 0
  const reader = {
    ownerUsername: () => owner,
    contacts: () => new Map(),
    historyCount(session, { positions }) {
      assert.equal(session, sessions[0].id)
      return Number(positions.end[0] - positions.start[0] + 1n)
    },
    history(session, options) {
      assert.ok(options.startSeconds >= dates.startSeconds)
      assert.ok(options.endSeconds <= dates.endSeconds)
      assert.deepEqual(options.quoteBounds, dates)
      requested.push([session, options.memberId])
      if (options.windowProbe && options.positions) denseProbes++
      const available = session === sessions[0].id ? messages : [sample(march, 45, guest, '没有本人锚点', 1)]
      const rows = available.map((message, index) => ({
        message, cursor: [BigInt(index + 1), BigInt(index + 1), 'message_0', BigInt(message.timestampMs / 1000)],
      })).filter(({ message, cursor }) => {
        const stamp = message.timestampMs / 1000
        return stamp >= options.startSeconds && stamp < options.endSeconds
          && (!options.memberId || message.sender.username === options.memberId)
          && (!options.before || cursor[0] < options.before[0])
          && (!options.after || cursor[0] > options.after[0])
          && (!options.positions || (cursor[0] >= options.positions.start[0] && cursor[0] <= options.positions.end[0]))
      })
      if (!options.ascending && !options.after) rows.reverse()
      const page = rows.slice(0, options.limit)
      return { items: page.map(row => row.message), positions: page.map(row => row.cursor),
        last: page.at(-1)?.cursor, has_more: rows.length > page.length }
    },
  }
  const input = { account: 'fixture', mode: 'export', contents: 'own-windows', bounds, sessions, target,
    scope: '北京时间 2026-01-01 至 2026-12-31', rankingScope: '北京时间 2025-01-01 至 2025-12-31' }
  const updates = []
  const result = await exportAnnual(reader, input, event => updates.push(event))
  assert.equal(result.total_count, 14)
  assert.equal(updates[0].annual_progress.phase, 'planning')
  assert.deepEqual(updates.filter(event => event.annual_progress?.phase === 'writing')
    .map(event => [event.count, event.annual_progress.session_count, event.annual_progress.session_total]), [
    [0, 0, 14], [14, 14, 14], [14, 0, 0], [14, 0, 0],
  ])
  assert.ok(requested.some(([session, member]) => session === sessions[0].id && member === owner))
  assert.ok(requested.some(([session, member]) => session === sessions[1].id && member === owner))
  assert.equal(denseProbes, 1)
  assert.equal(result.count, 14)
  assert.equal(result.processed_sessions, 2)
  const files = await readdir(target)
  assert.equal(files.length, 2)
  const index = await readFile(join(target, '导出索引.txt'), 'utf8')
  assert.match(index, /以每条本人发言为锚点/)
  assert.match(index, /会话排序范围 · 北京时间 2025-01-01 至 2025-12-31/)
  assert.match(index, /统计范围内本人 17 条 · 导出 14 条/)
  assert.match(index, /统计范围内本人 3 条 · 略过：所选时段没有可确认的本人发言/)
  const txt = files.find(name => name !== '导出索引.txt')
  const content = await readFile(join(target, txt), 'utf8')
  assert.match(content, /一月共同前文[\s\S]*一月本人第一句[\s\S]*一月本人第二句[\s\S]*三月前文[\s\S]*三月本人发言/)
  assert.equal(content.match(/一月共同前文/g).length, 1)
  assert.equal(content.match(/一月本人密集发言/g).length, 9)
  assert.doesNotMatch(content, /最后锚点之后的发言|没有本人锚点/)

  const legacy = { ...input, contents: undefined, target: join(root, 'legacy.partial') }
  const previous = await exportAnnual(reader, legacy, () => {})
  assert.equal(previous.count, 2)
  const legacyContents = await readFile(join(legacy.target, txt), 'utf8')
  assert.doesNotMatch(legacyContents, /一月本人第一句/)
  assert.match(legacyContents, /三月本人发言/)
})

test('an existing staging directory stays intact when output cannot start', async t => {
  const root = await mkdtemp(join(tmpdir(), 'wechat-annual-collision-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const target = join(root, 'wechat-annual.partial')
  await mkdir(target)
  await writeFile(join(target, 'keep.txt'), 'existing')
  const input = { mode: 'export', account: 'fixture', bounds, sessions: [], target, scope: '范围' }
  await assert.rejects(exportAnnual({}, input, () => {}), { code: 'EEXIST' })
  assert.equal(await readFile(join(target, 'keep.txt'), 'utf8'), 'existing')
})

test('a failed writer removes its incomplete staging directory', async t => {
  const root = await mkdtemp(join(tmpdir(), 'wechat-annual-interrupt-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const target = join(root, 'wechat-annual.partial')
  const session = { id: 'fixture-session', name: '写入错误', kind: 'private', count: 1 }
  const input = { mode: 'export', account: 'fixture', bounds, sessions: [session], target, scope: '范围' }
  async function* rows() {
    yield { text: '模拟未完成的记录\n', count: 1 }
    throw new Error('模拟读入失败')
  }
  await assert.rejects(exportAnnual({}, input, () => {}, rows), /模拟读入失败/)
  assert.deepEqual(await readdir(root), [])
})

test('recovery keeps a published folder and a legacy ZIP while removing interrupted staged folders', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'wechat-annual-recover-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const exports = join(dataDir, 'exports')
  const account = 'a'.repeat(24)
  const readers = { selected(ref) { assert.equal(ref, account); return {} } }
  const logs = { lifecycle() {} }
  const base = { account_ref: account, kind: 'annual', format: 'folder', created_at: '2026-01-02T03:04:00+08:00',
    session_id: '', session_name: '岁末来信聊天文本', scope: '北京时间 2025-01-01 至 2025-12-31',
    status: 'running', count: 7, total_count: null, total_sessions: 2, processed_sessions: 2 }
  const seed = new ChatExportService({ dataDir }, readers, logs)
  assert.deepEqual(seed.list(account), [])
  await seed.onApplicationShutdown()

  const jobs = [
    { ...base, id: '1'.repeat(32) },
    { ...base, id: '2'.repeat(32), status: 'cancelling' },
    { ...base, id: '3'.repeat(32), format: 'html', status: 'completed' },
  ]
  const published = join(exports, '20260102-' + jobs[0].id, 'wechat-annual')
  const partial = join(exports, '20260102-' + jobs[1].id, 'wechat-annual.partial')
  const legacy = join(exports, '20260102-' + jobs[2].id, 'wechat-annual.zip')
  await mkdir(published, { recursive: true })
  await writeFile(join(published, '导出索引.txt'), '合成目录')
  await mkdir(partial, { recursive: true })
  await writeFile(join(partial, '中断记录.txt'), '临时内容')
  await mkdir(join(legacy, '..'), { recursive: true })
  await writeFile(legacy, '已有 ZIP')
  jobs[2].path = legacy
  const db = new DatabaseSync(join(exports, '.jobs.sqlite'))
  for (const job of jobs) {
    db.prepare('INSERT INTO jobs(id, account_ref, status, created_at, metadata) VALUES (?,?,?,?,?)')
      .run(job.id, account, job.status, job.created_at, JSON.stringify(job))
  }
  db.close()

  const resumed = new ChatExportService({ dataDir }, readers, logs)
  try {
    const found = resumed.detail(account, jobs[0].id)
    assert.equal(found.status, 'completed')
    assert.equal(found.total_count, 7)
    assert.equal(Object.hasOwn(found, 'path'), false)
    const folder = resumed.folderSource(account, jobs[0].id)
    assert.equal(await readFile(join(folder.path, '导出索引.txt'), 'utf8'), '合成目录')
    assert.equal(folder.filename, '岁末来信聊天文本-2025-01-01~2025-12-31')
    assert.equal(resumed.detail(account, jobs[1].id).status, 'cancelled')
    await assert.rejects(readdir(partial), { code: 'ENOENT' })
    assert.throws(() => resumed.folderSource(account, jobs[1].id), { status: 404 })
    assert.throws(() => resumed.folderSource(account, jobs[2].id), { status: 404 })
    const headers = []
    const downloaded = resumed.download(account, jobs[2].id, 'zip', {
      set(value) { headers.push(value) },
      sendFile(path) { return path },
    })
    assert.equal(await readFile(downloaded, 'utf8'), '已有 ZIP')
    assert.equal(headers[0]['Content-Type'], 'application/zip')
  } finally {
    await resumed.onApplicationShutdown()
  }
})

