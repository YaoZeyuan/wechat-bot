import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempDisposableSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import Database from 'better-sqlite3-multiple-ciphers'
import { annualOwnWindowRows, annualRows, finishAnnualGroupPlan, locateAnnualGroupWindows, locateAnnualReferences,
  planAnnualOwnWindows, rankAnnual, readAnnualGroupSeeds } from '../../dist/exports/annual-material.js'
import { exportAnnual } from '../../dist/exports/annual-export-worker.js'
import { comparePositions, SqlcipherReader } from '../../dist/reader/sqlcipher-reader.js'

const owner = 'fixture-owner'
const group = { id: 'fixture-group@chatroom', name: '读书群', kind: 'group' }
const chat = { id: 'fixture-friend', name: '小林的会话', kind: 'private' }
const hour = 3_600_000
const day = 24 * hour
const first = Date.parse('2025-01-01T00:00:00+08:00')
const bounds = { start: first, end: first + 365 * day }

// Exercise the normal history queries using only plain in-memory SQLite.
// Filenames let the reader enumerate the fixture shards. open() serves only
// the explicitly registered test databases.
function fixture(t) {
  const folder = mkdtempDisposableSync(join(tmpdir(), 'annual-material-'))
  const manifest = join(folder.path, 'fixture.json')
  writeFileSync(manifest, JSON.stringify({ 'contact/contact.db': '0'.repeat(64) }))
  mkdirSync(join(folder.path, 'message'))
  const databases = new Map()
  const opened = []
  const contacts = new Database(':memory:')
  databases.set('contact/contact.db', contacts)
  contacts.exec(`
    CREATE TABLE contact (username TEXT, nick_name TEXT, remark TEXT);
    INSERT INTO contact VALUES
      ('${owner}', '我的昵称', '本人备注'),
      ('${chat.id}', '小林昵称', '小林备注'||char(10)||'夜班'),
      ('${group.id}', '读书群', '群备注'),
      ('guest-a', '甲昵称', '甲备注'),
      ('guest-b', '乙昵称', ''),
      ('guest-c', '丙昵称', '');
  `)
  class PlainReader extends SqlcipherReader {
    open(name, query) {
      assert.ok(databases.has(name), '测试只读取已注册的合成数据库')
      opened.push(name)
      return query(databases.get(name))
    }
    groupNames(_db, id) {
      return id === group.id ? new Map([['guest-a', '甲群昵称'], ['guest-b', '乙群昵称']]) : new Map()
    }
  }
  const reader = new PlainReader(owner, folder.path, manifest)
  t.after(() => {
    for (const db of databases.values()) db.close()
    folder.remove()
  })
  function shard(n, variant) {
    const name = 'message/' + (typeof n === 'number' ? 'message_' + n + '.db' : n)
    const db = new Database(':memory:')
    writeFileSync(join(folder.path, name), '')
    databases.set(name, db)
    if (variant === 'missing-column') db.exec('CREATE TABLE Name2Id (unused TEXT)')
    else if (variant !== 'missing-table') db.exec(`CREATE TABLE Name2Id (user_name TEXT);
      INSERT INTO Name2Id VALUES ('${owner}'), ('${chat.id}'), ('guest-a'), ('guest-b'), ('guest-c'), ('FIXTURE-OWNER');`)
    if (variant === 'duplicate-owner') db.exec(`INSERT INTO Name2Id VALUES ('${owner}');`)
    const prepared = new Map()
    return (session, row) => {
      let insert = prepared.get(session.id)
      if (!insert) {
        const hash = createHash('md5').update(session.id).digest('hex')
        const table = variant === 'uppercase-table' ? 'MSG_' + hash.toUpperCase() : 'Msg_' + hash
        const sender = variant === 'missing-sender' ? 'unused' : 'real_sender_id'
        db.exec(`CREATE TABLE ${table} (
          local_id INTEGER PRIMARY KEY, sort_seq INTEGER, create_time INTEGER, local_type INTEGER,
          message_content TEXT, ${sender} INTEGER, server_id INTEGER, source TEXT
        )`)
        insert = db.prepare(`INSERT INTO ${table} VALUES(?,?,?,?,?,?,?,NULL)`)
        prepared.set(session.id, insert)
      }
      insert.run(row.id, row.seq ?? row.id, row.time / 1000, row.type ?? 1, row.text ?? 'msg-' + row.id,
        row.sender ?? 2, row.server ?? row.id)
    }
  }
  return { reader, shard, opened }
}

function quote(text, target, summary = '原有摘要') {
  return {
    type: 49,
    text: `<msg><appmsg><type>57</type><title>${text}</title><refermsg><type>1</type><svrid>${target}</svrid>
      <displayname>摘录作者</displayname><content>${summary}</content></refermsg></appmsg></msg>`,
  }
}

async function exportText(reader, session, scope = bounds, rows = annualRows) {
  const chunks = []
  for await (const chunk of rows(reader, session, scope)) chunks.push(chunk)
  const count = chunks.reduce((total, chunk) => total + chunk.count, 0)
  assert.ok(chunks.every(chunk => (chunk.count === 0 || chunk.count === 1) && chunk.text.endsWith('\n')))
  return { count, text: chunks.map(chunk => chunk.text).join(''), messages: chunks.filter(chunk => chunk.count === 1) }
}

test('ranking counts confirmed own media and words, excludes system notices and respects inclusive UTC-second edges', async t => {
  const { reader, shard } = fixture(t)
  const a = shard(0)
  const b = shard(1, 'missing-table')
  const c = shard(2, 'missing-column')
  const start = first + 100
  const end = first + 5000
  const stamp = first + 1000
  const insert = (id, row) => a(chat, { id, sender: 1, time: stamp, ...row })
  insert(1, { time: first })
  insert(2, { text: '本人发言' })
  insert(3, { type: 3, text: '' })
  insert(4, { type: 10000, text: '原生提示' })
  insert(5, { type: 10002, text: '撤回提示' })
  insert(6, { type: 49, text: '<msg><appmsg><type>62</type><title>消息提示</title></appmsg></msg>' })
  insert(7, { type: 2415919110, text: '位置共享已结束' })
  insert(8, { sender: 6, text: '大小写相近账号' })
  insert(9, { sender: 0, text: '未知归属' })
  insert(10, { time: end })
  insert(11, { type: 49, ...quote('本人引用', '2') })
  b(chat, { id: 1, time: stamp, sender: 1, text: '没有发送人表' })
  c(chat, { id: 1, time: stamp, sender: 1, text: '没有发送人字段' })
  assert.equal(rankAnnual(reader, chat, { start, end }), 3)
  assert.equal(reader.historyCount(chat.id, { startSeconds: stamp / 1000, endSeconds: end / 1000 }), 11)
  a(group, { id: 1, time: stamp, sender: 4, text: '群友发言' })
  a(group, { id: 2, time: stamp, sender: 1, type: 10000, text: '系统提示' })
  b(group, { id: 1, time: stamp, sender: 1, text: '归属无法确认' })
  const unanswered = await exportText(reader, group)
  assert.deepEqual(unanswered, { count: 0, text: '', messages: [] })
})

