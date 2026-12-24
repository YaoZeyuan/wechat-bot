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

test('DSH AgentLoop reads Markdown, calls the three MCP tools and reports each step', async t => {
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
        return { items: [item], has_more: false }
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
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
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
  assert.equal(events.filter(event => event.comparison).length, 4)
  const calls = events.filter(event => event.phase === 'tool')
  assert.deepEqual(calls.map(e => e.tool),
    ['read_skill', 'query_group_member_history', 'query_group_message', 'query_group_history'])
  for (const call of calls) assert.equal((call.details as { isError: boolean }).isError, false, call.tool)
  const result = events.find(event => event.phase === 'mcp' && event.details && typeof event.details === 'object' && 'item' in event.details)
  assert.ok(result)
  const raw = result.details as { item: typeof item }
  assert.equal(raw.item.text, item.text)
  assert.equal(raw.item.messageId, item.messageId)
  assert.equal(raw.item.sender.avatar_url, item.sender.avatar_url)
  const rendered = calls.find(event => event.tool === 'query_group_message')!.details as { content: string[] }
  assert.equal(JSON.parse(rendered.content[0]).item.text, item.text)
  assert.equal(result.comparison?.after, Array.from(rendered.content[0]).length)
})
