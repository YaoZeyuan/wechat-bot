import { copyFile, cp, readFile, writeFile } from 'node:fs/promises'

// DSH may load a new revision as another classic script in the same window.
const [client, icon] = await Promise.all([
  readFile(new URL('../dist/client.js', import.meta.url), 'utf8'),
  readFile(new URL('../apps/web/public/favicon.svg', import.meta.url), 'base64'),
])
// The startup screen is available before the workbench can serve its assets.
const desktopClient = `;(() => {
const wechatWorkbenchIcon = 'data:image/svg+xml;base64,${icon}'
${client}
})();
`
await Promise.all([
  cp(new URL('../apps/agent/skills', import.meta.url), new URL('../dist/agent/skills', import.meta.url), { recursive: true }),
  writeFile(new URL('../dist/desktop/client.js', import.meta.url), desktopClient),
  copyFile(new URL('../src/desktop/package.json', import.meta.url), new URL('../dist/desktop/package.json', import.meta.url)),
])
