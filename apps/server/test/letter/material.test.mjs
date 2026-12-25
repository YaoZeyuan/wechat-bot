import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { LetterMaterial } from '../../dist/letter/material.js'
import { decodeMessage } from '../../dist/messages/message-content.js'
import { quotedMessageServerId } from '../../dist/messages/message-structured.js'

const start = new Date(2025, 0, 1).getTime()
const end = new Date(2026, 0, 1).getTime()
const friend = 'wxid_fixture_friend'
const group = 'fixturegroup@chatroom'
const owner = 'fixture-owner'
const sessions = [
  { id: friend, name: '四月天', kind: 'private' },
  { id: group, name: '周末', kind: 'group' },
]
const scope = { start, end, sessions, taskId: 'first-task' }

function message(id, text, username = owner, fields = {}) {
  return {
    messageId: 'message_0:' + id, timestampMs: start + id * 1000, sender: { username },
    direction: username === owner ? 'out' : 'in', kind: 'text', text, quotes: [],
    mentioned_user_ids: [], ...fields,
  }
}

// Only synthetic messages. Sorting, exact lookups and cursors follow the reader's
// public page contract, including tie ordering and exclusive history bounds.
function fixture(bySession) {
  const contact = { original_name: '四月天', remark: '家里的猫', wechat_id: 'not-for-the-model' }
  const ownerProfile = { original_name: '我自己的昵称' }
  const chat = { original_name: '周末', remark: '家里人' }
  const descriptions = [{ username: friend, description: '生日 1 月 1 日' }]
  return {
    accountRef: 'test-ref',
    ownerUsername: () => owner,
    conversations: (_q, _kind, offset) => offset ? { items: [sessions[1]], has_more: false } : {
      items: [sessions[0], { id: 'gh_test', kind: 'private' }, { id: 'filehelper', kind: 'private' }], has_more: true,
    },
    contacts(ids, room) {
      return new Map(ids.map(id => [id, id === friend ? { ...contact, group_nickname: room ? '四月' : '' }
        : id === owner ? ownerProfile : id === group ? chat : { original_name: '四月天' }]))
    },
    open(path, read) {
      assert.equal(path, 'contact/contact.db')
      return read({ prepare: sql => ({
        all: (...ids) => sql.startsWith('PRAGMA') ? [{ name: 'description' }] : descriptions.filter(d => ids.includes(d.username)),
      }) })
    },
    localMessageId: (_group, id) => 'message_0:' + id,
    history(sessionId, { limit, message: original, startSeconds, endSeconds, ascending, after, before, memberId, letterScan }) {
      const matches = bySession[sessionId].filter(row => {
        const id = BigInt(row.messageId.split(':')[1])
        if (row.timestampMs < startSeconds * 1000 || row.timestampMs >= endSeconds * 1000) return false
        if (letterScan?.countUnknown && !row.sender.username && !row.is_system_notice) letterScan.unknown++
        return (!memberId || row.sender.username === memberId) && (!original || id === original.localId)
          && (!after || id > after[1]) && (!before || id < before[1])
      })
      const items = (ascending || after ? matches : matches.reverse()).slice(0, limit)
      const positions = items.map(row => {
        const id = BigInt(row.messageId.split(':')[1])
        return [id, id, 'message_0']
      })
      return { items, positions, last: positions.at(-1), has_more: matches.length > limit }
    },
  }
}

test('material scopes regular sessions, binds people across chats and keeps same-name members distinct', async () => {
  const reader = fixture({
    [friend]: [message(1, '我到楼下了。')],
    [group]: [message(1, '今天你只管许愿。', owner, { mentioned_user_ids: [friend, 'another-friend'] })],
  })
  assert.deepEqual(LetterMaterial.sessions(reader), sessions)
  const book = new LetterMaterial(reader, scope)
  const [direct] = (await book.batch(friend)).items
  const [shared] = (await book.batch(group)).items
  const [first, second] = shared.mentions
  assert.equal(direct.conversation.peer, first)
  assert.equal(direct.author, 'P0')
  assert.equal(shared.people[first].nickname, shared.people[second].nickname)
  assert.notEqual(first, second)
  assert.equal(shared.people[first].currentDescription, '生日 1 月 1 日')
  assert.equal(shared.people[first].currentGroupNickname, '四月')
  assert.equal(shared.people[first].currentRemark, '家里的猫')
  assert.equal(shared.conversation.title, '周末')
  assert.equal(shared.conversation.currentRemark, '家里人')
  assert.notEqual(shared.ref, direct.ref)
  assert.match(shared.localTime, /^2025-01-01T00:00:01[+-]/)
  assert.doesNotMatch(JSON.stringify([shared.people, shared.conversation]), /wxid_|not-for-the-model|fixturegroup/)
  assert.equal((await new LetterMaterial(reader, scope).batch(group)).items[0].ref, shared.ref)
  await assert.rejects(book.batch('excluded'), /范围/)
  await assert.rejects(book.context('excluded', shared.messageId), /范围/)
})

