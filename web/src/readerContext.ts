import { shallowRef } from 'vue'
import { api, type LocalReaderAccount } from './api'

export const selectedReaderAccount = shallowRef<LocalReaderAccount | null>(null)
export const readerContextLoaded = shallowRef(false)
export const readerContextError = shallowRef('')
type AccountList = Awaited<ReturnType<typeof api.localReaderAccounts>>
let pending: Promise<AccountList> | undefined
let revision = 0

export function readerIdentity(account: LocalReaderAccount | null | undefined) {
  return account ? `${account.account}\0${account.database_path}` : ''
}

export function setReaderAccount(account: LocalReaderAccount | null) {
  revision++
  pending = undefined
  selectedReaderAccount.value = account
  readerContextLoaded.value = true
  readerContextError.value = ''
}

export function refreshReaderContext(fresh = false): Promise<AccountList> {
  if (pending && !fresh) return pending
  const version = ++revision
  const request: Promise<AccountList> = api.localReaderAccounts().then(result => {
    // All consumers must receive the current selection, not just the header.
    if (version !== revision) return pending ?? refreshReaderContext()
    selectedReaderAccount.value = result.selected
    readerContextLoaded.value = true
    readerContextError.value = ''
    return result
  }).catch((error: unknown) => {
    if (version !== revision) return pending ?? refreshReaderContext()
    readerContextLoaded.value = true
    readerContextError.value = error instanceof Error ? error.message : String(error)
    throw error
  }).finally(() => { if (pending === request) pending = undefined })
  pending = request
  return request
}
