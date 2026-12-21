import { createServer } from 'node:http'

export const accountRef = '1'.repeat(24)
export const groupId = 'fixture@chatroom'
export const memberId = 'member-1'
export const otherId = 'member-2'

export function readerFixture(calls) {
  const rows = [
    { messageId: 'one', timestampMs: Date.now() - 1000, sender: { username: memberId }, kind: 'link',
      text: '不应进入模型的摘要', link: { title: '卡片标题', description: '摘要', url: 'https://example.invalid' } },
    { messageId: 'two', timestampMs: Date.now() - 2000, sender: { username: otherId }, kind: 'emoji', text: '[表情]' },
    { messageId: 'three', timestampMs: Date.now() - 3000, sender: { username: memberId }, kind: 'text', text: '历史证据' },
  ]

  async function fetchImpl(url, options) {
    if (url.pathname === '/api/reader/local-accounts') return Response.json({ selected: { account_ref: accountRef, wechat_id: 'fixture-account' } })
    if (url.pathname === '/api/reader/history/conversations') {
      const q = url.searchParams.get('q') || ''
      return Response.json({ items: ['合成群', groupId].some(value => value.includes(q)) ? [{ id: groupId, name: '合成群' }] : [] })
    }
    if (url.pathname === '/api/reader/monitored-groups/' + encodeURIComponent(groupId) + '/members') {
      return Response.json([{ id: memberId, name: '一号' }, { id: otherId, name: '二号' }])
    }
    if (url.pathname !== '/mcp' || options.method !== 'POST') return new Response(null, { status: 404 })
    const request = JSON.parse(options.body)
    const respond = result => Response.json({ jsonrpc: '2.0', id: request.id, result })
    switch (request.method) {
      case 'initialize': return respond({ protocolVersion: '2025-11-25', capabilities: { tools: {} } })
      case 'notifications/initialized': return new Response(null, { status: 202 })
      case 'tools/list': return respond({ tools: [{ name: 'query_group_history' }, { name: 'query_group_member_history' }] })
      case 'tools/call': {
        const { name, arguments: args } = request.params
        calls?.push({ name, ...args })
        if (args.account_ref !== accountRef || args.group_id !== groupId) {
          return respond({ isError: true, content: [{ type: 'text', text: '409 账号或群变化' }] })
        }
        const candidates = rows.filter(row => (!args.member_id || row.sender.username === args.member_id)
          && row.timestampMs >= (args.start_ms ?? 0) && row.timestampMs < (args.end_ms ?? Infinity))
        const offset = Number(args.cursor || 0)
        const next = offset + (args.limit ?? 50)
        return respond({ structuredContent: {
          account_ref: accountRef, items: candidates.slice(offset, next),
          has_more: next < candidates.length, next_cursor: next < candidates.length ? String(next) : null,
        } })
      }
      default: throw new Error(`Unexpected fixture request: ${request.method}`)
    }
  }

  return fetchImpl
}

// Use the same synthetic data for unit tests and the DSH Web launcher.
export function createFixtureServer() {
  const fixture = readerFixture()
  return createServer(async (request, response) => {
    try {
      const host = '127.0.0.1:' + request.socket.localPort
      if (request.headers.host !== host || request.headers.origin) return response.writeHead(403).end()
      const chunks = []
      let bytes = 0
      for await (const chunk of request) {
        bytes += chunk.byteLength
        if (bytes > 65536) return response.writeHead(413).end()
        chunks.push(chunk)
      }
      const result = await fixture(new URL(request.url, 'http://' + host), {
        method: request.method, body: Buffer.concat(chunks).toString('utf8'),
      })
      response.writeHead(result.status, Object.fromEntries(result.headers))
      response.end(await result.text())
    } catch {
      response.writeHead(400).end()
    }
  })
}

if (import.meta.main) {
  const port = Number(process.argv[2] ?? 8149)
  createFixtureServer().listen(port, '127.0.0.1', () => console.log('合成群服务已启动，端口 ' + port))
}
