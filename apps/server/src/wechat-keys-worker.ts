import { parentPort, workerData } from 'node:worker_threads'
import { collectDatabasePages, loadExistingPageKeys, savePageKeys, type LocalAccount } from './local-key-files.js'
import { scanWechatProcesses } from './wechat-key-scan.js'
import { activeWechatAccounts } from './windows-wechat-activity.js'
import { ReaderError } from './sqlcipher-reader.js'

export type KeyWorkerInput = { accounts: LocalAccount[]; dataDir: string; imported: Array<[string, string]>; force: boolean; checkOnly?: boolean }
export type KeyRefreshResult = {
  accounts: Array<LocalAccount & { verified_databases: number; missing_databases: number; current_login: boolean }>
  checked_databases: number; recovered_databases: number; scanned: boolean; note: string
  processes?: number; readable_processes?: number; cipher_objects?: number
}

export function refreshAccountKeys(input: KeyWorkerInput): KeyRefreshResult {
  const pages = collectDatabasePages(input.accounts)
  if (!pages.length) throw new ReaderError(422, '未找到可校验的加密数据库页，请检查账号目录及数据库文件')
  const manifests = new Map(input.imported)
  const found = loadExistingPageKeys(pages, input.dataDir, manifests)
  const previous = found.size
  let active = new Set<string>()
  let note = ''
  try {
    active = activeWechatAccounts(pages)
  } catch (error) {
    if (!(error instanceof ReaderError)) throw error
    note = error.message
  }
  const missing = pages.some((page, index) => !found.has(index) && (!active.size || active.has(page.account.database_path)))
  const scanned = !input.checkOnly && missing && (active.size > 0 || found.size === 0 || input.force)
  let stats: { processes?: number; readable_processes?: number; cipher_objects?: number } = {}
  if (scanned) {
    try {
      const result = scanWechatProcesses(pages, found, performance.now() + 90_000)
      note = result.note
      stats = { processes: result.processes, readable_processes: result.readable_processes, cipher_objects: result.cipher_objects }
      if (found.size === previous && !note) note = '未取得新的可用密钥，请确认目标账号已登录；当前微信版本也可能超出扫描器支持范围'
    } catch (error) {
      if (!(error instanceof ReaderError)) throw error
      note = error.message
    }
  }
  if (found.size) savePageKeys(pages, found, input.dataDir, manifests)
  const incomplete = pages.flatMap((page, index) => !found.has(index) ? [page.relative] : [])
  if (incomplete.length) {
    const names = [...new Set(incomplete)].slice(0, 5).join('、')
    note = [`已验证 ${found.size}/${pages.length} 个数据库，${names}${incomplete.length > 5 ? '等数据库' : ''}尚无可用密钥。`, note].filter(Boolean).join(' ')
  } else if (!note) note = scanned ? `已取得并验证 ${found.size} 个数据库的密钥。` : `已验证 ${found.size} 个数据库，复用本地密钥缓存。`
  return {
    accounts: input.accounts.map(account => {
      const owned = pages.flatMap((page, index) => page.account.database_path === account.database_path && page.account.account === account.account ? [index] : [])
      const verified = owned.filter(index => found.has(index)).length
      return { ...account, verified_databases: verified, missing_databases: owned.length - verified,
        current_login: active.has(account.database_path) }
    }),
    checked_databases: pages.length, recovered_databases: found.size - previous, scanned, note, ...stats,
  }
}

if (parentPort) {
  try {
    parentPort.postMessage({ result: refreshAccountKeys(workerData as KeyWorkerInput) })
  } catch (error) {
    parentPort.postMessage({ error: error instanceof ReaderError ? error.message : '读取密钥失败，请检查微信状态和本机数据目录权限' })
  }
}
