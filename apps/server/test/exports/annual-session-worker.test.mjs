import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import Database from 'better-sqlite3-multiple-ciphers'
import { runAnnualExport } from '../../dist/exports/annual-export-worker.js'
import { annualOwnWindowRows, planAnnualOwnWindows } from '../../dist/exports/annual-material.js'
import { SqlcipherReader, closeAllMessageConnections } from '../../dist/reader/sqlcipher-reader.js'
import { localSessionLane } from '../../dist/exports/annual-session-worker.js'
import { quotedMessageServerId } from '../../dist/messages/message-structured.js'
import { traceSqlDatabase } from '../../dist/observability/sql-trace.js'

async function messageShards(t, prefix, speakers, populate, populateOlder) {
  const root = await mkdtemp(join(tmpdir(), prefix))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'message'))
  const manifestPath = join(root, 'fixture-manifest.json')
  const fixtureKey = '41'.repeat(32)
  const contents = populateOlder ? [populate, populateOlder] : [populate]
  const manifest = {}
  for (const [i, write] of contents.entries()) {
    const relative = 'message/message_' + i + '.db'
    manifest[relative] = fixtureKey
    const db = new Database(join(root, relative))
    try {
      db.pragma("cipher = 'sqlcipher'")
      db.pragma('legacy = 4')
      db.pragma(`key = "x'${fixtureKey}'"`)
      db.exec('CREATE TABLE Name2Id (user_name TEXT)')
      const user = db.prepare('INSERT INTO Name2Id(user_name) VALUES (?)')
      for (const speaker of speakers) user.run(speaker)
      db.transaction(write)(db)
    } finally {
      db.close()
    }
  }
  await writeFile(manifestPath, JSON.stringify(manifest))
  return { root, manifestPath }
}

test('group anchor, locate and finish actions keep seeds in their initiating lane and reset SQL counters per action', async t => {
  const root = await mkdtemp(join(tmpdir(), 'wechat-annual-lane-'))
  const db = new Database(':memory:')
  t.after(async () => { db.close(); await rm(root, { recursive: true, force: true }) })
  const start = Date.UTC(2026, 0, 1)
  const bounds = { start, end: start + 100_000_000 }
  const owner = 'fixture-owner'
  const quoteId = '9001'
  const session = { id: 'fixture@chatroom', name: '合成群聊', kind: 'group', count: 2 }
  const messages = [
    [30, 'fixture-guest', '可回查的旧消息'],
    [4000, 'fixture-guest', '前文'],
    [4010, owner, '第一条本人消息'],
    [4020, owner, '第二条本人消息'],
  ].map(([second, sender, text], i) => ({
    messageId: 'message_0:' + (i + 1), timestampMs: start + second * 1000,
    direction: sender === owner ? 'out' : 'in', sender: { username: sender, display_name: sender },
    type_code: 1, kind: 'text', text, quotes: [], ...(i === 2 ? { [quotedMessageServerId]: quoteId } : {}),
  }))
  let quoteLookups = 0
  const read = {
    ownerUsername: () => owner,
    contacts: () => new Map(),
    localMessageId(id, ref) {
      assert.equal(id, session.id)
      assert.equal(ref, quoteId)
      quoteLookups++
      return messages[0].messageId
    },
    history(id, options) {
      assert.equal(id, session.id)
      traceSqlDatabase(db, 'message/message_0.db').prepare('SELECT 1 AS fixture').get()
      const matches = messages.map((message, index) => {
        const n = BigInt(index + 1)
        return { message, cursor: [n, n, 'message_0', BigInt(message.timestampMs / 1000)] }
      }).filter(({ message, cursor }) => cursor[3] >= BigInt(options.startSeconds) && cursor[3] < BigInt(options.endSeconds)
        && (!options.memberId || message.sender.username === options.memberId)
        && (!options.message || cursor[1] === options.message.localId)
        && (!options.after || cursor[0] > options.after[0])
        && (!options.before || cursor[0] < options.before[0])
        && (!options.positions || (cursor[0] >= options.positions.start[0] && cursor[0] <= options.positions.end[0])))
      if (!options.ascending && !options.after) matches.reverse()
      const page = matches.slice(0, options.limit)
      return { items: page.map(row => row.message), positions: page.map(row => row.cursor),
        last: page.at(-1)?.cursor, has_more: matches.length > page.length }
    },
    historyCount(id, options) {
      return this.history(id, { ...options, limit: 100 }).items.length
    },
  }
  const primary = localSessionLane(read)
  const secondary = localSessionLane(read)
  const signal = new AbortController().signal
  const base = { index: 0, session, bounds }
  const scan = []
  assert.equal(await primary.run({ ...base, type: 'find_anchors' }, event => scan.push(event), signal), 2)
  const anchorEvent = scan.find(event => event.type === 'anchors')
  assert.deepEqual(Object.keys(anchorEvent).sort(), ['anchors', 'coverage', 'quoteIds', 'type'])
  assert.equal(anchorEvent.coverage, undefined)
  assert.equal(anchorEvent.anchors.length, 2)
  assert.deepEqual(anchorEvent.quoteIds, [quoteId])
  assert.equal(typeof anchorEvent.anchors[0][0], 'bigint')
  assert.equal(quoteLookups, 0)

  const first = []
  const second = []
  for (const [i, lane, events] of [[0, primary, first], [1, secondary, second]]) {
    const anchors = structuredClone(anchorEvent.anchors.slice(i, i + 1))
    assert.equal(await lane.run({ ...base, type: 'locate_windows', anchors }, event => events.push(event), signal), 1)
    assert.ok(events.some(event => event.type === 'plan_status' && event.status.stage === 'windows'
      && event.status.checked === 1 && event.status.total === 1))
  }
  const spans = [...first, ...second].filter(event => event.type === 'window_spans').flatMap(event => event.spans)
  const finish = { ...base, type: 'finish_plan', spans }
  await assert.rejects(secondary.run(finish, () => {}, signal), /群聊窗口已失效/)
  const finalized = []
  assert.equal(await primary.run(finish, event => finalized.push(event), signal), 4)
  assert.equal(quoteLookups, 1)
  await assert.rejects(primary.run(finish, () => {}, signal), /群聊窗口已失效/)
  assert.deepEqual([scan, first, second, finalized].map(events =>
    events.find(event => event.type === 'annual_step' && event.step === 'find_windows').count), [0, 0, 0, 1])

  const filename = join(root, 'result.txt')
  const writing = []
  assert.equal(await primary.run({ ...base, type: 'write', planned: true, path: filename, offset: 0 },
    event => writing.push(event), signal), 4)
  assert.match(await readFile(filename, 'utf8'), /可回查的旧消息[\s\S]*第一条本人消息[\s\S]*第二条本人消息/)
  for (const events of [scan, first, second, finalized, writing]) {
    assert.equal(events.find(event => event.type === 'sql' && event.event.phase === 'request').event.sequence, 1)
  }
  await Promise.all([primary.close(false), secondary.close(false)])
})

