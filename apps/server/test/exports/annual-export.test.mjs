import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { ChatExportService } from '../../dist/exports/chat-exports.js'
import { exportAnnual, previewAnnual } from '../../dist/exports/annual-export-worker.js'

const bounds = { start: Date.UTC(2026, 0, 1), end: Date.UTC(2027, 0, 1) }

test('annual preview checks eligible conversations and sorts by own messages then name and ID', () => {
  const items = [
    { id: 'owner', name: '本人', kind: 'private' },
    { id: 'beta', name: '同名', kind: 'private' },
    { id: 'first@chatroom', name: '群聊', kind: 'group' },
    { id: 'alpha', name: '同名', kind: 'private' },
    { id: 'nothing', name: '范围之外', kind: 'private' },
  ]
  const reader = { ownerUsername: () => 'owner', conversations: () => ({ items, has_more: false }) }
  const progress = []
  const { sessions, checked, total } = previewAnnual(reader, bounds, v => progress.push(v), (source, session, scope) => {
    assert.equal(source, reader)
    assert.equal(scope, bounds)
    assert.notEqual(session.id, 'owner')
    return { beta: 2, 'first@chatroom': 6, alpha: 2, nothing: 0 }[session.id]
  })
  assert.deepEqual(progress.map(event => event.checked), [0, 1, 2, 3, 4])
  assert.equal(total, 4)
  assert.equal(checked, 4)
  assert.deepEqual(sessions.map(({ id, count }) => [id, count]), [['first@chatroom', 6], ['alpha', 2], ['beta', 2]])
})

