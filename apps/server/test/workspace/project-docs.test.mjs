import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { test } from 'node:test'

const grant = 'c'.repeat(64)
const modulePath = new URL('../../dist/workspace/project-docs.js', import.meta.url).href
const fixture = `
  import assert from 'node:assert/strict'
  import childProcess from 'node:child_process'
  import { EventEmitter } from 'node:events'
  import { syncBuiltinESMExports } from 'node:module'

  const launches = []
  let failed = false
  childProcess.spawn = (...args) => {
    launches.push(args)
    const child = new EventEmitter()
    child.unref = () => {}
    queueMicrotask(() => failed ? child.emit('error', new Error('launcher not found')) : child.emit('spawn'))
    return child
  }
  syncBuiltinESMExports()

  const { ProjectDocsController } = await import(${JSON.stringify(modulePath)})
  const controller = new ProjectDocsController()
  const grant = ${JSON.stringify(grant)}
  const request = (origin) => ({
    get: name => name === 'host' ? '127.0.0.1:8000' : origin,
    body: { url: 'https://fixture.invalid/' },
    query: { url: 'https://fixture.invalid/' },
  })
  for (const [action, expectedUrl] of [
    [controller.open.bind(controller), 'https://wechat-bot.yaozeyuan.online/'],
    [controller.openChatHistory.bind(controller), 'https://kf.qq.com/faq/161224mmmUju161224A3UVrE.html'],
  ]) {
    await assert.rejects(action(grant, request('http://127.0.0.1:8001')), { status: 403 })
    await assert.rejects(action(grant, request()), { status: 403 })
    await assert.rejects(action('0'.repeat(64), request('http://127.0.0.1:8000')), { status: 403 })
    assert.deepEqual(launches, [])
    await action(grant, request('http://127.0.0.1:8000'))
    assert.equal(launches.length, 1)
    const [command, args, options] = launches.pop()
    assert.equal(command, { win32: 'rundll32.exe', darwin: 'open', linux: 'xdg-open' }[process.platform])
    assert.deepEqual(args, [...(process.platform === 'win32' ? ['url.dll,FileProtocolHandler'] : []), expectedUrl])
    assert.deepEqual(options, { detached: true, stdio: 'ignore', windowsHide: true })
  }
  failed = true
  await assert.rejects(controller.open(grant, request('http://127.0.0.1:8000')), { status: 502 })
  await assert.rejects(controller.openChatHistory(grant, request('http://127.0.0.1:8000')), { status: 502 })
  process.disconnect()
`

test('the DSH docs endpoints launch only their fixed URLs after a same-origin authenticated request', async () => {
  const worker = fork('ignored', [], {
    execArgv: ['--input-type=module', '--eval', fixture],
    env: { ...process.env, WECHAT_BOT_DSH_SAVE_GRANT: grant },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    timeout: 10_000,
  })
  let stderr = ''
  worker.stderr.setEncoding('utf8')
  worker.stderr.on('data', chunk => { stderr += chunk })
  const [code] = await once(worker, 'close')
  assert.equal(code, 0, stderr)
})
