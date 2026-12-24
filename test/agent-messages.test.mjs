import assert from 'node:assert/strict'
import test from 'node:test'
import { ModelMessages } from '../dist/agent/model-messages.js'

const question = { memberId: 'wxid_asker', memberName: '小李' }
const now = new Date(2026, 0, 2, 12).getTime()
const original = {
  messageId: 'message_0:17', timestampMs: new Date(2025, 11, 31, 23, 59, 58).getTime(),
  sender: {
    username: 'wxid_first', group_nickname: '小李', original_name: '昵称', display_name: '本机备注',
    avatar_url: 'https://example.invalid/profile', remark: '本机备注', wechat_id: 'private-alias',
  },
  kind: 'text', text: '周六见', text_truncated: true, type_code: 1, quotes: [], forwarded: [],
}

test('preview and detail share a turn-local ref and retain the original text only where requested', () => {
  const messages = new ModelMessages(question, now)
  const raw = structuredClone(original)
  const preview = messages.format(raw)
  assert.deepEqual(raw, original)
  assert.match(preview.time, /2025.*12-31 23:59:58/)
  assert.equal(preview.text_truncated, true)
  assert.equal(messages.messageId(preview.ref), raw.messageId)
  const full = messages.format({ ...raw, text: '周六见\n请自带水杯🍵', text_truncated: false })
  assert.equal(full.ref, preview.ref)
  assert.equal(full.text, '周六见\n请自带水杯🍵')
  const json = JSON.stringify(full)
  assert.doesNotMatch(json, /wxid_first|本机备注|private-alias|example.invalid|message_0:17|text_truncated|type_code|\[\]/)
  assert.throws(() => new ModelMessages(question, now).messageId(preview.ref))
})

test('identical names, mentions, quotes and member-only pages keep their attribution', () => {
  const messages = new ModelMessages(question, now)
  const first = messages.format(original)
  const second = messages.format({
    ...original, messageId: 'message_1:17', timestampMs: new Date(2026, 0, 1, 0, 0, 5).getTime(),
    sender: { ...original.sender, username: 'wxid_second' }, kind: 'quote', text: '我去不了',
    mentioned_user_ids: ['wxid_first', question.memberId, 'notify@all'],
    quotes: [{ sender: '另一位', text: '一起去吗？' }],
  })
  assert.match(second.time, /01-01 00:00:05/)
  assert.notEqual(first.sender, second.sender)
  assert.notEqual(first.ref, second.ref)
  assert.ok(first.sender.startsWith('小李'))
  assert.equal(messages.memberId(first.sender.match(/@\d+/)[0]), 'wxid_first')
  assert.equal(messages.memberId(second.sender.match(/@\d+/)[0]), 'wxid_second')
  assert.ok(first.sender.includes(second.mentions[0]))
  assert.match(second.mentions[1], /提问者/)
  assert.equal(second.mentions[2], '所有人')
  assert.equal(second.text, '我去不了')
  assert.deepEqual(second.quotes, [{ sender: '另一位', text: '一起去吗？' }])
  assert.equal(messages.format(original, 'wxid_first').sender, undefined)
  assert.equal(messages.format(original, 'wxid_second').sender, first.sender)
})

test('media labels and nested forwarded authors survive without resource URLs', () => {
  const messages = new ModelMessages(question, now)
  for (const [kind, label] of [['image', '图片'], ['emoji', '表情']]) {
    assert.equal(messages.format({ ...original, kind, text: '', message_label: null }).kind, label)
  }
  const entry = { sender: '甲', time: '昨天', text: '对话记录', kind: 'record', avatar_url: 'private' }
  const quote = { sender: '丙', text: '我来订餐' }
  const message = messages.format({ ...original, kind: 'other', text: '合并转发',
    forwarded: [{ ...entry, forwarded: [{ ...entry, kind: 'text', sender: '乙', text: '谢谢', quotes: [quote] }] }],
  })
  const [outer] = message.forwarded
  assert.equal(outer.sender, '甲')
  assert.equal(outer.forwarded[0].sender, '乙')
  assert.equal(outer.forwarded[0].text, '谢谢')
  assert.deepEqual(outer.forwarded[0].quotes, [quote])
  assert.doesNotMatch(JSON.stringify(message), /avatar_url|private/)
})
