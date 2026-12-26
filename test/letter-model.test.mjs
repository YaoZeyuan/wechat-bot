import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { loadSkills } from '../dist/agent/skills.js'
import { DEBUG_SESSION_PREFIX } from '../dist/agent/runtime.js'
import { letterModel, letterModelName } from '../dist/agent/letter.js'
import { fork } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { once } from 'node:events'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { LetterBridge } from '../dist/letter-bridge.js'
import { AgentIpcBridge } from '../dist/agent-ipc.js'

const original = 'M0123456789abcd'
const example = {
  year: 2026, phase: 'read', model: 'mock / local',
  material: { messages: [{ ref: original, mine: true, text: '稿子还没写好，帮我看看开头？' }] },
  notebook: { plan: { ref: 'N3', kind: 'theme', title: '什么时候愿意给人看初稿？', refs: [original] } },
}

function host(reply, options = {}) {
  const listeners = new Map()
  const on = (name, handler) => {
    listeners.set(name, handler)
    return () => listeners.delete(name)
  }
  const stats = { disposed: 0, cancelled: 0, sessions: [] }
  const ctx = {
    on,
    agentDefaultModel: { currentSelection: () => ({ provider: 'mock', model: 'local' }) },
    agents: {
      async create({ sessionId, agentOptions, setup }) {
        stats.sessions.push(sessionId)
        assert.ok(sessionId.startsWith(DEBUG_SESSION_PREFIX))
        const local = { on, tools: {
          register(tool) { stats.tool = tool },
          restrict() { assert.fail('要继承正常选定的 DSH 工具') },
        } }
        assert.equal(setup(local), undefined)
        const session = {}
        const emit = (type, data) => listeners.get('session/event')(session, { type, data })
        const agent = {
          session, ctx: local,
          followup(message) {
            const stream = listeners.get('llm/stream')
            stream({ sessionId: 'unrelated', messages: [{ content: [{ type: 'text', text: '别人的消息' }] }] }, () => [])
            stats.request = { sessionId, ...agentOptions, system: '测试系统提示词', messages: [message], ...options.request }
            stream(stats.request, () => [])
          },
          async whenIdle() {
            await options.onStart?.({ emit, stats, stream: request => listeners.get('llm/stream')({ ...stats.request, ...request }, () => []) })
            if (reply) emit('assistant/message', { message: { content: [{ type: 'reasoning', text: '私有思考' }, { type: 'text', text: reply }] } })
            if (options.error) listeners.get('agent/error')({ agent, error: options.error })
            emit('turn/end', { reason: { kind: options.end ?? 'completed', error: options.endError } })
          },
          cancel() { stats.cancelled++ },
        }
        return { agent, dispose() { stats.disposed++ } }
      },
    },
  }
  return { ctx, listeners, stats }
}

const run = async (ctx, input = example) => JSON.parse(await letterModel(ctx, input, new AbortController().signal))

test('letter prompt is private, DSH applies the selected model and only its own user-visible text enters the trace', async () => {
  const catalog = await loadSkills(join(import.meta.dirname, '../dist/agent/skills'), new AbortController().signal)
  assert.ok(catalog.every(skill => skill.name !== '岁末来信'))
  const response = {
    text: '一月的这句话，值得回头核对。', refs: [original],
    notes: [{ kind: 'withdrawn', title: '撤回假设', text: '年初就有过求助。', refs: [original] }],
    searches: [{ terms: ['帮我', '一起'], month: 1 }], openNotes: ['N3'], expand: [original],
  }
  const { ctx, listeners, stats } = host(JSON.stringify(response))
  assert.equal(letterModelName(ctx), example.model)
  const turn = await run(ctx)
  assert.deepEqual(turn.result, response)
  assert.equal(turn.request.system, '测试系统提示词')
  assert.match(turn.request.messages[0].content[0], /岁末来信|认识很久的朋友/)
  assert.match(turn.request.messages[0].content[0], /帮我看看开头/)
  assert.doesNotMatch(JSON.stringify(turn), /别人的消息|私有思考/)
  assert.equal(turn.response, JSON.stringify(response))
  await run(ctx, { ...example, phase: 'final' })
  assert.equal(new Set(stats.sessions).size, 2)
  assert.equal(stats.disposed, 2)
  assert.equal(listeners.size, 0)
})


