import { lstatSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const serverDirectory = realpathSync(fileURLToPath(new URL('../', import.meta.url)))
const outputDirectory = join(serverDirectory, 'dist')
const entry = lstatSync(outputDirectory, { throwIfNoEntry: false })

if (entry) {
  if (!entry.isDirectory() || realpathSync(outputDirectory) !== outputDirectory) {
    throw new Error('Expected dist to be a real directory inside the server workspace')
  }
  rmSync(outputDirectory, { recursive: true })
}