test('batched counts use each eligible shard once and match independent ranking across current and old layouts', t => {
  const { reader, shard, opened } = fixture(t)
  const named = { id: 'named-service', name: '服务号', kind: 'private' }
  const prefixed = { id: 'gh_service', name: '公众号', kind: 'private' }
  const missing = { id: 'empty-friend', name: '没有发言', kind: 'private' }
  const eligible = [chat, group, missing, named, prefixed]
  const a = shard(0, 'duplicate-owner')
  const b = shard(1, 'uppercase-table')
  const empty = shard(2, 'missing-table')
  const brokenMapping = shard(3, 'missing-column')
  const old = shard(4, 'missing-sender')
  const biz = shard('biz_message_0.db')
  reader.open('contact/contact.db', db => {
    db.exec("CREATE TABLE biz_info (username TEXT COLLATE NOCASE); INSERT INTO biz_info VALUES ('NAMED-SERVICE')")
  })
  const stamp = first + 1000
  a(chat, { id: 1, time: stamp, sender: 1, type: 3 })
  a(chat, { id: 2, time: stamp, sender: 7, ...quote('重复本人映射下的消息', '1') })
  a(chat, { id: 3, time: stamp, sender: 7, type: 10002, text: '撤回提示' })
  a(chat, { id: 4, time: stamp, sender: 6, text: '同字不同大小写' })
  a(chat, { id: 5, time: bounds.end, sender: 1, text: '结束边界不纳入' })
  a(chat, { id: 6, time: stamp, sender: 1, type: 49, text: '<msg><appmsg><type>62</type></appmsg></msg>' })
  a(named, { id: 1, time: stamp, sender: 1, text: '业务号不能混入普通分库' })
  b(group, { id: 1, time: bounds.start, sender: 1 })
  b(group, { id: 2, time: stamp, sender: 1, type: 2415919110, text: '位置共享已结束' })
  b({ id: 'other@chatroom' }, { id: 1, time: stamp, sender: 1, text: '超出候选名单' })
  empty(chat, { id: 1, time: stamp, sender: 1 })
  brokenMapping(group, { id: 1, time: stamp, sender: 1 })
  old(group, { id: 1, time: stamp, sender: 1 })
  biz(named, { id: 1, time: stamp, sender: 1 })
  biz(prefixed, { id: 1, time: stamp, sender: 1 })
  biz(chat, { id: 1, time: stamp, sender: 1, text: '普通账号不能混入业务分库' })
  opened.length = 0
  const expected = new Map(eligible.map(session => [session.id, rankAnnual(reader, session, bounds)]))
  assert.deepEqual([...expected.values()], [2, 1, 0, 1, 1])
  assert.equal(opened.filter(name => name.startsWith('message/')).length, 17)
  opened.length = 0
  const { ordinary, business, businessSessions } = reader.historyCountSources(eligible.map(session => session.id))
  assert.deepEqual(ordinary, ['message_0.db', 'message_1.db', 'message_2.db', 'message_3.db', 'message_4.db'])
  assert.deepEqual(business, ['biz_message_0.db'])
  assert.deepEqual(new Set(businessSessions), new Set([named.id, prefixed.id]))
  assert.deepEqual(opened, ['contact/contact.db'])
  const args = { memberId: owner, startSeconds: bounds.start / 1000, endSeconds: bounds.end / 1000 }
  const regular = eligible.filter(session => !businessSessions.includes(session.id)).map(session => session.id)
  const partials = [
    ...ordinary.map(name => reader.historyCountsInShard(name, [...regular, chat.id], args)),
    ...business.map(name => reader.historyCountsInShard(name, businessSessions, args)),
  ]
  assert.ok(partials.every(partial => !partial.has(missing.id) && !partial.has('other@chatroom')))
  assert.deepEqual(eligible.map(session => partials.reduce((n, part) => n + (part.get(session.id) ?? 0), 0)), [...expected.values()])
  assert.deepEqual(opened, ['contact/contact.db', ...[...ordinary, ...business].map(name => 'message/' + name)])
  opened.length = 0
  assert.deepEqual(reader.historyCountSources([]), { ordinary: [], business: [], businessSessions: [] })
  assert.deepEqual(reader.historyCountsInShard(ordinary[0], [], args), new Map())
  assert.throws(() => reader.historyCountsInShard('../message_0.db', regular, args), { status: 422 })
  assert.deepEqual(opened, [])
})

test('source batch accepts a business-only scope and preserves the missing ordinary shard diagnostic', t => {
  const { reader, shard } = fixture(t)
  shard('biz_message_7.db')
  assert.deepEqual(reader.historyCountSources(['gh_only']), {
    ordinary: [], business: ['biz_message_7.db'], businessSessions: ['gh_only'],
  })
  assert.throws(() => reader.historyCountSources(['gh_only', chat.id]), { status: 502 })
})

test('a synthetic annual shard inventory replaces per-conversation open loops', {
  skip: !process.env.LETTER_BENCHMARK,
}, t => {
  const { reader, shard, opened } = fixture(t)
  const put = Array.from({ length: 8 }, (_, index) => shard(index))
  const sessions = Array.from({ length: 2141 }, (_, index) => ({ id: 'room-' + index + '@chatroom', kind: 'group' }))
  const stamp = first + 24 * hour
  for (const [index, session] of sessions.entries()) {
    // Sparse coverage is common, while a couple of busy rooms span every shard.
    const shards = index < 2 ? put : [put[index % put.length]]
    for (const insert of shards) {
      const size = index < 2 ? 3_000 : 24
      for (let n = 1; n <= size; n++) insert(session, { id: n, time: stamp + n * 1000, sender: n % 12 === 0 ? 1 : 2 })
    }
  }
  const before = performance.now()
  const expected = sessions.map(session => rankAnnual(reader, session, bounds))
  const priorMs = performance.now() - before
  const priorOpen = opened.length
  opened.length = 0
  const batchStart = performance.now()
  const ids = sessions.map(session => session.id)
  const args = { memberId: owner, startSeconds: bounds.start / 1000, endSeconds: bounds.end / 1000 }
  const counts = reader.historyCountSources(ids).ordinary.map(name => reader.historyCountsInShard(name, ids, args))
  const batchMs = performance.now() - batchStart
  assert.deepEqual(ids.map(id => counts.reduce((total, count) => total + (count.get(id) ?? 0), 0)), expected)
  assert.equal(priorOpen, sessions.length * put.length)
  assert.equal(opened.length, put.length)
  t.diagnostic(`eligible=${sessions.length} opens=${priorOpen}→${opened.length} old=${priorMs.toFixed(1)}ms batch=${batchMs.toFixed(1)}ms`)
})