test('each reader only receives its own material and the shared plan, including for source checks', async () => {
  const hidden = 'Maaaaaaaaaaaaaa'
  const plan = { ref: 'N3', kind: 'plan', text: '优先看原话', refs: [] }
  const input = { ...example, material: { ...example.material, batchNumber: 36 },
    notebook: { plan, handoff: { text: '前批私有笔记', refs: [hidden] }, index: [{ ref: 'N72', refs: [hidden] }] } }
  const result = { text: '本批有求助。', refs: [original], next: '后续收到回复了吗？', expand: [original] }
  const read = await run(host(JSON.stringify(result)).ctx, input)
  assert.deepEqual(read.result, result)
  const prompt = read.request.messages[0].content[0]
  assert.match(prompt, /"batchNumber":36/)
  assert.match(prompt, /优先看原话/)
  assert.doesNotMatch(prompt, /前批私有笔记|N72|Maaaaaaaaaaaaaa/)
  const bad = await run(host(JSON.stringify({ ...result, refs: [hidden] })).ctx, input)
  assert.match(bad.error, /refs/)
})

test('merges keep all reports including late counterexamples, original refs and group membership', async () => {
  const correction = 'Mbbbbbbbbbbbbbb'
  const response = { text: '原话说的是不再值夜班。', refs: [original, correction],
    notes: [{ kind: 'withdrawn', title: '撤回离职推测', text: '四月的澄清', refs: [correction] }],
    expand: [correction], searches: [{ terms: ['值夜班'], month: 4 }] }
  const reports = Array.from({ length: 36 }, (_, i) => ({
    batchNumber: i + 1, ref: 'N' + (i + 1), text: '精读' + (i + 1), refs: [original],
    notes: i === 35 ? [{ ref: 'N37', kind: 'scene', title: '更正', text: '不再值夜班', refs: [correction] }] : [],
  }))
  for (const mergeLevel of ['group', 'annual']) {
    const groups = mergeLevel === 'group' ? reports : [{ ...reports.at(-1), batchNumber: 1,
      batchNumbers: reports.map(row => row.batchNumber) }]
    const input = { ...example, phase: 'merge', material: { mergeLevel }, notebook: { reports: groups } }
    const turn = await run(host(JSON.stringify(response)).ctx, input)
    assert.deepEqual(turn.result, response)
    assert.ok(turn.request.messages[0].content[0].includes(JSON.stringify(groups)))
    const fake = await run(host(JSON.stringify({ ...response, expand: ['Mffffffffffffff'] })).ctx, input)
    assert.match(fake.error, /expand/)
  }
  const review = await run(host(JSON.stringify(response)).ctx, { ...example, phase: 'review',
    material: {}, notebook: { merged: response } })
  assert.match(review.request.messages[0].content[0], /独立复核/)
  assert.deepEqual(review.result, response)
})

test('DSH provider backoff reaches the queue without replaying successful retries or treating quota errors as throttling', async () => {
  const failure = { code: 'RATE_LIMIT', status: 429, providerRetryAfterMs: 3400.2 }
  const live = Object.assign(new Error('server preamble omitted'), { failure })
  const limited = await run(host('', { error: live, end: 'error' }).ctx)
  assert.equal(limited.rateLimited, true)
  assert.equal(limited.retryAfterMs, 3401)
  assert.ok(limited.error)
  assert.equal(limited.result, undefined)
  const serialized = await run(host('', { end: 'error', endError: { status: 429 } }).ctx)
  assert.equal(serialized.rateLimited, true)
  assert.equal(serialized.retryAfterMs, undefined)
  const thrown = await run(host('', { onStart() { throw live } }).ctx)
  assert.equal(thrown.retryAfterMs, 3401)
  const quota = await run(host('', { end: 'error', endError: { code: 'QUOTA', status: 429 } }).ctx)
  assert.equal(quota.rateLimited, undefined)
  const resumed = await run(host(JSON.stringify({ text: '429', refs: [] }), {
    onStart({ emit }) { emit('llm/retry', { failure: { code: 'RATE_LIMIT' }, delayMs: 2500 }) },
  }).ctx)
  assert.equal(resumed.result.text, '429')
  assert.equal(resumed.rateLimited, undefined)
  assert.deepEqual(resumed.steps.find(step => step.type === 'model_rate_limit').data, {
    rateLimited: true, retryAfterMs: 2500,
  })
})

