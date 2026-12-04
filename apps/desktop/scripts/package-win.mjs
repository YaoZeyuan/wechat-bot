import { spawnSync } from 'node:child_process'
import { constants } from 'node:fs'
import { access, cp, lstat, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import builder from 'electron-builder'
import { verifyPackagedWxgfDecoder } from '../../server/dist/messages/wxgf-image.js'

const desktop = fileURLToPath(new URL('../', import.meta.url))
const root = resolve(desktop, '../..')
const web = join(root, 'web', 'dist')
const examplePlugin = join(root, 'plugins', 'example_receipt')

function deployServer(destination) {
  const pnpm = process.env.npm_execpath
  if (!pnpm || !/\.(?:c?js|mjs|exe)$/i.test(pnpm)) {
    throw new Error('请使用 pnpm package:win 启动打包。')
  }
  const isExecutable = pnpm.toLowerCase().endsWith('.exe')
  const flags = [
    '--dir', root, '--filter', '@wechat-bot/server', '--prod', 'deploy',
    '--config.inject-workspace-packages=true',
    '--config.node-linker=hoisted', destination,
  ]
  const result = spawnSync(isExecutable ? pnpm : process.execPath, isExecutable ? flags : [pnpm, ...flags], {
    cwd: root,
    stdio: 'inherit',
  })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error('服务生产依赖整理失败。')
}

async function packageWindows(serverRuntime) {
  const { build, Arch, Platform } = builder
  const desktopImport = createRequire(join(desktop, 'package.json'))
  const reusableElectron = process.platform === 'win32' && process.arch === 'x64'
    ? dirname(desktopImport('electron'))
    : undefined
  await build({
    projectDir: desktop,
    targets: Platform.WINDOWS.createTarget(['nsis'], Arch.x64),
    publish: 'never',
    config: {
      appId: 'io.github.yaozeyuan.wechatbot',
      productName: '微信工作台',
      executableName: 'wechat-bot',
      artifactName: 'wechat-bot-${version}-windows-${arch}-setup.${ext}',
      directories: { output: 'artifacts', buildResources: 'build' },
      files: ['dist/**/*', 'package.json'],
      asar: true,
      npmRebuild: false,
      electronDist: reusableElectron,
      afterPack: async ({ appOutDir }) => {
        // extraResources ignores node_modules. Keep service dependencies next to its
        // executable entry outside ASAR, where Node-API can open the native binary.
        const modules = join(serverRuntime, 'node_modules')
        const shippedServer = join(appOutDir, 'resources', 'server')
        const shippedModules = join(shippedServer, 'node_modules')
        await cp(modules, shippedModules, {
          recursive: true,
          async filter(filename) {
            const parts = relative(modules, filename).split(/[\\/]/)
            if (parts[0] === '.pnpm' || parts.includes('.bin')) return false
            if (parts.at(-3) === 'better-sqlite3-multiple-ciphers' && parts.at(-2) === 'prebuilds') {
              if (parts.at(-1) !== 'win32-x64.node') return false
            }
            if ((await lstat(filename)).isSymbolicLink()) {
              throw new Error(`已部署的服务依赖包含链接：${parts.join('/')}。`)
            }
            return true
          },
        })
        const shippedImport = createRequire(join(shippedServer, 'package.json'))
        shippedImport.resolve('@nestjs/core')
        shippedImport.resolve('koffi')
        await Promise.all([
          verifyPackagedWxgfDecoder(shippedServer),
          access(join(shippedModules, 'better-sqlite3-multiple-ciphers', 'prebuilds', 'win32-x64.node')),
          access(join(shippedModules, '@wechat-bot', 'builtin-plugins', 'dist', 'index.mjs')),
          ...['virtual-list.js', 'image-preview.js', 'image-preview.css'].map(filename =>
            access(join(shippedServer, 'assets', 'archive', filename))
          ),
        ])
        if (process.platform === 'win32') {
          const checked = spawnSync(join(appOutDir, 'wechat-bot.exe'), [
            join(desktop, 'scripts', 'check-native-ffi.cjs'), shippedServer, '--self-contained',
          ], {
            env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
            windowsHide: true,
            timeout: 15000,
            encoding: 'utf8',
          })
          if (checked.error || checked.status !== 0) {
            throw new Error('安装包中的 Windows API 运行时加载校验失败。')
          }
          const summary = JSON.parse(checked.stdout.trim())
          if (!summary.windows_ffi) throw new Error('安装包中的 Windows API 校验未返回结果。')
        }
      },
      extraResources: [
        { from: serverRuntime, to: 'server', filter: ['dist/**/*', 'assets/**/*', 'package.json'] },
        { from: web, to: 'web' },
        { from: join(desktop, 'build', 'icon.png'), to: 'icon.png' },
        { from: join(examplePlugin, 'plugin.node.json'), to: 'plugins/example_receipt/plugin.json' },
        { from: join(examplePlugin, 'run.mts'), to: 'plugins/example_receipt/run.mts' },
        { from: join(root, 'LICENSE'), to: 'notices/wechat-bot-LICENSE.txt' },
        { from: join(root, 'docs', 'third-party'), to: 'notices/third-party' },
      ],
      win: { icon: 'build/icon.png' },
      nsis: {
        oneClick: false,
        perMachine: false,
        allowToChangeInstallationDirectory: true,
        deleteAppDataOnUninstall: false,
        shortcutName: '微信工作台',
      },
    },
  })
}

await Promise.all([
  access(join(desktop, 'dist', 'main.js'), constants.R_OK),
  access(join(desktop, 'dist', 'preload.cjs'), constants.R_OK),
  access(join(root, 'apps', 'server', 'dist', 'main.js'), constants.R_OK),
  access(join(web, 'index.html'), constants.R_OK),
])

const desktopPath = await realpath(desktop)
const stageParent = join(desktopPath, '.package')
await mkdir(stageParent, { recursive: true })
if (await realpath(stageParent) !== stageParent) throw new Error('打包暂存目录不能指向工作区外部。')
const stage = await mkdtemp(join(stageParent, 'release-'))
try {
  const serverRuntime = join(stage, 'server')
  deployServer(serverRuntime)
  await access(join(serverRuntime, 'dist', 'main.js'), constants.R_OK)
  const stagedImport = createRequire(join(serverRuntime, 'package.json'))
  const entries = [
    ['@nestjs/core', stagedImport.resolve('@nestjs/core')],
    ['better-sqlite3-multiple-ciphers', stagedImport.resolve('better-sqlite3-multiple-ciphers')],
    ['koffi', stagedImport.resolve('koffi')],
    ['@koromix/koffi-win32-x64', createRequire(stagedImport.resolve('koffi')).resolve('@koromix/koffi-win32-x64')],
    ['@wechat-bot/builtin-plugins', join(serverRuntime, 'node_modules', '@wechat-bot', 'builtin-plugins', 'dist', 'index.mjs')],
  ]
  for (const [dependency, filename] of entries) {
    const location = relative(serverRuntime, await realpath(filename))
    if (isAbsolute(location) || location.split(/[\\/]/)[0] === '..') {
      throw new Error(`服务依赖 ${dependency} 链接到了打包目录外部。`)
    }
  }
  await packageWindows(serverRuntime)
} finally {
  const stagePath = await realpath(stage)
  if (dirname(stagePath) !== stageParent || !basename(stagePath).startsWith('release-')) {
    throw new Error('打包暂存目录已改变，请检查工作区目录。')
  }
  await rm(stagePath, { recursive: true, force: true })
}