test('private windows include their exact 72-hour boundary, merge quotes once and avoid recursive or out-of-scope lookup', async t => {
  const { reader, shard } = fixture(t)
  const a = shard(0)
  const anchor = first + 80 * day
  const old = first + 50 * day
  for (let i = 1; i <= 33; i++) a(chat, { id: i, time: old + i * 1000, text: '历史段-' + i })
  a(chat, { id: 34, time: old + hour, sender: 1, ...quote('远端本人引用也不触发', '37') })
  a(chat, { id: 35, time: old + hour + 1000, text: '应被略去的中间消息' })
  a(chat, { id: 36, time: first - 1000, ...quote('时段外原文', '37') })
  a(group, { id: 36, time: old, text: '另一个会话的原文' })
  a(chat, { id: 37, time: first + day, text: '非递归目标' })
  a(chat, { id: 38, time: anchor - 72 * hour - 1000, text: '排除在72小时外' })
  a(chat, { id: 39, time: anchor - 72 * hour, text: '刚好在72小时边界' })
  a(chat, { id: 40, time: anchor - hour, sender: 1, ...quote('回看第十五条', '15') })
  a(chat, { id: 41, time: anchor - hour + 1000, sender: 1, ...quote('回看第二十四条', '24') })
  const nested = quote('回看时段外', '36', '<appmsg><type>57</type><title>内嵌快照</title></appmsg>')
  nested.text = nested.text.replace('<refermsg><type>1</type>', '<refermsg><type>57</type>')
  a(chat, { id: 42, time: anchor - hour + 2000, sender: 1, ...nested })
  a(chat, { id: 43, time: anchor - hour + 3000, sender: 1, ...quote('没有编号', '0') })
  a(chat, { id: 44, time: anchor - hour + 4000, ...quote('对方引用不触发', '37') })
  a(chat, { id: 45, time: anchor, sender: 1, text: '锚点正文' })
  a(chat, { id: 46, time: anchor, seq: 99, text: '同秒但排在锚点之后' })
  a(chat, { id: 47, time: anchor + hour, sender: 1, type: 10000, text: '系统提示不当锚点' })
  const { text, count } = await exportText(reader, chat)
  assert.equal(count, 30 + 7)
  assert.match(text, /会话 · 单聊 · 小林的会话\n本人：本人备注/)
  assert.match(text, /以下为引用回查/)
  assert.match(text, /中间有未导出的消息 · 恢复主窗口/)
  assert.match(text, /--- 2025-03-19 ---\n小林备注 夜班 00:00:00:\n刚好在72小时边界/)
  assert.match(text, /回看第十五条\n\n> 小林备注 夜班：原有摘要/)
  assert.match(text, /> 摘录作者：原有摘要/)
  assert.match(text, /> 摘录作者：内嵌快照/)
  assert.match(text, /1 条本人引用缺少可定位/)
  assert.match(text, /1 个被引用的原消息超出筛选范围或未在本机定位/)
  assert.match(text, /对方当前备注：小林备注 夜班/)
  assert.doesNotMatch(text, /时段外原文|另一个会话的原文|非递归目标|排除在72小时外|同秒但排在锚点之后|系统提示不当锚点|应被略去的中间消息|fixture-/)
  assert.deepEqual([...text.matchAll(/^历史段-(\d+)$/gm)].map(match => Number(match[1])), Array.from({ length: 29 }, (_, i) => i + 5))
})

test('group windows cap pre-anchor history to thirty and keep remark, group nickname and original-name precedence', async t => {
  const { reader, shard } = fixture(t)
  const a = shard(0)
  const b = shard(1)
  const stamp = first + 40 * day + hour
  for (let i = 1; i <= 38; i++) a(group, { id: i, time: stamp - 1000 * (40 - i), sender: 3 + i % 3 })
  a(group, { id: 39, time: stamp, seq: 58, sender: 3, text: '同秒旧甲' })
  b(group, { id: 39, time: stamp, seq: 58, sender: 4, text: '同秒旧乙' })
  a(group, { id: 40, time: stamp, seq: 59, sender: 1, text: '最后本人' })
  b(group, { id: 41, time: stamp, seq: 59, sender: 5, text: '同秒更新' })
  const { text, count } = await exportText(reader, group)
  assert.equal(count, 31)
  assert.deepEqual([...text.matchAll(/^msg-(\d+)$/gm)].map(match => Number(match[1])), Array.from({ length: 28 }, (_, i) => i + 11))
  assert.match(text, /甲备注 01:00:00:\n同秒旧甲\n\n乙群昵称 01:00:00:\n同秒旧乙\n\n本人备注 01:00:00:\n最后本人/)
  assert.match(text, /丙昵称 [\d:]+:/)
  assert.doesNotMatch(text, /甲群昵称|乙昵称|同秒更新/)
  assert.match(text, /群当前备注：群备注/)
})

test('TXT uses the same remark, room nickname and profile precedence for each quoted speaker', async t => {
  const { reader, shard } = fixture(t)
  const put = shard(0)
  reader.open('contact/contact.db', db => db.exec("UPDATE contact SET nick_name='Harold', remark='吕辛未' WHERE username='guest-a'"))
  const reply = (who, text, nested = false) =>
    `<refermsg><type>${nested ? 57 : 1}</type><fromusr>${group.id}</fromusr><chatusr><![CDATA[${who}]]></chatusr>
     <displayname>Harold</displayname><content>${text}</content></refermsg>`
  const app = (body, ref) => `<appmsg><type>57</type><title>${body}</title>${ref}</appmsg>`
  put(group, { id: 1, sender: 3, time: first, text: '普通发言' })
  put(group, { id: 2, sender: 4, time: first + 1000, type: 49, text: app('回复', reply('guest-a', '什么时间买的')) })
  put(group, { id: 3, sender: 1, time: first + 2000, type: 49,
    text: app('再次回复', reply('guest-b', app('上一层', reply('guest-c', '更早的发言')), true)) })
  put(group, { id: 4, sender: 1, time: first + 3000, type: 49, text: app('引用自己', reply(owner, '我说过')) })
  put(group, { id: 5, sender: 1, time: first + 4000, type: 49, text: app('无身份', reply('', '保留快照')) })
  put(group, { id: 6, sender: 1, time: first + 5000, type: 49,
    text: app('另一个群', reply('guest-b', '不要套用本群昵称').replace(group.id, 'other@chatroom')) })
  const { text } = await exportText(reader, group, bounds, annualOwnWindowRows)
  assert.match(text, /吕辛未 00:00:00:\n普通发言\n\n乙群昵称 00:00:01:\n回复\n\n> 吕辛未：什么时间买的/)
  assert.match(text, /> 乙群昵称：上一层\n>> 丙昵称：更早的发言/)
  assert.match(text, /> 本人备注：我说过/)
  assert.match(text, /> Harold：保留快照/)
  assert.match(text, /> Harold：不要套用本群昵称/)
  assert.doesNotMatch(text, /guest-|fixture-|@chatroom/)
  // The public reader retains the original snapshot without exposing the lookup hints.
  const original = reader.history(group.id, { ascending: true, limit: 10, offset: 0 }).items[1].quotes
  assert.deepEqual(original, [{ sender: 'Harold', text: '什么时间买的' }])
})