test('final letter keeps sources separate from prose and rejects fake references in body text', async () => {
  const source = 'Macdef012345678'
  const input = { ...example, phase: 'final', material: { messages: [{ ref: original, text: source }] } }
  const context = { messages: [{ ref: original, mine: true }, { ref: source, mine: false }] }
  const borrowed = await run(host(JSON.stringify({ text: '你当时这么说过。', refs: [source] })).ctx, {
    ...input, material: { context: [context] },
  })
  assert.match(borrowed.error, /本人原话/)
  for (const refs of [[], [source], ['N3']]) {
    const turn = await run(host(JSON.stringify({ text: '一封信', refs })).ctx, input)
    assert.ok(turn.error)
    assert.equal(turn.result, undefined)
  }
  const json = JSON.stringify({ text: '你还记得那句话吗？', refs: [original, original] })
  const turn = await run(host('```json\n' + json + '\n```').ctx, input)
  assert.deepEqual(turn.result, { text: '你还记得那句话吗？', refs: [original] })
})

test('failure logs keep malformed replies without accepting borrowed IDs, fabricated sources, incomplete runs or unsafe requests', async () => {
  const invalid = [
    ['截断的 JSON', /JSON/],
    [{ text: '另一条发言', refs: ['Mf123456789abcd'] }, /refs/],
    [{ text: '其他任务', refs: [], openNotes: ['N31'] }, /openNotes/],
    [{ text: '范围有误', refs: [], searches: [{ terms: ['你好'], month: 13 }] }, /month/],
    [{ text: '错误阶段', refs: [], notes: [{ kind: 'run', refs: [] }] }, /kind/],
  ]
  for (const [bad, reason] of invalid) {
    const response = typeof bad === 'string' ? bad : JSON.stringify(bad)
    const { ctx, listeners, stats } = host(response)
    const failure = await run(ctx)
    assert.match(failure.error, reason)
    assert.equal(failure.result, undefined)
    assert.equal(failure.response, response)
    assert.ok(failure.request)
    assert.equal(stats.disposed, 1)
    assert.equal(listeners.size, 0)
  }
  const partial = await run(host('部分正文', { end: 'interrupted' }).ctx)
  assert.equal(partial.response, '部分正文')
  assert.ok(partial.error)
  const inherited = await run(host(JSON.stringify({ text: '可用', refs: [] }),
    { request: { tools: [{ name: 'web_search' }] } }).ctx)
  assert.equal(inherited.request.tools[0].name, 'web_search')
  assert.equal(inherited.result.text, '可用')
  const redirected = await run(host('', { request: { provider: 'unexpected' } }).ctx)
  assert.match(redirected.error, /预览/)
  assert.equal(redirected.request, null)
})

test('restored tasks honor previewed model and cancellation, final letters omit further lookups', async () => {
  const reply = JSON.stringify({ text: '亲爱的你，\n很想念那个春天。', refs: [original], openNotes: ['N3'] })
  const { ctx, stats } = host(reply)
  await assert.rejects(run(ctx, { ...example, model: 'mock / other' }), /模型/)
  assert.equal(stats.sessions.length, 0)
  const result = await run(ctx, { ...example, phase: 'final' })
  assert.deepEqual(result.result, { text: '亲爱的你，\n很想念那个春天。', refs: [original] })
  const controller = new AbortController()
  const cancelled = host(reply, { onStart: () => controller.abort(new Error('暂停回顾')) })
  await assert.rejects(letterModel(cancelled.ctx, example, controller.signal), /暂停回顾/)
  assert.equal(cancelled.stats.cancelled, 1)
  assert.equal(cancelled.stats.disposed, 1)
  assert.equal(cancelled.listeners.size, 0)
})

const syntheticScope = {
  account_ref: 'c'.repeat(24), task_id: 'b'.repeat(32), start_ms: 1700000000000, end_ms: 1800000000000,
  sessions: [{ id: 'fake-private-id', ref: 'C11111111111111' }],
}

