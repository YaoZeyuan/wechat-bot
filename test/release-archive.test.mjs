import assert from 'node:assert/strict'
import { link, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { list } from 'tar'
import { createReleaseArchive } from '../scripts/release-archive.mjs'

test('the DSH release stores linked dependencies as full npm tarball entries', async t => {
  const temp = await realpath(tmpdir())
  const fixture = await realpath(await mkdtemp(join(temp, 'dsh-release-test-')))
  assert.equal(dirname(fixture), temp)
  t.after(() => rm(fixture, { recursive: true, force: true }))
  const payload = join(fixture, 'plugin')
  const modules = join(payload, 'node_modules')
  await mkdir(modules, { recursive: true })
  const manifest = '{"name":"dsh-fixture","version":"1.0.0"}'
  const contents = 'export const value = 1\n'
  await writeFile(join(payload, 'package.json'), manifest)
  await writeFile(join(modules, 'first.js'), contents)
  await link(join(modules, 'first.js'), join(modules, 'second.js'))

  const file = join(fixture, 'release.tgz')
  createReleaseArchive(payload, file)
  const archived = new Map()
  await list({
    file,
    onReadEntry(entry) {
      if (entry.type !== 'File') return
      const chunks = []
      entry.on('data', chunk => chunks.push(chunk))
      entry.on('end', () => archived.set(entry.path, Buffer.concat(chunks).toString('utf8')))
    },
  })
  assert.equal(archived.get('package/package.json'), manifest)
  assert.equal(archived.get('package/node_modules/first.js'), contents)
  assert.equal(archived.get('package/node_modules/second.js'), contents)
})
