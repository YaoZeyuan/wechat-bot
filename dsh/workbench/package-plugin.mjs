import { spawnSync } from 'node:child_process'
import { constants } from 'node:fs'
import { access, cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createReleaseArchive } from './release-archive.mjs'

const plugin = await realpath(fileURLToPath(new URL('./', import.meta.url)))
const workspace = resolve(plugin, '../..')
const pnpm = process.env.npm_execpath
if (!pnpm || !/\.(?:c?js|mjs|exe)$/i.test(pnpm)) throw new Error('请从仓库运行 pnpm run release 或 pnpm package:dsh')
const createArchive = process.argv.includes('--archive')
if (createArchive && (process.platform !== 'win32' || process.arch !== 'x64')) {
  throw new Error('DSH TGZ 目前仅支持在 Windows x64 上构建')
}

function runPnpm(args, cwd) {
  const executable = pnpm.toLowerCase().endsWith('.exe')
  const result = spawnSync(executable ? pnpm : process.execPath, executable ? args : [pnpm, ...args], {
    cwd, stdio: 'inherit',
  })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error('DSH 插件打包命令失败')
}

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'))
}

async function existingDirectory(path) {
  const entry = await lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!entry) return false
  if (!entry.isDirectory() || await realpath(path) !== path) {
    throw new Error('现有的插件输出位置必须是实际目录')
  }
  return true
}

const stageRoot = join(plugin, '.package')
const release = join(plugin, 'release')
for (const dir of [stageRoot, release]) {
  await mkdir(dir, { recursive: true })
  if (await realpath(dir) !== dir) throw new Error('打包目录必须位于插件工作区内')
}
const stage = await mkdtemp(join(stageRoot, 'bundle-'))
let keepStage = false
try {
  const deployed = join(stage, 'server')
  const serverBuild = createArchive ? join(stage, 'server-dist') : join(deployed, 'dist')
  const webBuild = createArchive ? join(stage, 'web-dist') : join(workspace, 'web', 'dist')
  if (createArchive) {
    runPnpm(['--filter', '@wechat-bot/builtin-plugins', '--filter', 'dsh-wechat-workbench', 'run', 'build'], workspace)
    runPnpm(['--filter', '@wechat-bot/server', 'exec', 'tsc', '-p', 'tsconfig.json', '--outDir', serverBuild], workspace)
    runPnpm(['--filter', 'wechat-bot-web', 'run', 'build', '--outDir', webBuild], workspace)
  }
  runPnpm(['--filter', '@wechat-bot/server', '--prod', 'deploy',
    '--config.inject-workspace-packages=true', '--config.node-linker=hoisted', deployed], workspace)

  const payload = join(stage, 'plugin')
  const runtime = join(payload, 'runtime')
  const server = join(runtime, 'server')
  const example = join(workspace, 'plugins', 'example_receipt')
  const bundledExample = join(runtime, 'plugins', 'example_receipt')
  const notices = join(runtime, 'notices')
  await Promise.all([mkdir(bundledExample, { recursive: true }), mkdir(notices, { recursive: true })])
  await Promise.all([
    cp(join(plugin, 'dist'), join(payload, 'dist'), { recursive: true }),
    cp(join(plugin, 'cordis.patch.yml'), join(payload, 'cordis.patch.yml')),
    cp(webBuild, join(runtime, 'web'), { recursive: true }),
    cp(serverBuild, join(server, 'dist'), { recursive: true }),
    cp(join(deployed, 'assets'), join(server, 'assets'), { recursive: true }),
    cp(join(example, 'plugin.node.json'), join(bundledExample, 'plugin.json')),
    cp(join(example, 'run.mts'), join(bundledExample, 'run.mts')),
    cp(join(workspace, 'LICENSE'), join(notices, 'wechat-bot-LICENSE.txt')),
    cp(join(workspace, 'docs', 'third-party'), join(notices, 'third-party'), { recursive: true }),
  ])
  await writeFile(join(server, 'package.json'), JSON.stringify({ type: 'module' }) + '\n')
  const modules = join(deployed, 'node_modules')
  if (await realpath(modules) !== modules || await realpath(payload) !== payload) {
    throw new Error('生产依赖的暂存位置无效')
  }
  const bundledModules = join(payload, 'node_modules')
  await rename(modules, bundledModules)
  const nativePrebuilds = join(bundledModules, 'better-sqlite3-multiple-ciphers', 'prebuilds')
  if (await realpath(nativePrebuilds) !== nativePrebuilds) throw new Error('原生依赖的暂存位置无效')
  for (const file of await readdir(nativePrebuilds, { withFileTypes: true })) {
    if (file.isFile() && file.name.endsWith('.node') && file.name !== 'win32-x64.node') {
      await rm(join(nativePrebuilds, file.name))
    }
  }
  const source = await readJson(join(plugin, 'package.json'))
  const deployedManifest = await readJson(join(deployed, 'package.json'))
  const requireServer = createRequire(join(server, 'package.json'))
  const builtinDirectory = join(payload, 'node_modules', '@wechat-bot', 'builtin-plugins')
  const { devDependencies, scripts, ...manifest } = source
  await writeFile(join(payload, 'package.json'), JSON.stringify(manifest, null, 2) + '\n')
  for (const name of Object.keys(deployedManifest.dependencies)) {
    const entry = name === '@wechat-bot/builtin-plugins'
      ? join(builtinDirectory, 'dist', 'index.mjs') : requireServer.resolve(name)
    const target = relative(payload, await realpath(entry))
    if (isAbsolute(target) || target === '..' || target.startsWith('..' + sep)) {
      throw new Error('插件导入了包外依赖')
    }
  }
  const { verifyPackagedWxgfDecoder } = await import(pathToFileURL(join(server, 'dist', 'messages', 'wxgf-image.js')).href)
  await Promise.all([
    verifyPackagedWxgfDecoder(server, payload),
    access(join(server, 'dist', 'main.js'), constants.R_OK),
    access(join(runtime, 'web', 'index.html'), constants.R_OK),
    access(join(server, 'assets', 'archive', 'virtual-list.js'), constants.R_OK),
  ])
  if (createArchive) {
    const stagedArchive = join(stage, 'workbench.tgz')
    const archive = join(release, `dsh-wechat-workbench-${manifest.version}-win32-x64.tgz`)
    createReleaseArchive(payload, stagedArchive)
    await rename(stagedArchive, archive)
    console.log(archive)
  } else {
    const destination = join(release, 'dsh-wechat-workbench')
    const previous = join(stage, 'previous')
    const replacing = await existingDirectory(destination)
    if (replacing) {
      const installed = await readJson(join(destination, 'package.json'))
      if (installed.name !== manifest.name) throw new Error('插件输出目录包含其他项目')
      await rename(destination, previous)
    }
    try {
      await rename(payload, destination)
    } catch (error) {
      if (replacing) {
        keepStage = true
        await rename(previous, destination)
        keepStage = false
      }
      throw error
    }
    console.log(destination)
  }
} finally {
  const resolvedStage = await realpath(stage)
  if (resolvedStage !== stage || !relative(stageRoot, resolvedStage).startsWith('bundle-')) {
    throw new Error('打包暂存路径校验失败')
  }
  if (!keepStage) await rm(resolvedStage, { recursive: true, force: true })
}