test('a busy month has twelve real window tasks and writes unique ordered TXT windows', { timeout: 60_000 }, async t => {
  const owner = 'fixture-owner'
  const guest = 'fixture-guest'
  const session = { id: 'fixture@chatroom', name: '真实进程合成群', kind: 'group', count: 12 }
  const table = 'Msg_' + createHash('md5').update(session.id).digest('hex')
  const startSeconds = Date.UTC(2026, 0, 1) / 1000
  const { root, manifestPath } = await messageShards(t, 'wechat-annual-ten-process-', [owner, guest], db => {
    db.exec(`
      CREATE TABLE ${table} (local_id INTEGER PRIMARY KEY, sort_seq INTEGER, create_time INTEGER,
        local_type INTEGER, message_content TEXT, real_sender_id INTEGER);
    `)
    const insert = db.prepare(`INSERT INTO ${table} VALUES (?, ?, ?, 1, ?, ?)`)
    let id = 0
    for (let group = 0; group < 12; group++) {
      const stamp = startSeconds + group * 7200 + 60
      insert.run(++id, id, stamp, guest + ':\n前文-' + group, 2)
      insert.run(++id, id, stamp + 1, '本人-' + group, 1)
      insert.run(++id, id, stamp + 100, guest + ':\n范围外-' + group, 2)
    }
  })
  const target = join(root, 'export.partial')
  const bounds = { start: startSeconds * 1000, end: (startSeconds + 86400) * 1000 }
  const updates = []
  const signal = AbortSignal.timeout(55_000)
  await runAnnualExport({ mode: 'export', contents: 'own-windows', account: owner, databasePath: root, manifestPath,
    sessions: [session], bounds, target, scope: '合成日期范围' }, value => updates.push(value), signal)
  const result = updates.find(value => value.type === 'complete')
  assert.equal(result.count, 24)
  assert.equal(result.total_count, 24)
  assert.equal(result.processed_sessions, 1)
  const windowProgress = updates.filter(value => value.annual_progress?.current_stage === 'windows')
    .map(value => value.annual_progress)
  assert.ok(windowProgress.some(value => value.current_workers > 1 && value.current_workers <= 10))
  assert.ok(windowProgress.some(value => value.current_total === 12))
  const [locate, merge] = ['locate_windows', 'merge_windows'].map(step => {
    const matching = updates.filter(value => value.type === 'annual_step' && value.step === step)
    assert.equal(matching.length, 1, step)
    assert.equal(matching[0].count, 12, step)
    assert.equal(matching[0].failed, false, step)
    assert.ok(Number.isFinite(matching[0].durationMs) && matching[0].durationMs >= 0, step)
    return matching[0]
  })
  const sql = updates.filter(value => value.type === 'annual_sql')
  const scopes = Array.from({ length: 12 }, (_, i) => 'session-1.windows-' + (i + 1))
  const actual = [...new Set(sql.filter(value => value.sqlScope.startsWith('session-1.windows-')).map(value => value.sqlScope))]
  assert.deepEqual(actual.sort(), scopes.sort())
  for (const scope of ['session-1.anchors', 'session-1.finish', 'session-1.write', ...scopes]) {
    const events = sql.filter(value => value.sqlScope === scope).map(value => value.event)
    assert.ok(events.length >= 2, scope)
    assert.equal(events[0].phase, 'request', scope)
    assert.equal(events[0].sequence, 1, scope)
    assert.ok(events.some(value => value.phase === 'result' && value.sequence === 1), scope)
  }
  const files = await readdir(target)
  assert.equal(files.length, 2)
  const content = await readFile(join(target, files.find(name => name !== '导出索引.txt')), 'utf8')
  assert.deepEqual(content.match(/(?:前文|本人)-\d+/g), Array.from({ length: 12 }, (_, i) => ['前文-' + i, '本人-' + i]).flat())
  assert.doesNotMatch(content, /范围外-/)
  const elapsed = events => events.reduce((sum, value) => sum + (value.event.durationMs ?? 0), 0)
  t.diagnostic('合成数据，窗口定位用时 ' + locate.durationMs.toFixed(2) + ' ms，区间合并用时 ' + merge.durationMs.toFixed(2)
    + ' ms。窗口定位 SQL 累计 ' + elapsed(sql.filter(value => scopes.includes(value.sqlScope))).toFixed(2)
    + ' ms，定稿 SQL 累计 ' + elapsed(sql.filter(value => value.sqlScope === 'session-1.finish')).toFixed(2) + ' ms。')
})