test('ten simultaneous readers keep their own requests, sources and tool bindings when earlier batches finish last', async () => {
  const gate = Promise.withResolvers()
  const completed = []
  const tools = new Set()
  const streams = new Set()
  let active = 0
  const ctx = {
    agentDefaultModel: host('').ctx.agentDefaultModel,
    on(event, callback) {
      assert.equal(event, 'llm/stream')
      streams.add(callback)
      return () => streams.delete(callback)
    },
    agents: {
      async create(options) {
        const local = host('', {
          async onStart({ emit, stats }) {
            const input = JSON.parse(stats.request.messages[0].content[0].text.split('\n').at(-1))
            const number = input.material.batchNumber
            tools.add(stats.tool)
            if (++active === 10) gate.resolve()
            await gate.promise
            if (number < 10) await delay(12)
            completed.push(number)
            const text = JSON.stringify({ text: '精读第' + number + '批', refs: [input.material.messages[0].ref] })
            emit('assistant/message', { message: { content: [{ type: 'text', text }] } })
          },
        })
        local.listeners.set('llm/stream', (request, next) => {
          for (const stream of streams) stream(request, next)
        })
        return local.ctx.agents.create(options)
      },
    },
  }
  const turns = await Promise.all(Array.from({ length: 10 }, async (_, index) => {
    const ref = 'M' + String(index).repeat(14)
    const input = { ...example, queryScope: syntheticScope,
      material: { batchNumber: index + 1, messages: [{ ref, text: '模拟语料', mine: true }] } }
    const turn = JSON.parse(await letterModel(ctx, input, AbortSignal.timeout(5000), { base: 'http://127.0.0.1:9999' }))
    assert.deepEqual(turn.result, { text: '精读第' + (index + 1) + '批', refs: [ref] })
    assert.equal(turn.steps.filter(s => s.type === 'model_request').length, 1)
    return turn
  }))
  assert.equal(completed[0], 10)
  assert.equal(new Set(turns.map(x => x.request.messages[0].content[0])).size, 10)
  assert.equal(tools.size, 10)
  assert.equal(streams.size, 0)
})

test('one DSH session inherits PTC approval, emits nested call progress and checks references from bound MCP results', async t => {
  const progress = []
  const synthetic = 'Macdef012345678'
  const route = { queries: [{ id: 'q1', conversation: syntheticScope.sessions[0].ref, terms: ['开头'] }] }
  const names = ['currentUser', 'submit_queries', 'get_query_progress', 'get_query_result']
  const rpc = []
  let expired = false
  let queued = true
  const batch = '3'.repeat(32)
  const counters = () => ({ total: 1, queued: queued ? 1 : 0, running: 0, succeeded: queued ? 0 : 1,
    failed: 0, cancelled: 0, active: 0, queueDepth: queued ? 1 : 0, limit: 10 })
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    assert.equal(String(url), 'http://127.0.0.1:9999/mcp')
    const { id, method, params } = JSON.parse(request.body)
    if (method === 'notifications/initialized') return new Response(null, { status: 202 })
    if (method === 'initialize') return Response.json({ id, jsonrpc: '2.0',
      result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} } } })
    if (method === 'tools/list') return Response.json({ id, jsonrpc: '2.0', result: { tools: names.map(name => ({ name })) } })
    assert.equal(method, 'tools/call')
    rpc.push(params.name)
    const args = params.arguments
    let value
    if (params.name === names[0]) value = { account_ref: syntheticScope.account_ref, nickname: '假名' }
    else if (params.name === names[1]) {
      assert.deepEqual(args.queries, [{ id: 'q1', session_id: 'fake-private-id', start_ms: syntheticScope.start_ms,
        end_ms: syntheticScope.end_ms, terms: ['开头'] }])
      assert.equal(args.account_ref, syntheticScope.account_ref)
      assert.equal(args.task_id, syntheticScope.task_id)
      value = { batch_id: batch, progress: counters() }
    } else if (params.name === names[2]) {
      if (!expired) {
        expired = true
        return Response.json({ id, jsonrpc: '2.0', result: {
          isError: true, content: [{ type: 'text', text: '404 批次已失效，请重新提交查询' }],
        } })
      }
      queued = false
      assert.equal(args.batch_id, batch)
      value = { batch_id: batch, progress: counters() }
    } else {
      assert.equal(args.batch_id, batch)
      value = { batch_id: batch, results: [{ id: 'q1', status: 'completed', total: 1,
        months: { '2026-01': 1 }, items: [{ ref: synthetic, time: 1767302220000, text: '开头换了。' }] }] }
    }
    return Response.json({ id, jsonrpc: '2.0', result: { structuredContent: value } })
  })
  const output = JSON.stringify({ text: '你后来换了开头。', refs: [synthetic] })
  const { ctx, stats } = host(output, {
    request: { tools: [{ name: 'run_code' }] },
    async onStart({ emit, stats, stream }) {
      const args = { signal: new AbortController().signal }
      const { tool } = stats
      assert.equal(tool.name, 'query_my_exchanges')
      await assert.rejects(tool.execute({ queries: [{ ...route.queries[0], conversation: 'C33333333333333' }] }, args), /会话/)
      await assert.rejects(tool.execute({ queries: [{ ...route.queries[0], session_id: 'outside' }] }, args), /检索词/)
      await assert.rejects(tool.execute({ queries: [{ ...route.queries[0], end_ms: syntheticScope.end_ms + 1 }] }, args), /时间/)
      assert.equal(rpc.length, 0)
      emit('assistant/message', { message: { content: [{ type: 'tool-call', name: 'run_code', arguments: '{}' }] } })
      emit('tool/call', { name: 'run_code', callId: 'c1', arguments: '{}' })
      const info = { rootCallId: 'c1', parentCallId: 'c1', subCallId: 'c1:ptc:1', name: tool.name, arguments: route }
      emit('tool/ptc-dispatch-start', info)
      const content = [{ type: 'text', text: await tool.execute(route, args) }]
      assert.ok(JSON.parse(content[0].text).results[0].items.some(entry => entry.ref === synthetic))
      emit('tool/ptc-dispatch', { ...info, content, isError: false })
      emit('tool/result', { message: { role: 'tool', content, toolCallId: 'c1' } })
      stream({ messages: [{ role: 'tool', content }] })
    },
  })
  const turn = JSON.parse(await letterModel(ctx, { ...example, queryScope: syntheticScope }, new AbortController().signal, {
    base: 'http://127.0.0.1:9999', onProgress: item => progress.push(item),
  }))
  assert.equal(turn.error, undefined)
  assert.deepEqual(rpc, [...names.slice(0, 3), ...names])
  assert.equal(progress.filter(x => x.type === 'mcp_retry').length, 1)
  assert.deepEqual(turn.result.refs, [synthetic])
  assert.equal(stats.sessions.length, 1)
  assert.equal(turn.steps.filter(item => item.type === 'model_request').length, 2)
  assert.ok(progress.some(item => item.type === 'tool/ptc-dispatch' && item.data.callId === 'c1:ptc:1'))
  assert.deepEqual(progress.filter(item => item.type === 'mcp_progress').map(x => x.data.succeeded), [0, 0, 1])
  assert.doesNotMatch(JSON.stringify(turn), /fake-private-id|account_ref|task_id|batch_id|scopeToken/)
  assert.equal(stats.disposed, 1)
})

