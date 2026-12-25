import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { AutomationConfigController, createAutomationDatabase } from '../../dist/automation/automation-config.js'
import { AutomationMonitoringController } from '../../dist/automation/automation-monitor.js'
import { AgentIpcClient, agentDialogueFallback } from '../../dist/automation/automation-agent-dialogue.js'
import { decodeMessage } from '../../dist/messages/message-content.js'
import { SenderJobsService } from '../../dist/sender/sender-jobs.js'

async function until(predicate) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return
    await delay(30)
  }
  assert.fail('timed out waiting for an automation response')
}

test('IPC agent client keeps requests isolated and cancels only the aborted request', async () => {
  const ipc = new EventEmitter()
  ipc.connected = true
  const sent = []
  ipc.send = (message, callback) => { sent.push(message); callback(null); return true }
  const broker = new AgentIpcClient(ipc)
  const cancel = new AbortController()
  const first = broker.request({ text: 'first' }, cancel.signal)
  const second = broker.request({ text: 'second' }, new AbortController().signal)
  assert.notEqual(sent[0].id, sent[1].id)
  assert.match(sent[0].id, /^[0-9a-f]{32}$/)
  assert.equal(ipc.listenerCount('message'), 1)
  ipc.emit('message', { type: 'wechat-bot:agent-result', id: sent[1].id, reply: ' 并行回复。 ' })
  assert.equal(await second, '并行回复。')
  cancel.abort()
  await assert.rejects(first, { name: 'AbortError' })
  assert.deepEqual(sent[2], { type: 'wechat-bot:agent-cancel', id: sent[0].id })
  assert.equal(ipc.listenerCount('message'), 0)
  assert.equal(ipc.listenerCount('disconnect'), 0)

  const disconnected = broker.request({ text: 'third' }, new AbortController().signal)
  ipc.connected = false
  ipc.emit('disconnect')
  await assert.rejects(disconnected, /未能从 DSH Agent 获取答复/)
  assert.equal(ipc.listenerCount('message'), 0)
})

function dialogueFixture(t) {
  const folder = mkdtempDisposableSync(join(tmpdir(), 'wechat-bot-agent-dialogue-'))
  const settings = { dataDir: folder.path, port: 0 }
  const groupA = 'example-a@chatroom'
  const groupB = 'example-b@chatroom'
  const accountRef = 'a'.repeat(24)
  const names = { [groupA]: '甲群', [groupB]: '乙群' }
  const timeline = new Map([[groupA, []], [groupB, []]])
  const scanned = new Set()
  const baseTime = 1775000000000
  const reader = {
    accountRef, check() {},
    history(group, { offset, limit }) {
      scanned.add(group)
      return { items: timeline.get(group).slice(offset, offset + limit) }
    },
    conversation(id) { return { name: names[id], original_name: names[id] } },
    conversations(name) { return { items: Object.keys(names).filter(id => names[id] === name).map(id => ({ id, name })) } },
    contacts() { return new Map([['fixture-bot', { group_nickname: '机器人' }]]) },
    localMessageId(group, id) { return group === groupB && id === '987654321' ? 'message_0:543' : undefined },
  }
  const state = { workerCredentials() { return { manifestPath: 'fixture' } }, selected() { return reader } }
  const sent = []
  const sender = new SenderJobsService(settings, state, {}, {
    async send(job) {
      assert.equal(job.mode, 'dry_run')
      sent.push(job)
      return { ok: true, uncertain: false, sent: job.messages.length }
    },
  })
  const calls = []
  const ipc = new EventEmitter()
  ipc.connected = true
  ipc.send = (message, callback) => { calls.push(message); callback(null); return true }
  const broker = new AgentIpcClient(ipc)
  const watcher = new AutomationMonitoringController(settings, state, sender, undefined, undefined, undefined, undefined, broker.request)
  t.after(async () => {
    await watcher.onApplicationShutdown()
    sender.beforeApplicationShutdown()
    folder.remove()
  })
  const config = new AutomationConfigController(settings, state)
  assert.equal(config.plugins().find(plugin => plugin.id === 'agent_dialogue').default_enabled, false)
  config.updateRobotAccount({ wxid: 'fixture-bot' })
  for (const group of [groupA, groupB]) {
    config.updateMonitoredGroup({ group_id: group, name: names[group], enabled: true })
    config.updateGroupPlugin(group, 'agent_dialogue', { enabled: true })
  }
  const append = (group, id, name, text, mention = true, senderId = 'fixture-member', quote, direction = 'in') => {
    const decoded = quote ? decodeMessage(quote, '<msgsource><atuserlist>fixture-bot</atuserlist></msgsource>', 49n, senderId)
      : { text, kind: 'text', mentioned_user_ids: mention ? ['fixture-bot'] : [] }
    timeline.get(group).unshift({
      ...decoded, messageId: 'message_0:' + id, timestampMs: baseTime + id * 1000, direction,
      sender: { username: senderId, group_nickname: name },
    })
  }
  return { folder, groupA, groupB, accountRef, scanned, baseTime, sender, sent, calls, ipc, watcher, config, append }
}

