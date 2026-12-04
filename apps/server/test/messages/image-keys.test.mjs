import assert from 'node:assert/strict'
import { createCipheriv } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { candidateImageCodes, deriveImageKeys, ensureImageKeys, savedImageKeys } from '../../dist/messages/image-keys.js'
import { decodeImage } from '../../dist/messages/message-image.js'

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR42mNgAAMAAAwAAWgmWQ0AAAAASUVORK5CYII=', 'base64')
const code = 0x12345600
const validate = (sample, keys) => !!decodeImage(sample, {
  aes: Buffer.from(keys.image_aes_key, 'ascii'), xor: keys.image_xor_key,
})

async function fixture(t) {
  const folder = await mkdtemp(join(tmpdir(), 'wechat-image-key-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const root = join(folder, 'fixture-account', 'db_storage')
  await mkdir(root, { recursive: true })
  const environment = { APPDATA: join(folder, 'roaming'), LOCALAPPDATA: join(folder, 'local') }
  const config = join(environment.APPDATA, 'Tencent', 'xwechat', 'net', 'kvcomm')
  await mkdir(config, { recursive: true })
  for (const name of [`key_${code}_test.statistic`, 'key_42_decoy.statistic', 'key_4294967296_invalid.statistic']) {
    await writeFile(join(config, name), '')
  }
  const source = { account: 'fixture-account', root, ownerUsername: () => 'wxid_fixture_owner' }
  return { folder, source, environment, data: join(folder, 'application-data') }
}

async function encryptedSample(source, owner = source.ownerUsername(), damaged = false) {
  const keys = deriveImageKeys(code, owner)
  const head = 32
  const tail = 11
  const cipher = createCipheriv('aes-128-ecb', Buffer.from(keys.image_aes_key, 'ascii'), null)
  const header = Buffer.from([7, 8, 86, 50, 8, 7, 0, 0, 0, 0, 0, 0, 0, 0, 1])
  header.writeUInt32LE(head, 6)
  header.writeUInt32LE(tail, 10)
  const encoded = Buffer.concat([header, cipher.update(PNG.subarray(0, head)), cipher.final(),
    PNG.subarray(head, -tail), PNG.subarray(-tail).map(byte => byte ^ keys.image_xor_key)])
  if (damaged) encoded[encoded.length - 1] ^= 1
  const directory = join(source.root, '..', 'msg', 'attach', 'fixture', '2026-11', 'Img')
  await mkdir(directory, { recursive: true })
  const path = join(directory, 'fixture_t.dat')
  await writeFile(path, encoded)
  return { path, keys }
}

test('derives keys only after image validation and reuses persisted zero-XOR keys', async t => {
  const { source, environment, data } = await fixture(t)
  assert.deepEqual(candidateImageCodes(environment), [42, code])
  const { path, keys } = await encryptedSample(source)
  assert.deepEqual(ensureImageKeys(source, data, validate, { environment }), keys)
  assert.deepEqual(savedImageKeys(data, source.account), keys)
  assert.deepEqual(JSON.parse(await readFile(join(data, source.account, 'image-keys.json'), 'utf8')), keys)
  await rm(path)
  assert.deepEqual(ensureImageKeys(source, data, () => { throw new Error('cached keys must be reused') }, { environment }), keys)
})

test('wrong accounts and damaged image samples do not produce or overwrite key files', async t => {
  const { source, environment, data } = await fixture(t)
  await encryptedSample(source, 'wxid_someone_else')
  assert.deepEqual(ensureImageKeys(source, data, validate, { environment }), {})
  await assert.rejects(readFile(join(data, source.account, 'image-keys.json')), { code: 'ENOENT' })
  await encryptedSample(source, source.ownerUsername(), true)
  assert.deepEqual(ensureImageKeys(source, data, validate, { environment, force: true }), {})
  await assert.rejects(readFile(join(data, source.account, 'image-keys.json')), { code: 'ENOENT' })
})

test('validates original samples and scopes saved keys to the imported account', async t => {
  const { source, environment, data } = await fixture(t)
  const { path, keys } = await encryptedSample(source)
  await rename(path, path.replace('_t.dat', '_h.dat'))
  assert.deepEqual(ensureImageKeys(source, data, validate, { environment }), keys)
  const other = { ...source, account: 'different-account', root: join(data, 'no-samples'), ownerUsername: () => 'other' }
  assert.deepEqual(ensureImageKeys(other, data, validate, { environment }), {})
  await assert.rejects(readFile(join(data, other.account, 'image-keys.json')), { code: 'ENOENT' })
})

test('fails malformed cached key files and path traversal before any derivation', async t => {
  const { source, environment, data } = await fixture(t)
  await mkdir(join(data, source.account), { recursive: true })
  await writeFile(join(data, source.account, 'image-keys.json'), '{"image_aes_key":"invalid"}')
  assert.throws(() => ensureImageKeys(source, data, validate, { environment }), /图片 AES 密钥格式无效/)
  assert.throws(() => savedImageKeys(data, '../other'), /账号标识无效/)
})

test('throttles failed local derivation until an explicit refresh', async t => {
  const { source, environment, data } = await fixture(t)
  assert.deepEqual(ensureImageKeys(source, data, validate, { environment }), {})
  const { keys } = await encryptedSample(source)
  assert.deepEqual(ensureImageKeys(source, data, () => { throw new Error('failure throttle must avoid validation') }, { environment }), {})
  assert.deepEqual(ensureImageKeys(source, data, validate, { environment, force: true }), keys)
})