test('owner command crosses a real fork and seven isolated DSH turns using a synthetic year', { timeout: 20000 }, async t => {
  const folder = mkdtempDisposableSync(join(tmpdir(), 'letter-dsh-'))
  const child = fork(new URL('./fixtures/letter-reader.mjs', import.meta.url), [folder.path], {
    execArgv: [], env: { ...process.env, WECHAT_BOT_DSH_PARENT_PID: String(process.pid) },
  })
  t.after(async () => {
    if (child.connected) child.disconnect()
    if (child.exitCode === null && child.signalCode === null) await once(child, 'exit')
    folder.remove()
  })
  const controls = new LetterBridge(child)
  const phases = []
  let source
  const model = new AgentIpcBridge(async (input, signal) => {
    assert.equal(input.kind, 'year-end-letter')
    if (input.phase === 'model') return letterModelName(host('').ctx)
    const text = input.phase === 'final' ? '亲爱的你，我还记得一月的花苞。' : '旧稿'
    return letterModel(host(JSON.stringify({ text, refs: [source] })).ctx, input, signal)
  })
  child.on('message', msg => {
    if (msg.input?.material) {
      const input = msg.input
      phases.push(input.phase)
      const { queryScope, ...projection } = input
      assert.doesNotMatch(JSON.stringify(projection), /fake-private-id/)
      source ??= input.material.samples.messages[0].ref
    }
    model.receive(msg, result => child.send(result))
  })
  const [ready] = await once(child, 'message')
  assert.equal(ready.ready, true)
  const ask = (action, extra = {}) => controls.request({ action, accountRef: 'c'.repeat(24), ...extra })
  const { scopeToken, model: name } = await ask('preview', { year: 2024 })
  const { id } = await ask('start', { scopeToken, model: name, year: 2024, excluded: [] })
  for (let n = 0; n < 100; n++) {
    const { task } = await ask('detail', { id, type: 'note' })
    if (task.status !== 'running') {
      assert.equal(task.status, 'completed', task.error)
      assert.equal(task.letter, '亲爱的你，我还记得一月的花苞。')
      assert.deepEqual(phases, ['plan','read','merge','review','draft','revise','final'])
      const { events } = await ask('detail', { id, type: 'source', ref: task.refs[0] })
      assert.equal(events[0].data.text, '花苞还在，这回我会等它开。')
      return
    }
    await delay(30)
  }
  assert.fail('preview and writing did not reach a terminal state')
})