test('TXT resolves missing quote authors in batches within the conversation and date range only', async t => {
  const { reader, shard } = fixture(t)
  const put = shard(0)
  const older = shard(1)
  older(group, { id: 1, time: first, sender: 3, server: -1n })
  older(group, { id: 2, time: first, sender: 4, server: 202 })
  older(group, { id: 3, time: first - 1000, sender: 5, server: 203 })
  older(chat, { id: 4, time: first, sender: 1, server: 203 })
  const ids = ['18446744073709551615', '202', '202', '203']
  for (const [i, id] of ids.entries()) {
    put(group, { id: i + 10, time: first + day + i * 1000, sender: 1, ...quote('回应', id, '摘要-' + i) })
  }
  const open = reader.open.bind(reader)
  const batches = []
  t.mock.method(reader, 'open', (name, work) => open(name, db => {
    const prepare = db.prepare.bind(db)
    const mock = t.mock.method(db, 'prepare', sql => {
      if (/m\.server_id IN/.test(sql)) batches.push(sql)
      return prepare(sql)
    })
    try { return work(db) } finally { mock.mock.restore() }
  }))
  const page = reader.history(group.id, { startSeconds: first / 1000, endSeconds: bounds.end / 1000,
    offset: 0, limit: 4, quoteAuthor: contact => contact.name })
  assert.deepEqual(page.items.map(row => row.quotes[0].sender), ['摘录作者', '乙群昵称', '乙群昵称', '甲备注'])
  assert.equal(batches.length, 2)
  assert.ok(batches.every(sql => sql.includes('m.server_id IN (?,?,?)') && !sql.includes('message_content')))
})

test('private TXT resolves an embedded participant without a server ID and never matches by display name', async t => {
  const { reader, shard } = fixture(t)
  const put = shard(0)
  for (const [i, author] of [chat.id, owner, 'guest-b', 'wxid_no_profile'].entries()) {
    const message = quote('回复', '0', '快照-' + i)
    put(chat, { id: i + 1, sender: 1, time: first + i * 1000, type: 49,
      text: message.text.replace('<displayname>', `<fromusr>${author}</fromusr><displayname>`) })
  }
  const out = await exportText(reader, chat, bounds, annualOwnWindowRows)
  assert.match(out.text, /> 小林备注 夜班：快照-0/)
  assert.match(out.text, /> 本人备注：快照-1/)
  assert.match(out.text, /> 摘录作者：快照-2/)
  assert.match(out.text, /> 摘录作者：快照-3/)
  assert.doesNotMatch(out.text, /guest-|wxid_|乙昵称/)
})

test('short group time limit is inclusive and ordered rendering can page a large private window', async t => {
  const { reader, shard } = fixture(t)
  const put = shard(0)
  const stamp = first + day
  put(group, { id: 1, time: stamp - 30 * 60_000 - 1000, text: '半小时外' })
  put(group, { id: 2, time: stamp - 30 * 60_000, text: '半小时边界' })
  put(group, { id: 3, time: stamp, sender: 1, type: 3, text: '' })
  assert.equal((await exportText(reader, group)).count, 2)
  assert.match((await exportText(reader, group)).text, /半小时边界[\s\S]*\[图片\]/)
  for (let i = 1; i <= 600; i++) {
    put(chat, { id: i, time: stamp + i * 1000, seq: 601 - i, sender: i === 600 ? 1 : 2 })
  }
  const out = await exportText(reader, chat)
  assert.equal(out.count, 600)
  assert.deepEqual(out.messages.map(row => row.text.match(/msg-(\d+)/)[1]), Array.from({ length: 600 }, (_, i) => String(i + 1)))
})

test('group exports include every exact window and use one lightweight scan for a dense cluster', async t => {
  const { reader, shard } = fixture(t)
  const a = shard(0)
  const b = shard(1)
  const input = []
  function insert(shard, row) {
    const put = shard === 0 ? a : b
    const text = row.text ?? '消息-' + row.id + '-' + shard
    input.push({ ...row, shard, text })
    put(group, { ...row, text })
  }
  for (let id = 1; id <= 1150; id++) {
    insert(id % 2, { id, time: first + id * 1000, sender: id % 60 === 0 && id <= 1080 ? 1 : 3 + id % 3 })
  }
  insert(1, { id: 60, time: first + 60 * 1000, sender: 3 })
  insert(0, { id: 1160, time: first + 1160 * 1000, sender: 1, type: 10000, text: '原生系统提示不是锚点' })
  insert(1, { id: 1161, time: first + 1161 * 1000, sender: 1, type: 49,
    text: '<msg><appmsg><type>62</type><title>应用系统提示不是锚点</title></appmsg></msg>' })
  const later = first + 180 * day
  insert(0, { id: 1200, time: later - 1_801_000, sender: 2 })
  insert(1, { id: 1201, time: later - 1_800_000, sender: 4 })
  insert(0, { id: 1202, time: later - 1000, sender: 3 })
  insert(1, { id: 1203, time: later, sender: 1, type: 3, text: '' })
  insert(0, { id: 1204, time: later + 1000, sender: 5 })
  insert(0, { id: 1205, time: bounds.end, sender: 1 })
  insert(1, { id: 1206, time: later + 1800_000, sender: 1 })
  insert(0, { id: 1207, time: later + 1801_000, sender: 5 })
  const history = reader.history.bind(reader)
  const calls = []
  const stages = []
  const queries = []
  t.mock.method(reader, 'history', (session, options) => {
    assert.equal(session, group.id)
    assert.equal(options.orderByTime, true)
    assert.equal(options.endSeconds, bounds.end / 1000)
    calls.push(options)
    const page = history(session, options)
    if (options.windowProbe && !options.windowProbe.owner) {
      assert.ok(page.items.every(row => row.text === '' && !row.sender.username))
    }
    if (options.windowProbe && (options.positions || options.limit === 30)) {
      assert.ok(stages.some(status => status.stage === 'anchors' && status.checked === 20 && status.total === 20))
    }
    return page
  })
  const plan = await planAnnualOwnWindows(reader, group, bounds, undefined, undefined,
    update => stages.push(update), query => queries.push(query))
  const windows = stages.filter(status => status.stage === 'windows')
  assert.deepEqual(windows.map(status => status.total), [20, 20, 20, 20, 20])
  assert.deepEqual(windows.map(status => status.checked), [0, 16, 18, 19, 20])
  assert.deepEqual(stages.slice(0, stages.indexOf(windows[0])).map(status => status.stage), ['anchors', 'anchors', 'anchors'])
  const starts = queries.filter(query => query.phase === 'start')
  assert.deepEqual(starts, [
    { phase: 'start', operation: 'owner_page', limit: 1000 },
    { phase: 'start', operation: 'window_page', limit: 1000 },
    { phase: 'start', operation: 'window_page', limit: 1000 },
    { phase: 'start', operation: 'window_neighbors', limit: 38 },
    { phase: 'start', operation: 'window_count', ranges: plan.spans.length },
  ])
  for (let i = 0; i < starts.length; i++) {
    assert.equal(queries[i * 2], starts[i])
    const end = queries[i * 2 + 1]
    assert.equal(end.phase, 'end')
    assert.equal(end.operation, starts[i].operation)
    assert.equal(end.failed, false)
    assert.ok(end.durationMs >= 0)
    assert.ok(Number.isSafeInteger(end.rows))
  }
  assert.equal(queries.at(-1).rows, plan.count)
  const writing = []
  const out = await exportText(reader, group, bounds, (source, session, dates) =>
    annualOwnWindowRows(source, session, dates, plan, undefined, undefined, query => writing.push(query)))
  assert.ok(writing.some(query => query.operation === 'transcript_page' && query.phase === 'end' && query.rows > 0))
  const rows = input.filter(row => row.time < bounds.end)
    .sort((a, b) => a.time - b.time || a.id - b.id || a.shard - b.shard)
  const expected = new Set()
  for (const [index, row] of rows.entries()) {
    if (row.sender !== 1 || row.type === 10000 || row.type === 49) continue
    for (const previous of rows.slice(0, index).filter(p => p.time >= row.time - 30 * 60_000).slice(-30)) expected.add(previous)
    expected.add(row)
  }
  assert.equal(out.count, expected.size)
  assert.deepEqual(out.messages.map(chunk => chunk.text.split('\n')[1]), [...expected].map(row => row.text || '[图片]'))
  const ownerQueries = calls.filter(options => options.windowProbe?.owner)
  const denseQueries = calls.filter(options => options.windowProbe && !options.windowProbe.owner && options.positions)
  assert.equal(ownerQueries.length, 1)
  assert.equal(denseQueries.length, 2)
  const reverseQueries = calls.filter(options => options.windowProbe && options.before && options.limit >= 30)
  assert.deepEqual(reverseQueries.map(options => options.startSeconds), [(later - 1_800_000) / 1000])
  assert.match(out.text, /以下为本人发言窗口/)
  assert.match(out.text, /--- 2025-01-01 ---/)
  assert.match(out.text, /--- 2025-06-30 ---/)
  assert.match(out.text, /群当前备注：群备注/)
  assert.doesNotMatch(out.text, /系统提示不是锚点|消息-1200-|消息-1205-|消息-1207-/)
})