test('watcher routes direct mentions to the DSH bridge and dry-run sender per group', async t => {
  const { folder, groupA, groupB, accountRef, scanned, baseTime, sender, sent, calls, ipc, watcher, append } = dialogueFixture(t)
  append(groupA, 1, '小林', '@机器人 历史消息不会补发')
  append(groupB, 1, '小雨', '@机器人 历史消息不会补发')
  await watcher.configure({ enabled: true, interval_seconds: 1 })
  await until(() => scanned.size === 2 && watcher.status().last_success_at)
  assert.deepEqual(calls, [])

  append(groupA, 2, '小林', '@机器人 只输入显示名', false)
  append(groupA, 3, '机器人', '@机器人 自己的消息', true, 'fixture-bot')
  append(groupA, 4, '小林', '@机器人\u2005甲群问题')
  append(groupA, 5, '小周', '@机器人\u2005同群再次提问')
  append(groupB, 2, '小雨', '', true, 'other-member', '<appmsg><type>57</type><title>@机器人\u2005这是真的吗？</title>'
    + '<refermsg><type>1</type><svrid>987654321</svrid><displayname>甲</displayname><content>这是一条引用</content></refermsg></appmsg>')
  await until(() => calls.length === 2 && sent.length === 1)
  const [requestA, requestB] = calls
  assert.equal(requestA.input.text, '甲群问题')
  assert.equal(requestA.input.nowMs, baseTime + 4000)
  assert.equal(requestA.input.eventId, accountRef + ':message_0:4')
  assert.equal(requestB.input.groupId, groupB)
  assert.equal(requestB.input.quotedMessageId, 'message_0:543')
  assert.deepEqual(requestB.input.quotedText, ['甲：这是一条引用'])
  assert.equal(sent[0].target.id, groupA)
  assert.equal(sent[0].messages[0].text, '机器人正忙，请等我处理完@小林的消息吧')

  ipc.emit('message', { type: 'wechat-bot:agent-result', id: requestB.id, error: 'fixture error' })
  await until(() => sent.length === 2)
  assert.equal(sent[1].target.id, groupB)
  assert.equal(sent[1].messages[0].text, agentDialogueFallback)
  ipc.emit('message', { type: 'wechat-bot:agent-result', id: requestA.id, reply: '甲群回复。' })
  await until(() => sent.length === 3)
  assert.equal(sent[2].messages[0].text, '甲群回复。')
  assert.ok(sender.history(0, 10).every(item => item.source === 'agent_dialogue'))

  // Rewind the durable checkpoint to force the previous messages to be dispatched again.
  const db = createAutomationDatabase(folder.path)
  db(database => database.prepare('UPDATE reader_cursors SET message_id=? WHERE group_id=?')
    .run('message_0:1', accountRef + ':' + groupA))
  append(groupA, 6, '小林', '@机器人\u2005等待被取消')
  await until(() => calls.some(message => message.input?.text === '等待被取消'))
  const next = calls.find(message => message.input?.text === '等待被取消')
  assert.equal(calls.filter(message => message.type === 'wechat-bot:agent-request').length, 3)
  await watcher.configure({ enabled: false })
  assert.ok(calls.some(message => message.type === 'wechat-bot:agent-cancel' && message.id === next.id))
  assert.equal(ipc.listenerCount('message'), 0)
  assert.equal(sent.length, 3)
})

test('reader can directly mention a different robot in outgoing text and quotes only in enabled groups', async t => {
  const { groupA, groupB, accountRef, scanned, sent, calls, ipc, watcher, config, append } = dialogueFixture(t)
  const outgoing = (group, id, text, quote) => append(group, id, '读取账号', text, true, 'fixture-reader', quote, 'out')
  config.updateGroupPlugin(groupB, 'agent_dialogue', { enabled: false })
  await watcher.configure({ enabled: true, interval_seconds: 1 })
  await until(() => scanned.size === 2 && watcher.status().last_success_at)

  append(groupA, 1, '机器人', '@机器人 自己的消息', true, 'fixture-bot', undefined, 'out')
  append(groupA, 2, '读取账号', '@机器人 只输入昵称', false, 'fixture-reader', undefined, 'out')
  outgoing(groupA, 3, '@机器人\u2005读取账号的问题')
  outgoing(groupB, 4, '@机器人\u2005这个群已关闭自由对话')
  await until(() => calls.length > 0 && !watcher.status().running)
  assert.equal(calls.length, 1)
  const [first] = calls
  assert.equal(first.input.memberId, 'fixture-reader')
  assert.equal(first.input.eventId, accountRef + ':message_0:3')
  assert.equal(first.input.text, '读取账号的问题')
  ipc.emit('message', { type: 'wechat-bot:agent-result', id: first.id, reply: '回答文本。' })
  await until(() => sent.length > 0)

  config.updateGroupPlugin(groupB, 'agent_dialogue', { enabled: true })
  outgoing(groupB, 5, '', '<appmsg><type>57</type><title>@机器人\u2005请核查</title>'
    + '<refermsg><type>1</type><svrid>987654321</svrid><displayname>甲</displayname><content>引用原文</content></refermsg></appmsg>')
  await until(() => calls.length > 1 && !watcher.status().running)
  assert.equal(calls.length, 2)
  const second = calls[1]
  assert.equal(second.input.memberId, 'fixture-reader')
  assert.equal(second.input.text, '请核查')
  assert.equal(second.input.quotedMessageId, 'message_0:543')
  assert.deepEqual(second.input.quotedText, ['甲：引用原文'])
  ipc.emit('message', { type: 'wechat-bot:agent-result', id: second.id, reply: '回答引用。' })
  await until(() => sent.length >= 2)
  assert.deepEqual(sent.map(job => [job.target.id, job.messages[0].text]), [[groupA, '回答文本。'], [groupB, '回答引用。']])
})
