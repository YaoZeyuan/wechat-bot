import assert from 'node:assert/strict'
import { HistoryClient } from '../dist/mcp.js'

export async function probe(address) {
  const client = new HistoryClient(address)
  const tools = await client.tools()
  for (const name of ['query_group_history', 'query_group_member_history']) {
    assert.ok(tools.some(tool => tool.name === name), `缺少历史工具 ${name}`)
  }
  const groups = await client.groups('')
  const group = groups.find(item => item.id === 'fixture@chatroom')
  assert.ok(group, '请先启动合成群服务')
  const binding = { groupId: group.id, accountRef: group.accountRef }
  const members = await client.members(binding)
  assert.ok(members.length >= 2)
  const cutoff = Date.now()
  const first = await client.history({ ...binding, endMs: cutoff, limit: 1 })
  assert.equal(first.items.length, 1)
  assert.ok(first.next_cursor)
  const second = await client.history({ ...binding, endMs: cutoff, limit: 1, cursor: first.next_cursor })
  assert.notEqual(first.items[0].messageId, second.items[0].messageId)
  const memberId = members[0].id
  const memberPage = await client.history({ ...binding, memberId, endMs: cutoff, limit: 5 })
  assert.ok(memberPage.items.length > 0 && memberPage.items.every(message => message.sender.username === memberId))
}

if (import.meta.main) {
  await probe(process.argv[2] || 'http://127.0.0.1:8149')
  console.log('MCP 验证通过，合成群的历史分页与成员筛选均可用。')
}
