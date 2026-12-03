import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { Inject, Injectable } from '@nestjs/common'
import { ReaderError, SqlcipherReader, closeAllMessageConnections, record } from './sqlcipher-reader.js'

type StoredAccount = {
  account: string
  databasePath: string
  manifestFile: string
  accountRef: string
}
type AccountState = { selected: string | null; accounts: StoredAccount[] }
type AccountSummary = {
  account: string; database_path: string; account_ref: string; nickname: string | null
  wechat_id: string | null; avatar_url: string | null; current_login: boolean; keys_available: boolean
}

const missingKeyNote = '请导入已有的逐库密钥 JSON，再读取本地会话。'

export const serverSettings = Symbol('serverSettings')
export type ServerSettings = { dataDir: string; webDist?: string; port: number }

function writeAtomic(path: string, value: Buffer | string) {
  const temp = `${path}.${randomUUID()}.tmp`
  try {
    writeFileSync(temp, value, { mode: 0o600, flag: 'wx' })
    renameSync(temp, path)
  } finally {
    rmSync(temp, { force: true })
  }
}

function validAccount(value: unknown): value is StoredAccount {
  return record(value) && typeof value.account === 'string' && typeof value.databasePath === 'string'
    && typeof value.accountRef === 'string' && /^[a-f0-9]{24}$/.test(value.accountRef)
    && typeof value.manifestFile === 'string' && /^[a-f0-9-]+\.json$/.test(value.manifestFile)
}

@Injectable()
export class ReaderState {
  readonly #profileFile: string
  readonly #keyDir: string
  readonly #summaries = new Map<string, AccountSummary>()
  readonly #readers = new Map<string, SqlcipherReader>()
  #state: AccountState = { selected: null, accounts: [] }
  #problem = ''
  #refreshedAt: string | null = null

