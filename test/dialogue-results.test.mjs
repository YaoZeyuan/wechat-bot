import assert from 'node:assert/strict'
import test from 'node:test'
import { DialogueResults } from '../dist/agent/dialogue-results.js'

test('dialogue spills over 10,000 characters and charges each read to the same budget', async t => {
  const events = []
  const results = new DialogueResults(event => events.push(event), [])
  t.after(() => results.dispose())
  const signal = AbortSignal.timeout(5000)
  const exact = '汉'.repeat(10_000)
  results.begin()
  assert.equal(await results.deliver(exact, signal), exact)
  results.begin()
  const id = JSON.parse(await results.deliver('🍀'.repeat(10_001), signal))
  assert.equal(id.total_chars, 10_001)
  assert.equal(id.next_offset, 0)
  assert.ok(id.preview.length < 1000)
  assert.ok(!JSON.stringify(id).includes('wechat-bot-dialogue-'))
  const read = async (offset, limit) => {
    results.begin()
    const page = await results.reader.execute({ result_id: id.result_id, offset, limit }, signal)
    return JSON.parse(await results.deliver(JSON.stringify(page), signal))
  }
  assert.equal((await read(9999, 4)).text, '🍀🍀')
  assert.equal((await read(0, 4000)).next_offset, 4000)
  assert.equal((await read(4000, 4000)).next_offset, 8000)
  assert.equal((await read(8000, 4000)).next_offset, null)
  await assert.rejects(results.deliver(exact, signal), /剩余阅读预算/)
  await assert.rejects(results.reader.execute({ result_id: '../secret' }, signal), /本轮/)
  assert.ok(events.some(event => event.details.resultId === id.result_id))
  await results.dispose()
  await assert.rejects(results.reader.execute({ result_id: id.result_id }, signal), /本轮/)
})

test('dialogue stops repeatedly calling tools even for empty results', () => {
  const results = new DialogueResults(() => {}, [])
  for (let i = 0; i < 16; i++) results.begin()
  assert.throws(() => results.begin(), /达到查询预算/)
})
