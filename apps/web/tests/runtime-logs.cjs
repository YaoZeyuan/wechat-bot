// node --test apps/web/tests/runtime-logs.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { test } = require('node:test')
const ts = require('typescript')
const vue = require('vue')
const { parse, compileScript } = require('vue/compiler-sfc')
const { renderToString } = require('vue/server-renderer')

const read = name => fs.readFileSync(path.join(__dirname, '../src', name), 'utf8')
const compile = source => ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText
const diagnostics = {}
new Function('exports', compile(read('runtimeDiagnostics.ts')))(diagnostics)
const setup = new Function('require', 'exports', 'window', 'navigator', compile(parse(read('RuntimeLogs.vue')).descriptor.scriptSetup.content)
  + '\nreturn {events,form,applyFilters,loadList,listError,formError,cursor,live,visibleDetail,prompt,detailError,copyPrompt,copyStatus,sqlPair}')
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
  const unmount = () => { cleanup?.(); cleanup = undefined; scope.stop() }
  t.after(unmount)
  return { vm, route, unmount, clipboard: () => clipboard }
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
  await vm.loadList('older')
  assert.equal(requests.at(-1).get('module'), 'ai_chat')
  assert.equal(requests.at(-1).get('cursor'), 'page2')
  assert.equal(requests.at(-1).get('trace_id'), 'a'.repeat(32))
  assert.deepEqual(vm.events.value.map(e => e.id), ['newest', 'older'])
})

test('live task logs merge new rows without replacing earlier pages, the cursor, or the opened detail', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const requests = []
  const details = []
  const reference = '1'.repeat(32)
  const { vm, route } = mount(t, {
    runtimeLogs: (params, signal) => {
      const reply = Promise.withResolvers()
      requests.push({ params, signal, ...reply })
      return reply.promise
    },
    runtimeLog: async id => {
      details.push(id)
      return { repository_path: 'D:/fixture', event: sample(id), related: [] }
    },
  }, { live: '1', reference, module: '岁末来信导出', event_id: 'opened' })

  assert.equal(vm.live.value, true)
  requests[0].resolve({ items: [sample('head'), sample('opened')], next_cursor: 'older-1' })
  await tick()
  const before = vm.visibleDetail.value
  const earlier = vm.loadList('older')
  assert.equal(requests[1].params.get('cursor'), 'older-1')
  requests[1].resolve({ items: [sample('old-page')], next_cursor: 'older-2' })
  await earlier
  t.mock.timers.tick(3000)
  const poll = requests[2]
  assert.equal(poll.params.get('reference'), reference)
  assert.equal(poll.params.get('module'), '岁末来信导出')
  assert.equal(poll.params.has('cursor'), false)
  assert.equal(poll.params.has('live'), false)
  t.mock.timers.tick(9000)
  await vm.loadList('older')
  assert.equal(requests.length, 3)
  poll.reject(new Error('短时读取失败'))
  await tick()
  assert.equal(vm.listError.value, '短时读取失败')
  assert.deepEqual(vm.events.value.map(e => e.id), ['head', 'opened', 'old-page'])
  t.mock.timers.tick(3000)
  requests[3].resolve({ items: [sample('fresh'), sample('head')], next_cursor: 'new-head-cursor' })
  await tick()
  assert.deepEqual(vm.events.value.map(e => e.id), ['fresh', 'head', 'opened', 'old-page'])
  assert.equal(vm.cursor.value, 'older-2')
  assert.equal(vm.listError.value, '')
  assert.equal(vm.visibleDetail.value, before)
  assert.deepEqual(details, ['opened'])
  assert.equal(route.query.event_id, 'opened')
  const more = vm.loadList('older')
  assert.equal(requests[4].params.get('cursor'), 'older-2')
  requests[4].resolve({ items: [sample('earliest')], next_cursor: null })
  await more
  assert.equal(vm.events.value.at(-1).id, 'earliest')
})

test('log polling requires the live flag and the task reference, survives filters, and stops on unmount', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const requests = []
  const reference = '2'.repeat(32)
  const { vm, route, unmount } = mount(t, {
    runtimeLogs: async (params, signal) => {
      requests.push({ params, signal })
      return { items: [], next_cursor: null }
    },
  }, { reference })
  await tick()
  t.mock.timers.tick(9000)
  assert.equal(requests.length, 1)
  route.query = { live: '1' }
  await tick()
  t.mock.timers.tick(9000)
  assert.equal(requests.length, 2)
  route.query = { live: '1', reference }
  await tick()
  vm.form.value.event = 'export_step'
  vm.applyFilters()
  await tick()
  assert.equal(route.query.live, '1')
  assert.equal(route.query.event, 'export_step')
  assert.equal(requests.length, 4)
  t.mock.timers.tick(3000)
  await tick()
  assert.equal(requests.at(-1).params.get('event'), 'export_step')
  assert.equal(requests.length, 5)
  unmount()
  assert.equal(requests.at(-1).signal.aborted, true)
  t.mock.timers.tick(9000)
  assert.equal(requests.length, 5)
})

