// Private fork for the IPC integration test. No real accounts, plugins or network.
import { LetterService } from '../../apps/server/dist/letter/tasks.js'

const accountRef = 'c'.repeat(24)
const owner = 'fake-owner'
const friend = 'fake-private-id'
const me = { original_name: '我' }
const profile = { original_name: '四月天', remark: '小花' }
const reader = {
  accountRef,
  ownerUsername: () => owner,
  conversations: () => ({ items: [{ id: friend, name: '小花', kind: 'private' }], has_more: false }),
  contacts: ids => new Map(ids.map(id => [id, id === friend ? profile : me])),
  history: (session, options) => {
    if (session !== friend) throw new Error('越界读取')
    if (options.after || options.before) return { items: [], positions: [], has_more: false }
    const message = { messageId: 'message_0:7', timestampMs: new Date(2024, 0, 16).getTime(), direction: 'out',
      kind: 'text', text: '花苞还在，这回我会等它开。', sender: { username: owner }, quotes: [], mentioned_user_ids: [] }
    const last = [7n, 7n, 'message_0']
    return { items: [message], positions: [last], last, has_more: false }
  },
}
const service = new LetterService({ dataDir: process.argv[2] }, { selected: () => reader })
service.onModuleInit()
process.once('disconnect', () => void service.onModuleDestroy())
process.send({ ready: true })
