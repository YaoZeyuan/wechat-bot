// node --test apps/web/tests/runtime-logs.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { test } = require('node:test')
const ts = require('typescript')
const vue = require('vue')
const { parse } = require('vue/compiler-sfc')

const read = name => fs.readFileSync(path.join(__dirname, '../src', name), 'utf8')
const compile = source => ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText
const diagnostics = {}
new Function('exports', compile(read('runtimeDiagnostics.ts')))(diagnostics)
const setup = new Function('require', 'exports', 'window', 'navigator', compile(parse(read('RuntimeLogs.vue')).descriptor.scriptSetup.content)
  + '\nreturn {events,form,applyFilters,loadList,prompt,detailError,copyPrompt,copyStatus}')
const tick = () => new Promise(resolve => setImmediate(resolve))
function sample(id) {
  return { id, timestamp: '2026-12-01T01:02:03Z', module: 'wechat_bot.ai_chat', event: 'ai_chat_transport_error',
    level: 'error', summary: '模型请求失败', stage: '模型调用', job_id: id + '-job', error_type: 'TimeoutError',
    model_request_id: id + '-model', delivery_id: 1, request_body: 'fixture-private-message', curl: 'fixture-private-key' }
}
function mount(t, api, initial = {}) {
  const origin = 'http://127.0.0.1:18133'
  const route = vue.reactive({ query: initial })
  const router = {
    resolve: target => ({ href: target.path + '?' + new URLSearchParams(target.query) }),
    push: async target => { route.query = target.query },
  }
  let cleanup, clipboard = ''
  const dependencies = {
    vue: { ...vue, onUnmounted: fn => { cleanup = fn } },
    'vue-router': { useRoute: () => route, useRouter: () => router },
    './api': { api: { runtimeLogUrl: id => '/api/runtime-logs/' + id, ...api } },
    './runtimeDiagnostics': diagnostics,
  }
  const scope = vue.effectScope()
  const vm = scope.run(() => setup(id => dependencies[id], {}, { location: { href: origin + '/runtime-logs' } },
    { clipboard: { writeText: async value => { clipboard = value } } }))
  t.after(() => { cleanup(); scope.stop() })
  return { vm, route, clipboard: () => clipboard }
}

test('second timeout deep link wins over a late first response and copies only its diagnostic fields', async t => {
  let finishFirst
  const detail = id => ({ repository_path: 'D:/test-clone', event: sample(id), related: [] })
  const { vm, route, clipboard } = mount(t, {
    runtimeLogs: async () => ({ items: [sample('second'), sample('first')], next_cursor: null }),
    runtimeLog: id => id === 'first' ? new Promise(resolve => { finishFirst = resolve }) : Promise.resolve(detail(id)),
  }, { event_id: 'first' })
  route.query = { event_id: 'second' }
  await tick()
  finishFirst(detail('first'))
  await tick()
  await vm.copyPrompt()
  assert.equal(vm.copyStatus.value, 'copied')
  const text = clipboard()
  for (const fragment of ['D:/test-clone', 'http://127.0.0.1:18133/runtime-logs?event_id=second',
    'http://127.0.0.1:18133/api/runtime-logs/second', 'second-job', 'TimeoutError', '2026-12-01T01:02:03Z']) {
    assert.ok(text.includes(fragment), fragment)
  }
  assert.doesNotMatch(text, /first|fixture-private|second-model|规则投递编号/)
})

test('expired direct link keeps its error even when the newest list shows an identical failure', async t => {
  const { vm } = mount(t, {
    runtimeLogs: async () => ({ items: [sample('newer')], next_cursor: null }),
    runtimeLog: async () => { throw new Error('事件已过期') },
  }, { event_id: 'expired' })
  await tick()
  assert.equal(vm.events.value[0].id, 'newer')
  assert.equal(vm.detailError.value, '事件已过期')
  assert.equal(vm.prompt.value, '')
})

test('filters round trip through URL and pagination only appends matching pages', async t => {
  const requests = []
  const { vm, route } = mount(t, { runtimeLogs: async params => {
    requests.push(new URLSearchParams(params))
    return params.get('cursor') ? { items: [sample('older')], next_cursor: null }
      : { items: [sample('newest')], next_cursor: 'page2' }
  } })
  await tick()
  vm.form.value.module = 'ai_chat'
  vm.form.value.trace_id = 'a'.repeat(32)
  vm.form.value.failures = true
  vm.form.value.start = '2026-12-01T01:02:00'
  vm.applyFilters()
  await tick()
  assert.equal(route.query.failed_only, 'true')
  assert.equal(route.query.trace_id, 'a'.repeat(32))
  assert.equal(requests.at(-1).get('start'), new Date('2026-12-01T01:02:00').toISOString())
  await vm.loadList(true)
  assert.equal(requests.at(-1).get('module'), 'ai_chat')
  assert.equal(requests.at(-1).get('cursor'), 'page2')
  assert.equal(requests.at(-1).get('trace_id'), 'a'.repeat(32))
  assert.deepEqual(vm.events.value.map(e => e.id), ['newest', 'older'])
})

test('business failure prompt opens the selected payload and only its trace', async t => {
  const first = { ...sample('b-first'), run_id: 'first-run', payload_bytes: 32 }
  const second = { ...sample('b-second'), run_id: 'second-run', operation_id: 'private-operation',
    trace_id: 'b'.repeat(32), payload_bytes: 38, step: 'message_query', step_during_ms: 12, total_during_ms: 35 }
  const { vm, route, clipboard } = mount(t, {
    runtimeLogs: async () => ({ items: [second, first], next_cursor: null }),
    runtimeLog: async id => ({ repository_path: 'D:/fixture', event: id === first.id ? first : second, related: [] }),
  }, { event_id: first.id, source: 'business' })
  route.query = { event_id: second.id, source: 'business' }
  await tick()
  await vm.copyPrompt()
  assert.match(clipboard(), /\/runtime-logs\/b-second\/payload/)
  assert.ok(clipboard().includes('/runtime-logs?trace_id=' + 'b'.repeat(32)))
  assert.match(clipboard(), /步骤 message_query.*单步 12 ms.*累计 35 ms/)
  assert.match(clipboard(), /next_offset/)
  assert.doesNotMatch(clipboard(), /first|fixture-private|second-run|private-operation|b-second-model/)
})

test('visible references expose only trace and job with an old HTTP ID fallback', () => {
  const refs = diagnostics.eventReferences({ ...sample('legacy'), http_request_id: 'c'.repeat(32),
    run_id: 'hidden-run', operation_id: 'hidden-operation' })
  assert.deepEqual(refs, [{ label: 'trace_id', value: 'c'.repeat(32) }, { label: 'job_id', value: 'legacy-job' }])
})