test('two groups share at most ten real reading processes across nonempty months and retain cross-month context and quotes',
  { timeout: 60_000 }, async t => {
    const owner = 'fixture-owner'
    const guest = 'fixture-guest'
    const monthStart = month => Date.UTC(2026, month, 1) / 1000 - 8 * 3600
    const months = [1, 3, 5, 7, 9, 11]
    const names = ['甲组', '乙组']
    const sessions = names.map((name, i) => ({ id: 'fixture-' + i + '@chatroom', name, kind: 'group', count: months.length }))
    const expected = new Map()
    const createTable = (db, session) => {
      const table = 'Msg_' + createHash('md5').update(session.id).digest('hex')
      db.exec(`CREATE TABLE ${table} (local_id INTEGER PRIMARY KEY, sort_seq INTEGER, create_time INTEGER,
        local_type INTEGER, message_content TEXT, real_sender_id INTEGER, server_id INTEGER)`)
      return db.prepare(`INSERT INTO ${table} VALUES (?, ?, ?, ?, ?, ?, ?)`)
    }
    const { root, manifestPath } = await messageShards(t, 'wechat-annual-month-process-', [owner, guest], db => {
      for (const [i, session] of sessions.entries()) {
        const insert = createTable(db, session)
        const rows = []
        const referenceId = 9000 + i
        const outsideId = 9100 + i
        const otherSessionId = 9200 + i
        for (const month of months) {
          const anchor = monthStart(month) + 10
          rows.push({ stamp: anchor - 40, text: session.name + '-跨月前文-' + month })
          const text = session.name + '-本人-' + month
          const quotedId = month === 1 ? outsideId : month === 5 ? otherSessionId : month === 11 ? referenceId : undefined
          const xml = `<msg><appmsg><type>57</type><title>${text}</title><refermsg><type>1</type><svrid>${quotedId}</svrid>
            <displayname>合成作者</displayname><content>合成引用摘要</content></refermsg></appmsg></msg>`
          rows.push({ stamp: anchor, text, sender: 1, ...(quotedId ? { type: 49, xml } : {}) })
          rows.push({ stamp: anchor + 30, text: session.name + '-漏出-锚点之后', omitted: true })
        }
        const referenceTime = monthStart(2) + 14 * 86400
        for (let offset = -11; offset <= 11; ++offset) {
          const omitted = Math.abs(offset) > 10
          rows.push({ stamp: referenceTime + offset,
            text: session.name + (offset === 0 ? '-引用原文' : omitted ? '-漏出-引用之外' : '-引用邻居-' + offset),
            omitted, ...(offset === 0 ? { server: referenceId } : {}) })
        }
        rows.push({ stamp: monthStart(0) - 1, text: session.name + '-漏出-引用范围之外', omitted: true, server: outsideId })
        rows.push({ stamp: monthStart(4) + 14 * 86400, text: session.name + '-漏出-他群引用', omitted: true, server: 9200 + (1 - i) })
        rows.sort((a, b) => a.stamp - b.stamp)
        expected.set(session.name, rows.filter(row => !row.omitted).map(row => row.text))
        for (const [j, row] of rows.entries()) {
          const id = j + 1
          insert.run(id, id, row.stamp, row.type ?? 1,
            row.xml ?? (row.sender === 1 ? row.text : guest + ':\n' + row.text), row.sender ?? 2, row.server ?? id)
        }
      }
    }, db => {
      for (const session of sessions) {
        createTable(db, session).run(1, 1, monthStart(0) + 1800, 1, guest + ':\n' + session.name + '-漏出-无交集分库', 2, 91)
      }
    })
    const target = join(root, 'export.partial')
    const bounds = { start: monthStart(0) * 1000, end: monthStart(12) * 1000 }
    const updates = []
    const childProcess = createRequire(import.meta.url)('node:child_process')
    const fork = childProcess.fork
    const open = new Set()
    let peak = 0
    const observedFork = t.mock.method(childProcess, 'fork', (file, args, options) => {
      const child = fork(file, args, options)
      if (args?.includes('--annual-session-io') && child.pid) {
        open.add(child)
        peak = Math.max(peak, open.size)
        child.once('close', () => open.delete(child))
      }
      return child
    })
    syncBuiltinESMExports()
    try {
      await runAnnualExport({ mode: 'export', contents: 'own-windows', account: owner, databasePath: root, manifestPath,
        sessions, bounds, target, scope: '合成年度' }, value => updates.push(value), AbortSignal.timeout(55_000))
    } finally {
      observedFork.mock.restore()
      syncBuiltinESMExports()
    }
    assert.equal(peak, 10, 'peak live annual export subprocesses')
    assert.equal(open.size, 0)
    const result = updates.find(value => value.type === 'complete')
    assert.equal(result.count, 66)
    assert.equal(result.total_count, 66)
    assert.equal(result.processed_sessions, 2)

    const sql = updates.filter(value => value.type === 'annual_sql')
    const olderQueries = sql.filter(value => value.event.phase === 'request' && value.event.database === 'message/message_1.db')
    for (let i = 1; i <= sessions.length; ++i) {
      const prefix = 'session-' + i
      const groupScopes = new Set(sql.filter(value => value.sqlScope.startsWith(prefix + '.windows-')).map(value => value.sqlScope))
      assert.equal(groupScopes.size, months.length, prefix + ' schedules exactly the occupied months')
      for (const scope of groupScopes) {
        const events = sql.filter(value => value.sqlScope === scope).map(value => value.event)
        assert.equal(events[0].phase, 'request', scope)
        assert.equal(events[0].sequence, 1, scope)
        assert.ok(events.some(value => value.phase === 'result' && value.sequence === 1), scope)
      }
      const referenceSql = sql.filter(value => value.sqlScope.startsWith(prefix + '.references-') && value.event.phase === 'request'
        && value.event.sql.includes('server_id'))
      for (const baseId of [8999, 9099, 9199]) {
        assert.ok(referenceSql.some(value => value.event.bindings.includes(String(baseId + i))), prefix + ' queries quote independently')
      }
      assert.equal(olderQueries.filter(value => value.sqlScope === prefix + '.anchors'
        && value.event.sql.includes('min(m.create_time)')).length, 1)
      assert.ok(olderQueries.every(value => !groupScopes.has(value.sqlScope)))
    }
    const files = await readdir(target)
    assert.equal(files.length, 3)
    for (const name of names) {
      const file = files.find(entry => entry.endsWith('-' + name + '.txt'))
      const content = await readFile(join(target, file), 'utf8')
      const messageLines = content.split('\n').map(line => line.replace(/^\[[^\]]+\]\s*/, ''))
        .filter(line => line.startsWith(name + '-'))
      assert.deepEqual(messageLines, expected.get(name))
      assert.match(content, /^> 合成作者：合成引用摘要$/m)
      assert.doesNotMatch(content, /漏出/)
      const other = names.find(value => value !== name)
      assert.ok(!content.includes(other + '-'))
    }
  })

