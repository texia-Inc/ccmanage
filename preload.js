'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('api', {
  getState: () => ipcRenderer.invoke('state:get'),
  pickProject: () => ipcRenderer.invoke('project:pick'),
  addPaths: (paths) => ipcRenderer.invoke('project:addPaths', paths),
  updateProject: (id, patch) => ipcRenderer.invoke('project:update', id, patch),
  removeProject: (id) => ipcRenderer.invoke('project:remove', id),
  moveProject: (id, delta) => ipcRenderer.invoke('project:move', id, delta),
  scan: () => ipcRenderer.invoke('scan:claude'),
  setSettings: (patch) => ipcRenderer.invoke('settings:set', patch),

  start: (id, mode, cols, rows) => ipcRenderer.invoke('pty:start', id, mode, cols, rows),
  write: (id, data) => ipcRenderer.send('pty:write', id, data),
  resize: (id, cols, rows) => ipcRenderer.send('pty:resize', id, cols, rows),
  kill: (id) => ipcRenderer.send('pty:kill', id),
  onData: (fn) => ipcRenderer.on('pty:data', (_e, id, data) => fn(id, data)),
  onExit: (fn) => ipcRenderer.on('pty:exit', (_e, id) => fn(id)),

  setActive: (id) => ipcRenderer.send('active:set', id),
  openFolder: (id) => ipcRenderer.send('folder:open', id),
  clipboardWrite: (text) => ipcRenderer.send('clipboard:write', text),
  clipboardRead: () => ipcRenderer.invoke('clipboard:read'),
  attention: () => ipcRenderer.send('window:attention'),
  pathForFile: (file) => webUtils.getPathForFile(file),
});
