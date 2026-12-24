// Optional offline test for a neighboring DSH checkout. See 需求描述.md for the build and tsx command.
import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import SessionStore from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { MockAdapter, textResponse, toolCallResponse } from '../../deepseek-harness/packages/core/agent-loop/tests/mock-adapter.ts'
import { McpController } from '../apps/server/dist/mcp/mcp-controller.js'
import { prepareHistory } from '../dist/agent/history.js'
import { runOnce } from '../dist/agent/runtime.js'
import type { Emit } from '../dist/agent/contracts.js'

async function createContext() {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  return ctx
}

test('DSH AgentLoop gates native web tools by skill and traces MCP and web calls', async t => {
  const skillDir = fileURLToPath(new URL('../dist/agent/skills/', import.meta.url))
  const now = Date.now()
  const input = {
    accountRef: '1234567890abcdef12345678', groupId: 'fake-room@chatroom',
    memberId: 'fixture-member', memberName: 'A', runId: 'local-fixture-test', text: '你怎么看我？',
  }
  const item = {
    messageId: 'message_0:2', timestampMs: now - 100_000,
    sender: { username: input.memberId, display_name: input.memberName, avatar_url: 'https://example.invalid/member-photo' },
    text: '我约大家去爬山。'.repeat(23), kind: 'text', message_label: null, type_code: 1,
  }
  const controller = new McpController({
    selected(accountRef: string) {
      assert.equal(accountRef, input.accountRef)
      return { accountRef, history(group: string) {
        assert.equal(group, input.groupId)
        return { items: [item], has_more: false, last: { localId: 2n } }
      } }
    },
  })
  // In-memory transport. No service binds a port and no model or account is contacted.
  const base = 'http://127.0.0.1:53999'
  t.mock.method(globalThis, 'fetch', async (url: URL | string, options: RequestInit) => {
    assert.equal(String(url), base + '/mcp')
    const response = {
      statusCode: 200, body: '',
      status(code: number) { this.statusCode = code; return this },
      json(data: unknown) { this.body = JSON.stringify(data) },
      end() {},
    }
    await controller.post({
      body: Buffer.from(String(options.body)), get: (key: string) => new Headers(options.headers).get(key) ?? undefined, is: () => true,
    }, response)
    return new Response(response.body, { status: response.statusCode })
  })

  const expected = '你喜欢邀请大家一起爬山。'
  const adapter = new MockAdapter([
    toolCallResponse('a', 'read_skill', { name: '回顾群友发言' }),
    toolCallResponse('b', 'query_group_member_history', { member_id: input.memberId, start_ms: now - 604800000, end_ms: now }),
    toolCallResponse('c', 'query_group_message', { message_id: '#1' }),
    toolCallResponse('d', 'query_group_history', { limit: 10 }),
    textResponse(expected),
  ])
  const ctx = await createContext()
  t.after(() => ctx.fiber.dispose())
  const visited: string[] = []
  for (const name of ['web_fetch', 'web_search', 'unrelated_tool']) {
    ctx.tools.register({
      name, description: name,
      parameters: {
        type: 'object', additionalProperties: false,
        properties: { url: { type: 'string' }, queries: { type: 'array', items: { type: 'string' } } },
      },
      output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
      async execute() {
        visited.push(name)
        return '本地模拟的公开公告'
      },
    })
  }
  ctx.llm.registerAdapter(['mock'], adapter)
  const runtime = {
    agents: ctx.agents, on: ctx.on.bind(ctx),
    agentDefaultModel: { currentSelection: () => ({ provider: 'mock', model: 'mock' }) },
  }
  const signal = AbortSignal.timeout(15_000)
  const events: Parameters<Emit>[0][] = []
  const emit: Emit = event => events.push(event)
  const prepared = await prepareHistory(base, input, now, signal, emit)
  assert.equal(prepared.recent[0].text.length, 100)
  assert.equal(prepared.recent[0].ref, '#1')
  assert.doesNotMatch(JSON.stringify(prepared.recent), /message_0:2|avatar_url|type_code/)
  const answer = await runOnce(runtime, { ...input, ...prepared, now, skillDir }, signal, emit)
  assert.equal(answer, expected)
  assert.equal(adapter.requests.length, 5)
  const requests = events.filter(event => event.phase === 'model_request')
  assert.equal(requests.length, 5)
  assert.doesNotMatch(JSON.stringify(requests.map(e => e.details)), /message_0:2|avatar_url|type_code/)
  const calls = events.filter(event => event.phase === 'tool')
  assert.deepEqual(calls.map(e => e.tool),
    ['read_skill', 'query_group_member_history', 'query_group_message', 'query_group_history'])
  for (const call of calls) assert.equal((call.details as { isError: boolean }).isError, false, JSON.stringify(call.details))
  assert.equal(events.filter(event => event.comparison).length, 4)
  const result = events.find(event => event.phase === 'mcp' && event.details && typeof event.details === 'object' && 'item' in event.details)
  assert.ok(result)
  const raw = result.details as { item: typeof item }
  assert.equal(raw.item.text, item.text)
  assert.equal(raw.item.messageId, item.messageId)
  assert.equal(raw.item.sender.avatar_url, item.sender.avatar_url)
  const rendered = calls.find(event => event.tool === 'query_group_message')!.details as { content: string[] }
  assert.equal(JSON.parse(rendered.content[0]).item.text, item.text)
  assert.equal(result.comparison?.after, Array.from(rendered.content[0]).length)
  const names = (request: typeof adapter.requests[number]) => request.tools?.map(tool => tool.name) ?? []
  for (const request of adapter.requests) assert.ok(!names(request).some(name => name.startsWith('web_')))

  const verify = new MockAdapter([
    toolCallResponse('v1', 'read_skill', { name: '查证' }),
    toolCallResponse('v2', 'web_fetch', { url: 'http://127.0.0.1/private' }),
    toolCallResponse('v3', 'web_search', { queries: ['wxid_group_member'] }),
    toolCallResponse('v4', 'query_group_history', { limit: 100 }),
    toolCallResponse('v5', 'query_group_message', { message_id: '#999' }),
    toolCallResponse('v6', 'web_search', { queries: ['地铁 免费 公告'] }),
    toolCallResponse('v7', 'web_fetch', { url: 'https://example.org/news' }),
    textResponse('已查阅公告。'),
  ])
  ctx.llm.registerAdapter(['verify'], verify)
  const selected = { ...runtime, agentDefaultModel: { currentSelection: () => ({ provider: 'verify', model: 'verify' }) } }
  events.length = 0
  const answer2 = await runOnce(selected, {
    ...input, ...prepared, runId: 'verification-test', text: '这是真的吗？', now, skillDir,
    quote: { ref: '#2', type: 'text', text: '明天地铁免费' },
    loadEarlier: async () => { throw new Error('查证不自动带入更早的历史') },
  }, signal, emit)
  assert.equal(answer2, '已查阅公告。')
  assert.match(JSON.stringify(verify.requests[0].messages), /明天地铁免费/)
  assert.ok(!names(verify.requests[0]).includes('web_fetch'))
  assert.ok(names(verify.requests[1]).includes('web_fetch'))
  assert.ok(names(verify.requests[1]).includes('web_search'))
  assert.ok(verify.requests.every(request => !names(request).includes('unrelated_tool')))
  assert.deepEqual(visited, ['web_search', 'web_fetch'])
  const verificationCalls = events.filter(e => e.phase === 'tool')
  assert.deepEqual(verificationCalls.map(e => (e.details as { isError: boolean }).isError),
    [false, true, true, true, true, false, false])
})

