import { randomBytes } from 'node:crypto'

export type NativeSaveResult = 'saved' | 'cancelled' | 'failed' | 'busy'
type SaveRequest = { id: string; requestId: string }
type ResultDetails = { path?: string; reason?: 'directory-unavailable' }
type Pending = {
  request: SaveRequest; claimed: boolean; cancelled?: boolean; expires: number
  ready?: boolean; folderAccount?: string; copying?: boolean
  reply(status: NativeSaveResult, details?: ResultDetails): void
}

const REQUEST_ID = /^[a-f0-9]{32}$/

export class NativeSaveBridge {
  readonly grant = randomBytes(32).toString('hex')
  #pending?: Pending

  receive(message: unknown, send: (message: object) => void) {
    if (!message || typeof message !== 'object') return
    const { type, requestId, id } = message as Record<string, unknown>
    if (typeof requestId !== 'string' || !REQUEST_ID.test(requestId)) return
    if (type === 'wechat-native-save-cancel') {
      if (this.#pending?.request.requestId === requestId) {
        if (this.#pending.claimed) this.#pending.cancelled = true
        else this.#pending = undefined
      }
      return
    }
    if (type !== 'wechat-native-save-request' || typeof id !== 'string' || !REQUEST_ID.test(id)) return
    const reply = (status: NativeSaveResult, details?: ResultDetails) =>
      send({ type: 'wechat-native-save-result', requestId, status, ...details })
    if (this.#current()) {
      reply('busy')
      return
    }
    this.#pending = { request: { id, requestId }, claimed: false, expires: Date.now() + 300_000, reply }
  }

  claim() {
    const pending = this.#current()
    if (!pending || pending.claimed) return undefined
    pending.claimed = true
    return pending.request
  }

  isClaimed(requestId: string) {
    const pending = this.#current()
    return pending?.claimed === true && !pending.cancelled && pending.request.requestId === requestId
  }

  bind(requestId: string, folderAccount?: string) {
    const pending = this.#current()
    if (!pending || !this.isClaimed(requestId)) return
    pending.ready = true
    pending.folderAccount = folderAccount
  }

  beginFolderCopy(requestId: string) {
    const pending = this.#current()
    if (!pending?.folderAccount || pending.copying || !this.isClaimed(requestId)) return undefined
    pending.copying = true
    return { id: pending.request.id, account: pending.folderAccount }
  }

  finishSelection(requestId: string, status: NativeSaveResult, reason?: ResultDetails['reason']) {
    const pending = this.#current()
    if (!pending?.ready || pending.copying) return false
    return this.finish(requestId, status, reason && pending?.folderAccount ? { reason } : undefined)
  }

  finish(requestId: string, status: NativeSaveResult, details?: ResultDetails) {
    const pending = this.#current()
    if (!pending?.claimed || pending.request.requestId !== requestId) return false
    if (pending.folderAccount && status === 'saved' && (!pending.copying || !details?.path)) return false
    this.#pending = undefined
    if (pending.cancelled) pending.reply('cancelled')
    else pending.reply(status, details)
    return true
  }

  #current() {
    if (this.#pending && this.#pending.expires <= Date.now()) this.#pending = undefined
    return this.#pending
  }
}
