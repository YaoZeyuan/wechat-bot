import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { Inject, Injectable } from '@nestjs/common'
import { SqlcipherReader, closeAllMessageConnections } from './sqlcipher-reader.js'
import { ReaderError, record } from '../shared/input.js'
import { serverSettings, type ServerSettings } from '../shared/server-settings.js'
import { collectDatabasePages, discoverLocalAccounts, findKeyManifest, storagePath, type LocalAccount } from './accounts/local-key-files.js'
import { activeWechatAccounts } from './accounts/windows-wechat-activity.js'
import type { KeyRefreshResult, KeyWorkerInput } from './accounts/wechat-keys-worker.js'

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

const missingKeyNote = '请先选择本地账号并准备读取数据，也可导入已有逐库密钥 JSON。'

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
    && typeof value.manifestFile === 'string' && (value.manifestFile === '' || /^[a-f0-9-]+\.json$/.test(value.manifestFile))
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
  #refresh?: Promise<KeyRefreshResult>
  #refreshCheckOnly = false
  #lastRefresh?: { completedAt: number; identity: string; result: KeyRefreshResult }
  #worker?: Worker
  #closed = false
  readonly #dataDir: string

  constructor(@Inject(serverSettings) settings: ServerSettings) {
    this.#dataDir = settings.dataDir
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
    if (!item.manifestFile) throw new ReaderError(422, '当前账号尚未取得可用密钥，请点击准备读取数据')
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
      current_login: cached?.current_login ?? false, keys_available: ready,
    }
    this.#summaries.set(item.accountRef, result)
    return result
  }

  list(refresh = false) {
    if (!this.#state.accounts.length || refresh) this.#discover()
    if (refresh) this.#refreshedAt = new Date().toISOString()
    const items = this.#state.accounts.map(item => this.#details(item, refresh))
    const selected = items.find(item => item.account_ref === this.#state.selected) ?? null
    return {
      items, selected, cached: !refresh, refreshed_at: this.#refreshedAt, key_import_supported: true,
      note: this.#problem || (items.length ? '' : missingKeyNote),
    }
  }

  async refreshAccounts() {
    this.#lastRefresh = undefined
    this.#discover()
    if (this.#state.accounts.length) await this.refreshKeys(false, true)
    return { ...this.list(), cached: false }
  }

  #discover() {
    const remembered = this.#state.accounts.map(item => ({ account: item.account, database_path: item.databasePath }))
    const discovered = discoverLocalAccounts({ remembered })
    const accounts = discovered.map(account => {
      const previous = this.#state.accounts.find(item => item.account === account.account && item.databasePath === account.database_path)
      if (previous) return previous
      const accountRef = createHash('sha256').update(`${account.account}\0${account.database_path}`).digest('hex').slice(0, 24)
      return { account: account.account, databasePath: account.database_path, accountRef, manifestFile: '' }
    })
    const selected = this.#state.selected ?? (accounts.length === 1 ? accounts[0]!.accountRef : null)
    const configured = this.#state.accounts.find(item => item.accountRef === selected)
    if (configured && !accounts.some(item => item.accountRef === selected)) {
      this.#readers.delete(configured.accountRef)
      this.#summaries.delete(configured.accountRef)
      accounts.push(configured)
    }
    for (const account of accounts) {
      if (account.manifestFile) continue
      const path = findKeyManifest(this.#dataDir, account.account)
      if (path) {
        try {
          const reader = new SqlcipherReader(account.account, account.databasePath, path)
          reader.check()
          account.manifestFile = this.#copyManifest(readFileSync(path))
        } catch {
          // Keep the account visible so explicit preparation can recover missing keys.
        }
      }
    }
    mkdirSync(this.#dataDir, { recursive: true })
    this.#save({ accounts, selected })
  }

  #copyManifest(contents: Buffer) {
    mkdirSync(this.#keyDir, { mode: 0o700, recursive: true })
    const name = `${randomUUID()}.json`
    writeAtomic(join(this.#keyDir, name), contents)
    return name
  }

  select(body: unknown, monitoringActive = false) {
    this.#lastRefresh = undefined
    if (record(body) && body.key_manifest_path !== undefined && this.#refresh) throw new ReaderError(409, '正在准备读取数据，请等待当前取钥结束后再导入清单')
    if (!record(body) || typeof body.account !== 'string' || typeof body.database_path !== 'string'
        || !body.account.trim() || body.account.length > 256 || /[\\/:\0]/.test(body.account)
        || body.account === '.' || body.account === '..' || !isAbsolute(body.database_path)) {
      throw new ReaderError(422, '请提供账号标识与数据库目录的绝对路径')
    }
    const account = body.account.trim()
    const directory = body.database_path
    const current = this.#state.accounts.find(item => item.accountRef === this.#state.selected)
    if (monitoringActive && (current?.account !== account || current.databasePath !== directory)) {
      throw new ReaderError(409, '切换账号前请先停止后台监听，并等待当前读取结束')
    }
    if (body.key_manifest_path === undefined) {
      const item = this.#state.accounts.find(item => item.account === account && item.databasePath === directory)
      if (!item) throw new ReaderError(404, '所选账号不存在，请先导入逐库密钥清单')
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
      const accounts = this.#state.accounts.filter(item => item.databasePath !== replacement.databasePath)
      this.#save({ selected: replacement.accountRef, accounts: [...accounts, replacement] })
      closeAllMessageConnections()
      if (old?.manifestFile) {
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
    const changed = this.#state.selected !== state.selected
    writeAtomic(this.#profileFile, JSON.stringify(state))
    this.#state = state
    this.#problem = ''
    if (changed) for (const notify of this.#selectionListeners) notify()
  }

  readonly #selectionListeners = new Set<() => void>()
  onSelectionChanged(notify: () => void) {
    this.#selectionListeners.add(notify)
    return () => { this.#selectionListeners.delete(notify) }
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

  // MCP follows the workbench selection, including readable offline history.
  currentUser() {
    const item = this.#selectedAccount()
    return { account_ref: item.accountRef, nickname: this.#details(item).nickname }
  }

  // Only the legacy letter-writing workflow requires a live desktop login.
  requireDesktopLogin(expectedRef: string) {
    const item = this.#selectedAccount(expectedRef)
    const active = activeWechatAccounts(collectDatabasePages([
      { account: item.account, database_path: item.databasePath },
    ]))
    if (!active.has(item.databasePath)) {
      throw new ReaderError(409, '无法确认电脑微信已登录当前读取账号，请核对微信登录和工作台读取账号')
    }
  }

  selected(expectedRef?: string) {
    return this.#reader(this.#selectedAccount(expectedRef))
  }

  snapshotReader(account: string, databasePath: string) {
    const local = findKeyManifest(this.#dataDir, account)
    let path: string
    try {
      path = storagePath(databasePath)
    } catch {
      throw new ReaderError(422, '无法打开离线副本的数据库目录')
    }
    const imported = this.#state.accounts.filter(item => item.account === account && item.manifestFile)
      .sort((left, right) => Number(right.databasePath === path) - Number(left.databasePath === path))
      .map(item => join(this.#keyDir, item.manifestFile))
    const manifests = new Set(local ? [...imported, local] : imported)
    if (!manifests.size) throw new ReaderError(422, '未找到此账号的逐库密钥清单，请先准备读取数据或导入已有清单')
    let failure: ReaderError | undefined
    for (const manifest of manifests) {
      try {
        const source = new SqlcipherReader(account, path, manifest)
        source.check()
        return source
      } catch (error) {
        if (!(error instanceof ReaderError)) throw error
        failure ??= error
      }
    }
    throw failure ?? new ReaderError(422, '无法验证离线副本的逐库密钥清单')
  }

  selectedNickname(expectedRef?: string) {
    const item = this.#selectedAccount(expectedRef)
    return this.#details(item).nickname || item.account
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

  refreshKeys(force = false, checkOnly = false): Promise<KeyRefreshResult> {
    if (this.#closed) return Promise.reject(new ReaderError(503, '服务正在退出'))
    if (this.#refresh) return this.#refreshCheckOnly && !checkOnly
      ? this.#refresh.then(() => this.refreshKeys(force)) : this.#refresh
    if (!this.#state.accounts.length) this.#discover()
    const selected = checkOnly ? null : this.#state.selected
    const targets = this.#state.accounts.filter(item => !selected || item.accountRef === selected)
    const accounts: LocalAccount[] = targets.map(item => ({ account: item.account, database_path: item.databasePath }))
    if (!accounts.length) return Promise.reject(new ReaderError(422, '未找到微信数据目录，请登录微信后刷新账号列表，或指定 WECHAT_DATA_DIR'))
    const imported: KeyWorkerInput['imported'] = targets.filter(item => item.manifestFile)
      .map(item => [item.databasePath, join(this.#keyDir, item.manifestFile)])
    const identity = this.#refreshIdentity(accounts)
    const cached = this.#lastRefresh
    if (!checkOnly && !force && cached?.identity === identity && cached.result.scanned && !cached.result.recovered_databases
        && performance.now() - cached.completedAt < 60_000) return Promise.resolve(cached.result)
    const work = new Promise<KeyRefreshResult>((resolve, reject) => {
      const worker = new Worker(new URL('./accounts/wechat-keys-worker.js', import.meta.url), {
        workerData: { accounts, dataDir: this.#dataDir, imported, force, checkOnly } satisfies KeyWorkerInput,
      })
      this.#worker = worker
      const timer = setTimeout(() => {
        void worker.terminate()
        reject(new ReaderError(408, '本次读取超时，请重新准备读取数据'))
      }, 100_000)
      let response: { result?: KeyRefreshResult; error?: string } | undefined
      worker.on('message', message => { response = message })
      worker.on('error', () => reject(new ReaderError(502, '密钥读取线程异常退出，请检查运行日志或重新启动工作台')))
      worker.on('exit', code => {
        clearTimeout(timer)
        this.#worker = undefined
        if (code !== 0 || !response?.result) {
          reject(new ReaderError(502, response?.error || '密钥读取线程已中断'))
          return
        }
        try {
          const result = response.result
          this.#applyRefresh(result)
          closeAllMessageConnections()
          if (!checkOnly) this.#lastRefresh = { completedAt: performance.now(), identity: this.#refreshIdentity(accounts), result }
          this.#refreshedAt = new Date().toISOString()
          resolve(result)
        } catch {
          reject(new ReaderError(503, '密钥校验通过，但无法更新本地账号清单，请检查应用数据目录权限'))
        }
      })
    })
    this.#refreshCheckOnly = checkOnly
    this.#refresh = work.finally(() => { this.#refresh = undefined; this.#refreshCheckOnly = false })
    return this.#refresh
  }

  #refreshIdentity(accounts: LocalAccount[]) {
    const manifests = accounts.map(account => {
      const stored = this.#state.accounts.find(item => item.account === account.account && item.databasePath === account.database_path)
      const paths = [stored?.manifestFile ? join(this.#keyDir, stored.manifestFile) : undefined,
        findKeyManifest(this.#dataDir, account.account)].filter((value): value is string => !!value)
      const versions = paths.map(path => {
        try {
          if (statSync(path).size > 4 * 1024 * 1024) return 'oversized'
          return createHash('sha256').update(readFileSync(path)).digest('hex')
        } catch { return 'unavailable' }
      })
      return [account.database_path, [...new Set(versions)].sort()]
    })
    const pages = collectDatabasePages(accounts).map(page => [page.account.database_path, page.relative, page.page.subarray(0, 16).toString('hex')])
    return JSON.stringify([pages, manifests])
  }

  #applyRefresh(result: KeyRefreshResult) {
    const staged: string[] = []
    const obsolete: string[] = []
    const accounts = this.#state.accounts.map(item => ({ ...item }))
    try {
      for (const item of accounts) {
        const summary = result.accounts.find(account => account.database_path === item.databasePath && account.account === item.account)
        if (!summary?.verified_databases) continue
        const manifest = findKeyManifest(this.#dataDir, item.account, false)
        if (!manifest) continue
        if (item.manifestFile) obsolete.push(item.manifestFile)
        item.manifestFile = this.#copyManifest(readFileSync(manifest))
        staged.push(item.manifestFile)
      }
      this.#save({ accounts, selected: this.#state.selected })
    } catch (error) {
      for (const file of staged) rmSync(join(this.#keyDir, file), { force: true })
      throw error
    }
    for (const item of accounts) {
      const summary = result.accounts.find(account => account.database_path === item.databasePath && account.account === item.account)
      if (!summary) continue
      const profile = this.#details(item, true)
      this.#summaries.set(item.accountRef, { ...profile, current_login: summary.current_login })
    }
    for (const file of obsolete) {
      try { rmSync(join(this.#keyDir, file), { force: true }) } catch { /* The active index already points at its replacement. */ }
    }
  }

  async onApplicationShutdown() {
    this.#closed = true
    await this.#worker?.terminate()
  }
}
