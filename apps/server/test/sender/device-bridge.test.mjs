import assert from 'node:assert/strict'
import test from 'node:test'
import { DeviceBridge } from '../../dist/sender/device-bridge.js'

const settings = { dataDir: 'isolated-fixture', port: 0 }
const fixtureExecutable = 'fixture-adb.exe'
const connectAddress = '[2001:db8::3]:7777'
const pairAddress = '[2001:db8::3]:5555'
const deviceList = `List of devices attached\r\n${connectAddress}\tdevice product:test model:Fixture transport_id:1\r\ninvalid\r\n`
const connectService = 'test-device'

function bridge(run) {
  return new DeviceBridge(settings, run, async () => fixtureExecutable)
}

test('lists connected devices, validates numeric addresses and handles restart', async () => {
  const commands = []
  const connection = bridge(async (adb, args, options) => {
    assert.equal(adb, fixtureExecutable)
    commands.push([args, options])
    if (args[0] === 'devices') return { code: 0, stdout: deviceList }
    if (args[0] === 'connect') return { code: 0, stdout: `already connected to ${connectAddress}\n` }
    // Older ADB servers may already have exited before kill-server.
    return { code: args[0] === 'kill-server' ? 1 : 0, stdout: '' }
  })
  const inventory = await connection.devices()
  assert.deepEqual(inventory, {
    adb: fixtureExecutable,
    devices: [{ serial: connectAddress, state: 'device', model: 'Fixture' }],
    ready: true,
    hint: '',
  })
  assert.deepEqual(await connection.status(), { connected: true })
  assert.throws(() => connection.connect({ address: 'device.example:7777' }), { status: 422 })
  assert.throws(() => connection.connect({ address: '127.0.0.1:65536' }), { status: 422 })
  assert.throws(() => connection.pair({ address: pairAddress, code: 'abcdef' }), { status: 422 })
  const paired = await connection.connect({ address: '2001:0db8:0000::03:07777' })
  assert.equal(paired.device?.serial, connectAddress)
  assert.deepEqual(commands[2], [['connect', connectAddress], { timeoutMs: 15000 }])
  assert.deepEqual(await connection.restart(), { connected: true })
  assert.deepEqual(commands.slice(-3).map(([args]) => args), [['kill-server'], ['start-server'], ['devices','-l']])
})

test('passes pairing material via standard input and selects the peer by exact advertised IP', async () => {
  let pair = false
  const connection = bridge(async (_adb, args, options) => {
    if (args[0] === 'pair') {
      pair = true
      assert.deepEqual(args, ['pair', pairAddress])
      assert.equal(options.input, '042314\n')
      return { code: 0, stdout: 'Enter pairing code: Successfully paired' }
    }
    if (args[0] === 'mdns') {
      return { code: 0, stdout: `List of discovered mdns services\nother _adb-tls-connect._tcp 192.0.2.1:1234\n${connectService} _adb-tls-connect._tcp. ${connectAddress}\n` }
    }
    assert.equal(args[0], 'devices')
    return { code: 0, stdout: deviceList }
  })
  const result = await connection.pair({ address: pairAddress, code: '042314' })
  assert.equal(pair, true)
  assert.equal(result.device?.serial, connectAddress)
  assert.equal(result.device_count, 1)
})

test('scopes a temporary QR session to its own pairing announcement', async () => {
  let id = ''
  let pairingVisible = false
  const connection = bridge(async (_adb, args, options) => {
    if (args[0] === 'mdns') {
      const pairing = pairingVisible ? `${id}\t_adb-tls-pairing._tcp\t${pairAddress}\n` : ''
      return { code: 0, stdout: `foreign _adb-tls-pairing._tcp 192.0.2.1:5510\n${pairing}${connectService} _adb-tls-connect._tcp ${connectAddress}\n` }
    }
    if (args[0] === 'pair') {
      assert.deepEqual(args, ['pair', pairAddress])
      assert.match(options.input, /^[0-9a-f]{24}\n$/)
      return { code: 0, stdout: 'Successfully paired' }
    }
    return { code: 0, stdout: deviceList }
  })
  const qr = await connection.qr()
  id = qr.id
  assert.match(id, /^studio-[0-9a-f]{16}$/)
  assert.match(qr.image, /^data:image\/svg\+xml;base64,/)
  assert.equal(qr.expires_in, 120)
  await assert.rejects(connection.pollQr('foreign'), { status: 410 })
  assert.deepEqual(await connection.pollQr(id), { status: 'waiting' })
  pairingVisible = true
  const paired = await connection.pollQr(id)
  assert.equal(paired.status, 'paired')
  assert.equal(paired.device?.serial, connectAddress)
  await assert.rejects(connection.pollQr(id), { status: 410 })
})

test('does not run ADB if the executable is absent', async () => {
  const connection = new DeviceBridge(settings, () => assert.fail('unexpected ADB command'), async () => null)
  const status = await connection.devices()
  assert.equal(status.adb, null)
  assert.equal(status.ready, false)
  await assert.rejects(connection.connect({ address: '192.0.2.1:7777' }), { status: 503 })
})
