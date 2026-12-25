import assert from 'node:assert/strict'
import { test } from 'node:test'
import { GroupPoller, PollingScheduler } from '../../dist/automation/automation-polling.js'

const group = '1234567890@chatroom'
const account = 'f'.repeat(24)
const cursor = `${account}:${group}`
const row = (messageId, props = {}) => ({
  messageId, timestampMs: 1_000, kind: 'text', direction: 'in', text: messageId, sender: { username: 'fixture-user' },
  ...props,
})

function fixture(checkpoint, history) {
  const values = new Map(checkpoint === null ? [] : [[cursor, checkpoint]])
  const state = {
    cursor: key => values.get(key) ?? null,
    saveCursor: (key, value) => values.set(key, value),
  }
  return { state, source: { accountRef: account, page: (_group, offset, size) => history.slice(offset, offset + size) } }
}

test('polling seeds a fresh cursor without dispatching historical messages', async () => {
  const { state, source } = fixture(null, [row('first')])
  const count = await new GroupPoller(state).poll(source, group, async () => assert.fail(), { active: () => true })
  assert.equal(count, 0)
  assert.equal(state.cursor(cursor), 'first')
})

test('polling reads new messages from older to newer, preserving quotes and filtering robot and own rows', async () => {
  const { state, source } = fixture('start', [
    row('newest', { kind: 'quote', quotes: [{ sender: '示例', text: '引用' }] }), row('self', { direction: 'out' }),
    row('robot', { sender: { username: 'fixture-bot' } }), row('older'), row('start'),
  ])
  const events = []
  const count = await new GroupPoller(state).poll(source, group, async (event, quotes) => {
    events.push([event.message_id, quotes])
  }, { active: () => true, botId: 'fixture-bot' })
  assert.equal(count, 4)
  assert.equal(state.cursor(cursor), 'newest')
  assert.deepEqual(events, [[`${account}:older`, undefined], [`${account}:newest`, [{ sender: '示例', text: '引用' }]]])
})

test('only an enabled bot mention handler receives the reader’s own direct mentions', async () => {
  const botId = 'fixture-bot'
  const mention = { mentioned_user_ids: ['other-member', botId] }
  const outgoing = { ...mention, direction: 'out' }
  const history = [
    row('outgoing-quote', { ...outgoing, kind: 'quote' }),
    row('bot-self', { ...outgoing, sender: { username: botId } }),
    row('other', { ...outgoing, mentioned_user_ids: [botId + '-other'] }),
    row('image', { ...outgoing, kind: 'image' }),
    row('unknown', { ...mention, direction: 'unknown' }),
    row('typed', { direction: 'out', text: '@机器人' }),
    row('outgoing', outgoing), row('incoming', mention), row('ordinary'), row('start'),
  ]
  for (const enabled of [true, false]) {
    const { state, source } = fixture('start', history)
    const poller = new GroupPoller(state)
    const events = []
    const record = channel => async event => events.push(channel + ':' + event.message_id.split(':').at(-1))
    const options = { active: () => true, botId, onBotMention: enabled ? record('dialogue') : undefined }
    await poller.poll(source, group, record('general'), options)
    assert.equal(state.cursor(cursor), 'outgoing-quote')
    assert.equal(await poller.poll(source, group, record('general'), options), 0)
    assert.deepEqual(events, enabled
      ? ['general:ordinary', 'dialogue:incoming', 'dialogue:outgoing', 'dialogue:outgoing-quote']
      : ['general:ordinary', 'general:incoming'])
  }
})

test('missing polling boundary retains the stored cursor until the tenth retry', async () => {
  const { state, source } = fixture('missing', [row('latest')])
  const poller = new GroupPoller(state)
  const neverDispatch = async () => assert.fail()
  for (let attempt = 1; attempt <= 9; attempt++) {
    await assert.rejects(poller.poll(source, group, neverDispatch, { active: () => true }),
      new RegExp(`连续 ${attempt}/10 次`))
    assert.equal(state.cursor(cursor), 'missing')
  }
  await poller.poll(source, group, neverDispatch, { active: () => true })
  assert.equal(state.cursor(cursor), 'latest')
})

test('changing the listening generation leaves the prior cursor intact', async () => {
  const { state, source } = fixture('start', [row('newest'), row('older'), row('start')])
  let active = true
  const events = []
  await new GroupPoller(state).poll(source, group, async event => {
    events.push(event.message_id)
    active = false
  }, { active: () => active })
  assert.deepEqual(events, [`${account}:older`])
  assert.equal(state.cursor(cursor), 'start')
})

test('the scheduler prevents overlapping cycles and ignores an obsolete result', async () => {
  let completeFirst
  let announceFirst
  let announceSecond
  const firstStarted = new Promise(resolve => { announceFirst = resolve })
  const secondStarted = new Promise(resolve => { announceSecond = resolve })
  let calls = 0
  const scheduler = new PollingScheduler(async active => {
    calls++
    if (calls === 1) {
      announceFirst()
      await new Promise(resolve => { completeFirst = resolve })
      assert.equal(active(), false)
      return true
    }
    announceSecond(active)
    return true
  })
  try {
    scheduler.configure(true, 1)
    await firstStarted
    assert.equal(scheduler.status().running, true)
    scheduler.configure(false)
    scheduler.configure(true, 1)
    assert.equal(calls, 1)
    completeFirst()
    const isSecondActive = await secondStarted
    assert.equal(isSecondActive(), true)
    assert.equal(calls, 2)
  } finally {
    completeFirst?.()
    await scheduler.stop()
  }
  assert.equal(scheduler.status().running, false)
  assert.equal(scheduler.status().enabled, false)
})
