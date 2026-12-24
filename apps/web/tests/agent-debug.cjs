const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { test } = require('node:test')
const ts = require('typescript')
const vue = require('vue')
const { parse } = require('vue/compiler-sfc')

const read = name => fs.readFileSync(path.join(__dirname, '../src', name), 'utf8')
function load(source, imports, window, result = 'exports') {
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  })
  return new Function('require', 'exports', 'window', 'defineProps', 'defineEmits', outputText + '\nreturn ' + result)(
    id => imports[id], {}, window, imports.defineProps, imports.defineEmits)
}
const runId = 'a'.repeat(32)

test('Agent waits for the workbench parent and ignores unrelated run responses', async () => {
  const sent = []
  const handlers = new Set()
  const origin = 'dsh-app://app'
  const parent = { postMessage: (data, target) => sent.push({ data, target }) }
  const window = {
    parent, location: new URL('http://127.0.0.1:8000'), setTimeout, clearTimeout,
    addEventListener: (_, handler) => handlers.add(handler),
    removeEventListener: (_, handler) => handlers.delete(handler),
  }
  const emit = (data, overrides) => handlers.forEach(handler => handler({ source: parent, origin, data, ...overrides }))
  const dsh = load(read('dshService.ts'), { './dshWorkbench': { isDshWorkbenchPanel: true } }, window)
  const { requestAgent } = load(read('agentBridge.ts'), { './dshService': dsh }, window)
  const poll = requestAgent('poll', { runId, after: 3 })
  const ready = { type: 'wechat-workbench:state', status: 'running', requestedPort: 8000, url: window.location.origin }
  emit(ready, { origin: 'https://example.com' })
  emit(ready, { source: {} })
  assert.deepEqual(sent, [{ data: { type: 'wechat-workbench:status' }, target: '*' }])
  emit(ready)
  assert.equal(sent[1].target, origin)
  assert.deepEqual(sent[1].data.payload, { runId, after: 3 })
  const result = { runId, status: 'completed', events: [], queried: false, reply: '好呀' }
  const reply = { type: 'wechat-workbench:agent-result', requestId: sent[1].data.requestId, result }
  emit({ ...reply, requestId: 'other' })
  emit(reply, { origin: 'http://localhost:8888' })
  emit(reply, { source: {} })
  assert.equal(handlers.size, 1)
  emit(reply)
  assert.equal(await poll, result)
  assert.equal(handlers.size, 0)
  const cancel = requestAgent('cancel', { runId })
  emit({ ...reply, requestId: sent[2].data.requestId, result: { runId: 'b'.repeat(32) } })
  await assert.rejects(cancel, /无效/)
  assert.equal(handlers.size, 0)
})

test('trace summaries distinguish raw MCP data from model inputs and compare JSON characters', () => {
  const { phaseLabel, comparisonLabel } = load(parse(read('AgentDebug.vue')).descriptor.scriptSetup.content, {
    vue: { ...vue, onUnmounted: () => {} },
    '@arco-design/web-vue': {},
    './api': {},
    './readerContext': { selectedReaderAccount: vue.ref(null) },
    './agentBridge': {},
  }, { clearTimeout() {} }, '{phaseLabel,comparisonLabel}')
  const comparison = { before: 1250, after: 250 }
  assert.equal(phaseLabel({ phase: 'mcp', comparison }), 'MCP 原始结果')
  assert.equal(phaseLabel({ phase: 'context_query', comparison }), 'MCP 原始结果')
  assert.equal(phaseLabel({ phase: 'mcp' }), '主动查询')
  assert.equal(phaseLabel({ phase: 'context' }), '自动带入模型')
  assert.equal(phaseLabel({ phase: 'tool', tool: 'query_group_message' }), '工具返回给模型')
  assert.equal(phaseLabel({ phase: 'tool', tool: 'read_skill' }), '工具返回')
  assert.equal(phaseLabel({ phase: 'dialogue_budget' }), '自由对话预算')
  for (const [tool, label] of [
    ['find_group_members', '群成员检索结果'],
    ['search_group_messages', '群消息检索结果'],
    ['summarize_group_messages', '群消息统计结果'],
    ['read_query_result', '分段读取结果'],
  ]) assert.equal(phaseLabel({ phase: 'tool', tool }), label)
  assert.equal(comparisonLabel(comparison), '1,250 字 → 模型 250 字（减少 80%）')
  assert.equal(comparisonLabel({ before: 10, after: 11 }), '10 字 → 模型 11 字（增加 10%）')
  assert.equal(comparisonLabel({ before: 0, after: 0 }), '0 字 → 模型 0 字')
})

test('quote picker pages within the selected account and emits only the ID and a local summary', async () => {
  const pages = [
    { account_ref: 'acct', items: [{ messageId: 'new' }, { messageId: 'middle' }], has_more: true, next_cursor: 'older' },
    { account_ref: 'other', items: [{ messageId: 'wrong-room' }] },
    { account_ref: 'acct', items: [{ messageId: 'old', sender: { display_name: '小林' }, link: { title: '新闻标题', url: 'https://example.org' } }] },
  ]
  const queries = []
  const emitted = []
  const imports = {
    vue: { ...vue, onMounted() {}, onBeforeUnmount() {} },
    './api': { api: { conversationMessages: async (...args) => { queries.push(args); return pages.shift() } } },
    defineProps: () => ({ accountRef: 'acct', group: { id: 'group' } }),
    defineEmits: () => (...args) => emitted.push(args),
  }
  const source = parse(read('AgentQuotePicker.vue')).descriptor.scriptSetup.content
  const picker = load(source, imports, {}, '{load,messages,error,choose}')
  await picker.load()
  assert.deepEqual(picker.messages.value.map(item => item.messageId), ['middle', 'new'])
  await picker.load()
  assert.match(picker.error.value, /账号/)
  await picker.load()
  assert.deepEqual(queries[1], ['group', 0, { account_ref: 'acct', cursor: 'older' }, 30])
  assert.deepEqual(queries[1], queries[2])
  assert.deepEqual(picker.messages.value.map(item => item.messageId), ['old', 'middle', 'new'])
  picker.choose(picker.messages.value[0])
  assert.deepEqual(emitted, [['select', { messageId: 'old', summary: '小林：新闻标题' }]])
})

