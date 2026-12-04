import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import test from 'node:test'
import {
  MomentsCdnCache, cdnRasterMime, decodeCdnMedia, describeCdnResource, getCdnImage,
  processMomentImageQueue, publicCdnAddress,
} from '../../dist/moments/moments-cdn.js'
import { parseMoment } from '../../dist/moments/moments.js'

const account = '1234567890abcdef12345678'
const origin = 'https://shmmsns.qpic.cn/mmsns/MomentsSynthetic0ImageId/0'
const sample = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+p0GAAAAAASUVORK5CYII=', 'base64')
const jpeg = Buffer.from([
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkS',
  'Ew8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJ',
  'CQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIy',
  'MjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAA',
  'AAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAA',
  'AAAABgf/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCLAGVxf//Z',
].join(''), 'base64')
const knownStream = Buffer.from('7168c2f1072a4232913221fcf35933eb2d726b729001c3846959eea9f70848ce', 'hex')

test('media inputs preserve the recorded original and thumbnail identities', () => {
  const first = describeCdnResource({ url: origin, token: 'sandbox+signature', key: '123', index: '1' })
  assert.equal(first.url.href, origin + '?token=sandbox%2Bsignature&idx=1')
  const rotated = describeCdnResource({ url: origin, token: 'sandbox-new', key: '123', index: '1' })
  assert.equal(first.identity, rotated.identity)
  assert.notEqual(first.identity, describeCdnResource({ url: origin.replace('/0', '/150') }).identity)
  assert.notEqual(describeCdnResource({ url: 'https://mmsns.qpic.cn/download?token=one' }).identity,
    describeCdnResource({ url: 'https://mmsns.qpic.cn/download?token=two' }).identity)
  assert.equal(describeCdnResource({ url: origin, index: '1' }).mayDownload, false)
  for (const value of [
    'http://127.0.0.1/a', 'https://user@mmsns.qpic.cn/path', 'https://mmsns.qpic.cn:443/path',
    'https://mmsns.qpic.cn.example.invalid/a', origin + '#fragment', origin + '\\a',
  ]) assert.equal(describeCdnResource({ url: value }), undefined)
  assert.equal(cdnRasterMime(sample), 'image/png')
  assert.equal(cdnRasterMime(sample.subarray(0, -3)), undefined)
  assert.equal(cdnRasterMime(Buffer.from('<html>wrong data from CDN</html>')), undefined)
  const oversized = Buffer.from(sample)
  oversized.writeUInt32BE(100000, 16)
  oversized.writeUInt32BE(100000, 20)
  assert.equal(cdnRasterMime(oversized), undefined)
  for (const length of [1, 7, 8, 9, 31, 32]) assert.deepEqual(decodeCdnMedia(Buffer.alloc(length), '123'), knownStream.subarray(0, length))
})

test('CDN requests validate every redirect and pin a public resolved address', async () => {
  for (const value of ['127.0.0.1', '100.64.10.3', '169.254.169.254', '192.168.1.1', '::1', '::ffff:1.1.1.1', 'fc00::1', '2001:db8::1']) {
    assert.equal(publicCdnAddress(value), false, value)
  }
  assert.equal(publicCdnAddress('1.1.1.1'), true)
  assert.equal(publicCdnAddress('2400:cb00:2049:1::a29f:1804'), true)
  const stop = new AbortController()
  let contacted = 0
  const resolver = async () => [{ address: '1.1.1.1', family: 4 }]
  const redirected = await getCdnImage(new URL(origin), stop.signal, async (url, pin) => {
    contacted++
    assert.deepEqual(pin, { address: '1.1.1.1', family: 4 })
    if (contacted === 1) {
      assert.equal(url.href, origin)
      return { status: 302, location: 'https://mmsns.qpic.cn/download/synthetic' }
    }
    assert.equal(url.hostname, 'mmsns.qpic.cn')
    return { status: 200, data: sample }
  }, resolver)
  assert.deepEqual(redirected, sample)
  await assert.rejects(getCdnImage(new URL(origin), stop.signal, async () => {
    contacted++
    return { status: 302, location: 'http://127.0.0.1/private' }
  }, resolver), /支持的腾讯 CDN/)
  assert.equal(contacted, 3)
  await assert.rejects(getCdnImage(new URL(origin), stop.signal, async () => {
    contacted++
    return { status: 302, location: 'https://mmsns.qpic.cn:443/download/synthetic' }
  }, resolver), /支持的腾讯 CDN/)
  assert.equal(contacted, 4)
  await assert.rejects(getCdnImage(new URL(origin), stop.signal, async () => {
    assert.fail('contacted a blocked address')
  }, async () => [{ address: '1.1.1.1', family: 4 }, { address: '127.0.0.1', family: 4 }]), /解析结果不可用/)
})

