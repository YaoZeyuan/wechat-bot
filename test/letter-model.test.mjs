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
  notebook: { index: [{ ref: 'N3', kind: 'theme', title: '什么时候愿意给人看初稿？', refs: [original] }] },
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
        const local = { on, tools: { restrict(spec) {
          assert.deepEqual(spec, { allow: [] })
          return () => {}
        } } }
        assert.equal(setup(local), undefined)
        const session = {}
        const emit = (type, data) => listeners.get('session/event')(session, { type, data })
        const agent = {
          session, ctx: local,
          followup(message) {
            const stream = listeners.get('llm/stream')
            stream({ sessionId: 'unrelated', messages: [{ content: [{ type: 'text', text: '别人的消息' }] }] }, () => [])
            stream({ sessionId, ...agentOptions, system: '测试系统提示词', messages: [message], ...options.request }, () => [])
          },
          async whenIdle() {
            options.onStart?.()
            emit('assistant/message', { message: { content: [{ type: 'reasoning', text: '私有思考' }, { type: 'text', text: reply }] } })
            emit('turn/end', { reason: { kind: options.end ?? 'completed' } })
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
  const rejected = await run(host('', { request: { tools: [{ name: 'unrelated' }] } }).ctx)
  assert.match(rejected.error, /纯文字/)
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

test('owner command crosses a real fork and six isolated DSH turns using a synthetic year', { timeout: 20000 }, async t => {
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
      assert.doesNotMatch(JSON.stringify(input), /fake-private-id/)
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
      assert.deepEqual(phases, ['plan','read','review','draft','revise','final'])
      const { events } = await ask('detail', { id, type: 'source', ref: task.refs[0] })
      assert.equal(events[0].data.text, '花苞还在，这回我会等它开。')
      return
    }
    await delay(30)
  }
  assert.fail('preview and writing did not reach a terminal state')
})
