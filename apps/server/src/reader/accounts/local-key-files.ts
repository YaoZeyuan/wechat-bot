import { createHmac, pbkdf2Sync, randomUUID, timingSafeEqual } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative as relativePath, sep, win32 } from 'node:path'
import { ReaderError, record } from '../../shared/input.js'

export type LocalAccount = { account: string; database_path: string }
export type DatabasePage = { account: LocalAccount; relative: string; page: Buffer }
type ManifestKey = { enc_key: string; salt?: string }
const PAGE_SIZE = 4096
const MANIFEST_NAMES = ['database-keys.json', 'all_keys.json']
const SQLITE_HEADER = Buffer.from('SQLite format 3\0')

function within(root: string, filename: string) {
  const child = relativePath(root, filename)
  return !isAbsolute(child) && child !== '..' && !child.startsWith('..' + sep)
}

function directory(filename: string) {
  try { return statSync(filename).isDirectory() } catch { return false }
}

function file(filename: string) {
  try { return statSync(filename).isFile() } catch { return false }
}

export function storagePath(filename: string) {
  const root = realpathSync(filename)
  const nested = join(root, 'db_storage')
  return directory(nested) ? realpathSync(nested) : root
}

function configRoot(filename: string) {
  const descriptor = openSync(filename, 'r')
  try {
    const bytes = Buffer.alloc(2048)
    const size = readSync(descriptor, bytes, 0, bytes.length, 0)
    const line = bytes.subarray(0, size).toString('utf8').replace(/^\uFEFF/, '').split(/\r?\n/, 1)[0]!.trim().replace(/^"|"$/g, '')
    if (!isAbsolute(line) || !directory(line)) return undefined
    let root = realpathSync(line)
    if (basename(root).toLowerCase() === 'db_storage') root = dirname(root)
    if (directory(join(root, 'db_storage'))) return dirname(root)
    if (directory(join(root, 'xwechat_files'))) return join(root, 'xwechat_files')
    return root
  } finally {
    closeSync(descriptor)
  }
}

export function discoverLocalAccounts(options: {
  directory?: string; remembered?: LocalAccount[]; home?: string; appData?: string
} = {}): LocalAccount[] {
  const override = options.directory || process.env.WECHAT_DATA_DIR
  const home = options.home ?? homedir()
  const appData = options.appData ?? process.env.APPDATA
  const roots = override ? [override] : [join(home, 'Documents', 'xwechat_files'), join(home, 'Documents', 'WeChat Files')]
  const remembered = new Map<string, string>()
  for (const item of options.remembered ?? []) {
    try {
      const path = storagePath(item.database_path)
      remembered.set(path, item.account)
      if (!override) {
        roots.push(path)
        if (basename(path).toLowerCase() === 'db_storage') roots.push(dirname(dirname(path)))
      }
    } catch { /* An unavailable remembered location does not hide other accounts. */ }
  }
  if (!override && appData) {
    const config = join(appData, 'Tencent', 'xwechat', 'config')
    try {
      for (const item of readdirSync(config, { withFileTypes: true })) {
        if (!item.isFile() || !item.name.toLowerCase().endsWith('.ini')) continue
        try {
          const root = configRoot(join(config, item.name))
          if (root) roots.push(root)
        } catch { /* Ignore stale client settings. */ }
      }
    } catch { /* The default installation may not have a config directory. */ }
  }
  const result = new Map<string, LocalAccount>()
  const seen = new Set<string>()
  for (const raw of roots) {
    if (!directory(raw)) continue
    const root = realpathSync(raw)
    if (seen.has(root)) continue
    seen.add(root)
    const direct = directory(join(root, 'db_storage')) || directory(join(root, 'message')) || basename(root).toLowerCase() === 'db_storage'
    let candidates: string[]
    try {
      candidates = direct ? [root] : readdirSync(root, { withFileTypes: true })
        .filter(item => item.isDirectory() && !item.isSymbolicLink()).map(item => join(root, item.name))
    } catch {
      throw new ReaderError(502, '无法读取微信数据目录，请检查 WECHAT_DATA_DIR 或目录访问权限')
    }
    for (const candidate of candidates) {
      try {
        const storage = storagePath(candidate)
        if (!within(root, storage)) continue
        const hasMessages = directory(join(storage, 'message')) && readdirSync(join(storage, 'message'), { withFileTypes: true })
          .some(item => item.isFile() && /^message_\d+\.db$/i.test(item.name))
        if (!file(join(storage, 'contact', 'contact.db')) && !hasMessages) continue
        const folder = basename(storage).toLowerCase() === 'db_storage' ? dirname(storage) : storage
        const account = remembered.get(storage) ?? basename(folder).replace(/^(wxid_.+)_[0-9a-f]{4}$/i, '$1')
        result.set(storage, { account, database_path: storage })
      } catch { /* An unreadable account should not hide the remaining accounts. */ }
    }
  }
  return [...result.values()].sort((left, right) => left.database_path.localeCompare(right.database_path))
}

