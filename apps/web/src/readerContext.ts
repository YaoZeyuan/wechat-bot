import { shallowRef } from 'vue'
import { api, type LocalReaderAccount } from './api'

export const selectedReaderAccount = shallowRef<LocalReaderAccount | null>(null)
export const readerContextLoaded = shallowRef(false)
export const readerContextError = shallowRef('')
type AccountList = Awaited<ReturnType<typeof api.localReaderAccounts>>
let pending: Promise<AccountList> | undefined
let pendingScan = false
let cached: AccountList | undefined
let revision = 0

export function readerIdentity(account: LocalReaderAccount | null | undefined) {
  return account ? `${account.account}\0${account.database_path}` : ''
}

export function localReaderAvatar(account: LocalReaderAccount | null) {
  if (!account) return undefined
  const source = account.avatar_url
  if (source && (source.startsWith('/api/reader/') || /^data:image\/(?:png|jpeg|webp|gif);base64,/i.test(source))) return source
  if (account.account_ref) return '/api/reader/history/avatar?' + new URLSearchParams({ account_ref: account.account_ref, member_id: account.account })
  return undefined
}

export function setReaderAccount(account: LocalReaderAccount | null) {
  revision++
  pending = undefined
  pendingScan = false
  if (cached) {
    const identity = readerIdentity(account)
    const items = cached.items.map(item => readerIdentity(item) === identity ? account! : item)
    if (account && !items.some(item => readerIdentity(item) === identity)) items.push(account)
    cached = { ...cached, items, selected: account }
  }
  selectedReaderAccount.value = account
  readerContextLoaded.value = true
  readerContextError.value = ''
}

export function refreshReaderContext(fresh = false): Promise<AccountList> {
  // A normal GET never supersedes an explicit scan. The scan's result is the
  // newer account snapshot, including for callers entering another page.
  if (pending && (!fresh || pendingScan)) return pending
  if (!fresh && cached && !readerContextError.value) return Promise.resolve(cached)
  return requestContext(false)
}

export function scanLocalAccounts(): Promise<AccountList> {
  if (pending && pendingScan) return pending
  return requestContext(true)
}

function requestContext(scan: boolean): Promise<AccountList> {
  const version = ++revision
  pendingScan = scan
  const request: Promise<AccountList> = (scan ? api.refreshLocalReaderAccounts() : api.localReaderAccounts()).then(result => {
    // All consumers must receive the current selection, not just the header.
    if (version !== revision) return pending ?? refreshReaderContext()
    cached = result
    selectedReaderAccount.value = result.selected
    readerContextLoaded.value = true
    readerContextError.value = ''
    return result
  }).catch((error: unknown) => {
    if (version !== revision) return pending ?? refreshReaderContext()
    readerContextLoaded.value = true
    readerContextError.value = error instanceof Error ? error.message : String(error)
    throw error
  }).finally(() => {
    if (pending === request) { pending = undefined; pendingScan = false }
  })
  pending = request
  return request
}
