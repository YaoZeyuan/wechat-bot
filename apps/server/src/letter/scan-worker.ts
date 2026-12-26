import { closeAllMessageConnections, SqlcipherReader } from '../reader/sqlcipher-reader.js'
import type { ReaderState } from '../reader/reader-state.js'
import { ReaderError, record } from '../shared/input.js'
import { LetterMaterial } from './material.js'
import type { Scope } from './store.js'

type Setup = { account: string; scope: Scope; grant: ReturnType<ReaderState['workerCredentials']> }

// A worker is dedicated to one job. The workbench passes the same authorized
// read options as its chat export worker, once, through the private IPC channel.
function createMaterial({ account, scope, grant }: Setup) {
  const reader = new SqlcipherReader(grant.account, grant.databasePath, grant.manifestPath)
  if (reader.accountRef !== account) throw new ReaderError(409, '当前读取账号已变化，请核对后继续')
  return new LetterMaterial(reader, scope)
}

if (process.argv[2] === '--letter-scan' && process.connected && process.send) {
  let material: LetterMaterial | undefined
  const close = () => {
    closeAllMessageConnections()
    process.exit(0)
  }
  process.once('disconnect', close)
  process.on('message', async input => {
    if (!record(input) || input.type !== 'wechat-bot:letter-read' || typeof input.sessionId !== 'string'
        || typeof input.id !== 'number' || !Number.isSafeInteger(input.id)
        || (input.cursor !== undefined && typeof input.cursor !== 'string')) return
    const respond = (body: object) => {
      if (!process.connected) return
      process.send?.({ type: 'wechat-bot:letter-page', id: input.id, ...body }, error => { if (error) close() })
    }
    try {
      if (input.setup && material) throw new ReaderError(409, '本次阅读范围已经确定')
      material ??= createMaterial(input.setup as Setup)
      const page = await material.batch(input.sessionId, input.cursor)
      respond({ page })
    } catch (error) {
      respond({ error: error instanceof ReaderError ? error.message : '本次本机读取未完成，请检查读取状态后继续' })
    }
  })
}
