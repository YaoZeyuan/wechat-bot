import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  GroupOrderStore, UserPluginRunner, aiChatTrigger, completeModel, completionPayload, discoverUserPlugins, formatElapsed, formatQuestion,
  judgePrompt, matchesGroupOrder, matchesIntro, replyToReview,
  restoreNames, reviewCommand, summaryCommand, summaryFilename, userPluginRunId, validateDecision,
} from './index.mts'
import type { GroupEvent } from './index.mts'

const admin = 'fixture-admin'
const target = 'fixture-member'
const group = '1234567890@chatroom'
const time = Date.UTC(2026, 11, 3, 12) / 1_000
const makeEvent = (text: string, params: Partial<GroupEvent> = {}): GroupEvent => ({
  group_id: group, sender_id: admin, message_id: 'fixture:trigger',
  timestamp_ms: time * 1_000, mentioned_user_ids: [], text, ...params,
})

const namesSource = {
  conversationDetails: () => ({
    [admin]: { original_name: '管理员' },
    [target]: { original_name: '成员昵称', remark: '示例备注' },
  }),
  groupNicknames: () => ({ [target]: '示例成员' }),
  groupMembers: () => new Set([admin, target]),
}

test('user plugin publishes an idempotent legacy-compatible batch and limits attachment access', async () => {
  const directory = mkdtempDisposableSync(join(tmpdir(), 'wechat-bot-fixture-plugin-'))
  try {
    const account = 'abcd'.repeat(6)
    const { plugins, issues } = discoverUserPlugins(join(import.meta.dirname, '../../examples'))
    assert.deepEqual(issues, [])
    const plugin = plugins.get('example_receipt')
    assert.ok(plugin)
    const event = { ...makeEvent('生成回执', { message_id: '模拟:1' }), version: 1 as const, author: null }
    assert.equal(userPluginRunId(account, event, 'example_receipt', true), '027af4a0849c5b4cabfaba20d421acc9')
    const runner = new UserPluginRunner(directory.path)
    const first = runner.execute(plugin, account, event, { heading: '覆写回执' }, true)
    const retry = runner.execute(plugin, account, event, { heading: '不重复生成' }, true)
    assert.equal(first, retry)
    const result = await first
    assert.equal(result.matched_trigger, '生成回执')
    assert.deepEqual(result.operations.map(task => task.type), ['text', 'file'])
    const attachment = result.operations[1]
    assert.equal(attachment.type, 'file')
    assert.equal(attachment.attachment.media_type, 'text/plain')
    const { path, name } = runner.previewFile(result.run_id, attachment.attachment.path, account)
    assert.equal(name, '回执.txt')
    assert.match(readFileSync(path, 'utf8'), /^覆写回执/)
    assert.throws(() => runner.previewFile(result.run_id, attachment.attachment.path, 'a'.repeat(24)))
    assert.throws(() => runner.previewFile(result.run_id, '../result.json', account))
    assert.deepEqual(await runner.execute(plugin, account, event, {}, true), result)
    assert.equal((await runner.execute(plugin, account, { ...event, text: '不匹配' }, {}, true)).matched_trigger, null)
  } finally {
    directory.remove()
  }
})

test('user plugin discovery rejects malformed and Python-only manifests', () => {
  const directory = mkdtempDisposableSync(join(tmpdir(), 'wechat-bot-fixture-plugin-'))
  try {
    const base = { version: 1, id: '', name: '插件', runtime: 'node', entry: 'run.mts', triggers: ['运行'] }
    for (const [name, extra] of Object.entries({
      python_plugin: { runtime: 'python', entry: 'run.py' },
      dangerous_path: { entry: '../run.mts' },
      malformed: { triggers: [3] },
    })) {
      const root = join(directory.path, name)
      mkdirSync(root)
      writeFileSync(join(root, 'plugin.json'), JSON.stringify({ ...base, id: name, ...extra }))
    }
    const result = discoverUserPlugins(directory.path)
    assert.equal(result.plugins.size, 0)
    assert.equal(result.issues.length, 3)
  } finally {
    directory.remove()
  }
})

