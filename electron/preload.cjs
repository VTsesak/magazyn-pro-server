const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('serverAPI', {
  isElectron: true,
  getState: () => ipcRenderer.invoke('server:getState'),
  regenerateCode: () => ipcRenderer.invoke('server:regenerateCode'),
  updateConfig: (patch) => ipcRenderer.invoke('server:updateConfig', patch),
  kickClient: (clientId, block = false) => ipcRenderer.invoke('server:kickClient', { clientId, block }),
  unblockClient: (clientId) => ipcRenderer.invoke('server:unblockClient', { clientId }),
  createBackup: (tier, label) => ipcRenderer.invoke('server:createBackup', { tier, label }),
  restoreBackup: (fullPath) => ipcRenderer.invoke('server:restoreBackup', { fullPath }),
  pickDir: (title) => ipcRenderer.invoke('server:pickDir', { title }),
  changeDataDir: (newDir) => ipcRenderer.invoke('server:changeDataDir', { newDir }),
  openPath: (target) => ipcRenderer.invoke('server:openPath', target),
  quit: () => ipcRenderer.invoke('server:quit'),
  onState: (cb) => {
    const h = (_e, data) => cb(data);
    ipcRenderer.on('server:state', h);
    return () => ipcRenderer.removeListener('server:state', h);
  },
  updater: {
    check: () => ipcRenderer.invoke('updater:check'),
    download: () => ipcRenderer.invoke('updater:download'),
    install: () => ipcRenderer.invoke('updater:install'),
  },
});