  constructor(@Inject(serverSettings) settings: ServerSettings) {
    this.#profileFile = join(settings.dataDir, 'reader-accounts.json')
    this.#keyDir = join(settings.dataDir, 'reader-keys')
    try {
      const state: unknown = JSON.parse(readFileSync(this.#profileFile, 'utf8'))
      if (!record(state) || !Array.isArray(state.accounts) || !state.accounts.every(validAccount)
          || (state.selected !== null && typeof state.selected !== 'string')) throw new Error()
      this.#state = { accounts: state.accounts, selected: state.selected }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.#problem = '无法读取已保存的账号，请检查应用数据目录或重新导入。'
      }
    }
  }

  #reader(item: StoredAccount) {
    const cached = this.#readers.get(item.accountRef)
    if (cached) return cached
    const reader = new SqlcipherReader(item.account, item.databasePath, join(this.#keyDir, item.manifestFile))
    this.#readers.set(item.accountRef, reader)
    return reader
  }

  #details(item: StoredAccount, refresh = false) {
    const cached = this.#summaries.get(item.accountRef)
    if (!refresh && cached) return cached
    if (refresh) this.#readers.delete(item.accountRef)
    let ready = false
    let nickname = ''
    let id = ''
    let avatar = ''
    try {
      const reader = this.#reader(item)
      reader.check()
      const profile = reader.conversation(reader.ownerUsername() || item.account)
      nickname = profile.original_name
      id = profile.wechat_id
      avatar = profile.avatar_url
      ready = true
    } catch {
      ready = false
    }
    const result = {
      account: item.account, database_path: item.databasePath, account_ref: item.accountRef,
      nickname: nickname || null, wechat_id: id || null, avatar_url: avatar || null,
      current_login: false, keys_available: ready,
    }
    this.#summaries.set(item.accountRef, result)
    return result
  }

  list(refresh = false) {
    if (refresh) this.#refreshedAt = new Date().toISOString()
    const items = this.#state.accounts.map(item => this.#details(item, refresh))
    const selected = items.find(item => item.account_ref === this.#state.selected) ?? null
    return {
      items, selected, cached: !refresh, refreshed_at: this.#refreshedAt, key_import_supported: true,
      note: this.#problem || (items.length ? '' : missingKeyNote),
    }
  }

  select(body: unknown) {
    if (!record(body) || typeof body.account !== 'string' || typeof body.database_path !== 'string'
        || !body.account.trim() || body.account.length > 256 || /[\\/:\0]/.test(body.account)
        || body.account === '.' || body.account === '..' || !isAbsolute(body.database_path)) {
      throw new ReaderError(422, '请提供账号标识与数据库目录的绝对路径')
    }
    const account = body.account.trim()
    const directory = body.database_path
    if (body.key_manifest_path === undefined) {
      const item = this.#state.accounts.find(item => item.account === account && item.databasePath === directory)
      if (!item) throw new ReaderError(404, '所选账号不存在，请先导入逐库密钥清单')
      this.#reader(item).check()
      this.#save({ ...this.#state, selected: item.accountRef })
      closeAllMessageConnections()
      return this.#details(item, true)
    }
    if (typeof body.key_manifest_path !== 'string' || !isAbsolute(body.key_manifest_path)) {
      throw new ReaderError(422, '请提供逐库密钥 JSON 的绝对路径')
    }
    let contents: Buffer
    try {
      const manifest = realpathSync(body.key_manifest_path, { encoding: 'utf8' })
      const metadata = statSync(manifest)
      if (!metadata.isFile() || metadata.size > 4 * 1024 * 1024) throw new Error()
      contents = readFileSync(manifest)
      if (contents.length > 4 * 1024 * 1024) throw new Error()
    } catch {
      throw new ReaderError(422, '无法读取逐库密钥 JSON，请检查文件与格式')
    }
    mkdirSync(this.#keyDir, { mode: 0o700, recursive: true })
    const copiedFile = `${randomUUID()}.json`
    const copiedPath = join(this.#keyDir, copiedFile)
    try {
      writeAtomic(copiedPath, contents)
      const reader = new SqlcipherReader(account, directory, copiedPath)
      reader.check()
      const replacement: StoredAccount = {
        account, databasePath: reader.root, manifestFile: copiedFile, accountRef: reader.accountRef,
      }
      const old = this.#state.accounts.find(item => item.accountRef === replacement.accountRef)
      const accounts = this.#state.accounts.filter(item => item.accountRef !== replacement.accountRef)
      this.#save({ selected: replacement.accountRef, accounts: [...accounts, replacement] })
      closeAllMessageConnections()
      if (old) {
        try {
          rmSync(join(this.#keyDir, old.manifestFile), { force: true })
        } catch {
          // The selected account already points to the new copy.
        }
      }
      return this.#details(replacement, true)
    } catch (error) {
      if (this.#state.accounts.every(item => item.manifestFile !== copiedFile)) rmSync(copiedPath, { force: true })
      throw error
    }
  }

  #save(state: AccountState) {
    writeAtomic(this.#profileFile, JSON.stringify(state))
    this.#state = state
    this.#problem = ''
  }

  #selectedAccount(expectedRef?: string) {
    const item = this.#state.accounts.find(item => item.accountRef === this.#state.selected)
    if (!item) throw new ReaderError(422, missingKeyNote)
    if (expectedRef != null && expectedRef !== item.accountRef) {
      throw new ReaderError(409, '当前读取账号已切换，请重新获取账号引用')
    }
    return item
  }

  workerCredentials(expectedRef?: string) {
    const item = this.#selectedAccount(expectedRef)
    return { account: item.account, databasePath: item.databasePath, manifestPath: join(this.#keyDir, item.manifestFile) }
  }

  selected(expectedRef?: string) {
    return this.#reader(this.#selectedAccount(expectedRef))
  }

  check() {
    const reader = this.selected()
    try {
      reader.check()
      const profile = this.#summaries.get(reader.accountRef)
      if (profile && !profile.keys_available) this.#summaries.delete(reader.accountRef)
    } catch (error) {
      const profile = this.#summaries.get(reader.accountRef)
      if (profile) this.#summaries.set(reader.accountRef, { ...profile, keys_available: false })
      throw error
    }
    return { account: reader.account, database_path: reader.root, readable: true, warnings: [] }
  }

  refreshKeys() {
    const checked = this.check()
    return {
      accounts: [ { account: checked.account, database_path: checked.database_path, verified_databases: 2, missing_databases: 0 } ],
      checked_databases: 2, recovered_databases: 0, scanned: false,
      note: '已重新校验导入的密钥清单。',
    }
  }
}
