const { contextBridge, ipcRenderer } = require('electron') as typeof import('electron')

contextBridge.exposeInMainWorld('wechatDesktop', {
  chooseDatabaseDirectory: (): Promise<string | null> => ipcRenderer.invoke('workspace:choose-database-directory'),
  chooseKeyManifest: (): Promise<string | null> => ipcRenderer.invoke('workspace:choose-key-manifest'),
})
