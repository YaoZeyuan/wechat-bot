import { copyFile, cp, readFile, writeFile } from 'node:fs/promises'

// DSH may load a new revision as another classic script in the same window.
const client = await readFile(new URL('../dist/client.js', import.meta.url), 'utf8')
await Promise.all([
  cp(new URL('../apps/agent/skills', import.meta.url), new URL('../dist/agent/skills', import.meta.url), { recursive: true }),
  writeFile(new URL('../dist/desktop/client.js', import.meta.url), `;(() => {\n${client}\n})();\n`),
  copyFile(new URL('../src/desktop/package.json', import.meta.url), new URL('../dist/desktop/package.json', import.meta.url)),
])