test('sparse groups batch nearby anchors, skip large gaps and only retry unresolved predecessors', async t => {
  const { reader, shard } = fixture(t)
  const a = shard(0)
  const b = shard(1)
  const morning = first + 45 * 60_000
  const evening = first + 180 * day
  a(group, { id: 1, time: morning - 1_801_000, text: '窗口下界之外' })
  b(group, { id: 2, time: morning - 1_800_000, text: '半小时边界' })
  a(group, { id: 3, time: morning, sender: 1, text: '同秒本人甲' })
  b(group, { id: 3, time: morning, sender: 1, text: '同秒本人乙' })
  b(group, { id: 4, time: morning, text: '同秒在本人之后' })
  a(group, { id: 5, time: first + 80 * day, text: '没有锚点的时期' })
  a(group, { id: 6, time: evening - 1_800_000, text: '较早锚点前文' })
  a(group, { id: 7, time: evening, sender: 1, text: '高流量簇前锚点' })
  for (let i = 1; i <= 70; i++) {
    const put = i % 2 ? a : b
    put(group, { id: i + 100, time: evening + i * 1000, text: '密集片段-' + i })
  }
  b(group, { id: 8, time: evening + 71_000, sender: 1, text: '高流量簇后锚点' })
  const seeds = await readAnnualGroupSeeds(reader, group, bounds)
  assert.equal(seeds.anchors.length, 4)
  const separately = []
  for (const anchor of seeds.anchors) separately.push(...await locateAnnualGroupWindows(reader, group, bounds, [anchor]))
  const history = reader.history.bind(reader)
  const reverseCalls = []
  t.mock.method(reader, 'history', (session, options) => {
    if (options.windowProbe && options.before) reverseCalls.push([options.startSeconds, options.before, options.limit])
    return history(session, options)
  })
  const checked = []
  const batched = await locateAnnualGroupWindows(reader, group, bounds, seeds.anchors, count => checked.push(count))
  assert.deepEqual(reverseCalls, [
    [(morning - 1_800_000) / 1000, seeds.anchors[1], 38],
    [(evening - 1_800_000) / 1000, seeds.anchors[3], 38],
    [(evening - 1_800_000) / 1000, seeds.anchors[2], 30],
  ])
  assert.deepEqual(checked, [1, 2, 3, 4])
  const plan = await finishAnnualGroupPlan(reader, group, bounds, seeds, batched)
  const baseline = await finishAnnualGroupPlan(reader, group, bounds, seeds, separately)
  assert.deepEqual(plan, baseline)
  const out = await exportText(reader, group, bounds, (r, s, d) => annualOwnWindowRows(r, s, d, plan))
  assert.equal(out.count, 36)
  assert.match(out.text, /半小时边界[\s\S]*同秒本人甲[\s\S]*同秒本人乙/)
  assert.match(out.text, /较早锚点前文[\s\S]*高流量簇前锚点/)
  assert.doesNotMatch(out.text, /窗口下界之外|同秒在本人之后|没有锚点的时期|密集片段-40\n/)
  assert.deepEqual([...out.text.matchAll(/^密集片段-(\d+)$/gm)].map(match => Number(match[1])),
    Array.from({ length: 30 }, (_, i) => i + 41))
})

test('group position reads skip disjoint shards but retain exact second boundaries', async t => {
  const { reader, shard, opened } = fixture(t)
  const six = Array.from({ length: 6 }, (_, index) => shard(index))
  const morning = first + hour
  const later = first + 31 * day
  six[0](group, { id: 1, time: morning - 1_801_000, text: '较早分库' })
  six[1](group, { id: 2, time: morning - 1_800_000, text: '恰好半小时前的分库' })
  six[2](group, { id: 3, time: morning, text: '同秒的另一分库' })
  six[3](group, { id: 3, time: morning, sender: 1, text: '同秒本人' })
  six[4](group, { id: 4, time: later - 1_000, text: '之后的分库前文' })
  six[4](group, { id: 5, time: later, sender: 1, text: '之后的分库本人' })
  six[5](chat, { id: 6, time: morning, text: '只有其他会话的分库' })
  const seeds = await readAnnualGroupSeeds(reader, group, bounds)
  const coverage = reader.historyWindowCoverage(group.id, {
    startSeconds: bounds.start / 1000, endSeconds: bounds.end / 1000,
  })
  assert.equal(coverage.length, 6)
  assert.ok(coverage.some(shard => shard.shard === 'message_5.db' && shard.first === null && shard.last === null))
  const baseline = await locateAnnualGroupWindows(reader, group, bounds, seeds.anchors)
  opened.length = 0
  const optimized = await locateAnnualGroupWindows(reader, group, bounds, seeds.anchors, undefined, undefined, coverage)
  assert.deepEqual(optimized, baseline)
  assert.deepEqual(opened, ['message/message_1.db', 'message/message_2.db', 'message/message_3.db', 'message/message_4.db'])
  assert.deepEqual(optimized[0].start, [2n, 2n, 'message_1', BigInt((morning - 1_800_000) / 1000)])
  const plan = await finishAnnualGroupPlan(reader, group, bounds, seeds, optimized)
  const out = await exportText(reader, group, bounds, (r, s, d) => annualOwnWindowRows(r, s, d, plan))
  assert.equal(out.count, 5)
  assert.match(out.text, /恰好半小时前的分库[\s\S]*同秒的另一分库[\s\S]*同秒本人/)
  assert.match(out.text, /--- 2025-01-31 ---[\s\S]*之后的分库前文[\s\S]*--- 2025-02-01 ---[\s\S]*之后的分库本人/)
  assert.doesNotMatch(out.text, /较早分库|只有其他会话的分库/)
})