test('prefilter busy groups by owner, keep unknown senders visible, and finish sparse sessions in one page', async () => {
  const reader = fixture({ [group]: [
    ...Array.from({ length: 100 }, (_, i) => message(i, '群消息', friend)),
    message(101, '一句话'), message(102, '通知', owner, { is_system_notice: true }),
    message(103, '图片', owner, { kind: 'image', text: '' }), message(104, '来源缺失', null),
    message(105, '明年', owner, { timestampMs: end }),
  ] })
  reader.open = () => { throw new Error('没有可选的联系人描述') }
  const book = new LetterMaterial(reader, scope)
  const history = reader.history.bind(reader)
  let calls = 0
  reader.history = (session, options) => {
    calls++
    assert.equal(options.memberId, owner)
    assert.equal(options.limit, 1000)
    return history(session, options)
  }
  const rest = await book.batch(group)
  assert.deepEqual(rest.items.map(row => row.text), ['一句话', '[图片]'])
  assert.equal(rest.gaps.length, 2)
  assert.equal(calls, 1)
  assert.equal(rest.scanned, 4)
  assert.equal(rest.next, undefined)
})

test('a member cursor resumes in an allowed room and cached pages survive a fair session rotation', async () => {
  const rows = Array.from({ length: 1204 }, (_, index) => message(index, '场景'.repeat(50)))
  const reader = fixture({ [group]: rows, [friend]: rows })
  const history = reader.history.bind(reader)
  const calls = []
  reader.history = (session, options) => {
    calls.push([session, options.after?.[1]])
    return history(session, options)
  }
  const book = new LetterMaterial(reader, scope)
  const pages = [await book.batch(group)]
  const first = pages[0]
  assert.ok(first.next)
  assert.equal(first.scanned, 120)
  await book.batch(friend)
  while (pages.at(-1).next) pages.push(await book.batch(group, pages.at(-1).next))
  assert.deepEqual(calls, [[group, undefined], [friend, undefined], [group, 999n]])
  const all = pages.flatMap(page => page.items)
  assert.deepEqual(all.map(row => row.messageId), rows.map(row => row.messageId))
  const other = new LetterMaterial(reader, { ...scope, taskId: 'second-task' })
  await assert.rejects(other.batch(group, first.next), /变化/)
  await assert.rejects(book.batch(friend, first.next), /变化/)
  const restarted = await new LetterMaterial(reader, scope).batch(group, first.next)
  assert.deepEqual(restarted.items.map(row => row.ref), pages[1].items.map(row => row.ref))
})

test('member filtering is double-checked and messages with many @ names fit one writer input', async () => {
  const reader = fixture({ [group]: [
    message(1, '系统提示', owner, { is_system_notice: true }),
    message(2, '方向不匹配', owner, { direction: 'in' }),
    message(3, '别人的话', friend, { direction: 'out' }),
    message(4, '一起去吧', owner, { mentioned_user_ids: Array.from({ length: 300 }, (_, i) => 'peer-' + i) }),
  ] })
  const history = reader.history.bind(reader)
  reader.history = (session, options) => history(session, { ...options, memberId: undefined })
  const profile = '长'.repeat(8000)
  reader.contacts = ids => new Map(ids.map(id => [id, { original_name: profile, remark: profile, group_nickname: profile }]))
  const { items } = await new LetterMaterial(reader, scope).batch(group)
  assert.equal(items.length, 1)
  assert.equal(items[0].text, '一起去吧')
  assert.equal(items[0].mentions.length + items[0].mentionsOmitted, 300)
  assert.ok(JSON.stringify(items[0]).length < 24000)
})

test('a senderless page reports the missing coverage exactly once and reads no content', async () => {
  const reader = fixture({ [group]: [message(0, '无法确定是哪位用户', null), message(1, '其他人', friend)] })
  const book = new LetterMaterial(reader, scope)
  const result = await book.batch(group)
  assert.deepEqual(result.items, [])
  assert.equal(result.next, undefined)
  assert.equal(result.scanned, 1)
  assert.equal(result.gaps.length, 1)
  assert.match(result.gaps[0], /^1 .*发送者/)
  const quiet = await new LetterMaterial(fixture({ [group]: [message(1, '别人的话', friend)] }), scope).batch(group)
  assert.equal(quiet.next, undefined)
  assert.equal(quiet.scanned, 0)
  assert.equal(quiet.gaps, undefined)
})

