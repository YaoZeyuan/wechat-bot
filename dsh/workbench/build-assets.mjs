import { copyFile } from 'node:fs/promises'

await Promise.all([
  copyFile(new URL('./dist/client.js', import.meta.url), new URL('./dist/desktop/client.js', import.meta.url)),
  copyFile(new URL('./src/desktop/package.json', import.meta.url), new URL('./dist/desktop/package.json', import.meta.url)),
])
