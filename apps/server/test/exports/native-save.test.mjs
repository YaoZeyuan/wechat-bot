import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { on, once } from 'node:events'
import { test } from 'node:test'

const controllerPath = new URL('../../dist/exports/chat-exports.js', import.meta.url).href
const grant = 'c'.repeat(64)
const id = 'a'.repeat(32)
const account = 'b'.repeat(24)
const fixture = `
  import assert from 'node:assert/strict'
  import { EventEmitter } from 'node:events'
  import { ChatExportController } from ${JSON.stringify(controllerPath)}

  const grant = ${JSON.stringify(grant)}
  const body = ${JSON.stringify({ id, account_ref: account })}
  const origin = 'http://127.0.0.1:8000'
  const response = (page = origin) => Object.assign(new EventEmitter(), {
    req: { get: name => name === 'origin' ? page : '127.0.0.1:8000' },
    destroyed: false,
  })
  let reads = 0
  let status = 'queued'
  let format = 'html'
  const controller = new ChatExportController({
    detail(account, id) {
      reads++
      assert.equal(account, body.account_ref)
      assert.equal(id, body.id)
      return { status, format }
    },
    folderSource(account, id) {
      assert.equal(account, body.account_ref)
      assert.equal(id, body.id)
      return { id, filename: '合成目录', path: process.cwd() }
    },
  })
  await assert.rejects(controller.nativeSave(body, 'd'.repeat(64), response()), { status: 403 })
  await assert.rejects(controller.nativeSave(body, grant, response('http://127.0.0.1:9000')), { status: 403 })
  assert.equal(reads, 0)
  await assert.rejects(controller.nativeSave(body, grant, response()), { status: 409 })
  status = 'completed'

  const target = response()
  const saving = controller.nativeSave(body, grant, target)
  await assert.rejects(controller.nativeSave(body, grant, response()), { status: 409 })
  assert.deepEqual(await saving, { status: 'saved' })
  assert.equal(target.listenerCount('close'), 0)

  const closing = response()
  const cancelled = controller.nativeSave(body, grant, closing)
  closing.emit('close')
  await assert.rejects(cancelled, { status: 499 })
  assert.equal(closing.listenerCount('close'), 0)

  assert.deepEqual(await controller.nativeSave(body, grant, response()), { status: 'cancelled' })

  format = 'folder'
  assert.throws(() => controller.folder(body.id, body.account_ref, 'd'.repeat(64)), { status: 403 })
  assert.deepEqual(controller.folder(body.id, body.account_ref, grant), {
    id: body.id, filename: '合成目录', path: process.cwd(),
  })
  await assert.rejects(controller.nativeSave(body, grant, response()), { status: 502, message: /文件夹位置/ })
  await assert.rejects(controller.nativeSave(body, grant, response()), { status: 502, message: /不支持选择保存目录/ })
  assert.deepEqual(await controller.nativeSave(body, grant, response()), { status: 'saved', path: process.cwd() })
  process.send({ type: 'fixture-completed' }, () => process.disconnect())
`

test('native save authorizes the request, correlates the result and cleans up browser cancellation', async t => {
  const worker = spawn(process.execPath, ['--input-type=module', '--eval', fixture], {
    env: { ...process.env, WECHAT_BOT_DSH_SAVE_GRANT: grant },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    windowsHide: true,
  })
  let stderr = ''
  worker.stderr.setEncoding('utf8')
  worker.stderr.on('data', chunk => { stderr += chunk })
  const closed = once(worker, 'close')
  t.after(async () => {
    if (worker.exitCode === null && worker.signalCode === null) worker.kill()
    await closed
  })
  const inbox = on(worker, 'message', { signal: AbortSignal.timeout(12_000), close: ['disconnect'] })
  async function message(type) {
    const result = await inbox.next()
    assert.equal(result.done, false, stderr)
    const [payload] = result.value
    assert.equal(payload.type, type)
    return payload
  }

  const save = await message('wechat-native-save-request')
  assert.deepEqual(Object.keys(save).sort(), ['id', 'requestId', 'type'])
  assert.equal(save.id, id)
  assert.match(save.requestId, /^[a-f0-9]{32}$/)
  worker.send({ type: 'wechat-native-save-result', requestId: '0'.repeat(32), status: 'failed' })
  worker.send({ type: 'wechat-native-save-result', requestId: save.requestId, status: 'saved' })

  const cancel = await message('wechat-native-save-request')
  assert.notEqual(cancel.requestId, save.requestId)
  assert.deepEqual(await message('wechat-native-save-cancel'), {
    type: 'wechat-native-save-cancel', requestId: cancel.requestId,
  })
  const retry = await message('wechat-native-save-request')
  assert.notEqual(retry.requestId, cancel.requestId)
  worker.send({ type: 'wechat-native-save-result', requestId: retry.requestId, status: 'cancelled' })
  const badPath = await message('wechat-native-save-request')
  worker.send({ type: 'wechat-native-save-result', requestId: badPath.requestId, status: 'saved', path: '../relative' })
  const unsupported = await message('wechat-native-save-request')
  worker.send({ type: 'wechat-native-save-result', requestId: unsupported.requestId, status: 'failed', reason: 'directory-unavailable' })
  const folder = await message('wechat-native-save-request')
  worker.send({ type: 'wechat-native-save-result', requestId: folder.requestId, status: 'saved', path: process.cwd() })
  await message('fixture-completed')
  assert.equal((await closed)[0], 0, stderr)
})
