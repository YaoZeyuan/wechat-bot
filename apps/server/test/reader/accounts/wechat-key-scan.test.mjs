import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { pbkdf2Sync } from 'node:crypto'
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import Database from 'better-sqlite3-multiple-ciphers'
import { blobCandidates, matchCandidates, scanWechatProcesses } from '../../../dist/reader/accounts/wechat-key-scan.js'
import { windowsWechatMemory } from '../../../dist/reader/accounts/windows-wechat-memory.js'

const key = Buffer.alloc(32, 13)
const mask = Buffer.from('d2c7442458020000004889442450488b450048844c2448488944254048584c24', 'hex')
const literal = (key, salt) => Buffer.from(`x'${key.toString('hex')}${salt.toString('hex')}'`)
const masked = blob => Buffer.from(blob.map((byte, index) => byte ^ mask[index % mask.length]))

async function fixture(t, actualKey = key) {
  const directory = await mkdtemp(join(tmpdir(), 'wechat-bot-key-scanner-'))
  t.after(async () => { await rm(directory, { recursive: true, force: true }) })
  const filename = join(directory, 'test.db')
  const db = new Database(filename)
  try {
    db.pragma("cipher='sqlcipher'")
    db.pragma('legacy=4')
    db.pragma(`key="x'${actualKey.toString('hex')}'"`)
    db.exec('CREATE TABLE fixture(value); INSERT INTO fixture VALUES (1)')
  } finally { db.close() }
  return { directory, page: (await readFile(filename)).subarray(0, 4096),
    account: { account: 'fixture', database_path: directory }, relative: 'test.db' }
}

test('masked WCDB config candidates must pass the matching encrypted database page', async t => {
  const database = await fixture(t)
  const salt = database.page.subarray(0, 16)
  for (const blob of [literal(key, salt), masked(literal(key, salt))]) {
    const found = new Map()
    matchCandidates(blobCandidates(blob), [database], found, performance.now() + 1000)
    assert.deepEqual(found.get(0), key)
    const corrupted = { ...database, page: Buffer.from(database.page) }
    corrupted.page[100] ^= 1
    const rejected = new Map()
    matchCandidates(blobCandidates(blob), [corrupted], rejected, performance.now() + 1000)
    assert.equal(rejected.size, 0)
  }
})

test('salt-bounded passphrases reproduce the legacy SQLCipher derivation', async t => {
  const database = await fixture(t)
  const salt = database.page.subarray(0, 16)
  const passphrase = Buffer.alloc(32, 29)
  const derived = pbkdf2Sync(passphrase, salt, 256000, 32, 'sha512')
  // A keyed fixture has a random salt. Recompute only the stored HMAC to model the derived raw key.
  const { createHmac } = await import('node:crypto')
  const page = Buffer.from(database.page)
  const macKey = pbkdf2Sync(derived, Buffer.from(salt.map(byte => byte ^ 0x3a)), 2, 32, 'sha512')
  const signature = createHmac('sha512', macKey).update(page.subarray(16, 4096 - 64)).update(Buffer.from([1, 0, 0, 0])).digest()
  signature.copy(page, 4096 - 64)
  const found = new Map()
  matchCandidates(blobCandidates(masked(literal(passphrase, salt))), [{ ...database, page }], found, performance.now() + 3000)
  assert.deepEqual(found.get(0), derived)
})

test('the config object scan closes its read-only handle and returns only counts', async t => {
  const database = await fixture(t)
  const data = Buffer.alloc(2 * 1024 * 1024 + 256)
  const base = 0x10000n
  const marker = 0x200000 - 10
  Buffer.from('com.Tencent.WCDB.Config.Cipher').copy(data, marker)
  data.writeBigUInt64LE(base + BigInt(marker), 64)
  data.writeBigUInt64LE(BigInt(Buffer.byteLength('com.Tencent.WCDB.Config.Cipher')), 72)
  data.writeBigUInt64LE(base + 512n, 48 + 0x28)
  const blob = masked(literal(key, database.page.subarray(0, 16)))
  data.writeBigUInt64LE(base + 768n, 512 + 0x88 + 8)
  data.writeBigUInt64LE(BigInt(blob.length), 512 + 0x88 + 16)
  blob.copy(data, 768)
  let closed = false
  const found = new Map()
  const stats = scanWechatProcesses([database], found, performance.now() + 3000, {
    processes: () => [1],
    open: () => ({
      read: (address, length) => data.subarray(Number(address - base), Number(address - base) + length),
      regions: () => [{ address: base, size: BigInt(data.length) }],
      close: () => { closed = true },
    }),
  })
  assert.deepEqual(found.get(0), key)
  assert.equal(stats.cipher_objects, 1)
  assert.equal(closed, true)
  assert.ok(!JSON.stringify(stats).includes(key.toString('hex')))
})

test('official Windows APIs read a synthetic key held by a test child', { skip: process.platform !== 'win32' }, async t => {
  const database = await fixture(t)
  const executable = join(database.directory, 'Weixin.exe')
  await cp(process.execPath, executable)
  const require = createRequire(import.meta.url)
  const script = `const koffi=require(${JSON.stringify(require.resolve('koffi'))});
    const data=Buffer.from(${JSON.stringify(literal(key, database.page.subarray(0, 16)).toString())});
    process.stdout.write(JSON.stringify({address:String(koffi.address(data)),length:data.length})+'\\n');
    setInterval(()=>{data[0]=120},1000);`
  const child = spawn(executable, ['-e', script], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) { child.kill(); await once(child, 'exit') } })
  const payload = await new Promise((resolve, reject) => {
    let text = ''
    child.once('error', reject)
    child.once('exit', () => reject(new Error('Test child exited before producing its fixture address')))
    child.stdout.on('data', chunk => { text += chunk; if (text.includes('\n')) resolve(JSON.parse(text.split('\n')[0])) })
  })
  const deadline = performance.now() + 5000
  const memory = windowsWechatMemory(deadline)
  assert.ok(memory.processes().includes(child.pid))
  const found = new Map()
  const stats = scanWechatProcesses([database], found, deadline, {
    processes: () => [child.pid],
    open: id => {
      const process = memory.open(id)
      return { ...process, regions: () => [{ address: BigInt(payload.address), size: BigInt(payload.length) }] }
    },
  })
  assert.deepEqual(found.get(0), key)
  assert.equal(stats.readable_processes, 1)
  child.kill()
  await once(child, 'exit')
})
