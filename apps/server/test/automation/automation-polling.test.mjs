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
