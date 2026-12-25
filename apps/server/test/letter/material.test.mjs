import assert from 'node:assert/strict'
import test from 'node:test'
import { LetterMaterial } from '../../dist/letter/material.js'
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
    history(sessionId, { limit, message: original, startSeconds, endSeconds, ascending, after, before }) {
      const matches = bySession[sessionId].filter(row => {
        const id = BigInt(row.messageId.split(':')[1])
        return row.timestampMs >= startSeconds * 1000 && row.timestampMs < endSeconds * 1000
          && (!original || id === original.localId) && (!after || id > after[1]) && (!before || id < before[1])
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

test('a busy group with no own messages on page one advances to a short message without replay', async () => {
  const reader = fixture({ [group]: [
    ...Array.from({ length: 100 }, (_, i) => message(i, '群消息', friend)),
    message(101, '一句话'), message(102, '通知', owner, { is_system_notice: true }),
    message(103, '图片', owner, { kind: 'image', text: '' }), message(104, '来源缺失', null),
    message(105, '明年', owner, { timestampMs: end }),
  ] })
  reader.open = () => { throw new Error('没有可选的联系人描述') }
  const book = new LetterMaterial(reader, scope)
  const first = await book.batch(group)
  assert.deepEqual(first.items, [])
  assert.ok(first.next)
  assert.equal(first.scanned, 100)
  const rest = await new LetterMaterial(reader, scope).batch(group, first.next)
  assert.deepEqual(rest.items.map(row => row.text), ['一句话', '[图片]'])
  assert.equal(rest.gaps.length, 2)
  assert.equal(rest.next, undefined)
  const other = new LetterMaterial(reader, { ...scope, taskId: 'second-task' })
  await assert.rejects(other.batch(group, first.next), /变化/)
  await assert.rejects(book.batch(friend, first.next), /变化/)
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
