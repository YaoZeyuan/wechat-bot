import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DEBUG_SESSION_PREFIX, runOnce } from '../dist/agent/runtime.js'

async function simulation(t) {
  const skillDir = await mkdtemp(join(tmpdir(), 'wechat-skill-'))
  t.after(() => rm(skillDir, { recursive: true, force: true }))
  await mkdir(join(skillDir, 'recall'))
  const save = body => writeFile(join(skillDir, 'recall', 'SKILL.md'),
    `---\nname: 回顾\ndescription: 回顾自己的发言\n---\n${body}`)
  await save('参考最近七天的发言')
  const input = {
    skillDir, runId: 'debug', groupId: 'group', memberName: '小明', memberId: 'member',
    now: Date.now(), recent: [], text: '你怎么看我？', sessionId: 'source', tools: [],
  }
  return { input, save }
}

// 用脚本驱动 DSH 的事件边界，模型是否查历史由每个测试决定。
function harness(turn) {
  const listeners = new Map()
  const tools = new Map()
  const routes = []
  let disposed = 0
  function on(event, listener) {
    listeners.set(event, listener)
    return () => listeners.delete(event)
  }
  const ctx = {
    on,
    agentDefaultModel: { currentSelection: () => ({ provider: 'default', model: 'fallback' }) },
    agents: {
      get: id => id === 'source' ? { model: { current: () => ({ provider: 'active', model: 'selected' }) } } : undefined,
      async create(options) {
        const { sessionId, agentOptions, signal } = options
        assert.ok(sessionId.startsWith(DEBUG_SESSION_PREFIX))
        routes.push(agentOptions.model)
        tools.clear()
        const local = {
          on, tools: {
            get: () => undefined,
            restrict: mask => assert.deepEqual(mask, { allow: [] }),
            register: tool => tools.set(tool.name, tool),
          },
        }
        options.setup(local)
        const session = {}
        const emit = (type, data) => listeners.get('session/event')(session, { type, data })
        const agent = {
          session, ctx: local,
          followup(message) {
            emit('step/start', { step: 1 })
            const stream = listeners.get('llm/stream')
            stream({ sessionId: 'another', ...agentOptions }, () => [])
            stream({ sessionId, ...agentOptions, messages: [message], tools: [...tools.values()] }, () => [])
          },
          async whenIdle() {
            const text = await turn({ tools, emit, signal })
            emit('assistant/message', { message: { content: [{ type: 'text', text }] } })
            emit('turn/end', { reason: { kind: 'completed' } })
          },
          cancel() { emit('turn/end', { reason: { kind: 'aborted' } }) },
        }
        return { agent, dispose() { disposed++ } }
      },
    },
  }
  return { ctx, routes, listeners, disposed: () => disposed }
}

test('single turn exposes only local tools, gates history behind skill selection and records model calls', async t => {
  const { input, save } = await simulation(t)
  const events = []
  input.tools.push({
    name: 'query_group_member_history', description: '查成员发言', parameters: { type: 'object' },
    async execute(args) { return { member: args.member_id } },
  })
  const { ctx, routes, listeners, disposed } = harness(async ({ tools, emit, signal }) => {
    assert.deepEqual([...tools.keys()], ['read_skill', 'query_group_member_history'])
    const query = tools.get('query_group_member_history')
    await assert.rejects(query.execute({}, { signal }), /Skill/)
    await assert.rejects(tools.get('read_skill').execute({ name: '../other' }, { signal }), /技能/)
    await tools.get('read_skill').execute({ name: '回顾' }, { signal })
    const args = { member_id: 'member' }
    emit('tool/call', { name: query.name, callId: '1', arguments: JSON.stringify(args) })
    const text = await query.execute(args, { signal })
    emit('tool/result', { message: { toolCallId: '1', content: query.output.render(args, text) } })
    return '你挺热心的'
  })
  const run = () => runOnce(ctx, input, new AbortController().signal, event => events.push(event))
  assert.equal(await run(), '你挺热心的')
  assert.equal(events.filter(event => event.phase === 'model_request').length, 1)
  assert.equal(events.find(event => event.phase === 'skill').details, '参考最近七天的发言')
  assert.deepEqual(events.find(event => event.phase === 'tool').details.content, ['{"member":"member"}'])
  await save('核对发言再答')
  events.length = 0
  await runOnce(ctx, { ...input, sessionId: 'closed', runId: 'second' }, new AbortController().signal, e => events.push(e))
  assert.equal(events.find(event => event.phase === 'skill').details, '核对发言再答')
  assert.deepEqual(routes, ['selected', 'fallback'])
  assert.equal(disposed(), 2)
  assert.equal(listeners.size, 0)
  await rm(join(input.skillDir, 'recall', 'SKILL.md'))
  events.length = 0
  assert.match(await run(), /技能/)
  assert.deepEqual(events[0].details, [])
  assert.equal(disposed(), 2)
})

test('keeps the first direct answer and disposes the agent on cancellation', async t => {
  const { input } = await simulation(t)
  const signal = new AbortController()
  const first = harness(async () => '没看见你更多的发言')
  const events = []
  assert.equal(await runOnce(first.ctx, input, signal.signal, event => events.push(event)), '没看见你更多的发言')
  assert.equal(events.some(event => event.phase === 'tool_call'), false)
  const second = harness(async () => { signal.abort(new Error('测试取消')) })
  await assert.rejects(runOnce(second.ctx, input, signal.signal, () => {}), /测试取消/)
  assert.equal(second.disposed(), 1)
  assert.equal(second.listeners.size, 0)
})
