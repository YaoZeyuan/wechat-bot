import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import Database from 'better-sqlite3-multiple-ciphers'
import { annualRows, rankAnnual } from '../../dist/exports/annual-material.js'
import { SqlcipherReader } from '../../dist/reader/sqlcipher-reader.js'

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

async function exportText(reader, session, scope = bounds) {
  const chunks = []
  for await (const chunk of annualRows(reader, session, scope)) chunks.push(chunk)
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
