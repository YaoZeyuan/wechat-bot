import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { WorkbenchService } from '../dist/service.js'

const fakeService = `
  import { appendFileSync } from 'node:fs'
  import { createServer } from 'node:http'
  import { join } from 'node:path'
  const dataDir = process.env.WECHAT_BOT_DATA_DIR
  appendFileSync(join(dataDir, 'launches'), 'launch\\n')
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'application/json')
    if (request.url === '/crash') {
      response.end('{}', () => process.exit(3))
    } else if (request.url === '/agent-fixture') {
      const id = 'a'.repeat(32)
      function result(message) {
        if (message?.type !== 'wechat-bot:agent-result' || message.id !== id) return
        process.off('message', result)
        response.end(JSON.stringify(message))
      }
      process.on('message', result)
      response.once('close', () => process.off('message', result))
      process.send({ type: 'wechat-bot:agent-request', id, input: {
        accountRef: 'b'.repeat(24), groupId: 'fixture@chatroom', text: '有几条消息？',
        base: 'http://unexpected.invalid'
      } })
    } else {
      response.end(JSON.stringify({ ok: true, runtime: 'node', database: dataDir }))
    }
  })
  function start() {
    server.listen(Number(process.env.WECHAT_BOT_PORT), '127.0.0.1', () => {
      process.send({ type: 'ready', port: server.address().port })
    })
  }
  function stop() {
    appendFileSync(join(dataDir, 'launches'), 'shutdown\\n')
    if (server.listening) server.close(() => process.exit(0))
    else process.exit(0)
  }
  server.on('error', error => {
    process.send({ type: 'error', code: error.code }, () => process.exit(1))
  })
  process.on('message', message => {
    if (message?.type === 'shutdown') stop()
  })
  process.on('disconnect', stop)
  if (import.meta.url.includes('delayed')) setTimeout(start, 10000)
  else start()
`

async function fixture(t, delayed = false, agentReply) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-workbench-supervisor-'))
  const webDist = join(root, 'web')
  const dataDir = join(root, 'data')
  const entry = join(root, delayed ? 'delayed.mjs' : 'service.mjs')
  await mkdir(webDist)
  await Promise.all([writeFile(entry, fakeService), writeFile(join(webDist, 'index.html'), '<title>fixture</title>')])
  const options = { entry, webDist, dataDir, startupMs: 5000, shutdownMs: 1000, agentReply }
  const service = new WorkbenchService(options)
  const launches = join(dataDir, 'launches')
  t.after(async () => {
    await service.dispose()
    await rm(root, { recursive: true, force: true })
  })
  return { service, launches, options }
}

async function until(check, timeout = 4000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (await check()) return
    await delay(20)
  }
  assert.fail('未观察到预期的服务状态')
}

function processStatus(pid) {
  try { process.kill(pid, 0); return 'running' } catch (error) { return error.code }
}