test('account cache publishes verified decoded media once and omits URL credentials', async t => {
  const osTemp = await realpath(tmpdir())
  const folder = await mkdtemp(join(osTemp, 'wechat-bot-cdn-'))
  assert.match(relative(osTemp, folder), /^wechat-bot-cdn-[a-z0-9]+$/i)
  t.after(() => rm(folder, { force: true, recursive: true }))
  const descriptor = { url: origin, token: 'local-test-token', key: '123', index: '1', md5: '0'.repeat(32) }
  let requests = 0
  const cache = new MomentsCdnCache(folder, account, async () => {
    requests++
    await wait(5)
    return decodeCdnMedia(sample, '123')
  })
  const [first, same] = await Promise.all([cache.downloadImage(descriptor), cache.downloadImage(descriptor)])
  assert.equal(requests, 1)
  assert.deepEqual(first, same)
  assert.deepEqual(await readFile(first.path), sample)
  assert.equal(cache.find({ ...descriptor, token: 'rotation' }).path, first.path)
  assert.equal(cache.find(descriptor, true), undefined)
  assert.equal(new MomentsCdnCache(folder, 'a'.repeat(24)).byDigest(first.digest), undefined)
  const dir = join(folder, 'wechat-cdn-images', account, 'image')
  const names = await readdir(dir)
  assert.equal(names.length, 1)
  assert.match(names[0], /^[a-f0-9]{64}\.ref$/)
  assert.equal(await readFile(join(dir, names[0]), 'ascii'), first.digest)
})

test('Moments cache accepts JPEG trailers on plain and decoded images while rejecting truncation', async t => {
  const osTemp = await realpath(tmpdir())
  const folder = await mkdtemp(join(osTemp, 'wechat-bot-cdn-'))
  assert.match(relative(osTemp, folder), /^wechat-bot-cdn-[a-z0-9]+$/i)
  t.after(() => rm(folder, { force: true, recursive: true }))

  const trailer = Buffer.alloc(24, 0x41)
  const withTrailer = Buffer.concat([jpeg, trailer])
  const truncated = Buffer.concat([jpeg.subarray(0, -2), trailer])
  assert.equal(cdnRasterMime(jpeg), 'image/jpeg')
  assert.equal(cdnRasterMime(truncated), undefined)

  const preview = { url: origin }
  const encrypted = { url: origin.replace(/0$/, '150'), token: 'local-test-token', key: '123', index: '1' }
  const incomplete = { ...encrypted, url: origin.replace(/0$/, '300') }
  const files = new Map([
    [new URL(preview.url).pathname, withTrailer],
    [new URL(encrypted.url).pathname, decodeCdnMedia(withTrailer, '123')],
    [new URL(incomplete.url).pathname, decodeCdnMedia(truncated, '123')],
  ])
  const cache = new MomentsCdnCache(folder, account, async url => {
    const data = files.get(url.pathname)
    assert.ok(data)
    return data
  })

  for (const [descriptor, thumbnail] of [[preview, false], [encrypted, true]]) {
    const saved = await cache.downloadImage(descriptor, thumbnail)
    assert.equal(saved.mime, 'image/jpeg')
    assert.deepEqual((await readFile(saved.path)).subarray(0, jpeg.length), jpeg)
    assert.deepEqual(cache.find(descriptor, thumbnail), saved)
  }
  await assert.rejects(cache.downloadImage(incomplete), /无法解码为图片/)
  assert.equal(cache.find(incomplete), undefined)
})

test('bounded queue starts thirty images and retries three times without occupying a slot', async () => {
  const jobs = Array.from({ length: 36 }, (_, id) => ({ id }))
  const attempts = new Map()
  let peak = 0
  let active = 0
  let retried = 0
  const completed = []
  await processMomentImageQueue(jobs, async job => {
    active++
    peak = Math.max(peak, active)
    attempts.set(job.id, (attempts.get(job.id) ?? 0) + 1)
    await wait(5)
    active--
    if (job.id === 0 || job.id === 1 && attempts.get(job.id) < 3) throw new Error('synthetic CDN rejection')
    return { result: `image ${job.id}` }
  }, (outcome, retrying) => {
    retried = Math.max(retried, retrying)
    if (outcome) completed.push(outcome)
  }, { retryDelay: 2 })
  assert.equal(peak, 30)
  assert.equal(completed.length, 36)
  assert.deepEqual(completed.filter(job => job.failed).map(job => job.task.id), [0])
  assert.equal(attempts.get(0), 4)
  assert.equal(attempts.get(1), 3)
  assert.equal(attempts.get(35), 1)
  assert.ok(retried > 0)
})

test('cancelling image collection stops further scheduling', async () => {
  const stop = new AbortController()
  let started = 0
  const collection = processMomentImageQueue([{ id: 1 }, { id: 2 }], async () => {
    started++
    stop.abort(new Error('cancelled export'))
    await wait(1)
    return { result: sample }
  }, () => assert.fail('a cancelled export must not report a completed picture'), {
    concurrency: 1, signal: stop.signal,
  })
  await assert.rejects(collection, /cancelled export/)
  assert.equal(started, 1)
})

test('Moments parser keeps original and thumbnail descriptors separate', () => {
  const post = parseMoment({ tid: 1n, content: `<SnsDataItem><TimelineObject><username>fixture-owner</username>
    <ContentObject><type>1</type><mediaList><media><type>2</type>
      <url token="original-token" key="123" enc_idx="2">${origin}</url>
      <thumb token="thumbnail-token" key="456" enc_idx="3">${origin.replace('/0', '/150')}</thumb>
    </media></mediaList></ContentObject></TimelineObject></SnsDataItem>` }, 'fixture-owner')
  assert.equal(post.media[0].remote.token, 'original-token')
  assert.equal(post.media[0].remoteThumb.token, 'thumbnail-token')
  assert.equal(post.media[0].remoteThumb.key, '456')
})