function accountName(account: string) {
  if (!account || account === '.' || account === '..' || account.length > 256 || /[\\/:\0]/.test(account)) {
    throw new ReaderError(422, '账号 ID 无效')
  }
  return account
}

export function relativeDatabaseName(value: string) {
  if (win32.isAbsolute(value) || value.includes(':') || value.includes('\0') || value.split(/[\\/]/).includes('..')) {
    throw new ReaderError(422, '清单中的数据库名称必须是相对路径')
  }
  const normalized = win32.normalize(value).replaceAll('\\', '/').toLowerCase().replace(/^db_storage\//, '')
  if (!normalized.endsWith('.db')) throw new ReaderError(422, '清单中的数据库名称必须是相对路径')
  return normalized
}

export function findKeyManifest(dataDir: string, account: string, allowShared = true) {
  accountName(account)
  let root: string
  try { root = realpathSync(dataDir) } catch { return undefined }
  const directories = [join(root, account), ...(allowShared ? [root] : [])]
  for (const folder of directories) {
    for (const name of MANIFEST_NAMES) {
      const candidate = join(folder, name)
      try {
        if (!within(root, candidate) || realpathSync(candidate) !== candidate || !statSync(candidate).isFile()) continue
        return candidate
      } catch { /* A missing manifest is an uninitialized account. */ }
    }
  }
  return undefined
}

function manifestContents(filename: string) {
  let input: unknown
  try {
    const metadata = statSync(filename)
    if (!metadata.isFile() || metadata.size > 4 * 1024 * 1024) throw new Error()
    input = JSON.parse(readFileSync(filename, 'utf8').replace(/^\uFEFF/, ''))
  } catch {
    throw new ReaderError(422, '无法读取逐库密钥 JSON，请检查文件与格式')
  }
  if (!record(input)) throw new ReaderError(422, '逐库密钥 JSON 顶层应为数据库相对路径到密钥的映射')
  const output: Record<string, unknown> = Object.create(null)
  const keys = new Map<string, ManifestKey>()
  for (const [filename, entry] of Object.entries(input)) {
    if (filename.startsWith('_') || filename === 'db_dir' || filename === 'version') {
      output[filename] = entry
      continue
    }
    const name = relativeDatabaseName(filename)
    const key = typeof entry === 'string' ? entry : record(entry) ? entry.enc_key : undefined
    const salt = record(entry) ? entry.salt : undefined
    if (typeof key !== 'string' || !/^[a-f0-9]{64}$/i.test(key)) throw new ReaderError(422, '逐库密钥必须是 64 个十六进制字符')
    if (salt != null && (typeof salt !== 'string' || !/^[a-f0-9]{32}$/i.test(salt))) throw new ReaderError(422, '逐库密钥清单中的 salt 必须是 32 个十六进制字符')
    const value = { enc_key: key.toLowerCase(), ...(salt ? { salt: salt.toLowerCase() } : {}) }
    const previous = keys.get(name)
    if (previous && (previous.enc_key !== value.enc_key || previous.salt !== value.salt)) throw new ReaderError(422, '逐库密钥清单包含同一数据库的冲突条目')
    keys.set(name, value)
    output[name] = value
  }
  if (!keys.size) throw new ReaderError(422, '逐库密钥清单中没有数据库条目')
  return { keys, output }
}

export function collectDatabasePages(accounts: LocalAccount[]) {
  const pages: DatabasePage[] = []
  for (const account of accounts) {
    let root: string
    try { root = storagePath(account.database_path) } catch { continue }
    const pending = [root]
    while (pending.length) {
      const folder = pending.pop()!
      let entries
      try { entries = readdirSync(folder, { withFileTypes: true }) } catch { continue }
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue
        const filename = join(folder, entry.name)
        if (entry.isDirectory()) { pending.push(filename); continue }
        if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.db')) continue
        let descriptor: number | undefined
        try {
          if (!within(root, realpathSync(filename))) continue
          descriptor = openSync(filename, 'r')
          const page = Buffer.alloc(PAGE_SIZE)
          if (readSync(descriptor, page, 0, PAGE_SIZE, 0) !== PAGE_SIZE || page.subarray(0, 16).equals(SQLITE_HEADER)) continue
          pages.push({ account, relative: relativeDatabaseName(relativePath(root, filename)), page })
        } catch { /* Locked and truncated files are skipped until the next refresh. */ }
        finally { if (descriptor !== undefined) closeSync(descriptor) }
      }
    }
  }
  return pages.sort((left, right) => left.account.database_path.localeCompare(right.account.database_path) || left.relative.localeCompare(right.relative))
}