test('task logs stop polling when the export reaches a terminal state', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let requests = 0
  const reference = '3'.repeat(32)
  mount(t, {
    runtimeLogs: async () => {
      requests++
      return { items: [{ ...sample('export'), event: 'export_job', job_id: reference,
        business_status: requests === 1 ? 'running' : 'completed' }], next_cursor: null }
    },
  }, { live: '1', reference })
  await tick()
  t.mock.timers.tick(3000)
  await tick()
  assert.equal(requests, 2)
  t.mock.timers.tick(9000)
  assert.equal(requests, 2)
})

test('SQL records open the paired action and preserve the operation filter through refresh and pagination', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const operation = 'a1'.repeat(16)
  const reference = 'b2'.repeat(16)
  const request = { ...sample('sql-in'), event: 'sql.query.request', operation_id: operation, job_id: reference, payload_bytes: 24 }
  const result = { ...request, id: 'sql-out', event: 'sql.query.result' }
  const requests = []
  const { vm, route } = mount(t, {
    runtimeLogs: async params => {
      requests.push(params)
      if (params.has('cursor')) return { items: [request], next_cursor: null }
      return { items: [result], next_cursor: 'pair-next' }
    },
    runtimeLog: async () => ({ repository_path: 'D:/fixture', event: result, related: [] }),
  }, { source: 'business', event: 'sql.query', reference, live: '1', event_id: result.id })
  await tick()
  assert.deepEqual(vm.sqlPair.value, { path: '/runtime-logs',
    query: { source: 'business', event: 'sql.query', operation_id: operation, reference, live: '1' } })
  route.query = vm.sqlPair.value.query
  await tick()
  assert.equal(vm.form.value.operation_id, operation)
  assert.equal(vm.visibleDetail.value, undefined)
  await vm.loadList('older')
  assert.equal(requests.at(-1).get('cursor'), 'pair-next')
  assert.equal(requests.at(-1).get('operation_id'), operation)
  assert.deepEqual(vm.events.value.map(item => item.event), ['sql.query.result', 'sql.query.request'])
  t.mock.timers.tick(3000)
  await tick()
  assert.equal(requests.at(-1).get('operation_id'), operation)
  assert.equal(requests.at(-1).has('cursor'), false)
  assert.equal(requests.at(-1).get('source'), 'business')
  assert.equal(requests.at(-1).get('event'), 'sql.query')
  assert.equal(requests.at(-1).get('reference'), reference)
  vm.form.value.operation_id = 'partial'
  vm.applyFilters()
  assert.match(vm.formError.value, /32 位/)
  assert.equal(route.query.operation_id, operation)
  vm.form.value.source = ''
  vm.form.value.operation_id = 'C3'.repeat(16)
  vm.applyFilters()
  await tick()
  assert.equal(route.query.operation_id, 'c3'.repeat(16))
  assert.equal(route.query.source, 'business')
  assert.equal(route.query.live, '1')
  assert.equal(requests.at(-1).get('operation_id'), 'c3'.repeat(16))
  vm.applyFilters(true)
  await tick()
  assert.equal(route.query.operation_id, undefined)
  assert.equal(requests.at(-1).has('operation_id'), false)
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

test('annual progress reports checked and total in copied diagnostics, including zero and older logs', () => {
  const event = { ...sample('annual-progress'), event: 'annual_export_progress', count: 0, total_count: 24 }
  assert.equal(diagnostics.eventCount(event), '0 / 24')
  assert.equal(diagnostics.eventCount({ ...event, count: 5, total_count: undefined }), '5')
  assert.equal(diagnostics.eventCount({ ...event, event: 'export_step', count: 8 }), '8')
  assert.equal(diagnostics.eventCount({ ...event, count: undefined }), undefined)
  assert.match(diagnostics.diagnosticPrompt({ event, related: [] }, 'https://fixture.invalid/page', 'https://fixture.invalid/json'),
    /处理数量 0 \/ 24/)
})

test('annual read logs distinguish waiting, completed, failed and legacy heartbeats', () => {
  const event = { ...sample('window-query'), event: 'annual_export_query', business_status: 'running',
    step_during_ms: 72_349, duration_ms: 72_349, count: 259, total_count: 314,
    annual_query: { operation: 'window_neighbors', session_index: 2, session_total: 12, query_index: 8, limit: 30 } }
  assert.deepEqual(diagnostics.annualEventTiming(event), { label: '已等待', value: '1 分 12.3 秒', ms: 72_349 })
  assert.equal(diagnostics.eventCount(event), '259 / 314')
  assert.deepEqual(diagnostics.annualQueryDetails(event), [
    { label: '读取操作', value: '查询前 30 分钟内最近消息（window_neighbors）' },
    { label: '会话次序', value: '2 / 12' }, { label: '会话内查询次数', value: 8 }, { label: '读取上限', value: '30 条' },
  ])
  const completed = { ...event, business_status: 'completed', step_during_ms: 753,
    annual_query: { ...event.annual_query, operation: 'window_count', limit: undefined, ranges: 12, rows: 0 } }
  assert.deepEqual(diagnostics.annualEventTiming(completed), { label: '读取耗时', value: '753 ms', ms: 753 })
  const scan = { ...completed, annual_query: { ...completed.annual_query, operation: 'position_scan', ranges: undefined } }
  assert.equal(diagnostics.annualQueryDetails(scan)[0].value, '读取分库消息位置（position_scan）')
  assert.match(diagnostics.diagnosticPrompt({ event: scan, related: [] }, 'https://fixture.invalid/page', 'https://fixture.invalid/json'),
    /读取分库消息位置（position_scan）/)
  assert.deepEqual(diagnostics.annualQueryDetails(completed).slice(-2), [
    { label: '查询范围数', value: '12 段' }, { label: '实际返回条数', value: 0 },
  ])
  assert.equal(diagnostics.annualEventTiming({ ...event, business_status: 'failed' }).label, '失败前耗时')
  const prompt = diagnostics.diagnosticPrompt({ event, related: [] }, 'https://fixture.invalid/page', 'https://fixture.invalid/json')
  assert.match(prompt, /处理数量 259 \/ 314.*已等待 72349 ms.*window_neighbors.*会话次序 2 \/ 12.*会话内查询次数 8.*读取上限 30 条/)
  assert.doesNotMatch(prompt, /单步 72349/)
  for (const stage of ['仍在等待 · 查找本人发言', '暂无新进度']) {
    const heartbeat = { ...event, event: 'annual_export_progress', stage }
    assert.equal(diagnostics.annualEventTiming(heartbeat).label, '无新进度')
    assert.deepEqual(diagnostics.annualQueryDetails(heartbeat), [])
    const copied = diagnostics.diagnosticPrompt({ event: heartbeat, related: [] }, 'https://fixture.invalid/page', 'https://fixture.invalid/json')
    assert.match(copied, /无新进度 72349 ms/)
    assert.doesNotMatch(copied, /单步 72349/)
  }
})

async function renderDetail(event, items, query = {}) {
  const { descriptor } = parse(read('RuntimeLogs.vue'))
  const script = compileScript(descriptor, { id: 'annual-query-log', inlineTemplate: true })
  const compiled = {}
  const deps = {
    vue, './runtimeDiagnostics': diagnostics,
    'vue-router': { useRoute: () => ({ query: { ...query, event_id: event.id } }), useRouter: () => ({ resolve: route => ({ href: route.path }) }) },
    './api': { api: {
      runtimeLogs: async () => ({ items, next_cursor: null }),
      runtimeLog: async () => ({ event, repository_path: 'D:/fixture', related: [] }),
      runtimeLogUrl: id => '/api/runtime-logs/' + id,
    } },
  }
  new Function('require', 'exports', 'window', compile(script.content))(key => deps[key], compiled,
    { location: { href: 'http://127.0.0.1:18133/runtime-logs' } })
  const app = vue.createSSRApp({ ...compiled.default, async setup(...args) {
    const render = compiled.default.setup(...args)
    await tick()
    return render
  } })
  app.component('RouterLink', { props: ['to'], render() {
    const href = typeof this.to === 'string' ? this.to : this.to.path + (this.to.query ? '?' + new URLSearchParams(this.to.query) : '')
    return vue.h('a', { href }, this.$slots.default())
  } })
  return renderToString(app)
}

test('a waiting read record renders numbers in the list and a return link in the detail', async () => {
  const waiting = { ...sample('wait'), event: 'annual_export_query', business_status: 'running', count: 6, total_count: 40,
    step_during_ms: 64_800, annual_query: { operation: 'window_neighbors', session_index: 2, session_total: 5, query_index: 17, limit: 30 } }
  const heartbeat = { ...sample('heartbeat'), event: 'annual_export_progress', stage: '仍在等待', step_during_ms: 5000 }
  const html = await renderDetail(waiting, [waiting, heartbeat])
  const text = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
  assert.match(text, /会话 2 \/ 5 · 第 17 次查询.*处理数量 6 \/ 40.*已等待 1 分 4\.8 秒/)
  assert.match(text, /无新进度 5 秒/)
  assert.match(text, /记录时读取尚未返回.*返回岁末来信.*读取上限 30 条/)
  assert.match(html, /href="\/year-end-letter"/)
  assert.doesNotMatch(html, /查看发送任务|单步 64800|单步 5000/)
})

test('SQL detail links to the matching operation and keeps sensitive payloads behind the detail button', async () => {
  const operation_id = 'd'.repeat(32)
  const job_id = 'e'.repeat(32)
  const result = { ...sample('sql-detail'), event: 'sql.query.result', operation_id, job_id, payload_bytes: 32,
    summary: 'sql.query · 返回结果' }
  const html = await renderDetail(result, [result], { source: 'business', event: 'sql.query', reference: job_id })
  assert.match(html, new RegExp('/runtime-logs\\?source=business&amp;event=sql\\.query&amp;operation_id=' + operation_id + '&amp;reference=' + job_id))
  assert.match(html, /查看同一条 SQL 的请求和结果/)
  assert.match(html, /SQL 原文可能包含聊天内容.*查看详情/)
  assert.doesNotMatch(html, /fixture-private-message|fixture-private-key|查看发送任务|payload-text/)
})
