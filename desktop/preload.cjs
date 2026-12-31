'use strict'
const { contextBridge, ipcRenderer, webUtils } = require('electron')
const call = (name, ...args) => ipcRenderer.invoke('studio:' + name, ...args)
contextBridge.exposeInMainWorld('studio', {
  state: () => call('state'),
  resources: () => call('resources'),
  pick: () => call('pick'),
  drop: (files) => call('import', Array.from(files, (f) => webUtils.getPathForFile(f)).filter(Boolean)),
  folder: (key) => call('folder', key),
  configure: (settings) => call('settings', settings),
  edit: (id, patch) => call('edit', id, patch),
  queue: (ids) => call('queue', ids),
  cancel: (id) => call('cancel', id),
  pause: (value) => call('pause', value),
  duplicate: (id) => call('duplicate', id),
  remove: (id) => call('remove', id),
  reveal: (id) => call('reveal', id),
  cleanup: () => call('cleanup'),
  control: (action) => call('window', action),
  subscribe: (listener) => {
    const handle = (_, state) => listener(state)
    ipcRenderer.on('studio:changed', handle)
    return () => ipcRenderer.removeListener('studio:changed', handle)
  },
})
