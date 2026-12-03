import { constants } from 'node:fs'
import { copyFile, lstat, mkdir, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

const legacyConfigs = ['group-plugins.json', 'global-ai.json', 'trial-ai.json']
const sqliteSuffixes = ['', '-wal', '-journal']
const invalidPath = /[\x00-\x1f<>:"|?*]/

function within(parent: string, path: string) {
  const child = relative(parent, path)
  return child !== '' && child !== '..' && !child.startsWith('..' + sep) && !isAbsolute(child)
}

function segments(name: string) {
  const parts = name.split(/[\\/]/)
  if (isAbsolute(name) || parts.some(part => !part || part === '..' || part === '.' || invalidPath.test(part))) {
    throw new Error('旧文件中的相对路径不符合迁移范围')
  }
  return parts
}

async function backupEntry(backup: string, name: string) {
  let filename = backup
  try {
    for (const part of segments(name)) {
      filename = join(filename, part)
      const info = await lstat(filename)
      if (info.isSymbolicLink()) throw new Error('备份中的文件或目录不能通过链接指向外部')
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  return filename
}

async function identity(file: string) {
  const value = await stat(file, { bigint: true })
  return `${value.dev}:${value.ino}:${value.size}:${value.mtimeNs}:${value.ctimeNs}`
}

async function copyOne(source: string, destination: string) {
  const info = await lstat(source)
  if (info.isSymbolicLink()) throw new Error('备份中的文件或目录不能通过链接指向外部')
  if (info.isDirectory()) {
    await mkdir(destination)
    for (const file of await readdir(source)) await copyOne(join(source, file), join(destination, file))
  } else if (info.isFile()) {
    const before = await identity(source)
    await copyFile(source, destination, constants.COPYFILE_EXCL)
    if (await identity(source) !== before) throw new Error('复制期间备份仍在变化，请在旧服务退出后重新备份')
  } else {
    throw new Error('备份包含不支持的文件类型')
  }
}

async function copyOptional(backup: string, destination: string, oldPath: string, newPath = oldPath) {
  const found = await backupEntry(backup, oldPath)
  if (!found) return false
  const target = join(destination, ...segments(newPath))
  await mkdir(dirname(target), { recursive: true })
  await copyOne(found, target)
  return true
}

async function sqliteSnapshot(backup: string, destination: string, name: string, target: string) {
  const files = await Promise.all(sqliteSuffixes.map(suffix => backupEntry(backup, name + suffix)))
  if (!files[0]) return false
  const before = await Promise.all(files.map(file => file ? identity(file) : null))
  for (const [index, file] of files.entries()) {
    if (!file) continue
    const newPath = join(destination, ...segments(target + sqliteSuffixes[index]))
    await mkdir(dirname(newPath), { recursive: true })
    await copyOne(file, newPath)
  }
  const after = await Promise.all(sqliteSuffixes.map(async suffix => {
    const file = await backupEntry(backup, name + suffix)
    return file ? identity(file) : null
  }))
  if (before.some((value, index) => value !== after[index])) throw new Error('复制期间 SQLite 备份仍在变化')
  return true
}

async function setupConfig(backup: string, workspace: string) {
  const found = await backupEntry(backup, 'config.json')
  if (!found) return { config: false, textLog: await sqliteSnapshot(backup, workspace, 'bot.db', 'bot.db') }
  const before = await identity(found)
  const parsed: unknown = JSON.parse((await readFile(found, 'utf8')).replace(/^\uFEFF/, ''))
  if (await identity(found) !== before) throw new Error('复制期间备份仍在变化，请在旧服务退出后重新备份')
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('备份中的 config.json 格式无效')
  const old = parsed as Record<string, unknown>
  const database = typeof old.database === 'string' ? old.database : 'bot.db'
  let candidate = 'bot.db'
  if (isAbsolute(database)) {
    if (within(backup, database)) candidate = relative(backup, database)
  } else if (database && !database.split(/[\\/]/).some(part => !part || part === '..' || part === '.' || invalidPath.test(part))) {
    candidate = segments(database).join('/')
  }
  const textLog = await sqliteSnapshot(backup, workspace, candidate, 'bot.db')
  await writeFile(join(workspace, 'config.json'), JSON.stringify({
    ...old, database: 'bot.db', serial: '', adb_dir: '', dry_run: true,
  }, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
  return { config: true, textLog }
}

export async function prepareRehearsal(sourcePath: string, destinationPath: string, development = false) {
  if (!isAbsolute(sourcePath) || !isAbsolute(destinationPath)) throw new Error('请输入两个绝对目录路径')
  const backup = await realpath(sourcePath)
  if (!(await lstat(backup)).isDirectory()) throw new Error('旧版备份目录不存在')
  const destinationParent = await realpath(dirname(destinationPath))
  const destination = join(destinationParent, basename(destinationPath))
  if (backup === destination || within(backup, destination) || within(destination, backup)) {
    throw new Error('演练目录必须与旧版备份目录分开')
  }
  await mkdir(destination, { mode: 0o700 })
  const work = join(destination, development ? 'workspace-dev' : 'workspace')
  const created = await stat(destination, { bigint: true })
  try {
    await mkdir(work, { mode: 0o700 })
    const result = await setupConfig(backup, work)
    const automation = await sqliteSnapshot(backup, work, 'automation.db', 'automation.db')
    let configurations = 0
    for (const filename of legacyConfigs) {
      if (await copyOptional(backup, work, `local-data/${filename}`, filename)
        || await copyOptional(backup, work, filename)) configurations++
    }
    const aiRoutes = await copyOptional(backup, work, 'plugins/ai_chat/config.json')
    const senderJobs = await sqliteSnapshot(backup, work, 'local-data/sender/jobs.sqlite', 'sender/jobs.sqlite')
    if (senderJobs) {
      await copyOptional(backup, work, 'local-data/sender/assets', 'sender/assets')
      await copyOptional(backup, work, 'local-data/sender/screens', 'sender/screens')
    }
    const businessLog = await sqliteSnapshot(backup, work, 'local-data/logs/business/index.sqlite', 'logs/business/index.sqlite')
    const oldBusinessLogs = await backupEntry(backup, 'local-data/logs/business')
    if (businessLog && oldBusinessLogs) {
      for (const item of await readdir(oldBusinessLogs)) {
        if (/^\d{4}-\d{2}-\d{2}\.\d+\.log$/.test(item)) {
          await copyOptional(backup, work, `local-data/logs/business/${item}`, `logs/business/${item}`)
        }
      }
    }
    let runtimeLogs = 0
    const runtime = await backupEntry(backup, 'local-data/logs')
    if (runtime) {
      for (const item of await readdir(runtime)) {
        if (/^server\.log(?:\.\d+)?$/.test(item)
          && await copyOptional(backup, work, `local-data/logs/${item}`, `logs/${item}`)) runtimeLogs++
      }
    }
    return { workspace: work, ...result, automation, configurations, aiRoutes, senderJobs, businessLog, runtimeLogs }
  } catch (error) {
    const observed = await realpath(destination)
    const current = await lstat(observed, { bigint: true })
    if (observed === destination && dirname(observed) === destinationParent
      && created.dev === current.dev && created.ino === current.ino) {
      await rm(observed, { recursive: true, force: true })
    }
    throw error
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [backup, destination, mode, ...extra] = process.argv.slice(2)
  if (!backup || !destination || (mode && mode !== '--dev') || extra.length) {
    console.error('用法：node apps/desktop/scripts/prepare-rehearsal.mts <旧版备份目录> <新验收目录> [--dev]')
    process.exitCode = 1
  } else {
    try {
      console.log(JSON.stringify(await prepareRehearsal(backup, destination, mode === '--dev'), null, 2))
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      console.error(code === 'EEXIST' ? '验收目录已存在，请使用尚未创建的新目录。'
        : code === 'ENOENT' ? '旧版备份或验收目录的父目录不存在。'
        : code ? '准备验收目录失败，请检查文件与目录权限。'
        : error instanceof SyntaxError ? '备份中的 config.json 无法解析。'
        : error instanceof Error ? error.message : '准备验收目录失败。')
      process.exitCode = 1
    }
  }
}
