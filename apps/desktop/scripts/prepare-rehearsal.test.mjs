import assert from 'node:assert/strict'
import { access, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { prepareRehearsal } from './prepare-rehearsal.mts'

async function fixture(t) {
  const parent = await realpath(tmpdir())
  const root = await mkdtemp(join(parent, 'wechat-rehearsal-test-'))
  assert.equal(dirname(await realpath(root)), parent)
  assert.match(basename(root), /^wechat-rehearsal-test-/)
  t.after(() => rm(root, { recursive: true, force: true }))
  const backup = join(root, '旧版 备份')
  const destination = join(root, '本机 验收')
  await mkdir(backup)
  return {root, backup, destination}
}

async function file(root, name, content) {
  const location = join(root, name)
  await mkdir(dirname(location), { recursive: true })
  await writeFile(location, content)
}

test('uses an isolated Electron profile with an intact SQLite WAL and rewrites the copied sender config', async t => {
  const {backup,destination} = await fixture(t)
  const config = {database:'data/custom.sqlite',dry_run:false,adb_dir:'D:\\demo',serial:'fixture',default_target:'示例群'}
  await file(backup, 'config.json', JSON.stringify(config))
  await file(backup, 'local-data/group-plugins.json', '{}')
  await file(backup, 'plugins/ai_chat/config.json', '{}')
  await file(backup, 'local-data/logs/server.log', '{"event":"fixture"}\n')
  await file(backup, 'local-data/logs/business/2026-01-02.0001.log', '{"event":"fixture business"}\n')
  await file(backup, 'local-data/logs/business/extra.log', 'unrelated file')
  await file(backup, 'local-data/sender/assets/fixture/asset.txt', 'file')
  await file(backup, 'local-data/exports/.jobs.sqlite', 'old export index')
  await file(backup, 'local-data/all_keys.json', '{}')
  await mkdir(join(backup,'data'))
  const source = new DatabaseSync(join(backup,'data','custom.sqlite'))
  const sender = new DatabaseSync(join(backup,'local-data','sender','jobs.sqlite'))
  const business = new DatabaseSync(join(backup,'local-data','logs','business','index.sqlite'))
  try {
    sender.exec('CREATE TABLE jobs(id TEXT)')
    business.exec('CREATE TABLE events(seq INTEGER)')
    source.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE send_log(id TEXT);
                  INSERT INTO send_log VALUES ('fixture-wal');`)
    const state = await prepareRehearsal(backup,destination)
    const isolated = join(destination,'workspace')
    assert.deepEqual(state,{
      workspace:isolated,config:true,textLog:true,automation:false,configurations:1,aiRoutes:true,
      senderJobs:true,businessLog:true,runtimeLogs:1,
    })
    assert.deepEqual(JSON.parse(await readFile(join(backup,'config.json'),'utf8')),config)
    assert.deepEqual(JSON.parse(await readFile(join(isolated,'config.json'),'utf8')),{
      ...config,database:'bot.db',dry_run:true,adb_dir:'',serial:'',
    })
    await access(join(isolated,'bot.db-wal'))
    const copied = new DatabaseSync(join(isolated,'bot.db'))
    try {
      assert.equal(copied.prepare('SELECT id FROM send_log').get().id,'fixture-wal')
    } finally {
      copied.close()
    }
    assert.equal(await readFile(join(isolated,'sender/assets/fixture/asset.txt'),'utf8'),'file')
    assert.equal(await readFile(join(isolated,'logs/business/2026-01-02.0001.log'),'utf8'),'{"event":"fixture business"}\n')
    await assert.rejects(access(join(isolated,'logs/business/extra.log')), {code:'ENOENT'})
    await assert.rejects(access(join(isolated,'exports/.jobs.sqlite')), {code:'ENOENT'})
    await assert.rejects(access(join(isolated,'all_keys.json')), {code:'ENOENT'})
  } finally {
    source.close()
    sender.close()
    business.close()
  }
})

test('keeps the development profile separate and never overwrites a destination', async t => {
  const {backup,destination} = await fixture(t)
  await file(backup,'config.json','{"database":"../outside.db"}')
  const state = await prepareRehearsal(backup,destination,true)
  assert.equal(state.workspace,join(destination,'workspace-dev'))
  assert.equal(state.textLog,false)
  await assert.rejects(prepareRehearsal(backup,destination),{code:'EEXIST'})
  await assert.rejects(prepareRehearsal(backup,join(backup,'nested')),/与旧版备份目录分开/)
})

test('rejects a junction to another directory and removes the staging profile', async t => {
  const {root,backup,destination} = await fixture(t)
  const other = join(root,'outside')
  await mkdir(other)
  await file(other,'config.json','{}')
  const plugins = join(backup,'plugins')
  await mkdir(plugins)
  try {
    await symlink(other,join(plugins,'ai_chat'),'junction')
  } catch (error) {
    if (error.code === 'EPERM') return t.skip('Filesystem does not permit directory links')
    throw error
  }
  await assert.rejects(prepareRehearsal(backup,destination),/通过链接指向外部/)
  await assert.rejects(access(destination), {code:'ENOENT'})
  assert.equal(await readFile(join(other,'config.json'),'utf8'),'{}')
})