export function verifyKey(key: Buffer, page: Buffer) {
  if (key.length !== 32 || page.length !== PAGE_SIZE) return false
  const macSalt = page.subarray(0, 16).map(byte => byte ^ 0x3a)
  const macKey = pbkdf2Sync(key, macSalt, 2, 32, 'sha512')
  const pageNumber = Buffer.alloc(4)
  pageNumber.writeUInt32LE(1)
  const signature = createHmac('sha512', macKey).update(page.subarray(16, PAGE_SIZE - 64)).update(pageNumber).digest()
  return timingSafeEqual(signature, page.subarray(PAGE_SIZE - 64))
}

export function loadExistingPageKeys(pages: DatabasePage[], dataDir: string, imported: Map<string, string> = new Map()) {
  const found = new Map<number, Buffer>()
  const manifests = new Map<string, ReturnType<typeof manifestContents>[]>()
  for (const [index, database] of pages.entries()) {
    const account = database.account.account
    const identity = database.account.database_path
    if (!manifests.has(identity)) {
      const names = [...new Set([imported.get(identity), findKeyManifest(dataDir, account)].filter((value): value is string => !!value))]
      manifests.set(identity, names.map(manifestContents))
    }
    for (const manifest of manifests.get(identity)!) {
      const entry = manifest.keys.get(database.relative)
      if (!entry || entry.salt && entry.salt !== database.page.subarray(0, 16).toString('hex')) continue
      const key = Buffer.from(entry.enc_key, 'hex')
      if (verifyKey(key, database.page)) { found.set(index, key); break }
    }
  }
  return found
}

export function savePageKeys(pages: DatabasePage[], found: Map<number, Buffer>, dataDir: string, imported: Map<string, string> = new Map()) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  const root = realpathSync(dataDir)
  const groups = new Map<string, Record<string, ManifestKey>>()
  for (const [index, key] of found) {
    const database = pages[index]
    if (!database || !verifyKey(key, database.page)) throw new ReaderError(422, '拒绝保存未经数据库页校验的密钥')
    const account = accountName(database.account.account)
    const entries = groups.get(account) ?? {}
    const name = relativeDatabaseName(database.relative)
    const entry = { enc_key: key.toString('hex'), salt: database.page.subarray(0, 16).toString('hex') }
    const previous = entries[name]
    if (previous && (previous.enc_key !== entry.enc_key || previous.salt !== entry.salt)) {
      throw new ReaderError(422, '同一账号的多份数据库使用了不同密钥，请通过 WECHAT_DATA_DIR 指定需要读取的目录')
    }
    entries[name] = entry
    groups.set(account, entries)
  }
  for (const [account, entries] of groups) {
    const folder = join(root, account)
    if (existsSync(folder) && (lstatSync(folder).isSymbolicLink() || realpathSync(folder) !== folder)) throw new ReaderError(422, '密钥文件路径必须位于本机数据目录内')
    const previous = findKeyManifest(root, account, false)
    const input = pages.find(page => page.account.account === account)
    const fallback = input && imported.get(input.account.database_path)
    const contents = { ...(fallback ? manifestContents(fallback).output : {}), ...(previous ? manifestContents(previous).output : {}), ...entries }
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    if (!within(root, realpathSync(folder))) throw new ReaderError(422, '密钥文件路径必须位于本机数据目录内')
    const target = join(folder, MANIFEST_NAMES[0]!)
    if (existsSync(target) && lstatSync(target).isSymbolicLink()) throw new ReaderError(422, '密钥文件路径必须位于本机数据目录内')
    const temporary = join(folder, `.${randomUUID()}.tmp`)
    let descriptor: number | undefined
    try {
      descriptor = openSync(temporary, 'wx', 0o600)
      writeFileSync(descriptor, JSON.stringify(contents, null, 2), 'utf8')
      fsyncSync(descriptor)
      closeSync(descriptor)
      descriptor = undefined
      renameSync(temporary, target)
    } finally {
      if (descriptor !== undefined) closeSync(descriptor)
      rmSync(temporary, { force: true })
    }
  }
}
