import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { test } from 'node:test'
import { createGroupChatDebug } from '../dist/debug.js'
import { HistoryClient } from '../dist/mcp.js'

const accountRef = '1'.repeat(24)
const groupId = 'fixture-room@chatroom'
const memberId = 'member-1'
const otherId = 'member-2'
const binding = { accountRef, groupId, source: 'fixture' }

function readerFixture() {
  const calls = []
  const rows = [
    { messageId: 'one', timestampMs: Date.now() - 1000, sender: { username: memberId }, kind: 'link',
      text: '不应进入模型的摘要', link: { title: '卡片标题', description: '摘要', url: 'https://example.invalid' } },
    { messageId: 'two', timestampMs: Date.now() - 2000, sender: { username: otherId }, kind: 'emoji', text: '[表情]' },
    { messageId: 'three', timestampMs: Date.now() - 3000, sender: { username: memberId }, kind: 'text', text: '历史证据' },
  ]

  async function fetchImpl(url, options) {
    if (url.pathname.endsWith('/local-accounts')) return Response.json({ selected: { account_ref: accountRef } })
    if (url.pathname.endsWith('/conversations')) return Response.json({ items: [{ id: groupId, name: '合成群' }] })
    if (url.pathname.endsWith('/members')) return Response.json([{ id: memberId, name: '一号' }, { id: otherId, name: '二号' }])
    const request = JSON.parse(options.body)
    const respond = result => Response.json({ jsonrpc: '2.0', id: request.id, result })
    switch (request.method) {
      case 'initialize': return respond({ protocolVersion: '2025-11-25', capabilities: { tools: {} } })
      case 'notifications/initialized': return new Response(null, { status: 202 })
      case 'tools/list': return respond({ tools: [{ name: 'query_group_history' }, { name: 'query_group_member_history' }] })
      case 'tools/call': {
        const { name, arguments: args } = request.params
        calls.push({ name, ...args })
        if (args.account_ref !== accountRef || args.group_id !== groupId) {
          return respond({ isError: true, content: [{ type: 'text', text: '409 账号或群变化' }] })
        }
        const candidates = rows.filter(row => (!args.member_id || row.sender.username === args.member_id)
          && row.timestampMs >= args.start_ms && row.timestampMs < args.end_ms)
        const offset = Number(args.cursor || 0)
        const next = offset + args.limit
        return respond({ structuredContent: {
          account_ref: accountRef, items: candidates.slice(offset, next),
          has_more: next < candidates.length, next_cursor: next < candidates.length ? String(next) : null,
        } })
      }
      default: throw new Error(`Unexpected fixture request: ${request.method}`)
    }
  }

  return { fetchImpl, calls }
}

test('MCP 握手、工具列表与服务器错误', async () => {
  const { fetchImpl } = readerFixture()
  const client = new HistoryClient('http://127.0.0.1:8149', fetchImpl)
  assert.deepEqual((await client.tools()).map(tool => tool.name), ['query_group_history', 'query_group_member_history'])
  await assert.rejects(client.history({ ...binding, groupId: 'other@chatroom', startMs: 0, endMs: Date.now(), limit: 1 }),
    { status: 409 })
  assert.throws(() => new HistoryClient('https://example.invalid'), /本机回环/)
})

test('本机默认群可跨列表分页查找，只匹配真实来源并让普通搜索保持独立', async t => {
  const scratchRoot = resolve('local-data')
  const dataRoot = await mkdtemp(join(scratchRoot, 'dsh-default-test-'))
  t.after(() => {
    assert.ok(resolve(dataRoot).startsWith(scratchRoot + sep))
    return rm(dataRoot, { recursive: true })
  })
  const preferred = { id: 'preferred-test@chatroom', name: '默认测试群' }
  const other = { id: 'other-test@chatroom', name: '其他测试群' }
  const queries = []
  const debug = createGroupChatDebug({
    dataRoot,
    async fetchImpl(url) {
      const real = url.port === '8000'
      if (url.pathname.endsWith('/local-accounts')) {
        return Response.json({ selected: { account_ref: accountRef } })
      }
      const query = url.searchParams.get('q')
      queries.push([real, query])
      if (!real) return Response.json({ items: [preferred] })
      if (query === preferred.name) {
        const similar = { ...other, name: `${preferred.name}（备用）` }
        return Response.json({ items: [similar, preferred] })
      }
      return Response.json({ items: [other] })
    },
  })
  const preferencesPath = join(dataRoot, 'preferences.json')
  await writeFile(preferencesPath, JSON.stringify({ groupName: preferred.name, memberName: '默认测试成员' }), 'utf8')
  const preferredList = await debug.groups('', { preferDefaults: true })
  assert.deepEqual(preferredList.defaultSelection, {
    groupId: preferred.id, accountRef, memberId: undefined, memberName: '默认测试成员',
  })
  assert.deepEqual(preferredList.items.filter(item => item.id === preferred.id).map(item => item.source), ['fixture', 'real'])
  assert.ok(queries.some(([real, query]) => real && query === preferred.name))
  assert.equal((await debug.groups(other.name)).defaultSelection, undefined)

  await writeFile(preferencesPath, JSON.stringify({ groupId: other.id, groupName: preferred.name, memberId }), 'utf8')
  assert.deepEqual((await debug.groups('', { preferDefaults: true })).defaultSelection, {
    groupId: other.id, accountRef, memberId, memberName: undefined,
  })
  await writeFile(preferencesPath, JSON.stringify({ groupName: '没有这个测试群' }), 'utf8')
  const fallback = await debug.groups('', { preferDefaults: true })
  assert.equal(fallback.defaultSelection, undefined)
  assert.deepEqual(fallback.items.map(item => item.id), [preferred.id, other.id])
})

