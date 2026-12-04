import assert from 'node:assert/strict'
import { mkdirSync, mkdtempDisposableSync } from 'node:fs'
import { dirname } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { activityStart, groupActivity } from '../../dist/automation/automation-activity.js'
import { createAutomationDatabase, inheritedSettings } from '../../dist/automation/automation-config.js'
import { stableJobId } from '../../dist/automation/automation-job-id.js'
import { AutomationMonitoringController, monitoringActive } from '../../dist/automation/automation-monitor.js'
import { AutomationTrial } from '../../dist/automation/automation-trial.js'
import { ReaderError } from '../../dist/shared/input.js'

const group = '1234567890@chatroom'
const accountRef = '1234567890abcdef12345678'
const timestamp = Date.parse('2025-12-02T01:30:00+08:00')
const dayStart = Date.parse('2025-12-02T00:00:00+08:00')
const member = { id: 'member', original_name: '本名', group_nickname: '群昵称', remark: '' }

function folder(t) {
  const name = fileURLToPath(new URL('../../../../debug/automation-parity-', import.meta.url))
  mkdirSync(dirname(name), { recursive: true })
  const directory = mkdtempDisposableSync(name)
  t.after(() => directory.remove())
  return directory.path
}

function event(text, messageId = 'command') {
  return { version: 1, group_id: group, message_id: `${accountRef}:${messageId}`, text, timestamp_ms: timestamp,
    sender_id: 'member', author: { user_id: 'member', username: '本名', group_nickname: '群昵称', remark: null },
    mentioned_user_ids: [] }
}

function message(id, user, when, text = '测试', type_code = 1, direction = 'in') {
  return { messageId: id, timestampMs: when, text, type_code, direction, kind: 'text',
    sender: { username: user, original_name: user === 'member' ? '本名' : user, group_nickname: '' } }
}

function source(initialRows) {
  const state = { rows: initialRows }
  const reader = {
    accountRef, check() {},
    history(_group, { offset, limit, startSeconds = 0, endSeconds = Number.MAX_SAFE_INTEGER }) {
      const items = state.rows.filter(row => row.timestampMs >= startSeconds * 1_000 && row.timestampMs < endSeconds * 1_000)
        .slice(offset, offset + limit)
      return { items, has_more: false }
    },
    groupMembers: () => [member, { id: 'lurker' }, { id: 'owner' }],
    groupNames: () => new Map([[member.id, member.group_nickname]]),
    open(_path, action) { return action({}) },
    contacts(ids) { return new Map(ids.map(id => [id, id === member.id ? member : { id, original_name: id }])) },
    conversation: () => ({ name: '试验群' }),
  }
  const readers = { selected: () => reader, workerCredentials: () => ({ manifestPath: 'fixture-keys' }) }
  return { state, reader, readers }
}

async function until(check) {
  for (let attempts = 0; attempts < 300; attempts++) {
    if (check()) return
    await delay(10)
  }
  assert.fail('timed out waiting for fixture monitoring')
}

test('the three activity commands honor Beijing days, membership, and confirmed automated replies', async () => {
  const { reader } = source([
    message('newer', 'member', timestamp + 1),
    message('automation', 'owner', timestamp - 1_000, '自动回复', 1, 'out'),
    message('notice', 'nobody', timestamp - 2_000, '', 10000),
    message('manual', 'owner', timestamp - 3_000, '自动回复', 1, 'out'),
    message('new', 'member', dayStart),
    message('before', 'member', dayStart - 1),
    message('departed', 'departed', dayStart - 3_000),
  ])
  const sent = [{ text: '自动回复', earliest: timestamp - 1_500, latest: timestamp }]
  assert.equal(activityStart(event('活跃日榜')), dayStart)
  assert.equal(await groupActivity(reader, event('活跃日榜'), sent, () => true), '1. 群昵称-本名-1条\n2. owner-1条')
  assert.equal(await groupActivity(reader, event('活跃总榜'), sent, () => true), '1. 群昵称-本名-2条\n2. departed-1条\n3. owner-1条')
  assert.equal(await groupActivity(reader, event('潜水总榜'), sent, () => true), '1. lurker-0条\n2. owner-1条\n3. 群昵称-本名-2条')
})