test('user plugin rejects unsafe output paths and a child that exceeds its time budget', async () => {
  const directory = mkdtempDisposableSync(join(tmpdir(), 'wechat-bot-fixture-plugin-'))
  try {
    const runFile = join(directory.path, 'run.mts')
    const plugin = { manifest: {
      version: 1 as const, id: 'example', name: '示例', runtime: 'node' as const, entry: 'run.mts',
      triggers: ['运行'], timeout_seconds: 1, settings: {},
    }, directory: directory.path }
    const runner = new UserPluginRunner(directory.path)
    const account = 'abcd'.repeat(6)
    const event = { ...makeEvent('运行'), version: 1 as const, author: null }
    writeFileSync(runFile, 'console.log(JSON.stringify({operations:[{type:"file",path:"../result.json"}]}))')
    await assert.rejects(runner.execute(plugin, account, event, {}, true), /必须位于当前插件目录内/)
    writeFileSync(runFile, 'setInterval(() => {}, 1000)')
    await assert.rejects(runner.execute(plugin, account, event, {}, true), /插件超时/)
    writeFileSync(runFile, 'console.log(JSON.stringify({operations:[{type:"text",text:"重新运行"}]}))')
    assert.match(JSON.stringify((await runner.execute(plugin, account, event, {}, true)).operations), /重新运行/)
  } finally {
    directory.remove()
  }
})

test('whole-message self-introduction trigger', () => {
  assert.equal(matchesIntro('  @张八旦  ', '张八旦'), true)
  assert.equal(matchesIntro('@张八旦 你好', '张八旦'), false)
  assert.equal(matchesIntro('@', ''), false)
})

test('AI chat uses the longest matching alias, strips configured separators, and rejects ambiguity', () => {
  const routes = {
    short: { prefixes: ['DS'] },
    long: { prefixes: ['DS+', 'DS+'], strip_prefixes: ['DS+'] },
  }
  assert.deepEqual(aiChatTrigger('ds+：请回答', routes), ['long', '请回答'])
  assert.deepEqual(aiChatTrigger('DS 短问题', routes), ['short', 'DS 短问题'])
  assert.equal(aiChatTrigger('ds+。', { long: routes.long }), null)
  assert.equal(aiChatTrigger('ds 问候', { ...routes, similar: { prefixes: ['ds'] } }), null)
  assert.deepEqual(aiChatTrigger('新前缀 hello', routes, { long: { prefixes: ['新前缀'] } }), ['long', '新前缀 hello'])
  assert.equal(formatQuestion('合并一下', '', [
    { sender: '示例', text: '第一行\n第二行' }, { text: '第三行' },
  ]), '提问者: 合并一下\n\n> 示例：第一行\n> 第二行\n>> 第三行')
})

test('AI model transport preserves request options and bounds the response', async () => {
  const provider = { base_url: 'https://fixture.invalid/v1', api_key: 'fixture-key', timeout_seconds: 2 }
  const model = { id: 'fixture-model', thinking: null, web_search: true }
  assert.deepEqual(completionPayload('doubao', model, '用户', '系统'), {
    model: 'fixture-model', messages: [{ role: 'system', content: '系统' }, { role: 'user', content: '用户' }],
    web_search_options: {},
  })
  let requested = false
  const result = await completeModel(provider, model, 'doubao', '用户', '', {
    response_format: { type: 'json_object' },
    onRequest: () => { requested = true },
    fetch: async (url, init) => {
      assert.equal(url, 'https://fixture.invalid/v1/chat/completions')
      assert.equal(init?.method, 'POST')
      assert.equal(init?.redirect, 'manual')
      assert.deepEqual(JSON.parse(String(init?.body)).response_format, { type: 'json_object' })
      return Response.json({ choices: [{ message: { content: '示例回答\n' } }] })
    },
  })
  assert.equal(requested, true)
  assert.equal(result.answer, '示例回答')
  await assert.rejects(completeModel(provider, model, 'doubao', '', '', {
    fetch: async () => new Response('过大'.repeat(256 * 1024)),
  }), /回复超出大小限制/)
  await assert.rejects(completeModel(provider, model, 'doubao', '', '', {
    fetch: async () => new Response(null, { status: 302, headers: { Location: 'https://different.invalid' } }),
  }), /HTTP 302/)
  await assert.rejects(completeModel({ ...provider, base_url: 'https://user@example.invalid/' },
    model, 'doubao', '', ''), /HTTPS Base URL/)
})