test('调试运行合并本轮模拟证据、按固定范围翻页并只保存日志摘要', async t => {
  const { fetchImpl, calls } = readerFixture()
  const scratchRoot = resolve('local-data')
  const dataRoot = await mkdtemp(join(scratchRoot, 'dsh-test-'))
  t.after(() => {
    assert.ok(resolve(dataRoot).startsWith(scratchRoot + sep))
    return rm(dataRoot, { recursive: true })
  })
  const sessionId = 'group-chat-00000000-0000-0000-0000-000000000001'
  const debug = createGroupChatDebug({ fetchImpl, dataRoot, generate: async ({ trace }) => {
    trace({
      phase: 'model_request', sessionId,
      details: [{ label: '系统提示', text: '只留在内存的实际模型输入' }],
    })
    return { text: '', sessionId }
  } })
  debug.register({
    id: 'trial',
    title: '审判',
    async run({ history, messages, cutoffMs, getImage, generate }) {
      const query = { limit: 1, endMs: cutoffMs + 3600 }
      const first = await history(query)
      assert.deepEqual(first.items.map(item => item.id), [messages[0].id])
      assert.equal(first.items[0].kind, 'image')
      assert.ok(!Object.hasOwn(first.items[0], 'image'))
      assert.equal((await getImage(first.items[0])).data, 'YWJj')
      const second = await history({ ...query, cursor: first.nextCursor })
      assert.equal(second.items[0].text, '卡片标题')
      const third = await history({ ...query, cursor: second.nextCursor })
      assert.equal(third.items[0].text, '')
      await assert.rejects(history({ ...query, memberId, cursor: first.nextCursor }), { status: 409 })
      const memberPage = await history({ ...query, memberId, limit: 5 })
      assert.ok(memberPage.items.every(item => item.senderId === memberId))
      assert.ok(calls.every(call => call.group_id === groupId && call.end_ms === cutoffMs))
      await generate({ prompt: '只留在内存的业务提示' })
      return { status: 'ok', reply: '只留在调试页的回复' }
    },
  })
  const run = await debug.run({
    ...binding, mode: 'trial', senderId: otherId, text: '审判',
    messages: [{ senderId: memberId, text: '只留在调试页的发言', image: { mimeType: 'image/jpeg', data: 'YWJj' } }],
  })
  assert.equal(run.status, 'ok', run.result.summary)
  assert.ok(run.trace.some(event => event.phase === 'mcp'))
  const recent = await debug.readRun(run.runId)
  assert.equal(recent.status, 'ok')
  assert.equal(recent.detailAvailable, true)
  assert.equal(recent.trace.find(event => event.phase === 'model_request').details[0].text, '只留在内存的实际模型输入')
  const reloaded = await createGroupChatDebug({ fetchImpl, dataRoot, generate: async () => ({ text: '' }) }).readRun(run.runId)
  assert.equal(reloaded.detailAvailable, false)
  assert.deepEqual(reloaded.dshSessions, [sessionId])
  assert.ok(reloaded.trace.every(event => !event.details))
  const diagnostic = await readFile(join(dataRoot, 'runs', `${run.runId}.jsonl`), 'utf8')
  assert.doesNotMatch(diagnostic, /只留在调试页|只留在内存|不应进入模型的摘要|YWJj/)
})
