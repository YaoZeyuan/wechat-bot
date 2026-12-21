import { spawnSync } from 'node:child_process'
import { copyFile, mkdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const checkingOnly = process.argv.includes('--check')
const command = spawnSync(process.execPath, [
  createRequire(import.meta.url).resolve('typescript/bin/tsc'),
  '--project',
  fileURLToPath(new URL('./tsconfig.json', import.meta.url)),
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
    new URL('./resource/default_rules.txt', import.meta.url),
    new URL('./dist/default_rules.txt', import.meta.url),
  )
  await copyFile(
    new URL('./src/desktop/package.json', import.meta.url),
    new URL('./dist/desktop/package.json', import.meta.url),
  )
}
