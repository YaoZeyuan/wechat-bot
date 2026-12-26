import { randomUUID, timingSafeEqual } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { ReaderError, record } from '../shared/input.js'

const SAVE_TIMEOUT_MS = 5 * 60_000
const GRANT_PATTERN = /^[A-Za-z0-9_-]{32,128}$/

type SaveResult = { status: 'saved'; path?: string } | { status: 'cancelled' }
let pending = false

export function requireNativeSaveGrant(grant: unknown) {
  const expected = process.env.WECHAT_BOT_DSH_SAVE_GRANT
  if (!process.connected || !process.send || !expected || !GRANT_PATTERN.test(expected)
      || typeof grant !== 'string' || !GRANT_PATTERN.test(grant) || grant.length !== expected.length
      || !timingSafeEqual(Buffer.from(grant), Buffer.from(expected))) {
    throw new ReaderError(403, '请从 DSH 的微信工作台重新打开内嵌页面。')
  }
}

export function requestNativeSave(id: string, signal: AbortSignal, folder = false): Promise<SaveResult> {
  const send = process.send?.bind(process)
  if (!send || !process.connected) throw new ReaderError(503, 'DSH 文件保存暂不可用。')
  if (pending) throw new ReaderError(409, '另一个文件正在保存，请完成后重试。')
  if (signal.aborted) throw new ReaderError(499, '文件保存请求已取消。')

  const requestId = randomUUID().replaceAll('-', '')
  pending = true
  return new Promise((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => cancel(new ReaderError(504, '等待 DSH 保存文件超时，请重试。')), SAVE_TIMEOUT_MS)
    timer.unref()

    function finish(result: SaveResult | ReaderError) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      process.off('message', onResult)
      process.off('disconnect', disconnected)
      signal.removeEventListener('abort', aborted)
      pending = false
      if (result instanceof ReaderError) reject(result)
      else resolve(result)
    }

    function cancel(error: ReaderError) {
      finish(error)
      if (process.connected) {
        try { send?.({ type: 'wechat-native-save-cancel', requestId }, () => {}) } catch { /* Host is stopping. */ }
      }
    }

    function aborted() { cancel(new ReaderError(499, '文件保存请求已取消。')) }
    function disconnected() { finish(new ReaderError(503, 'DSH 文件保存暂不可用。')) }

    function onResult(message: unknown) {
      if (!record(message) || message.type !== 'wechat-native-save-result' || message.requestId !== requestId) return
      switch (message.status) {
        case 'saved': {
          if (!folder) {
            finish({ status: 'saved' })
            break
          }
          const path = message.path
          if (typeof path !== 'string' || path.length > 4096 || /[\u0000-\u001f\u007f]/.test(path) || !isAbsolute(path)) {
            finish(new ReaderError(502, 'DSH 未返回复制后的文件夹位置。'))
            break
          }
          finish({ status: 'saved', path })
          break
        }
        case 'cancelled':
          finish({ status: 'cancelled' })
          break
        case 'busy':
          finish(new ReaderError(409, '另一个文件正在保存，请完成后重试。'))
          break
        case 'failed':
          finish(new ReaderError(502, folder
            ? message.reason === 'directory-unavailable' ? '当前 DSH 版本不支持选择保存目录。' : 'DSH 暂时无法复制文件夹，请从导出记录重试。'
            : 'DSH 暂时无法保存该文件，请从文件列表重试。'))
          break
      }
    }

    process.on('message', onResult)
    process.once('disconnect', disconnected)
    signal.addEventListener('abort', aborted, { once: true })
    try {
      send({ type: 'wechat-native-save-request', requestId, id }, error => {
        if (error) disconnected()
      })
    } catch {
      disconnected()
    }
  })
}
