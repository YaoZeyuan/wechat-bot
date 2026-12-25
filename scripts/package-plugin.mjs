import { spawnSync } from 'node:child_process'
import { constants } from 'node:fs'
import { access, cp, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createReleaseArchive } from './release-archive.mjs'

const workspace = await realpath(fileURLToPath(new URL('../', import.meta.url)))
const pnpm = process.env.npm_execpath
const flags = process.argv.slice(2).join(' ')
if (!pnpm || !['', '--publish', '--publish --dry-run'].includes(flags)) {
  throw new Error('请使用 pnpm release 或 pnpm publish:dsh [--dry-run]')
}
if (process.platform !== 'win32' || process.arch !== 'x64') {
  throw new Error('微信工作台目前仅支持在 Windows x64 上打包')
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

const stageRoot = join(workspace, 'node_modules', '.cache', 'wechat-bot')
const release = join(workspace, 'release')
for (const dir of [stageRoot, release]) {
  await mkdir(dir, { recursive: true })
  if (await realpath(dir) !== dir) throw new Error('打包目录必须位于插件工作区内')
}
const stage = await mkdtemp(join(stageRoot, 'bundle-'))
let archive
try {
  const deployed = join(stage, 'server')
  runPnpm(['--filter', '@wechat-bot/server', '--prod', 'deploy',
    '--config.inject-workspace-packages=true', '--config.node-linker=hoisted', deployed], workspace)

  const payload = join(stage, 'plugin')
  const runtime = join(payload, 'runtime')
  const server = join(runtime, 'server')
  const example = join(workspace, 'examples', 'example_receipt')
  const bundledExample = join(runtime, 'plugins', 'example_receipt')
  const notices = join(runtime, 'notices')
  await Promise.all([mkdir(bundledExample, { recursive: true }), mkdir(notices, { recursive: true })])
  await Promise.all([
    cp(join(workspace, 'dist'), join(payload, 'dist'), { recursive: true }),
    cp(join(workspace, 'README.md'), join(payload, 'README.md')),
    cp(join(workspace, 'LICENSE'), join(payload, 'LICENSE')),
    cp(join(workspace, 'cordis.patch.yml'), join(payload, 'cordis.patch.yml')),
    cp(join(workspace, 'apps', 'web', 'dist'), join(runtime, 'web'), { recursive: true }),
    cp(join(deployed, 'dist'), join(server, 'dist'), { recursive: true }),
    cp(join(deployed, 'assets'), join(server, 'assets'), { recursive: true }),
    cp(join(example, 'plugin.json'), join(bundledExample, 'plugin.json')),
    cp(join(example, 'run.mts'), join(bundledExample, 'run.mts')),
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
  const source = await readJson(join(workspace, 'package.json'))
  const deployedManifest = await readJson(join(deployed, 'package.json'))
  const requireServer = createRequire(join(server, 'package.json'))
  const builtinDirectory = join(payload, 'node_modules', '@wechat-bot', 'builtin-plugins')
  const { devDependencies, scripts, packageManager, ...manifest } = source
  manifest.os = ['win32']
  manifest.cpu = ['x64']
  // Let installers know that the tarball owns its entire production dependency tree.
  manifest.dependencies = { ...deployedManifest.dependencies, ...deployedManifest.optionalDependencies }
  for (const name of Object.keys(manifest.dependencies)) {
    const dependency = await readJson(join(bundledModules, name, 'package.json'))
    manifest.dependencies[name] = dependency.version
  }
  manifest.bundleDependencies = Object.keys(manifest.dependencies)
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
    access(join(payload, manifest.main), constants.R_OK),
    access(join(payload, 'dist', 'agent', 'skills', '.private', 'year-end-letter', 'SKILL.md'), constants.R_OK),
    access(join(payload, 'dist', 'desktop', 'client.js'), constants.R_OK),
    access(join(payload, 'dist', 'desktop', 'index.js'), constants.R_OK),
    access(join(nativePrebuilds, 'win32-x64.node'), constants.R_OK),
    access(join(server, 'dist', 'main.js'), constants.R_OK),
    access(join(server, 'dist', 'letter', 'tasks.js'), constants.R_OK),
    access(join(runtime, 'web', 'index.html'), constants.R_OK),
    ...['virtual-list.js', 'forwarded.js', 'forwarded.css', 'image-preview.js', 'image-preview.css']
      .map(name => access(join(server, 'assets', 'archive', name), constants.R_OK)),
  ])
  const stagedArchive = join(stage, 'workbench.tgz')
  archive = join(release, manifest.name + '-' + manifest.version + '.tgz')
  createReleaseArchive(payload, stagedArchive)
  await rename(stagedArchive, archive)
  console.log(archive)
} finally {
  const resolvedStage = await realpath(stage)
  if (resolvedStage !== stage || !relative(stageRoot, resolvedStage).startsWith('bundle-')) {
    throw new Error('打包暂存路径校验失败')
  }
  await rm(resolvedStage, { recursive: true, force: true })
}

if (flags.startsWith('--publish')) {
  // Publish the exact archive verified above. Repacking the workspace drops the embedded runtime.
  const npmCli = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
  const args = ['publish', archive, '--ignore-scripts', '--access', 'public', '--tag', 'latest',
    '--registry', 'https://registry.npmjs.org/']
  if (flags.endsWith('--dry-run') || process.env.npm_config_dry_run === 'true') args.push('--dry-run')
  const result = spawnSync(process.execPath, [npmCli, ...args], { cwd: workspace, stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error('npm 发布命令执行失败')
}
