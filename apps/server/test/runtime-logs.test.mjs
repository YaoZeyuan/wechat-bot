import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import test from 'node:test'
import { BatchedRuntimeLog } from '../dist/runtime-logs.js'

async function fixture(t, size, interval) {
  const parent = await mkdtemp(join(tmpdir(), 'wechat-bot-logs-test-'))
  const logPath = join(parent, 'logs', 'server.log')
  const logger = new BatchedRuntimeLog(logPath, size, interval)
  t.after(async () => {
    await logger.close()
    await rm(logPath, { force: true })
    const { rmdir } = await import('node:fs/promises')
    await rmdir(join(parent, 'logs'))
    await rmdir(parent)
  })
  return { logPath, logger }
}

async function written(logPath, expectedSize) {
  const deadline = Date.now() + 2500
  do {
    const content = await readFile(logPath, 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error
      return ''
    })
    const rows = content.split('\n').filter(Boolean)
    if (rows.length >= expectedSize) return rows.map(row => JSON.parse(row).id)
    await wait(20)
  } while (Date.now() < deadline)
  assert.fail('buffered log file did not contain expected rows')
}

test('batches at the count threshold and flushes the remaining record on exit', async t => {
  const { logger, logPath } = await fixture(t, 2, 5000)
  logger.record({ id: 'one' })
  await assert.rejects(readFile(logPath), { code: 'ENOENT' })
  logger.record({ id: 'two' })
  assert.deepEqual(await written(logPath, 2), ['one', 'two'])
  logger.record({ id: 'three' })
  await logger.close()
  assert.deepEqual(await written(logPath, 3), ['one', 'two', 'three'])
})

test('flushes a partial batch when its timer expires', async t => {
  const { logger, logPath } = await fixture(t, 1000, 25)
  logger.record({ id: 'timer' })
  assert.deepEqual(await written(logPath, 1), ['timer'])
})