test('independent reference batches use the annual bounds and merge without redoing quote lookups', async t => {
  const { reader, shard } = fixture(t)
  const early = shard(0)
  const late = shard(1)
  early(group, { id: 100, time: first - 1000, text: '范围外原文' })
  for (let i = 1; i <= 25; i++) early(group, { id: i, time: first + i * 1000, text: '年初前文-' + i })
  late(group, { id: 101, time: first + 180 * day, sender: 1, ...quote('引用上半年', '12') })
  late(group, { id: 102, time: first + 180 * day + 1000, sender: 1, ...quote('引用年度外', '100') })
  const baseline = await planAnnualOwnWindows(reader, group, bounds)
  const seeds = await readAnnualGroupSeeds(reader, group, bounds)
  const windows = await locateAnnualGroupWindows(reader, group, bounds, seeds.anchors)
  const calls = []
  const lookup = reader.localMessageId.bind(reader)
  t.mock.method(reader, 'localMessageId', (id, quoteId, dates) => {
    calls.push(quoteId)
    assert.equal(id, group.id)
    assert.deepEqual(dates, { startSeconds: bounds.start / 1000, endSeconds: bounds.end / 1000 })
    return lookup(id, quoteId, dates)
  })
  const checked = [[], []]
  const parts = await Promise.all([['12', '12'], ['100']].map((ids, i) =>
    locateAnnualReferences(reader, group, bounds, ids, count => checked[i].push(count))))
  assert.deepEqual(checked, [[1], [1]])
  assert.deepEqual(parts.map(part => part.missing), [0, 1])
  const merged = await finishAnnualGroupPlan(reader, group, bounds, seeds,
    [...parts[1].spans, ...windows, ...parts[0].spans], undefined, undefined, undefined, undefined, 1)
  assert.deepEqual(merged, baseline)
  const completed = await finishAnnualGroupPlan(reader, group, bounds, { ...seeds, quoteIds: ['12'] },
    [...windows, ...parts[0].spans], undefined, undefined, undefined, undefined, 0)
  assert.equal(completed.missing, 0)
  assert.deepEqual(calls, ['12', '100'])
  const out = await exportText(reader, group, bounds, (r, s, d) => annualOwnWindowRows(r, s, d, merged))
  assert.equal(out.count, 23)
  assert.match(out.text, /年初前文-12[\s\S]*引用上半年/)
  assert.doesNotMatch(out.text, /范围外原文/)
})

test('independent anchor blocks merge in chronological order and keep cross-block context and quotes once', async t => {
  const { reader, shard } = fixture(t)
  const puts = [shard(0), shard(1)]
  for (let n = 1; n <= 25; n++) {
    puts[n % 2](group, { id: 700 + n, time: first + n * 1000, text: '引用片段-' + n })
  }
  const morning = first + 3 * hour
  for (let i = 1; i <= 90; i++) {
    const fields = (i === 5 || i === 60) ? quote('本人引用-' + i, '713') : {}
    puts[i % 2](group, { id: i, time: morning + Math.floor(i / 2) * 1000,
      sender: i % 5 === 0 ? 1 : 3, ...fields })
  }
  // Equal timestamp, sequence, and local ID across two shards bracket the split.
  puts[0](group, { id: 45, time: morning + 22_000, sender: 1, text: '同秒另一分库' })
  puts[0](group, { id: 91, time: first + 3 * day, sender: 3, text: '另一个时期的前文' })
  puts[1](group, { id: 92, time: first + 3 * day + 1000, sender: 1 })
  puts[0](group, { id: 93, time: bounds.end, sender: 1 })

  const serial = await planAnnualOwnWindows(reader, group, bounds)
  const seeds = await readAnnualGroupSeeds(reader, group, bounds)
  assert.equal(seeds.anchors.length, 20)
  assert.deepEqual(seeds.quoteIds, ['713'])
  assert.deepEqual(seeds.anchors.slice(8, 10).map(position => position.slice(1)), [
    [45n, 'message_0', BigInt((morning + 22_000) / 1000)],
    [45n, 'message_1', BigInt((morning + 22_000) / 1000)],
  ])
  const checks = [[], []]
  const parts = await Promise.all([seeds.anchors.slice(0, 9), seeds.anchors.slice(9)].map((block, i) =>
    locateAnnualGroupWindows(reader, group, bounds, block, checked => checks[i].push(checked))))
  assert.deepEqual(checks.map(progress => progress.at(-1)), [9, 11])
  assert.ok(checks.every(progress => progress.every((value, i) => i === 0 || value > progress[i - 1])))
  assert.ok(comparePositions(parts[0].at(-1).end, parts[1][0].start) > 0, '跨独立定位块仍会回读重合的前文')
  const resolve = reader.localMessageId.bind(reader)
  const lookups = []
  t.mock.method(reader, 'localMessageId', (session, id, dates) => {
    lookups.push(id)
    return resolve(session, id, dates)
  })
  const outOfOrder = [...parts[1], ...parts[0]]
  const undisturbed = structuredClone(outOfOrder)
  const combined = await finishAnnualGroupPlan(reader, group, bounds,
    { ...seeds, quoteIds: [...seeds.quoteIds, '713'] }, outOfOrder)
  assert.deepEqual(outOfOrder, undisturbed)
  assert.deepEqual(lookups, ['713'])
  assert.deepEqual(combined, serial)
  assert.ok(combined.spans.every((span, i) => i === 0 || comparePositions(combined.spans[i - 1].end, span.start) < 0))
  const written = await exportText(reader, group, bounds, (source, session, scope) =>
    annualOwnWindowRows(source, session, scope, combined))
  assert.equal(written.count, combined.count)
  assert.equal(written.text.match(/^引用片段-13$/gm)?.length, 1)
  assert.equal(written.text.match(/^同秒另一分库$/gm)?.length, 1)
  assert.match(written.text, /另一个时期的前文/)
})

