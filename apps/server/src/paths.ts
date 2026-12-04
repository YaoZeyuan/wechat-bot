import { fileURLToPath } from 'node:url'
import { dirname } from 'node:path'

export const serverEntry = fileURLToPath(new URL('./main.js', import.meta.url))
export const serverDirectory = dirname(dirname(serverEntry))
export const archiveAssets = new URL('../assets/archive/', import.meta.url)
export const workspaceWebDist = fileURLToPath(new URL('../../../web/dist', import.meta.url))
export const workspacePlugins = fileURLToPath(new URL('../../../plugins', import.meta.url))