test('annual folder holds one UTF-8 TXT per written conversation, with cross-file progress and skipped entries', async t => {
  const root = await mkdtemp(join(tmpdir(), 'wechat-annual-fixture-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const target = join(root, 'wechat-annual.partial')
  const sessions = [
    { id: 'first_fixture_id', name: '../同名:群?✨', kind: 'private', count: 30 },
    { id: 'second_fixture_id', name: '../同名:群?✨', kind: 'private', count: 20 },
    { id: 'empty_fixture_id@chatroom', name: '没有锚点', kind: 'group', count: 2 },
  ]
  const input = { account: 'authorized-account-fixture', mode: 'export', bounds, sessions,
    target, scope: '2026 年 · 合成资料' }
  const progress = []
  async function* rows(_reader, session, window) {
    assert.equal(window, bounds)
    if (session.id === sessions[2].id) return
    yield { text: '--- 2026-03-01 ---\n', count: 0 }
    const quantity = session.id === sessions[0].id ? 600 : 500
    for (let n = 0; n < quantity; n++) yield { text: '我 08:00:00:\n合成语料 ' + n + '\n', count: 1 }
    yield { text: '--- 附录 ---\n无其他材料\n', count: 0 }
  }
  const outcome = await exportAnnual({}, input, event => progress.push(event), rows)
  assert.deepEqual(outcome, { count: 1100, processed_sessions: 3, total_sessions: 3, current_session: '' })
  assert.deepEqual([...new Set(progress.map(event => event.count))], [0, 600, 1000, 1100])
  assert.equal(progress.find(event => event.count === 1000).processed_sessions, 1)
  assert.equal(progress.at(-1).count, 1100)
  assert.deepEqual(await readdir(root), ['wechat-annual.partial'])
  const entries = new Map()
  for (const name of await readdir(target)) entries.set(name, await readFile(join(target, name), 'utf8'))
  assert.equal(entries.size, 3)
  const index = entries.get('导出索引.txt')
  assert.match(index, /所选时段没有可确认的本人发言/)
  assert.match(index, /共 1100 条消息/)
  assert.doesNotMatch(index, /fixture_id|authorized-account/)
  entries.delete('导出索引.txt')
  for (const [name, content] of entries) {
    assert.match(name, /^C[\da-f]{14}-单聊-/)
    assert.doesNotMatch(name, /[<>:"/\\|?*]/)
    assert.ok(index.includes(name))
    assert.match(content, /^--- 2026-03-01 ---\n我 08:00:00:\n合成语料 0\n/)
    assert.ok(content.endsWith('--- 附录 ---\n无其他材料\n'))
  }
  assert.deepEqual([...entries.values()].map(value => value.match(/合成语料/g).length).sort((a, b) => a - b), [500, 600])
})

test('an existing staging directory stays intact when output cannot start', async t => {
  const root = await mkdtemp(join(tmpdir(), 'wechat-annual-collision-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const target = join(root, 'wechat-annual.partial')
  await mkdir(target)
  await writeFile(join(target, 'keep.txt'), 'existing')
  const input = { mode: 'export', account: 'fixture', bounds, sessions: [], target, scope: '范围' }
  await assert.rejects(exportAnnual({}, input, () => {}), { code: 'EEXIST' })
  assert.equal(await readFile(join(target, 'keep.txt'), 'utf8'), 'existing')
})

test('a failed writer removes its incomplete staging directory', async t => {
  const root = await mkdtemp(join(tmpdir(), 'wechat-annual-interrupt-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const target = join(root, 'wechat-annual.partial')
  const session = { id: 'fixture-session', name: '写入错误', kind: 'private', count: 1 }
  const input = { mode: 'export', account: 'fixture', bounds, sessions: [session], target, scope: '范围' }
  async function* rows() {
    yield { text: '模拟未完成的记录\n', count: 1 }
    throw new Error('模拟读入失败')
  }
  await assert.rejects(exportAnnual({}, input, () => {}, rows), /模拟读入失败/)
  assert.deepEqual(await readdir(root), [])
})

test('recovery keeps a published folder and a legacy ZIP while removing interrupted staged folders', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'wechat-annual-recover-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const exports = join(dataDir, 'exports')
  const account = 'a'.repeat(24)
  const readers = { selected(ref) { assert.equal(ref, account); return {} } }
  const logs = { lifecycle() {} }
  const base = { account_ref: account, kind: 'annual', format: 'folder', created_at: '2026-01-02T03:04:00+08:00',
    session_id: '', session_name: '岁末来信聊天文本', scope: '北京时间 2025-01-01 至 2025-12-31',
    status: 'running', count: 7, total_count: null, total_sessions: 2, processed_sessions: 2 }
  const seed = new ChatExportService({ dataDir }, readers, logs)
  assert.deepEqual(seed.list(account), [])
  await seed.onApplicationShutdown()

  const jobs = [
    { ...base, id: '1'.repeat(32) },
    { ...base, id: '2'.repeat(32), status: 'cancelling' },
    { ...base, id: '3'.repeat(32), format: 'html', status: 'completed' },
  ]
  const published = join(exports, '20260102-' + jobs[0].id, 'wechat-annual')
  const partial = join(exports, '20260102-' + jobs[1].id, 'wechat-annual.partial')
  const legacy = join(exports, '20260102-' + jobs[2].id, 'wechat-annual.zip')
  await mkdir(published, { recursive: true })
  await writeFile(join(published, '导出索引.txt'), '合成目录')
  await mkdir(partial, { recursive: true })
  await writeFile(join(partial, '中断记录.txt'), '临时内容')
  await mkdir(join(legacy, '..'), { recursive: true })
  await writeFile(legacy, '已有 ZIP')
  jobs[2].path = legacy
  const db = new DatabaseSync(join(exports, '.jobs.sqlite'))
  for (const job of jobs) {
    db.prepare('INSERT INTO jobs(id, account_ref, status, created_at, metadata) VALUES (?,?,?,?,?)')
      .run(job.id, account, job.status, job.created_at, JSON.stringify(job))
  }
  db.close()

  const resumed = new ChatExportService({ dataDir }, readers, logs)
  try {
    const found = resumed.detail(account, jobs[0].id)
    assert.equal(found.status, 'completed')
    assert.equal(found.total_count, 7)
    assert.equal(Object.hasOwn(found, 'path'), false)
    const folder = resumed.folderSource(account, jobs[0].id)
    assert.equal(await readFile(join(folder.path, '导出索引.txt'), 'utf8'), '合成目录')
    assert.equal(folder.filename, '岁末来信聊天文本-2025-01-01~2025-12-31')
    assert.equal(resumed.detail(account, jobs[1].id).status, 'cancelled')
    await assert.rejects(readdir(partial), { code: 'ENOENT' })
    assert.throws(() => resumed.folderSource(account, jobs[1].id), { status: 404 })
    assert.throws(() => resumed.folderSource(account, jobs[2].id), { status: 404 })
    const headers = []
    const downloaded = resumed.download(account, jobs[2].id, 'zip', {
      set(value) { headers.push(value) },
      sendFile(path) { return path },
    })
    assert.equal(await readFile(downloaded, 'utf8'), '已有 ZIP')
    assert.equal(headers[0]['Content-Type'], 'application/zip')
  } finally {
    await resumed.onApplicationShutdown()
  }
})

