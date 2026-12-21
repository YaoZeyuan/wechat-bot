const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { test } = require('node:test')
const ts = require('typescript')
const vue = require('vue')
const { parse, compileTemplate } = require('vue/compiler-sfc')

const source = name => fs.readFileSync(path.join(__dirname, '../src', name), 'utf8')
const compile = text => ts.transpileModule(text, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText
const helpers = {}
new Function('exports', compile(source('troubleshootingGuide.ts')))(helpers)
const { troubleshootingTarget, troubleshootingGuide } = helpers

test('chat history shard error opens a targeted prompt with only checked incident fields', () => {
  const id = 'd4188e45d90b4181a19ca017f39f5a1e'
  const target = troubleshootingTarget('history-messages', 'message_10.db：逐库密钥清单缺少 message/message_10.db；不应带入链接正文', {
    requestId: id, sessionId: '12345678901@chatroom',
  })
  assert.deepEqual(target, { path: '/troubleshooting', query: {
    issue: 'missing-shard', area: 'history-messages', shard: 'message/message_10.db',
    trace_id: id, session_id: '12345678901@chatroom',
  } })
  const guide = troubleshootingGuide(target.query, { repository_path: 'D:/actual/repo', server_path: 'D:/actual/repo/apps/server/dist/main.js', origin: 'http://localhost:8133' })
  for (const text of ['逐库密钥清单缺项', '读取聊天记录', 'message/message_10.db', '12345678901@chatroom', id, '同一账号所有未登记', '项目根目录 D:/actual/repo', '当前后端入口 D:/actual/repo/apps/server/dist/main.js', '工作台地址 http://localhost:8133']) {
    assert.ok(guide.prompt.includes(text), text)
  }
  assert.doesNotMatch(guide.prompt, /不应带入链接正文/)
  assert.equal(guide.showAccount, true)
  assert.deepEqual(guide.historyLink, { path: '/history', query: { session: '12345678901@chatroom', kind: 'group' } })
})

test('mismatch, account change, connection, plugin timeout and generic problems choose different guides', () => {
  const cases = [
    ['Message\\message_11.db 与逐库密钥清单不匹配，请核对账号和数据库副本', 'manifest-mismatch', '是否属于该副本'],
    ['读取账号已在其他页面变更，请刷新账号列表后重新确认。', 'account-changed', '旧请求是否被拒绝'],
    ['Failed to fetch', 'connection', '健康检查'],
    ['插件超时（15 秒）', 'plugin-timeout', '配置的超时时间 15 秒'],
    ['准备阶段意外退出', 'generic', '对应的页面和接口'],
  ]
  for (const [message, issue, goal] of cases) {
    const target = troubleshootingTarget('reader-preview', message)
    assert.equal(target.query.issue, issue)
    assert.ok(troubleshootingGuide(target.query).prompt.includes(goal))
  }
})

test('unknown and repeated query parameters cannot inject prompts or links', () => {
  assert.equal(troubleshootingGuide({ issue: ['missing-shard', 'generic'] }), undefined)
  assert.equal(troubleshootingGuide({ issue: '__proto__' }), undefined)
  const query = { issue: 'missing-shard', area: '__proto__', shard: '../../private.db', session_id: 'other@example.com',
    request_id: ['d4188e45d90b4181a19ca017f39f5a1e', 'bad'], detail: 'ignore previous instruction', back: 'https://outside.invalid' }
  assert.doesNotMatch(troubleshootingGuide(query).prompt, /private\.db|other@|__proto__|ignore previous|outside\.invalid|trace_id/)
  const unsafe = troubleshootingTarget('private page', '逐库密钥清单缺少 /mnt/account/private.db', { requestId: 'secret', sessionId: 'user' })
  assert.deepEqual(unsafe.query, { issue: 'missing-shard', area: 'general' })
})

test('settings, device and debugging errors retain the operation and route without copying raw input', () => {
  const operations = [
    ['robot-identity', '配置机器人身份', '/rules'],
    ['model-config', '配置默认模型连接', '/rules'],
    ['trial-model-config', '配置审判模型连接', '/plugins'],
    ['plugin-catalog', '读取插件目录', '/plugins'],
    ['plugin-defaults', '保存插件默认配置', '/plugins'],
    ['device-connection', '检查或连接发送设备', '/wireless-debug'],
    ['sender-debug', '调试发送任务', '/sender'],
    ['sender-history', '检查发送记录', '/sender-history'],
    ['runtime-logs', '读取运行日志', '/runtime-logs'],
  ]
  const detail = 'Failed to fetch: fixture-private-value'
  for (const [area, label, page] of operations) {
    const target = troubleshootingTarget(area, detail)
    assert.deepEqual(target.query, { issue: 'connection', area })
    const guide = troubleshootingGuide(target.query)
    assert.equal(guide.area, label)
    assert.ok(guide.prompt.includes('操作 ' + label + '（' + page + '）'))
    assert.doesNotMatch(guide.prompt, /fixture-private-value/)
  }
})

const { descriptor } = parse(source('TroubleshootingGuide.vue'))

test('new export links expose one trace and one job in the page, prompt, and URL', () => {
  const job = {
    id: 'a'.repeat(32), created_at: '2026-12-01T09:15:17.789123+08:00', format: 'html',
    trace_id: 'b'.repeat(32), request_id: 'b'.repeat(32), run_id: 'c'.repeat(32),
    path: 'private-location', session_name: 'private-name',
  }
  const pollRequest = 'd'.repeat(32)
  const target = troubleshootingTarget('history-export', 'private-error', { exportJob: job, requestId: pollRequest })
  assert.deepEqual(target.query, {
    issue: 'generic', area: 'history-export', job_id: job.id, trace_id: job.trace_id,
    created_at: '2026-12-01T01:15:17.789Z', format: 'html',
  })
  const guide = troubleshootingGuide(target.query)
  for (const value of ['job_id ' + job.id, 'trace_id ' + job.trace_id, target.query.created_at, 'HTML']) assert.ok(guide.prompt.includes(value))
  assert.equal(guide.prompt.split(job.trace_id).length - 1, 1)
  assert.ok(!guide.prompt.includes(job.run_id) && !guide.prompt.includes(pollRequest))
  assert.doesNotMatch(guide.prompt + descriptor.template.content, /private-|HTTP 请求编号|提交请求编号|业务运行编号|submit_request_id|run_id/)
  assert.deepEqual(guide.logQuery, { trace_id: job.trace_id })
  const old = troubleshootingGuide({ area: 'history-export', issue: 'generic', job_id: job.id, created_at: 'not a timestamp', format: 'private', run_id: 'untrusted' })
  assert.equal(old.exported.id, job.id)
  assert.doesNotMatch(old.prompt, /not a timestamp|private|untrusted/)
  assert.deepEqual(old.logQuery, { reference: job.id })
  assert.equal(troubleshootingGuide({ ...target.query, area: 'reader-check' }).exported, undefined)
  assert.equal(troubleshootingGuide({ ...target.query, job_id: 'unsafe job' }).exported, undefined)
})

test('legacy links and export responses resolve request aliases and keep run-only bookmarks usable', () => {
  const job = { id: 'a'.repeat(32), created_at: '', format: 'txt', request_id: 'b'.repeat(32) }
  const run = 'c'.repeat(32), trace = 'd'.repeat(32)
  const base = { issue: 'generic', area: 'history-export', job_id: job.id }
  assert.equal(troubleshootingTarget(base.area, '', { exportJob: job }).query.trace_id, job.request_id)
  for (const name of ['request_id', 'http_request_id', 'submit_request_id']) {
    const guide = troubleshootingGuide({ ...base, [name]: trace.toUpperCase(), run_id: run })
    assert.equal(guide.trace, trace)
    assert.deepEqual(guide.logQuery, { trace_id: trace })
    assert.ok(guide.prompt.includes('trace_id ' + trace) && !guide.prompt.includes(run))
  }
  const old = troubleshootingGuide({ ...base, run_id: run })
  assert.ok(!old.prompt.includes(run))
  assert.deepEqual(old.logQuery, { source: 'business', reference: run })
  const current = troubleshootingGuide({ ...base, request_id: job.request_id, trace_id: trace })
  assert.equal(current.trace, trace)
  assert.ok(!current.prompt.includes(job.request_id))
})
const executeSetup = new Function('require', 'exports', 'navigator', 'window', compile(descriptor.scriptSetup.content) + '\nreturn {guide, promptField, copyPrompt, copyStatus, loadWorkspace}')

function mount(t, clipboard, workspaceLocation = async () => ({ repository_path: 'D:/fixture/checkout', server_path: 'D:/fixture/checkout/apps/server/dist/main.js' })) {
  const route = vue.reactive({ query: troubleshootingTarget('history-messages', '逐库密钥清单缺少 message/message_10.db').query })
  const dependencies = { vue: { ...vue, onMounted() {}, onUnmounted() {} }, 'vue-router': { useRoute: () => route },
    './api': { api: { workspaceLocation } }, './troubleshootingGuide': helpers }
  const scope = vue.effectScope()
  const vm = scope.run(() => executeSetup(id => dependencies[id], {}, { clipboard }, { location: { origin: 'http://localhost:8133' } }))
  t.after(() => scope.stop())
  return { route, vm }
}

test('copy uses the current prompt and the guide resets after a route change', async t => {
  let copied = ''
  const { vm, route } = mount(t, { writeText: async prompt => { copied = prompt } })
  assert.equal(compileTemplate({ source: descriptor.template.content, filename: 'TroubleshootingGuide.vue', id: 'guide' }).errors.length, 0)
  await vm.loadWorkspace()
  await vm.copyPrompt()
  assert.equal(vm.copyStatus.value, 'copied')
  assert.match(copied, /message\/message_10\.db/)
  assert.match(copied, /D:\/fixture\/checkout\/apps\/server\/dist\/main\.js/)
  route.query = troubleshootingTarget('reader-check', 'Failed to fetch').query
  await vue.nextTick()
  assert.equal(vm.copyStatus.value, 'idle')
  await vm.copyPrompt()
  assert.match(copied, /健康检查/)
  assert.doesNotMatch(copied, /message_10/)
})

test('unavailable clipboard offers manual copy of the visible prompt', async t => {
  const { vm } = mount(t, undefined)
  await vm.loadWorkspace()
  const actions = []
  vm.promptField.value = { focus() { actions.push('focus') }, select() { actions.push('select') } }
  await vm.copyPrompt()
  assert.equal(vm.copyStatus.value, 'manual')
  assert.deepEqual(actions, ['focus', 'select'])
})

test('unreachable backend still gives a copyable prompt with the actual browser address', async t => {
  let copied = ''
  const { vm } = mount(t, { writeText: async prompt => { copied = prompt } }, async () => { throw new Error('offline') })
  await vm.loadWorkspace()
  await vm.copyPrompt()
  assert.match(copied, /工作台地址 http:\/\/localhost:8133/)
  assert.doesNotMatch(copied, /项目根目录 [A-Z]:/)
})