test('summary accepts count and Beijing date commands plus safe filenames', () => {
  const midnight = Date.UTC(2026, 11, 3, 16)
  assert.deepEqual(summaryCommand('梳理 050', midnight), [50, false])
  assert.deepEqual(summaryCommand('梳理', midnight), ['2026-12-04', false])
  assert.deepEqual(summaryCommand('重新梳理 20240229', midnight), ['2024-02-29', true])
  assert.throws(() => summaryCommand('梳理20260229', midnight), RangeError)
  assert.throws(() => summaryCommand('梳理20260431', midnight), RangeError)
  assert.equal(summaryCommand('请帮我梳理', midnight), null)
  assert.equal(summaryFilename(group, ' 示例:群/聊 ', '2026-12-04'), '群聊梳理-示例_群_聊-20261204.pdf')
})

test('trial restores standalone tokens, formats prompt boundaries and rounds elapsed times upward', () => {
  assert.equal(restoreNames('@u01 U01 prefix_U01 U01Suffix @U99', { '@U01': '示例成员' }),
    '@示例成员 示例成员 prefix_U01 U01Suffix @U99')
  assert.match(judgePrompt('M001 @U01：你好\nM002 @U02：回帖', '引导', '规则'),
    /【原始发言】\n@U01：\n你好\n\n@U02：\n回帖$/)
  assert.equal(formatElapsed(0.07), '0.07')
  assert.equal(formatElapsed(0.0701), '0.08')
  assert.equal(formatElapsed(1e-7), '0.01')
  assert.equal(formatElapsed(-0.0701), '-0.07')
})

test('trial validates the evidence reference and rejects duplicate, unknown or blank verdicts', () => {
  const evidence = { M001: { user_id: 'U01', wechat_user_id: target } }
  const verdict = { uid: ' @U01 ', notify_content: ' 通知文案 ' }
  assert.deepEqual(validateDecision(JSON.stringify({ verdicts: [verdict] }), evidence),
    [{ uid: 'U01', notify_content: ' 通知文案 ', wechat_user_id: target }])
  assert.throws(() => validateDecision(JSON.stringify({ verdicts: [verdict, verdict] }), evidence), /未知或重复/)
  assert.throws(() => validateDecision('{"verdicts":[{"uid":"U99","notify_content":"示例"}]}', evidence), /未知或重复/)
  assert.throws(() => validateDecision('{"verdicts":[{"uid":"U01","notify_content":" "}]}', evidence), /缺少通知/)
  assert.throws(() => validateDecision('{"verdicts":[],"extra":true}', evidence))
})