test('browser actions run once per message, retry known failure, and restore the enabled listener', async t => {
  const dataDir = folder(t)
  const { state, readers } = source([message('cursor', 'member', timestamp - 1_000)])
  const database = createAutomationDatabase(dataDir)
  database(db => {
    db.prepare('INSERT INTO monitored_groups VALUES (?,?,1)').run(group, '测试群')
    db.prepare('INSERT INTO rules VALUES (?,?,?)').run(group, '测试', JSON.stringify({
      group_id: group, keyword: '测试', handler: 'open_baidu', enabled: true, url: null,
    }))
  })
  let opened = 0
  const openBrowser = async () => {
    opened++
    if (opened === 1) throw new Error('测试环境模拟失败')
  }
  const sender = { setTrialResume() {} }
  const first = new AutomationMonitoringController({ dataDir, port: 0 }, readers, sender, undefined, undefined, openBrowser)
  try {
    first.onApplicationBootstrap()
    assert.equal(monitoringActive(dataDir), false)
    await first.configure({ enabled: true, interval_seconds: 1 })
    await until(() => first.status().last_success_at)
    state.rows.unshift(message('event', 'member', timestamp, '  测试  '))
    await until(() => first.deliveries().items[0]?.status === 'failed')
    const [delivery] = first.deliveries().items
    assert.equal(opened, 1)
    assert.equal((await first.retry(String(delivery.id))).status, 'acknowledged')
    await assert.rejects(first.retry(String(delivery.id)), { status: 409 })
  } finally {
    await first.onApplicationShutdown()
  }
  assert.equal(monitoringActive(dataDir), false)
  const next = new AutomationMonitoringController({ dataDir, port: 0 }, readers, sender, undefined, undefined, openBrowser)
  try {
    next.onApplicationBootstrap()
    assert.equal(next.status().enabled, true)
    assert.equal(next.status().interval_seconds, 1)
    assert.equal(monitoringActive(dataDir), true)
    await until(() => next.status().last_success_at)
    assert.equal(opened, 2)
    await next.configure({ enabled: false })
  } finally {
    await next.onApplicationShutdown()
  }
})

test('automatic trial resumes the same report and warns only after phone confirmation', async t => {
  const dataDir = folder(t)
  const { reader, readers } = source([message('evidence', 'member', timestamp - 1_000)])
  const command = event('审判')
  const settings = createAutomationDatabase(dataDir)(db => {
    db.prepare('INSERT INTO robot_identity VALUES (1, ?)').run('fixture-bot')
    return { ...inheritedSettings(db, group, 'chat_trial'), trial_auto_warn: true }
  })
  const runs = new Map()
  const completed = new Set()
  const applies = []
  const staged = []
  const attempts = []
  let continueTrial
  const id = stableJobId(group, command.message_id, 'chat_trial')
  const warningId = stableJobId(group, command.message_id, 'trial_warning:member')
  let failWarning = true
  const sender = {
    setTrialResume(callback) { continueTrial = callback },
    beginTrialHistory(job) {
      runs.set(job.request_id, { status: 'running', steps: [] })
    },
    updateTrialHistory(jobId, status, step) {
      const run = runs.get(jobId)
      run.status = status
      run.steps.push(step)
    },
    queueTrialDelivery(job) {
      if (completed.has(job.request_id)) return { status: 'completed' }
      attempts.push(job)
      if (job.request_id === warningId && failWarning) return { status: 'failed' }
      completed.add(job.request_id)
      return { status: 'completed' }
    },
    job(jobId) {
      if (runs.has(jobId)) return runs.get(jobId)
      if (completed.has(jobId)) return { status: 'completed' }
      throw new ReaderError(404, '不存在')
    },
    stageGeneratedTrialHtml(jobId, file, body) { staged.push([jobId, file, body.toString()]) },
  }
  const order = { activeWarningCount: () => 1, recordTrialWarning: (_, record) => applies.push(record) }
  let modelCalls = 0
  const generate = async (input) => {
    modelCalls++
    assert.match(input.transcript, /测试/)
    return { html: '<!doctype html><p>测试结果</p>', complete: true,
      warnings: [{ uid: 'U01', wechat_user_id: 'member', notify_content: '测试违规依据' }] }
  }
  const trial = new AutomationTrial(dataDir, readers, sender, order, undefined, () => false, generate)
  t.after(() => trial.stop())
  trial.start()
  await trial.dispatch(reader, command, settings, 'fixture-bot', () => true, new AbortController().signal, false)
  assert.equal(runs.get(id).status, 'failed')
  assert.deepEqual(applies, [])
  assert.deepEqual(staged, [[id, '群聊审判.html', '<!doctype html><p>测试结果</p>']])
  assert.equal(attempts[1].messages[0].asset_id, id)
  failWarning = false
  assert.deepEqual(continueTrial(id), { request_id: id })
  await until(() => runs.get(id).status === 'completed')
  assert.equal(modelCalls, 1)
  assert.equal(applies.length, 1)
  assert.equal(applies[0].issuer.id, 'fixture-bot')
  assert.equal(applies[0].target.id, 'member')
  assert.equal(attempts.at(-1).messages[0].text, '警告（当前第2次警告）')
  assert.equal(attempts.filter(job => job.messages[0].type === 'file').length, 1)
  assert.throws(() => continueTrial(id), { status: 409 })
})