test('private exports merge each seventy-two-hour window and resolve each in-range own quote once', async t => {
  const { reader, shard } = fixture(t)
  const a = shard(0)
  a(chat, { id: 1, time: first, sender: 1, ...quote('隐藏范围外的引用原文', '88') })
  a(chat, { id: 2, time: first + 1000, text: '年初对方发言' })
  a(chat, { id: 3, time: first + day, sender: 1, ...quote('年初的本人发言', '200') })
  a(chat, { id: 4, time: first + day + 1000, sender: 1, text: '重合年初窗口' })
  a(chat, { id: 5, time: first + 2 * day, text: '在年初锚点之后' })
  const old = first + 100 * day
  for (let n = 1; n <= 25; n++) {
    a(chat, { id: 100 + n, time: old + n * 1000, text: '引用窗口-' + n,
      ...(n === 13 ? { server: 200, ...quote('引用原消息本身也带引用', '899') } : {}),
    })
  }
  a(chat, { id: 899, time: first + 140 * day, text: '递归目标应略过' })
  const late = first + 180 * day
  a(chat, { id: 6, time: late - 72 * hour - 1000, text: '超过72小时边界' })
  a(chat, { id: 7, time: late - 72 * hour, text: '恰好在72小时边界' })
  a(chat, { id: 8, time: late, sender: 1, ...quote('年中的本人发言也引用同一条', '200') })
  const nested = quote('范围外仅保留摘要', '1', '<appmsg><type>57</type><title>内嵌原摘要</title></appmsg>')
  nested.text = nested.text.replace('<refermsg><type>1</type>', '<refermsg><type>57</type>')
  a(chat, { id: 9, time: late, sender: 1, ...nested })
  a(chat, { id: 10, time: bounds.end - 1000, text: '年末只有对方续聊' })
  const locate = reader.localMessageId.bind(reader)
  const lookups = []
  t.mock.method(reader, 'localMessageId', (session, id, dates) => {
    assert.equal(session, chat.id)
    lookups.push(id)
    return locate(session, id, dates)
  })
  const scope = { start: first + 1, end: bounds.end }
  const queries = []
  const plan = await planAnnualOwnWindows(reader, chat, scope, undefined, undefined, undefined, query => queries.push(query))
  const out = await exportText(reader, chat, scope, (source, session, dates) => annualOwnWindowRows(source, session, dates, plan))
  assert.deepEqual(queries.filter(query => query.phase === 'end' && query.operation === 'quote_lookup').map(query => query.rows),
    [1, 0])
  assert.deepEqual(queries.filter(query => query.phase === 'end' && query.operation === 'quote_context').map(query => query.rows), [21])
  assert.equal(out.count, 27)
  assert.deepEqual(lookups, ['200', '1'])
  assert.match(out.text, /小林备注 夜班 00:00:01:\n年初对方发言/)
  assert.match(out.text, /范围外仅保留摘要\n\n> 摘录作者：内嵌原摘要/)
  assert.match(out.text, /恰好在72小时边界/)
  assert.match(out.text, /1 个被引用的原消息超出筛选范围或未在本机定位/)
  assert.doesNotMatch(out.text, /隐藏范围外的引用原文|递归目标应略过|超过72小时边界|在年初锚点之后|年末只有对方续聊/)
  assert.deepEqual(await exportText(reader, chat, { start: bounds.end - day, end: bounds.end }, annualOwnWindowRows),
    { count: 0, text: '', messages: [] })
})

test('a private export pages its own metadata independently of the merged text pages', async t => {
  const { reader, shard } = fixture(t)
  const put = shard(0)
  for (let id = 1; id <= 1100; id++) put(chat, { id, time: first + id * 1000, sender: 1 })
  put(chat, { id: 1101, time: first + 1100 * 1000, sender: 2 })
  const history = reader.history.bind(reader)
  let probes = 0
  let textPages = 0
  t.mock.method(reader, 'history', (session, options) => {
    const page = history(session, options)
    if (options.windowProbe?.owner) {
      probes++
      assert.ok(page.items.every(row => row.sender.username === owner && row.text === ''))
    } else textPages++
    return page
  })
  const out = await exportText(reader, chat, bounds, annualOwnWindowRows)
  assert.equal(out.count, 1100)
  assert.equal(probes, 2)
  assert.equal(textPages, 2)
  assert.match(out.text, /msg-1\n/)
  assert.match(out.text, /msg-1100\n/)
  assert.doesNotMatch(out.text, /msg-1101/)
})

test('query telemetry starts before SQLite and closes the operation even when a query fails', async t => {
  const { reader, shard } = fixture(t)
  const put = shard(0)
  put(group, { id: 1, time: first, sender: 1 })
  const history = reader.history.bind(reader)
  const queries = []
  const failure = new Error('合成 SQLite 读取失败')
  t.mock.method(reader, 'history', (session, options) => {
    if (options.limit !== 30) return history(session, options)
    assert.deepEqual(queries.at(-1), { phase: 'start', operation: 'window_neighbors', limit: 30 })
    throw failure
  })
  await assert.rejects(planAnnualOwnWindows(reader, group, bounds,
    undefined, undefined, undefined, query => queries.push(query)), actual => actual === failure)
  const ended = queries.at(-1)
  assert.equal(ended.phase, 'end')
  assert.equal(ended.operation, 'window_neighbors')
  assert.equal(ended.failed, true)
  assert.ok(ended.durationMs >= 0)
  assert.equal('rows' in ended, false)
})

test('annual TXT plans every session before writing and reports both message totals at cross-file milestones', async t => {
  const { reader, shard } = fixture(t)
  const put = shard(0)
  const second = { ...chat, id: 'another-friend', name: '第二个会话' }
  const folder = mkdtempDisposableSync(join(tmpdir(), 'annual-progress-'))
  t.after(() => folder.remove())
  const target = join(folder.path, 'partial')
  const sessions = [{ ...chat, count: 1 }, { ...second, count: 1 }]
  for (const [session, total] of [[chat, 600], [second, 1402]]) {
    for (let id = 1; id <= total; id++) put(session, { id, time: first + id * 1000, sender: id === total ? 1 : 2 })
  }
  const counted = []
  const historyCountRanges = reader.historyCountRanges.bind(reader)
  t.mock.method(reader, 'historyCountRanges', (session, options, ranges) => {
    assert.equal(existsSync(target), false)
    counted.push(session)
    return historyCountRanges(session, options, ranges)
  })
  const history = reader.history.bind(reader)
  t.mock.method(reader, 'history', (session, options) => {
    if (!options.windowProbe) assert.deepEqual(counted, [chat.id, second.id])
    return history(session, options)
  })
  const events = []
  const result = await exportAnnual(reader, { account: owner, contents: 'own-windows', bounds, sessions,
    target, scope: '2025 年' }, event => events.push(event))
  const planning = events.filter(event => event.annual_progress?.phase === 'planning')
  assert.ok(planning.length > 0)
  assert.ok(planning.every(event => event.total_count == null && event.count === 0))
  const writing = events.filter(event => event.annual_progress?.phase === 'writing')
  assert.ok(writing.every(event => event.total_count === 2002))
  assert.deepEqual(writing.map(event => [event.count, event.annual_progress.session_count, event.annual_progress.session_total]), [
    [0, 0, 600], [600, 600, 600], [600, 0, 1402], [1000, 400, 1402], [2000, 1400, 1402], [2002, 1402, 1402],
  ])
  assert.equal(result.count, 2002)
  assert.equal(result.total_count, result.count)
  assert.equal(result.processed_sessions, 2)
  assert.equal(result.annual_progress, undefined)
})

test('annual export rejects a repeated selection cursor before publishing its content', async t => {
  const { reader, shard } = fixture(t)
  const put = shard(0)
  put(chat, { id: 1, time: first, sender: 1 })
  const fixed = reader.history(chat.id, { ascending: true, orderByTime: true, offset: 0, limit: 1 })
  t.mock.method(reader, 'history', () => ({ ...fixed, has_more: true }))
  const chunks = []
  await assert.rejects(async () => {
    for await (const chunk of annualOwnWindowRows(reader, chat, bounds)) chunks.push(chunk)
  }, { status: 502 })
  assert.deepEqual(chunks, [])
})