test('simulation shows partial events, keeps the last two rounds and ignores late results on account switch', async t => {
  const account = vue.ref({ account_ref: '0123456789abcdef01234567' })
  const calls = []
  const timers = []
  let dispose, finish
  const scope = vue.effectScope()
  t.after(() => { dispose(); scope.stop() })
  const requestAgent = async (action, payload) => {
    calls.push({ action, payload })
    if (action === 'start') return { runId }
    if (action === 'cancel') return { runId }
    if (action === 'export') return { runId, status: 'saved' }
    if (payload.after === 0) return { runId, status: 'running', events: [{ seq: 1, phase: 'context' }] }
    return new Promise(resolve => { finish = resolve })
  }
  const imports = {
    vue: { ...vue, onUnmounted: callback => { dispose = callback } },
    '@arco-design/web-vue': {},
    './api': { api: {
      conversations: async () => ({ items: [{ id: 'test-room@chatroom', name: '群' }], has_more: false }),
      groupMembers: async () => [{ id: 'member', group_nickname: '小王' }],
    } },
    './readerContext': { selectedReaderAccount: account },
    './agentBridge': { requestAgent },
  }
  const window = { setTimeout: fn => timers.push(fn), clearTimeout() {} }
  const vm = scope.run(() => load(parse(read('AgentDebug.vue')).descriptor.scriptSetup.content,
    imports, window, '{selectGroup,memberId,start,shown,rounds,canStart,cancel,selected,copyLog,exportLog,logText,logBox,logNotice,quote,pickingQuote}'))
  const tick = () => new Promise(resolve => setImmediate(resolve))
  await tick()
  vm.selectGroup('test-room@chatroom')
  await tick()
  vm.memberId.value = 'member'
  assert.equal(vm.canStart.value, true)
  for (let index = 0; index < 3; index++) {
    if (index === 1) vm.quote.value = { messageId: 'message_0:12', summary: '小林：引用内容' }
    await vm.start()
    vm.quote.value = undefined
    await tick()
    const payload = calls.filter(call => call.action === 'start').at(-1).payload
    if (index === 1) {
      assert.equal(payload.quotedMessageId, 'message_0:12')
      assert.equal(JSON.stringify(payload).includes('引用内容'), false)
    } else assert.ok(!('quotedMessageId' in payload))
    assert.equal(vm.canStart.value, false)
    assert.equal(vm.shown.value.events.length, 1)
    timers.shift()()
    assert.deepEqual(calls.at(-1).payload, { runId, after: 1 })
    finish({ runId, status: 'completed', events: [{ seq: 2, phase: 'tool' }], queried: true, reply: '第' + index + '次' })
    await tick()
    assert.equal(vm.shown.value.events.length, 2)
  }
  assert.deepEqual(vm.rounds.value.map(r => r.reply), ['第2次', '第1次'])
  assert.deepEqual(vm.rounds.value.map(r => r.quote), [undefined, '小林：引用内容'])
  vm.selected.value = 1
  const round = vm.shown.value
  round.events[1].comparison = { before: 1250, after: 250 }
  round.events[1].details = { text: '引号 " 和换行\n下半句', list: ['群友', '🙂'] }
  let copied, selected
  window.navigator = { clipboard: { writeText: async text => { copied = text } } }
  await vm.copyLog(round)
  assert.ok(copied.endsWith('\n'))
  const lines = copied.trimEnd().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(lines.slice(0, 2), round.events.map(event => ({ runId, ...event })))
  assert.deepEqual(lines[2], { runId, phase: 'snapshot', status: 'completed', queried: true, reply: '第1次' })
  await vm.exportLog(round)
  assert.equal(calls.at(-1).action, 'export')
  assert.equal(await calls.at(-1).payload.file.text(), copied)
  window.navigator = {}
  vm.logBox.value = { select: () => { selected = true } }
  await vm.copyLog(round)
  assert.equal(selected, true)
  assert.equal(vm.logText.value, copied)
  vm.selected.value = 0
  assert.equal(vm.logText.value, '')
  assert.equal(vm.logNotice.value, '')
  await vm.start()
  timers.shift()()
  await vm.cancel()
  assert.equal(calls.at(-1).action, 'cancel')
  vm.quote.value = { messageId: 'message_0:11', summary: '旧群' }
  vm.pickingQuote.value = true
  account.value = null
  assert.equal(vm.quote.value, undefined)
  assert.equal(vm.pickingQuote.value, false)
  finish({ runId, status: 'completed', events: [], reply: '迟到的回复' })
  await tick()
  assert.equal(vm.rounds.value.length, 0)
  assert.equal(vm.canStart.value, false)
})