test('large group shares ordered position scans across anchors and quotes, with byte-identical TXT', { timeout: 60000 }, async t => {
  const owner = 'fixture-owner'
  const guest = 'fixture-guest'
  const session = { id: 'scan-fixture@chatroom', name: '合成大群', kind: 'group', count: 72 }
  const start = Date.UTC(2026, 0, 1)
  const bounds = { start, end: Date.UTC(2027, 0, 1) }
  const table = 'Msg_' + createHash('md5').update(session.id).digest('hex')
  const fixture = shard => db => {
    db.exec(`CREATE TABLE ${table} (local_id INTEGER PRIMARY KEY, sort_seq INTEGER, create_time INTEGER,
      local_type INTEGER, message_content TEXT, real_sender_id INTEGER, server_id INTEGER)`)
    const add = db.prepare(`INSERT INTO ${table} VALUES (?, ?, ?, ?, ?, ?, ?)`)
    for (let id = 1; id <= 1500; id++) {
      const stamp = start / 1000 + (id < 100 ? 0 : 180 * 86400) + Math.floor(id / 3) * 77
      const own = shard === 0 && id % 20 === 0 && id >= 80
      const original = id === 80 ? 900000 : id === 340 ? 8 : id === 460 ? 1999 : Math.max(8, id - 13)
      const text = own
        ? `<msg><appmsg><type>57</type><title>引用-${id}</title><refermsg><type>1</type><svrid>${original}</svrid><displayname>成员</displayname><content>摘要</content></refermsg></appmsg></msg>`
        : guest + ':\n位置-' + shard + '-' + id
      add.run(id, id, stamp, own ? 49 : 1, text, own ? 1 : 2, shard === 1 ? id : 5000 + id)
    }
  }
  const { root, manifestPath } = await messageShards(t, 'wechat-annual-indexed-', [owner, guest], fixture(0), fixture(1))
  const reader = new SqlcipherReader(owner, root, manifestPath)
  let expected = ''
  let plan
  const priorStart = performance.now()
  try {
    plan = await planAnnualOwnWindows(reader, session, bounds)
    for await (const row of annualOwnWindowRows(reader, session, bounds, plan)) expected += row.text
  } finally {
    closeAllMessageConnections()
  }
  const priorMs = performance.now() - priorStart
  const target = join(root, 'export.partial')
  const events = []
  const nextStart = performance.now()
  await runAnnualExport({ mode: 'export', contents: 'own-windows', account: owner, databasePath: root, manifestPath,
    sessions: [session], bounds, target, scope: '合成年度' }, event => events.push(event), AbortSignal.timeout(50000))
  const finished = events.find(event => event.type === 'complete')
  t.diagnostic(`synthetic two-shard TXT: ${priorMs.toFixed(1)} ms legacy, ${(performance.now() - nextStart).toFixed(1)} ms with worker startup`)
  assert.equal(finished.total_count, plan.count)
  assert.equal(finished.count, plan.count)
  const name = (await readdir(target)).find(file => file.endsWith('合成大群.txt'))
  assert.equal(await readFile(join(target, name), 'utf8'), expected)
  const requests = events.filter(e => e.type === 'annual_sql' && e.event.phase === 'request')
  const scans = requests.filter(e => e.sqlScope.includes('.positions-') && /ORDER BY/.test(e.event.sql))
  assert.deepEqual(scans.map(e => e.event.database).sort(), ['message/message_0.db', 'message/message_1.db'])
  assert.equal(requests.some(e => /\.(windows|references)-/.test(e.sqlScope)), false)
  assert.equal(requests.some(e => /SELECT count\(\*\)/i.test(e.event.sql)), false)
  assert.ok(events.some(e => e.annual_progress?.current_stage === 'positions' && e.annual_progress.current_workers === 2))
  assert.ok(requests.some(e => e.sqlScope.endsWith('.write') && e.event.sql.includes('m.local_id IN')))
})