test('member review checks mentions and builds ordered prior transcript only for the target', async () => {
  assert.deepEqual(reviewCommand(makeEvent('夸夸')), ['赞美', admin, null])
  assert.equal(reviewCommand(makeEvent('赞美 @全体成员', { mentioned_user_ids: ['notify@all'] })), null)
  assert.equal(reviewCommand(makeEvent('锐评 @成员昵称')), null)
  const event = makeEvent('赞美 @示例备注', { mentioned_user_ids: [target] })
  const trigger = reviewCommand(event)
  assert.deepEqual(trigger, ['赞美', target, '示例备注'])
  assert.ok(trigger)
  const source = {
    ...namesSource,
    iterMessages: () => [
      { messageId: 'newer', timestampMs: event.timestamp_ms + 1, sender: { username: target }, text: '更新的发言' },
      { messageId: 'same-time-after', timestampMs: event.timestamp_ms, sender: { username: target }, text: '同时间较新' },
      { messageId: 'trigger', timestampMs: event.timestamp_ms, sender: { username: admin }, text: event.text },
      { messageId: 'same-time-before', timestampMs: event.timestamp_ms, sender: { username: target }, text: '同时间较早' },
      { messageId: 'one-before', timestampMs: event.timestamp_ms - 1, sender: { username: admin }, text: '其他成员' },
      { messageId: 'older', timestampMs: event.timestamp_ms - 2, sender: { username: target }, message_label: '图片' },
    ],
  }
  const result = await replyToReview(source, async (prompt, id) => {
    assert.equal(id, 'fixture-request')
    assert.match(prompt, /\[图片\]\n同时间较早/)
    assert.doesNotMatch(prompt, /更新的发言|同时间较新|其他成员/)
    assert.match(prompt, /要求 300 字以内/)
    return { answer: '评价回执', model: 'fixture-model', seconds: 2.6 }
  }, event, 'fixture-request', trigger, { history_count: 2, max_chars: 300 })
  assert.deepEqual(result?.mentions, [{ group_nickname: '示例成员', username: '成员昵称', remark: '示例备注' }])
  assert.match(result?.text ?? '', /评价回执.*?耗时3 秒/s)
})

test('group order keeps legacy warning files, validates operators and archives expired records', async () => {
  const directory = mkdtempDisposableSync(join(tmpdir(), 'wechat-bot-fixture-order-'))
  try {
    const store = new GroupOrderStore(directory.path)
    const withTarget = { mentioned_user_ids: [target] }
    const warning = makeEvent('警告 @示例成员02天', withTarget)
    assert.equal(matchesGroupOrder(' 元佑党人碑 '), true)
    assert.equal(await store.handle(namesSource, warning, [], time), null)
    const issued = await store.handle(namesSource, warning, [admin], time)
    assert.equal(issued, '[示例成员] 累计警告1次，本次警告2026-12-05 20:00:00 结束。')
    assert.equal(await store.handle(namesSource, warning, [admin], time), issued)
    assert.equal(store.activeWarningCount(group, target, time), 1)
    assert.match(await store.handle(namesSource, makeEvent('警告列表'), [], time) ?? '', /示例成员 > 1次/)
    assert.match(await store.handle(namesSource, makeEvent('警告 @示例备注000天', withTarget), [admin], time) ?? '',
      /警告指令格式不正确/)
    assert.match(await store.handle(namesSource, makeEvent('警告列表'), [], time + 3 * 86400) ?? '', /没有生效/)
    const history = JSON.parse(readFileSync(join(directory.path, group, '秩序管理-history.json'), 'utf8'))
    assert.equal(history.last30day[0].reason, '超时过期')
    assert.equal(history.last30day[0].ended_by, '系统')
    assert.equal(store.activeWarningCount(group, target, time + 3 * 86400), 0)
  } finally {
    directory.remove()
  }
})

test('replaying a group-order cancellation does not revoke another warning', async () => {
  const directory = mkdtempDisposableSync(join(tmpdir(), 'wechat-bot-fixture-order-'))
  try {
    const store = new GroupOrderStore(directory.path)
    const withTarget = { mentioned_user_ids: [target] }
    const remove = makeEvent('撤销 @示例成员', { ...withTarget, message_id: 'fixture:cancel' })
    for (const message_id of ['fixture:warning:1', 'fixture:warning:2']) {
      await store.handle(namesSource, makeEvent('警告 @示例成员', { ...withTarget, message_id }), [admin], time)
    }
    assert.match(await store.handle(namesSource, remove, [admin], time) ?? '', /已撤销最近一条/)
    assert.match(await store.handle(namesSource, remove, [admin], time) ?? '', /已撤销最近一条/)
    assert.equal(store.activeWarningCount(group, target, time), 1)
  } finally {
    directory.remove()
  }
})
