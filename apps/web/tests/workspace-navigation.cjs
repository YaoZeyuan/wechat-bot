const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { test } = require('node:test')
const { createMemoryHistory, createRouter } = require('vue-router')
const ts = require('typescript')

const entry = readFileSync(join(__dirname, '../src/main.ts'), 'utf8')
const { outputText } = ts.transpileModule(entry, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
})
const mountEntry = new Function('require', 'window', 'exports', outputText)

function start(panel) {
  const service = { name: 'WorkspaceService' }
  const app = { use: () => app, mount() {} }
  const workbench = {
    isDshWorkbenchPanel: false,
    initializeDshWorkbench() { workbench.isDshWorkbenchPanel = panel },
  }
  let router
  let available = true
  let serviceLoads = 0
  mountEntry(name => {
    if (name === 'vue') return { createApp: () => app }
    if (name === 'vue-router') return {
      createWebHistory: createMemoryHistory,
      createRouter(options) { return router = createRouter(options) },
    }
    if (name === './dshWorkbench') return workbench
    if (name === './WorkspaceService.vue') {
      serviceLoads++
      assert.ok(available, 'the old build asset has been removed')
      return { __esModule: true, default: service }
    }
    if (name.endsWith('.vue')) return { __esModule: true, default: { name } }
    return {}
  }, { location: { pathname: '/plugins' } }, {})
  return { router, service, removeAssets: () => { available = false }, serviceLoads: () => serviceLoads }
}

test('the service control entry opens from the DSH sidebar without requesting an old build asset', async () => {
  const { router, service, removeAssets, serviceLoads } = start(true)
  await router.push('/plugins')
  assert.equal(serviceLoads(), 1)
  removeAssets()
  await router.push('/service')
  const page = router.currentRoute.value
  assert.equal(page.path, '/service')
  assert.equal(page.matched[0].components.default, service)
  assert.equal(serviceLoads(), 1)
})

test('the service control route keeps the embedded DSH permission check', async () => {
  const { router } = start(false)
  await router.push('/service')
  assert.equal(router.currentRoute.value.path, '/history')
})