test('year-end message history handles pages with columns from shards missing all sender mappings', async () => {
  const reader = fixture({ [friend]: [message(1, '消息正文')] })
  const history = reader.history.bind(reader)
  reader.history = (id, options) => {
    assert.equal(options.memberId, owner)
    if (options.letterScan.countUnknown) options.letterScan.unknown += 43
    return history(id, options)
  }
  const result = await new LetterMaterial(reader, scope).batch(friend)
  assert.equal(result.items[0].text, '消息正文')
  assert.equal(result.scanned, 44)
  assert.match(result.gaps[0], /^43 .*发送者/)
})

test('oversized or evicted pages stay resumable and an old mixed-sender cursor can be resumed', async () => {
  const rooms = Array.from({ length: 9 }, (_, k) => ({ id: 'fixture-' + k + '@chatroom', kind: 'group', name: '合成群 ' + k }))
  const lines = Array.from({ length: 100 }, (_, index) => message(index + 1, '晚安'.repeat(500)))
  const reader = fixture(Object.fromEntries(rooms.map(room => [room.id, lines])))
  const history = reader.history.bind(reader)
  const reads = []
  reader.history = (id, options) => {
    reads.push([id, options.limit, options.letterScan.byteLimit])
    return history(id, options)
  }
  const book = new LetterMaterial(reader, { ...scope, sessions: rooms })
  const first = await book.batch(rooms[0].id)
  for (const room of rooms.slice(1)) await book.batch(room.id)
  const rest = await book.batch(rooms[0].id, first.next)
  assert.ok(reads.at(-1)[1] <= 24)
  assert.equal(reads.at(-1)[2], 256 * 1024)
  assert.equal(rest.items[0].messageId, 'message_0:13')
  assert.deepEqual((await book.batch(rooms[0].id, first.next)).items.map(row => row.ref), rest.items.map(row => row.ref))
  const oldReader = fixture({ [friend]: [message(1, '☀'.repeat(16000)), message(2, '你好')] })
  const resumed = await new LetterMaterial(oldReader, scope).batch(friend, '0.6')
  assert.deepEqual(resumed.items.map(row => row.text.length), [2000, 2000, 2])
  assert.equal(resumed.items[0].part, 7)
})

// Optional workload, all rows generated in memory. Compare the old unfiltered
// 100-message reader contract with the owner-filtered path for identical output.
test('synthetic sparse group compares full decode with the owner-only scan', {
  skip: !process.env.LETTER_BENCHMARK,
}, async t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`
    CREATE TABLE Name2Id (user_name TEXT);
    INSERT INTO Name2Id VALUES ('fixture-owner'), ('fixture-member');
    CREATE TABLE chat (seq INTEGER PRIMARY KEY, create_time INTEGER, local_type INTEGER, real_sender_id INTEGER, body TEXT);
    WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i < 100000)
    INSERT INTO chat SELECT i, i, 1, CASE WHEN i%200=0 THEN 1 ELSE 2 END, '今天是个晴天，我们周末去爬山吧。' || i FROM seq;
    CREATE INDEX by_sender ON chat(real_sender_id,seq);
  `)
  async function run(filtered) {
    const reader = fixture({})
    let calls = 0, decoded = 0
    reader.history = (_group, { memberId, limit, after, letterScan }) => {
      calls++
      if (filtered && letterScan.countUnknown) {
        letterScan.unknown += db.prepare(`SELECT COUNT(*) AS n FROM chat m LEFT JOIN Name2Id n ON n.rowid=m.real_sender_id
          WHERE m.create_time >= ? AND m.create_time < ? AND (m.local_type & 4294967295) NOT IN (10000,10002,570425393)
          AND (n.user_name IS NULL OR n.user_name='')`).get(0, 100001).n
      }
      const page = filtered ? limit : 100
      const select = filtered ? 'AND m.real_sender_id IN (SELECT rowid FROM Name2Id WHERE user_name=?)' : ''
      const rows = db.prepare(`SELECT m.*, n.user_name FROM chat m LEFT JOIN Name2Id n ON n.rowid=m.real_sender_id
        WHERE m.seq>? AND m.create_time>=? AND m.create_time<? ${select} ORDER BY m.seq LIMIT ?`)
        .all(after?.[0] ?? 0n, 0, 100001, ...(filtered ? [memberId] : []), page + 1)
      const items = rows.slice(0, page).map(row => {
        decoded++
        return message(row.seq, row.body, row.user_name,
          decodeMessage(row.body, null, BigInt(row.local_type), row.user_name))
      })
      const positions = rows.slice(0, page).map(row => [BigInt(row.seq), BigInt(row.seq), 'message_0'])
      return { items, positions, last: positions.at(-1), has_more: rows.length > page }
    }
    const book = new LetterMaterial(reader, scope)
    const seen = []
    const started = performance.now()
    let cursor
    do {
      const batch = await book.batch(group, cursor)
      seen.push(...batch.items.map(m => m.ref))
      cursor = batch.next
    } while (cursor)
    return { calls, decoded, ms: performance.now() - started, seen }
  }
  const old = await run(false)
  const current = await run(true)
  assert.equal(current.seen.length, 500)
  assert.deepEqual(current.seen, old.seen)
  assert.equal(current.decoded, 500)
  assert.equal(current.calls, 1)
  t.diagnostic(`100000 rows · unfiltered ${old.calls} pages / ${old.ms.toFixed(1)} ms → owner ${current.calls} page / ${current.ms.toFixed(1)} ms · ${(old.ms / current.ms).toFixed(1)}×`)
})