test('quoted image uses a DSH attachment, redacts it from traces and handles a text-only model', async t => {
  const ctx = await createContext()
  t.after(() => ctx.fiber.dispose())
  const adapter = new MockAdapter([textResponse('看到了截图。'), textResponse('请补充图片中的文字。')])
  ctx.llm.registerAdapter(['mock'], adapter)
  const image = { data: Buffer.from('private-image-bytes'), mediaType: 'image/png' }
  const attachmentId = 'sha256:' + 'a'.repeat(64)
  let saved = 0
  const attachments = {
    async saveImage({ data, mediaType }: typeof image) {
      saved++
      assert.deepEqual(data, image.data)
      return { attachmentId, mediaType, bytes: data.length, width: 1, height: 1 }
    },
  }
  let modalities = ['text', 'image']
  const runtime = {
    agents: ctx.agents, on: ctx.on.bind(ctx),
    agentDefaultModel: { currentSelection: () => ({ provider: 'mock', model: 'mock' }) },
    get(name: string) {
      if (name === 'attachments') return attachments
      if (name === 'llm') return { resolveModelInfo: async () => ({ inputModalities: modalities }) }
    },
  }
  const input = {
    skillDir: fileURLToPath(new URL('../dist/agent/skills/', import.meta.url)),
    accountRef: '1234567890abcdef12345678', groupId: 'fake-room@chatroom', now: Date.now(),
    memberId: 'fixture-member', memberName: 'A', text: '帮忙查证一下', image,
    quote: { ref: '#1', type: 'image' }, recent: [], tools: [],
  }
  const events: Parameters<Emit>[0][] = []
  const run = (runId: string) => runOnce(runtime, { ...input, runId }, AbortSignal.timeout(15_000), e => events.push(e))
  await run('vision-test')
  assert.match(JSON.stringify(adapter.requests[0].messages), /"type":"image"/)
  assert.doesNotMatch(JSON.stringify(events), /sha256:|private-image-bytes/)
  modalities = ['text']
  await run('text-only-test')
  assert.match(JSON.stringify(adapter.requests[1].messages), /不支持识图/)
  assert.equal(saved, 1)
})

