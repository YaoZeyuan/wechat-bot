import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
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
async function fixture(t, records, picture) {
  const calls = []
  const reader = {
    accountRef: input.accountRef,
    history(group, params) {
      calls.push({ group, params })
      const count = params.message || params.memberId ? 1 : 41
      if (records && params.message) {
        const index = records.findIndex(item => item.messageId === params.message.shard + ':' + params.message.localId)
        return { items: index < 0 ? [] : [records[index]], last: [BigInt(index), 1n, 'message_0'] }
      }
      if (records && (params.before || params.after)) {
        const index = Number((params.before ?? params.after)[0])
        const items = params.before ? records.slice(index + 1, index + 1 + params.limit)
          : records.slice(Math.max(0, index - params.limit), index).reverse()
        return { items }
      }
      const all = records ?? Array.from({ length: count }, (_, i) => ({
        messageId: 'message_0:' + (i + 1), text: '羊'.repeat(99) + '🍜' + '素菜',
        timestampMs: Date.now() - 2000 - i * 1000, sender: { username: 'member', display_name: '小李' },
        kind: 'text', type_code: 1, message_label: null,
      }))
      const offset = Number(params.before?.[0] ?? 0)
      const items = all.slice(offset, offset + params.limit)
      return { items, has_more: offset + items.length < all.length,
        last: [BigInt(offset + items.length), 1n, 'message_0'] }
    },
  }
  const mcp = new McpController({ currentUser: () => ({ account_ref: reader.accountRef }), selected: () => reader })
  const server = createServer(async (req, res) => {
    if (req.url.startsWith('/api/reader/recent/image?')) {
      const params = new URL(req.url, 'http://127.0.0.1').searchParams
      calls.push({ image: Object.fromEntries(params) })
      res.writeHead(picture ? 200 : 404, { 'Content-Type': 'image/png' })
      res.end(picture)
      return
    }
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
  const { recent, tools, loadEarlier } = await prepareHistory(url, input, now, signal, e => events.push(e))
  assert.equal(recent.length, 10)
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
  assert.equal(raw.details.items.length, 10)
  assert.equal((await loadEarlier(signal)).length, 20)
  assert.equal(calls.at(-1).params.limit, 90)
  assert.equal(recent.at(-1).messageId, undefined)
  assert.ok(events.some(e => e.phase === 'mcp' && e.details.message_id === raw.details.items[0].messageId))
})

test('verification anchors on the quoted message and never crosses the 100 surrounding row limit', async t => {
  const now = Date.now()
  const records = Array.from({ length: 155 }, (_, i) => ({
    messageId: 'message_0:' + (i + 1), timestampMs: now - i * 1000, kind: 'text',
    sender: { username: input.memberId, display_name: input.memberName }, text: String(i + 1),
  }))
  Object.assign(records[40], { kind: 'other', forwarded: [
    { sender: '小张', text: '这是真的吗', time: '09:17' },
    { sender: '小王', text: '转发的网页', time: '09:18', kind: 'link', url: 'https://example.org/news' },
  ] })
  const { url, calls } = await fixture(t, records)
  const signal = AbortSignal.timeout(5000)
  const events = []
  const prepare = quotedMessageId => prepareHistory(url, { ...input, quotedMessageId }, now, signal, e => events.push(e))
  const { recent, quote, tools, canVerifyMessage, loadEarlier } = await prepare('message_0:41')
  assert.equal(quote.text, '41')
  assert.equal(quote.forwarded[1].url, 'https://example.org/news')
  assert.equal(quote.forwarded[1].sender, '小王')
  assert.equal(loadEarlier, undefined)
  assert.deepEqual(recent.map(row => row.text), [
    '51', '50', '49', '48', '47', '46', '45', '44', '43', '42',
    '40', '39', '38', '37', '36', '35', '34', '33', '32', '31',
  ])
  assert.equal(canVerifyMessage(recent[0].ref), true)
  assert.equal(canVerifyMessage('#99'), false)
  assert.equal(events.find(e => e.comparison).details.item.messageId, 'message_0:41')
  assert.deepEqual(calls.map(c => c.params.limit), [1, 10, 10])
  const more = tools.find(tool => tool.name === 'query_verification_context')
  const context = [...recent]
  for (let i = 0; i < 4; i++) {
    const page = await more.execute({ limit: 300, message_id: 'message_0:3' }, signal)
    assert.equal(page.items.length, 20)
    assert.equal(page.has_more, i < 3)
    context.unshift(...page.items)
  }
  assert.equal(new Set(context.map(row => row.ref)).size, 100)
  assert.equal(context[0].text, '131')
  assert.ok(context.every(row => canVerifyMessage(row.ref)))
  const requests = calls.length
  assert.deepEqual(await more.execute({}, signal), { items: [], has_more: false })
  assert.equal(calls.length, requests)
  await assert.rejects(prepare('message_0:1000'), /未找到/)
})

test('direct verification starts with the most recent ten and can only page toward older messages', async t => {
  const records = Array.from({ length: 130 }, (_, i) => ({
    messageId: 'message_0:' + i, timestampMs: Date.now() - i * 1000, kind: 'text',
    sender: { username: input.memberId, display_name: input.memberName }, text: String(i),
  }))
  const { url, calls } = await fixture(t, records)
  const signal = AbortSignal.timeout(5000)
  const { recent, tools, canVerifyMessage } = await prepareHistory(url, input, Date.now(), signal, () => {})
  assert.equal(calls.length, 1)
  assert.equal(calls[0].params.limit, 10)
  assert.equal(recent[0].text, '9')
  assert.equal(recent.at(-1).text, '0')
  const more = tools.find(tool => tool.name === 'query_verification_context')
  const rows = [...recent]
  let page
  do {
    page = await more.execute({}, signal)
    rows.unshift(...page.items)
  } while (page.has_more)
  assert.equal(rows.length, 100)
  assert.equal(rows[0].text, '99')
  assert.equal(canVerifyMessage(rows[0].ref), true)
  assert.equal(canVerifyMessage('#101'), false)
})

test('single article and multi-article cards keep the public URLs without cover artwork', async t => {
  const now = Date.now()
  const row = {
    messageId: 'message_0:72', timestampMs: now - 1000, kind: 'link', text: '公告',
    sender: { username: input.memberId, display_name: input.memberName },
    link: { title: '公告', url: 'https://example.org/public', cover: 'cover-only' },
    articles: [{ title: '公告详细说明', url: 'https://example.org/details', cover: 'cover-only' }],
  }
  const { url } = await fixture(t, [row])
  const { quote, recent } = await prepareHistory(url, { ...input, quotedMessageId: row.messageId },
    now, AbortSignal.timeout(5000), () => {})
  assert.equal(quote.url, row.link.url)
  assert.equal(quote.articles[0].url, row.articles[0].url)
  assert.doesNotMatch(JSON.stringify(quote), /cover-only/)
  assert.deepEqual(recent, [])
})

test('a quote resolves local image bytes in the bound group, with a text-only fallback when missing', async t => {
  const now = Date.now()
  const image = Buffer.from('local-test-image')
  const row = {
    messageId: 'message_0:42', timestampMs: now - 1000, kind: 'other', type_code: 3, text: '',
    sender: { username: input.memberId, display_name: input.memberName }, message_label: '图片',
  }
  for (const picture of [image, undefined]) {
    const { url, calls } = await fixture(t, [row], picture)
    const events = []
    const prepared = await prepareHistory(url, { ...input, quotedMessageId: row.messageId },
      now, AbortSignal.timeout(5000), event => events.push(event))
    assert.equal(prepared.quote.type, 'image')
    assert.equal(prepared.image?.mediaType, picture ? 'image/png' : undefined)
    assert.deepEqual(prepared.image?.data, picture)
    assert.deepEqual(calls.at(-1).image, {
      account_ref: input.accountRef, session_id: input.groupId, message_id: row.messageId,
    })
    assert.doesNotMatch(JSON.stringify(events), /local-test-image|ImxvY2Fs|type":"Buffer"/)
  }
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
  const { url, calls } = await fixture(t, [...records, { ...records.at(-1), messageId: 'message_0:51' }])
  const events = []
  const { signal } = new AbortController()
  const { recent, tools } = await prepareHistory(url, input, now, signal, e => events.push(e))
  const chars = value => [...JSON.stringify(value)].length
  const context = events.find(e => e.phase === 'context_query' && e.comparison)
  assert.equal(calls[0].params.limit, 10)
  assert.deepEqual(context.comparison, { before: chars(context.details.items), after: chars(recent) })
  assert.equal(recent.length, 10)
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

test('an existing skill directory gets verification once and retains custom instructions', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'verification-upgrade-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, 'review'))
  const original = '---\nname: 个人回顾\ndescription: 仅限本人\n---\n我修改的说明'
  await writeFile(join(dir, 'review', 'SKILL.md'), original)
  const runs = new AgentRuns({}, dir)
  const result = await runs.refresh()
  assert.deepEqual(result.skills.map(s => s.name).sort(), ['个人回顾', '查证', '自由对话'].sort())
  const file = join(dir, 'verification', 'SKILL.md')
  const edited = (await readFile(file, 'utf8')) + '\n一条本地规则'
  await writeFile(file, edited)
  await runs.refresh()
  assert.equal(await readFile(file, 'utf8'), edited)
  assert.equal(await readFile(join(dir, 'review', 'SKILL.md'), 'utf8'), original)
  assert.throws(() => runs.start('http://127.0.0.1:1', { ...input, quotedMessageId: '../message' }), /引用/)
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
  assert.ok(snapshot.events.some(e => e.phase === 'skills' && e.details.length === 3))
  const after = snapshot.events.at(-1).seq
  assert.deepEqual((await (await fetch(base + '/' + runId + '?after=' + after)).json()).events, [])
  const refresh = () => fetch(base.replace(/runs$/, 'skills/refresh'), {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Wechat-Workbench': '1' }, body: '{}',
  })
  const catalog = (await (await refresh()).json()).skills
  assert.equal(catalog.length, 3)
  assert.ok(catalog.some(skill => skill.name === '查证'))
  const next = await (await start(input)).json()
  assert.equal((await start({}, '/' + next.runId + '/cancel')).status, 200)
  assert.equal((await wait(next.runId)).status, 'cancelled')
  await rm(join(directory, 'skills', 'member-review', 'SKILL.md'))
  await rm(join(directory, 'skills', 'verification', 'SKILL.md'))
  await rm(join(directory, 'skills', 'free-dialogue', 'SKILL.md'))
  assert.deepEqual((await (await refresh()).json()).skills, [])
  const fallback = await wait((await (await start(input)).json()).runId)
  assert.equal(fallback.status, 'completed')
  assert.match(fallback.reply, /技能/)
  assert.equal(fallback.queried, false)
})