test('selected body batches cross span boundaries, recover short byte-limited pages and preserve transcript bytes', async t => {
  const { reader, shard } = fixture(t)
  const shards = [shard(0), shard(1)]
  for (let i = 0; i < 540; i++) {
    const id = 1 + Math.floor(i / 2)
    // Same second, sequence and local ID in both shards. Only the shard differs.
    shards[i % 2](group, { id, time: first + id * 1000, sender: i % 3 ? 3 : 1, text: '跨页消息-' + i })
  }
  const all = reader.history(group.id, { ascending: true, orderByTime: true, offset: 0, limit: 1000, windowProbe: {} }).positions
  const intervals = [[0, 4, false], [4, 7, true], [9, 511, true], [514, 540, false]]
  const spans = intervals.map(([start, end, main]) => ({ start: all[start], end: all[end - 1], main }))
  const selected = intervals.flatMap(([start, end]) => all.slice(start, end))
  const plan = { owner, spans, count: selected.length, missing: 1, unknownId: 2 }
  const expected = await exportText(reader, group, bounds, (source, session, dates) =>
    annualOwnWindowRows(source, session, dates, plan))
  const indexed = { ...plan, selected, gaps: [false, false, true, true],
    spanCounts: intervals.map(([start, end]) => end - start) }
  const history = reader.history.bind(reader)
  const pages = []
  t.mock.method(reader, 'history', (session, options) => {
    assert.ok(options.selectedPositions, 'body reads must not probe gaps or sample clusters')
    assert.equal(options.limit, options.selectedPositions.length)
    assert.ok(options.limit <= 500 && options.ascending && options.orderByTime)
    assert.equal(options.pageByteLimit, 4 * 1024 * 1024)
    const page = history(session, pages.length ? options : { ...options, pageByteLimit: 1 })
    pages.push(page.items.length)
    return page
  })
  const queries = []
  let strategy
  const actual = await exportText(reader, group, bounds, (source, session, dates) =>
    annualOwnWindowRows(source, session, dates, indexed, undefined, value => { strategy = value }, event => queries.push(event)))
  assert.deepEqual(actual, expected)
  assert.deepEqual(pages, [1, 500, selected.length - 501])
  assert.deepEqual(strategy, { mode: 'exact', spans: 4, coarseClusters: 0, batches: 3,
    scanned: selected.length, written: selected.length, sampleMs: 0 })
  assert.deepEqual(queries.filter(event => event.phase === 'end').map(event => [event.operation, event.rows]),
    pages.map(count => ['transcript_page', count]))
})

test('selected body rejects changed cursors and a missing tail with a conflict', async t => {
  const { reader, shard } = fixture(t)
  const put = shard(0)
  for (let id = 1; id <= 3; id++) put(chat, { id, time: first + id * 1000, sender: 1 })
  const source = reader.history(chat.id, { ascending: true, orderByTime: true, offset: 0, limit: 3 })
  const selected = source.positions
  const plan = { owner, spans: [{ start: selected[0], end: selected[2], main: true }], count: 3,
    missing: 0, unknownId: 0, selected, gaps: [false], spanCounts: [3] }
  const altered = [...selected[1]]
  altered[3]++
  let page
  t.mock.method(reader, 'history', () => page)
  const render = candidate => exportText(reader, chat, bounds, (db, session, dates) =>
    annualOwnWindowRows(db, session, dates, candidate))
  await assert.rejects(render({ ...plan, spanCounts: [2] }), { status: 409 })
  await assert.rejects(render({ ...plan, gaps: [] }), { status: 409 })
  for (page of [
    { ...source, positions: [selected[0], altered, selected[2]] },
    { ...source, positions: selected.slice(0, 2), items: source.items.slice(0, 2), has_more: false },
    { ...source, positions: [], items: [], has_more: true },
  ]) {
    await assert.rejects(render(plan), { status: 409 })
  }
})

test('a sparse synthetic group writes identical TXT with one selected read per 500 rows', {
  skip: !process.env.LETTER_BENCHMARK,
}, async t => {
  const { reader, shard, opened } = fixture(t)
  const shards = [shard(0), shard(1), shard(2)]
  const intervals = 100
  const size = 25
  const spanCounts = Array(intervals).fill(size)
  const spans = []
  const selected = []
  for (let i = 0; i < intervals; i++) {
    for (let row = 0; row <= size; row++) {
      const id = i * (size + 1) + row + 1
      const time = first + i * 2 * hour + row * 1000
      const shardIndex = i % shards.length
      shards[shardIndex](group, { id, time, sender: row === size ? 1 : 3 })
      if (row) selected.push([BigInt(id), BigInt(id), 'message_' + shardIndex, BigInt(time / 1000)])
    }
    spans.push({ start: selected[i * size], end: selected.at(-1), main: true })
  }
  const original = { owner, spans, spanCounts, count: selected.length, missing: 0, unknownId: 0 }
  const indexed = { ...original, selected, gaps: spans.map((_, i) => i > 0) }
  const measure = async plan => {
    let queries = 0
    opened.length = 0
    const start = performance.now()
    const output = await exportText(reader, group, bounds, (source, session, dates) =>
      annualOwnWindowRows(source, session, dates, plan, undefined, undefined, event => {
        if (event.phase === 'start') queries++
      }))
    return { output, queries, opens: opened.length, elapsedMs: performance.now() - start }
  }
  const prior = await measure(original)
  const batch = await measure(indexed)
  assert.deepEqual(batch.output, prior.output)
  assert.equal(batch.output.count, selected.length)
  assert.equal(prior.queries, 2 * intervals - 1)
  assert.equal(batch.queries, Math.ceil(selected.length / 500))
  t.diagnostic(`synthetic spans=${spans.length} rows=${selected.length} history=${prior.queries}→${batch.queries}`
    + ` opens=${prior.opens}→${batch.opens} old=${prior.elapsedMs.toFixed(1)}ms selected=${batch.elapsedMs.toFixed(1)}ms`)
})

test('dense batch reads and a midstream fallback produce the exact-range transcript', async t => {
  const { reader, shard } = fixture(t)
  const shards = [shard(0), shard(1), shard(2)]
  for (let id = 1; id <= 2560; id++) shards[id % 3](group, {
    id, time: first + id * 1000, sender: id % 32 === 0 ? 1 : 3,
  })
  const plan = await planAnnualOwnWindows(reader, group, bounds)
  assert.equal(plan.spans.length, 80)
  const expected = await exportText(reader, group, bounds, (db, session, scope) =>
    annualOwnWindowRows(db, session, scope, { ...plan, spanCounts: undefined }))
  assert.equal(expected.count, 2480)

  const history = reader.history.bind(reader)
  // Make the timing gate deterministic without tying correctness to host speed.
  const wait = new Int32Array(new SharedArrayBuffer(4))
  let coarseCalls = 0
  let fail = false
  t.mock.method(reader, 'history', (id, request) => {
    if (!request.windowProbe && request.positions && !request.acceptPosition) Atomics.wait(wait, 0, 0, 2)
    if (request.acceptPosition && ++coarseCalls === 3 && fail) throw new Error('模拟第二个批读页失败')
    return history(id, request)
  })
  for (fail of [false, true]) {
    coarseCalls = 0
    let strategy
    const actual = await exportText(reader, group, bounds, (db, session, scope) =>
      annualOwnWindowRows(db, session, scope, plan, undefined, value => { strategy = value }))
    assert.deepEqual(actual, expected)
    assert.equal(strategy.mode, fail ? 'mixed' : 'coarse')
    assert.equal(strategy.written, expected.count)
    assert.ok(strategy.batches < plan.spans.length)
    assert.ok(strategy.scanned > expected.count)
  }
})