test('the DSH dialogue uses scoped statistics and system notifications from old history', async t => {
  const ctx = await createContext()
  t.after(() => ctx.fiber.dispose())
  const now = Date.now()
  const input = {
    accountRef: '1234567890abcdef12345678', groupId: 'fixture@chatroom', memberId: 'asker',
    memberName: '提问者', text: '过去一共几条系统通知？谁邀请小林进的群？',
  }
  const events: Parameters<Emit>[0][] = []
  const calls: string[] = []
  const oldNotice = {
    messageId: 'message_3:874', timestampMs: now - 800 * 86_400_000,
    sender: { username: null, display_name: null }, kind: 'other', type_code: 10000,
    is_system_notice: true, text: '「阿梅」邀请「小林」加入了群聊。', text_truncated: false,
  }
  const tools = ['query_group_history', 'query_group_member_history', 'query_group_message', 'query_group_context',
    'find_group_members', 'search_group_messages', 'summarize_group_messages'].map(name => ({
    name, description: name, inputSchema: {
      properties: { account_ref: {}, group_id: {}, end_ms: {}, message_id: {}, kinds: { type: 'array', items: { type: 'string' } } },
      required: ['account_ref', 'group_id'],
    },
  }))
  t.mock.method(globalThis, 'fetch', async (_url: URL, options: RequestInit) => {
    const { id, method, params } = JSON.parse(String(options.body))
    if (method === 'notifications/initialized') return new Response(null, { status: 202 })
    let result: unknown
    if (method === 'initialize') result = { protocolVersion: '2025-11-25', capabilities: { tools: {} } }
    if (method === 'tools/list') result = { tools }
    if (method === 'tools/call') {
      const { name, arguments: args } = params
      assert.equal(args.account_ref, input.accountRef)
      assert.equal(args.group_id, input.groupId)
      assert.equal(args.end_ms, now)
      assert.equal(args.period, undefined)
      calls.push(name)
      const coverage = { complete: true, start_ms: null, end_ms: now }
      const page = name === 'summarize_group_messages' ? { total_matches: 1, has_more: false, coverage }
        : name === 'search_group_messages' ? { items: [oldNotice], has_more: false, next_cursor: null, coverage }
        : { items: [], has_more: false, next_cursor: null }
      result = { structuredContent: { account_ref: input.accountRef, ...page } }
    }
    return Response.json({ jsonrpc: '2.0', id, result })
  })
  const adapter = new MockAdapter([
    toolCallResponse('1', 'read_skill', { name: '自由对话' }),
    toolCallResponse('2', 'summarize_group_messages', { kinds: ['system'], period: 'all_available' }),
    toolCallResponse('3', 'search_group_messages', { kinds: ['system'], period: 'all_available' }),
    textResponse('本机找到 1 条系统通知。通知写的是阿梅邀请小林加入群聊。'),
  ])
  ctx.llm.registerAdapter(['mock'], adapter)
  const signal = AbortSignal.timeout(15_000)
  const emit: Emit = event => events.push(event)
  const prepared = await prepareHistory('http://127.0.0.1:53999', input, now, signal, emit)
  const answer = await runOnce({
    agents: ctx.agents, on: ctx.on.bind(ctx),
    agentDefaultModel: { currentSelection: () => ({ provider: 'mock', model: 'mock' }) },
  }, {
    ...input, ...prepared, now, runId: 'free-dialogue-notice',
    skillDir: fileURLToPath(new URL('../dist/agent/skills/', import.meta.url)),
  }, signal, emit)
  assert.match(answer, /阿梅邀请小林/)
  assert.deepEqual(calls, ['query_group_history', 'summarize_group_messages', 'search_group_messages'])
  const model = JSON.stringify(adapter.requests.at(-1)?.messages)
  assert.match(model, /total_matches/)
  assert.match(model, /阿梅/)
  assert.doesNotMatch(model, /message_3:874/)
  assert.ok(events.some(event => event.phase === 'dialogue_budget'))
})
