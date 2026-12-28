const { contextBridge, ipcRenderer } = require('electron');

const listeners = {
  fullscreen: [],
  maximized: []
};

ipcRenderer.on('fullscreen-changed', (event, value) => {
  listeners.fullscreen.forEach((fn) => fn(value));
});
ipcRenderer.on('maximized-changed', (event, value) => {
  listeners.maximized.forEach((fn) => fn(value));
});

contextBridge.exposeInMainWorld('tvAPI', {
  notifyReady: () => ipcRenderer.send('app:ready'),
  getBundledPlaylist: () => ipcRenderer.invoke('playlist:get-bundled'),
  refreshPlaylist: () => ipcRenderer.invoke('playlist:refresh'),
  getSource: () => ipcRenderer.invoke('source:get'),
  setSource: (url) => ipcRenderer.invoke('source:set', url),
  getChannelPrefs: () => ipcRenderer.invoke('channel-prefs:get'),
  setChannelPrefs: (prefs) => ipcRenderer.invoke('channel-prefs:set', prefs),
  getWindowState: () => ipcRenderer.invoke('window:state'),
  minimize: () => ipcRenderer.send('window:minimize'),
  maximize: () => ipcRenderer.send('window:maximize'),
  close: () => ipcRenderer.send('window:close'),
  setFullscreen: (flag) => ipcRenderer.send('window:fullscreen', flag),
  exitFullscreen: () => ipcRenderer.send('window:exit-fullscreen'),
  openExternal: (url) => ipcRenderer.send('shell:open-external', url),
  onFullscreenChanged: (fn) => {
    if (typeof fn === 'function') listeners.fullscreen.push(fn);
  },
  onMaximizedChanged: (fn) => {
    if (typeof fn === 'function') listeners.maximized.push(fn);
  }
});
