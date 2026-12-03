import { spawnSync } from 'node:child_process'
import { copyFile, mkdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const pluginRequire = createRequire(import.meta.url)
// Reuse the same pinned build tools when the workbench already has its dependencies.
const workbenchRequire = createRequire(new URL('../../web/package.json', import.meta.url))

function resolveBuildDependency(specifier) {
  try {
    return pluginRequire.resolve(specifier)
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error
    return workbenchRequire.resolve(specifier)
  }
}

const checkingOnly = process.argv.includes('--check')
let compiler
let nodeTypes
try {
  compiler = resolveBuildDependency('typescript/bin/tsc')
  nodeTypes = resolveBuildDependency('@types/node/package.json')
} catch (error) {
  if (error.code !== 'MODULE_NOT_FOUND') throw error
  console.error('缺少 TypeScript 构建依赖。请在仓库根目录运行 pnpm install。')
  process.exit(1)
}

const command = spawnSync(process.execPath, [
  compiler,
  '--project',
  fileURLToPath(new URL('./tsconfig.json', import.meta.url)),
  '--typeRoots',
  dirname(dirname(nodeTypes)),
  ...(checkingOnly ? ['--noEmit'] : []),
], { stdio: 'inherit' })
if (command.error) throw command.error
if (command.status !== 0) process.exit(command.status ?? 1)

if (!checkingOnly) {
  const output = new URL('./dist/web/', import.meta.url)
  await mkdir(output, { recursive: true })
  for (const file of ['index.html', 'styles.css']) {
    await copyFile(new URL(`./web/${file}`, import.meta.url), new URL(file, output))
  }
  await copyFile(
    new URL('../../server/plugin/chat_trial/default_rules.txt', import.meta.url),
    new URL('./dist/default_rules.txt', import.meta.url),
  )
  await copyFile(
    new URL('./src/desktop/package.json', import.meta.url),
    new URL('./dist/desktop/package.json', import.meta.url),
  )
}