test('a long message is delivered across restarts without dropping text or tearing emoji', async () => {
  const original = '啊'.repeat(1999) + '🦊' + '晚安'.repeat(7700)
  const reader = fixture({ [friend]: [message(1, original), message(2, '次日')] })
  const first = await new LetterMaterial(reader, scope).batch(friend)
  const next = await new LetterMaterial(reader, scope).batch(friend, first.next)
  assert.ok(first.next)
  assert.equal(next.next, undefined)
  assert.equal(first.scanned + next.scanned, 2)
  const parts = [...first.items, ...next.items].filter(row => row.messageId === 'message_0:1')
  assert.equal(parts.map(row => row.text).join(''), original)
  assert.equal(parts[1].text.startsWith('🦊'), true)
  assert.equal(new Set(parts.map(row => row.ref)).size, parts.length)
  const part = next.items[0]
  const context = await new LetterMaterial(reader, scope).context(friend, part.messageId, part.ref)
  assert.equal(context.find(row => row.ref === part.ref).text, part.text)
})

test('context keeps quote authorship apart from own replies, third-party forwards and nearby remarks', async () => {
  const reader = fixture({ [group]: [
    message(-1, '去年', friend), message(0, '谁买蜡烛？', friend),
    ...Array.from({ length: 13 }, (_, i) => message(i + 1, '其他人的闲聊', 'second')),
    message(14, '我买了。', owner, { kind: 'quote', [quotedMessageServerId]: '0' }),
    message(15, '是你呀！', friend, { kind: 'quote', [quotedMessageServerId]: '14' }),
    message(16, '转发', owner, { forwarded: [{ sender: '小杨', text: '朋友的原话', quotes: [] }] }),
  ] })
  const book = new LetterMaterial(reader, scope)
  const { items } = await book.batch(group)
  assert.equal(items.length, 2)
  assert.equal(items[0].text, '我买了。')
  assert.match(items[1].source, /转发/)
  assert.match(items[1].text, /小杨.*朋友的原话/)
  const context = await book.context(group, items[0].messageId)
  const focus = context.find(row => row.ref === items[0].ref)
  const quoted = context.find(row => row.ref === focus.quotedRef)
  assert.equal(quoted.text, '谁买蜡烛？')
  assert.equal(quoted.mine, false)
  assert.equal(context.some(row => row.text === '去年'), false)
  const direct = context.find(row => row.text === '是你呀！')
  assert.equal(direct.author, quoted.author)
  assert.equal(direct.quotedRef, focus.ref)
  assert.equal(context.find(row => row.text === '其他人的闲聊').quotedRef, undefined)
  assert.equal(context.reduce((size, row) => size + row.text.length, 0) <= 3000, true)
  assert.deepEqual(await book.context(group, 'message_0:-1'), [])
})

test('quoted content outside the date range stays out of the contextual material', async () => {
  const reader = fixture({ [group]: [
    message(1, '前后文', friend),
    message(2, '换个思路。', owner, { kind: 'quote', [quotedMessageServerId]: '1',
      quotes: [{ sender: '旧消息作者', text: '已排除的上年内容' }] }),
  ] })
  const book = new LetterMaterial(reader, { ...scope, start: start + 2000 })
  const [answer] = await book.context(group, 'message_0:2')
  assert.deepEqual(answer.text, '换个思路。')
  assert.ok(answer.quoteUnavailable)
  assert.doesNotMatch(JSON.stringify(answer), /已排除的上年内容|旧消息作者|前后文/)
})
