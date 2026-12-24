import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { createWorkbenchRoute } from '../dist/host.js'
import { AgentRuns } from '../dist/agent/runs.js'
import { prepareHistory } from '../dist/agent/history.js'
import { McpController } from '../apps/server/dist/mcp/mcp-controller.js'

const input = {
  accountRef: 'a'.repeat(24), groupId: 'fixture@chatroom', memberId: 'member',
  memberName: '小李', text: '你怎么看我？',
}

// Exercise the actual MCP controller and the HTTP client with an in-memory reader.
async function fixture(t, records) {
  const calls = []
  const reader = {
    accountRef: input.accountRef,
    history(group, params) {
      calls.push({ group, params })
      const count = params.message || params.memberId ? 1 : 41
      const items = records ?? Array.from({ length: count }, (_, i) => ({
        messageId: 'message_0:' + (i + 1), text: '羊'.repeat(99) + '🍜' + '素菜',
        timestampMs: Date.now() - 2000 - i * 1000, sender: { username: 'member', display_name: '小李' },
        kind: 'text', type_code: 1, message_label: null,
      }))
      return { items, has_more: !!records, last: [1n, 1n, 'message_0'] }
    },
  }
  const mcp = new McpController({ selected: () => reader })
  const server = createServer(async (req, res) => {
    const buffers = []
    for await (const buffer of req) buffers.push(buffer)
    await mcp.post({
      get: key => req.headers[key.toLowerCase()], is: type => req.headers['content-type'] === type,
      body: Buffer.concat(buffers),
    }, {
      status(code) { res.statusCode = code; return this },
      end: () => res.end(), json: value => res.end(JSON.stringify(value)),
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  return { url: 'http://127.0.0.1:' + server.address().port, calls }
}

test('recent context respects the character budget, binds the group, and supports # references via actual MCP', async t => {
  const { url, calls } = await fixture(t)
  const events = []
  const { signal } = new AbortController()
  const now = Date.now()
  const { recent, tools } = await prepareHistory(url, input, now, signal, e => events.push(e))
  assert.equal(recent.length, 30)
  assert.equal(recent.at(-1).ref, '#1')
  assert.ok(recent.every(row => Array.from(row.text).length === 100 && row.text.endsWith('🍜') && row.text_truncated))
  assert.equal(events.some(e => e.phase === 'mcp'), false)
  const [, member, detail] = tools
  assert.equal('account_ref' in member.parameters.properties, false)
  await assert.rejects(member.execute({ group_id: 'another@chatroom' }, signal), /当前/)
  await assert.rejects(detail.execute({ message_id: '#31' }, signal), /序号/)
  await assert.rejects(member.execute({ start_ms: 1 }, signal), /一年/)
  assert.equal(calls.length, 1)
  const ordinary = await member.execute({ member_id: input.memberId }, signal)
  assert.equal(ordinary.items[0].text_truncated, true)
  const days = (now - calls.at(-1).params.startSeconds * 1000) / 86_400_000
  assert.ok(days > 27 && days < 32)
  const page = await member.execute({ member_id: input.memberId, start_ms: now - 604800000 }, signal)
  assert.equal(page.items[0].ref, '#1')
  assert.equal(calls.at(-1).params.memberId, input.memberId)
  const result = await detail.execute({ message_id: '#1' }, signal)
  assert.equal(result.item.text_truncated, undefined)
  assert.ok(result.item.text.endsWith('素菜'))
  assert.equal(calls.at(-1).group, input.groupId)
  const raw = events.find(e => e.phase === 'context_query' && e.comparison)
  assert.equal(raw.details.items.length, 41)
  assert.equal(recent.at(-1).messageId, undefined)
  assert.ok(events.some(e => e.phase === 'mcp' && e.details.message_id === raw.details.items[0].messageId))
})

test('same 50 chat messages through each history tool keep the raw trace and shrink the model payload', async t => {
  const now = Date.now()
  const records = Array.from({ length: 50 }, (_, index) => ({
    messageId: 'message_0:' + (index + 1), text: '周六聚餐，记得确认素菜🍜 ' + index,
    timestampMs: now - 5000 - index * 1000,
    sender: {
      username: input.memberId, display_name: input.memberName, original_name: input.memberName,
      group_nickname: input.memberName, remark: input.memberName, wechat_id: 'alias-fixture',
      avatar_url: 'https://example.invalid/' + 'a'.repeat(96),
    },
    kind: 'text', type_code: 1, direction: 'in', message_label: null, is_system_notice: false,
    mentioned_user_ids: [], quotes: [], forwarded: [], file_name: null, link: null,
  }))
  const { url, calls } = await fixture(t, records)
  const events = []
  const { signal } = new AbortController()
  const { recent, tools } = await prepareHistory(url, input, now, signal, e => events.push(e))
  const chars = value => [...JSON.stringify(value)].length
  const context = events.find(e => e.phase === 'context_query' && e.comparison)
  assert.equal(calls[0].params.limit, 100)
  assert.deepEqual(context.comparison, { before: chars(context.details.items), after: chars(recent) })
  assert.equal(recent.length, 50)
  assert.ok(recent.every(row => row.sender.includes('提问者')))
  assert.doesNotMatch(JSON.stringify(recent), /avatar_url|message_0:|alias-fixture/)
  for (const tool of tools.slice(0, 2)) {
    const args = tool === tools[1] ? { member_id: input.memberId } : {}
    const page = await tool.execute(args, signal)
    const raw = events.at(-1)
    assert.equal(raw.phase, 'mcp')
    assert.equal(raw.details.items.length, 50)
    assert.equal(calls.at(-1).params.limit, 50)
    assert.equal(raw.details.items[0].sender.avatar_url, records[0].sender.avatar_url)
    assert.equal(raw.details.items[0].ref, undefined)
    assert.deepEqual(raw.comparison, { before: chars(raw.details), after: chars(page) })
    assert.ok(raw.comparison.after < raw.comparison.before)
    assert.equal(page.has_more, true)
    assert.ok(page.next_cursor)
    assert.equal(page.next_cursor, raw.details.next_cursor)
    assert.deepEqual(page.items.map(row => row.text), records.map(row => row.text))
    assert.equal(page.items[0].ref, '#1')
    assert.doesNotMatch(JSON.stringify(page), /avatar_url|message_0:|alias-fixture|text_truncated|account_ref/)
    if (args.member_id) {
      assert.equal(page.member.member_id, input.memberId)
      assert.match(page.member.name, /提问者/)
      assert.ok(page.items.every(row => !row.sender))
    }
    t.diagnostic(`${tool.name}: ${raw.comparison.before} → ${raw.comparison.after} JSON characters`)
  }
})

test('owner starts an independent simulation, receives incremental snapshots, and cancels a pending turn', async t => {
  const { url } = await fixture(t)
  const directory = await mkdtemp(join(tmpdir(), 'agent-runs-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const ctx = { agentDefaultModel: { currentSelection: () => null } }
  const runs = new AgentRuns(ctx, join(directory, 'skills'))
  const handler = createWorkbenchRoute({ status: () => ({ status: 'running', url }) }, runs)
  const server = createServer((req, res) => handler(req, res, { principal: { kind: 'owner' } }))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { runs.clear(); server.close() })
  const base = 'http://127.0.0.1:' + server.address().port + '/wechat-workbench/agent/runs'
  const start = (args, suffix = '') => fetch(base + suffix, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Wechat-Workbench': '1' },
    body: JSON.stringify(args),
  })
  assert.equal((await start({ ...input, text: ' ' })).status, 400)
  const first = await start(input)
  assert.equal(first.status, 202)
  const { runId } = await first.json()
  assert.match(runId, /^[a-f0-9]{32}$/)
  async function wait(id) {
    for (let i = 0; i < 100; i++) {
      const state = await (await fetch(base + '/' + id)).json()
      if (state.status !== 'running') return state
      await delay(20)
    }
    assert.fail('simulation did not settle')
  }
  const snapshot = await wait(runId)
  assert.equal(snapshot.status, 'failed')
  assert.match(snapshot.error, /模型/)
  assert.equal(snapshot.queried, false)
  assert.ok(snapshot.events.some(e => e.phase === 'skills' && e.details.length === 1))
  const after = snapshot.events.at(-1).seq
  assert.deepEqual((await (await fetch(base + '/' + runId + '?after=' + after)).json()).events, [])
  const refresh = () => fetch(base.replace(/runs$/, 'skills/refresh'), {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Wechat-Workbench': '1' }, body: '{}',
  })
  assert.equal((await (await refresh()).json()).skills.length, 1)
  const next = await (await start(input)).json()
  assert.equal((await start({}, '/' + next.runId + '/cancel')).status, 200)
  assert.equal((await wait(next.runId)).status, 'cancelled')
  await rm(join(directory, 'skills', 'member-review', 'SKILL.md'))
  assert.deepEqual((await (await refresh()).json()).skills, [])
  const fallback = await wait((await (await start(input)).json()).runId)
  assert.equal(fallback.status, 'completed')
  assert.match(fallback.reply, /技能/)
  assert.equal(fallback.queried, false)
})