test('starts disabled, checks the managed listener and serializes repeated starts', async t => {
  const { service, launches } = await fixture(t)
  assert.deepEqual(service.status(), { status: 'stopped', requestedPort: 8000, checks: { listenerReady: false } })
  await assert.rejects(readFile(launches), { code: 'ENOENT' })
  const [first, second] = await Promise.all([service.start(0), service.start(0)])
  assert.equal(first.status, 'running', first.error)
  assert.deepEqual(first, second)
  assert.equal(first.checks.listenerReady, true)
  assert.match(first.url, /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.equal(await readFile(launches, 'utf8'), 'launch\n')
  assert.equal((await service.stop()).status, 'stopped')
  assert.equal(await readFile(launches, 'utf8'), 'launch\nshutdown\n')
  await assert.rejects(fetch(first.url))
})

test('the managed child uses the supervisor IPC to get a reply against its own workbench', async t => {
  const seen = []
  const { service } = await fixture(t, false, async (base, input, signal) => {
    seen.push({ base, input, aborted: signal.aborted })
    return '本群有 3 条。'
  })
  const snapshot = await service.start(0)
  assert.equal(snapshot.status, 'running', snapshot.error)
  const response = await fetch(snapshot.url + '/agent-fixture', { signal: AbortSignal.timeout(5000) })
  assert.deepEqual(await response.json(), { type: 'wechat-bot:agent-result', id: 'a'.repeat(32), reply: '本群有 3 条。' })
  assert.deepEqual(seen.map(({ base, input, aborted }) => [base, input.text, aborted]),
    [[snapshot.url, '有几条消息？', false]])
})

test('reports an occupied port without reusing or stopping its listener', async t => {
  const { service } = await fixture(t)
  const incumbent = createServer((_request, response) => response.end('existing listener'))
  incumbent.listen(0, '127.0.0.1')
  await once(incumbent, 'listening')
  t.after(() => new Promise(resolve => incumbent.close(resolve)))
  const { port } = incumbent.address()
  const snapshot = await service.start(port)
  assert.equal(snapshot.status, 'failed')
  assert.equal(snapshot.url, undefined)
  assert.match(snapshot.error, new RegExp(`端口 ${port} 已被占用`))
  assert.equal((await service.stop()).status, 'stopped')
  assert.equal(await (await fetch(`http://127.0.0.1:${port}`)).text(), 'existing listener')
})

test('distinguishes startup prerequisites with the failing path and filesystem code', async t => {
  const { options } = await fixture(t)
  const missingEntry = options.entry + '.missing'
  const missingWeb = options.webDist + '.missing'
  const cases = [
    {
      name: 'missing service entry',
      overrides: { entry: missingEntry },
      message: /^无法读取服务入口/,
      path: missingEntry,
      code: /\bENOENT\b/,
    },
    {
      name: 'missing workbench page',
      overrides: { webDist: missingWeb },
      message: /^无法读取工作台页面/,
      path: join(missingWeb, 'index.html'),
      code: /\bENOENT\b/,
    },
    {
      name: 'data directory points to a file',
      overrides: { dataDir: options.entry },
      message: /^无法创建工作台数据目录/,
      path: options.entry,
      code: /\b(?:EEXIST|ENOTDIR)\b/,
    },
  ]
  for (const { name, overrides, message, path, code } of cases) {
    await t.test(name, async scenario => {
      const service = new WorkbenchService({ ...options, ...overrides })
      scenario.after(() => service.dispose())
      const snapshot = await service.start(0)
      assert.equal(snapshot.status, 'failed')
      assert.equal(snapshot.checks.listenerReady, false)
      assert.match(snapshot.error, message)
      assert.ok(snapshot.error.includes(path), snapshot.error)
      assert.match(snapshot.error, code)
    })
  }
})

test('an early child failure reports the exit and Node error code without leaking stderr', async t => {
  const { service, options } = await fixture(t)
  await writeFile(options.entry, `
    console.error('sensitive startup details')
    await import('./missing-module.mjs')
  `)
  assert.equal((await service.start(0)).status, 'failed')
  const logs = await service.logs()
  assert.match(logs.items[0].message, /退出码 1.*ERR_MODULE_NOT_FOUND/)
  assert.doesNotMatch(JSON.stringify(logs), /sensitive|missing-module/)
  await service.stop()
  assert.ok((await service.logs()).items.some(item => item.level === 'error'))
})

test('unload interrupts a startup in progress and prevents subsequent starts', async t => {
  const { service, launches } = await fixture(t, true)
  const starting = service.start(0)
  await until(async () => (await readFile(launches, 'utf8').catch(() => '')) === 'launch\n')
  assert.equal(service.status().status, 'starting')
  assert.equal((await service.dispose()).status, 'stopped')
  assert.equal((await starting).status, 'stopped')
  await assert.rejects(service.start(0), /已卸载/)
})

test('clears readiness after an unexpected exit and allows another start', async t => {
  const { service } = await fixture(t)
  const first = await service.start(0)
  assert.equal(first.status, 'running', first.error)
  await fetch(`${first.url}/crash`).catch(() => undefined)
  await until(() => service.status().status === 'failed')
  assert.equal(service.status().checks.listenerReady, false)
  assert.equal(service.status().url, undefined)
  const restarted = await service.start(0)
  assert.equal(restarted.status, 'running', restarted.error)
})

test('locks the same data directory across supervisors and releases it on owned child exit', async t => {
  const { service, launches, options } = await fixture(t)
  const competing = new WorkbenchService(options)
  t.after(() => competing.dispose())
  const first = await service.start(0)
  assert.equal(first.status, 'running', first.error)
  const blocked = await competing.start(0)
  assert.equal(blocked.status, 'failed')
  assert.match(blocked.error, /数据目录已由另一个微信工作台使用/)
  assert.equal(await readFile(launches, 'utf8'), 'launch\n')

  await service.stop()
  const second = await competing.start(0)
  assert.equal(second.status, 'running', second.error)
  await competing.stop()
  assert.equal(await readFile(launches, 'utf8'), 'launch\nshutdown\nlaunch\nshutdown\n')
})

const backendEntry = new URL('../apps/server/dist/main.js', import.meta.url)
test('an abrupt supervisor exit closes the actual backend listener and releases the same port', {
  skip: existsSync(backendEntry) ? false : 'Build the workspace server to run this integration test.',
}, async t => {
  let supervisor, closed, backendPidFile, connection
  let released = false
  t.after(async () => {
    connection?.destroy()
    if (supervisor?.exitCode === null && supervisor.signalCode === null) supervisor.kill('SIGKILL')
    await closed
    if (!released && backendPidFile) {
      const pid = Number(await readFile(backendPidFile, 'utf8').catch(() => ''))
      if (Number.isInteger(pid) && pid > 0) {
        try { process.kill(pid, 'SIGKILL') } catch (error) { if (error.code !== 'ESRCH') throw error }
      }
    }
  })

  const { service, options, launches } = await fixture(t)
  const root = dirname(options.entry)
  const entry = join(root, 'supervisor.mjs')
  const backend = join(root, 'backend.mjs')
  backendPidFile = join(root, 'backend.pid')
  const serviceModule = new URL('../dist/service.js', import.meta.url).href
  await Promise.all([writeFile(entry, `
    import { WorkbenchService } from ${JSON.stringify(serviceModule)}
    const service = new WorkbenchService(JSON.parse(process.argv[2]))
    process.send(await service.start(0))
  `), writeFile(backend, `
    import { writeFileSync } from 'node:fs'
    writeFileSync(${JSON.stringify(backendPidFile)}, String(process.pid))
    process.argv[1] = ${JSON.stringify(fileURLToPath(backendEntry))}
    await import(${JSON.stringify(backendEntry.href)})
  `)])
  supervisor = fork(entry, [JSON.stringify({ ...options, entry: backend, startupMs: 15000 })], {
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    env: { ...process.env, WECHAT_DATA_DIR: join(root, 'empty-wechat') },
  })
  closed = once(supervisor, 'close')
  const [running] = await once(supervisor, 'message', { signal: AbortSignal.timeout(16000) })
  assert.equal(running.status, 'running', running.error)
  const port = Number(new URL(running.url).port)
  const backendPid = Number(await readFile(backendPidFile, 'utf8'))

  connection = createConnection({ host: '127.0.0.1', port })
  let connectionClosed = false
  connection.once('close', () => { connectionClosed = true })
  connection.on('error', () => {})
  await once(connection, 'connect', { signal: AbortSignal.timeout(2000) })
  connection.write('GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\n')

  // Exercise the parent-loss path without invoking the supervisor's normal dispose().
  assert.equal(supervisor.kill('SIGKILL'), true)
  await closed
  await until(() => connectionClosed, 8000)
  if (process.platform === 'win32') await until(() => processStatus(backendPid) === 'ESRCH', 8000)
  released = true
  const restarted = await service.start(port)
  assert.equal(restarted.status, 'running', restarted.error)
  assert.equal(restarted.url, running.url)
  assert.equal(await readFile(launches, 'utf8'), 'launch\n')
})
