// Serve only synthetic events, with the real workbench and log reader.
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startServer } from '../../server/dist/main.js'
import { RuntimeLogService } from '../../server/dist/observability/runtime-logs.js'

const data = mkdtempDisposableSync(join(tmpdir(), 'wechat-workbench-preview-'))
let app
try {
  process.env.WECHAT_DATA_DIR = join(data.path, 'empty-wechat')
  const logs = new RuntimeLogService(data.path)
  logs.lifecycle({ module: '导出', event: 'export_failed', stage: '导出模拟失败', error: new Error('fixture') })
  await logs.onApplicationShutdown()
  app = await startServer({
    dataDir: data.path, webDist: fileURLToPath(new URL('../dist/', import.meta.url)), port: Number(process.argv[2] ?? 8146),
  }, { forceCloseConnections: true })
  console.log(await app.getUrl() + '/runtime-logs')
  await new Promise(resolve => {
    process.once('SIGINT', resolve)
    process.once('SIGTERM', resolve)
  })
} finally {
  await app?.close()
  data.remove()
}
