const assert = require('node:assert/strict')
const { realpathSync } = require('node:fs')
const { createRequire } = require('node:module')
const { isAbsolute, join, relative, sep } = require('node:path')

const server = process.argv[2]
assert.ok(server && isAbsolute(server), '必须提供服务目录的绝对路径')
assert.equal(process.platform, 'win32')
const serverRequire = createRequire(join(server, 'package.json'))
if (process.argv.includes('--self-contained')) {
  const packagePath = serverRequire.resolve('koffi')
  const optionalRequire = createRequire(packagePath)
  for (const dependency of [packagePath, optionalRequire.resolve('@koromix/koffi-win32-x64')]) {
    const location = relative(realpathSync(server), realpathSync(dependency))
    assert.ok(location && !isAbsolute(location) && location !== '..' && !location.startsWith('..' + sep),
      'Windows API 依赖应位于已打包的服务目录内')
  }
}
const koffi = serverRequire('koffi')
const kernel = koffi.load('kernel32.dll')
const currentProcessId = kernel.func('uint32_t __stdcall GetCurrentProcessId(void)')
assert.equal(currentProcessId(), process.pid)
kernel.unload()
console.log(JSON.stringify({ windows_ffi: true, node: process.versions.node, electron: process.versions.electron ?? null }))
