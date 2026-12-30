const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('desktop', {
  call: (message) => ipcRenderer.invoke('browser:command', message),
  overlay: (open) => ipcRenderer.send('browser:overlay', open === true),
  suggestionRows: (instance, tab, rows) => ipcRenderer.send('browser:suggestions', instance, tab, rows),
  listen: (callback) => {
    ipcRenderer.on('browser:update', (_event, kind, value) => callback(kind, value))
  },
})
