const { contextBridge, ipcRenderer } = require('electron');

const apiBase = process.env.ELECTRON_API_BASE || 'http://127.0.0.1:10000/api';

contextBridge.exposeInMainWorld('__ELECTRON_DESKTOP__', {
  apiBase,
  getVersion: () => ipcRenderer.invoke('auto-update:get-version'),
  checkForUpdates: () => ipcRenderer.invoke('auto-update:check'),
  downloadUpdate: () => ipcRenderer.invoke('auto-update:download'),
  quitAndInstall: (options) =>
    ipcRenderer.invoke('auto-update:quit-and-install', options),
  onAutoUpdateEvent: (callback) => {
    if (typeof callback !== 'function') {
      return () => {};
    }
    const listener = (_event, payload) => {
      try {
        callback(payload);
      } catch (err) {
        // Swallow renderer errors so they don't break the bridge.
      }
    };
    ipcRenderer.on('auto-updater:event', listener);
    return () => {
      ipcRenderer.removeListener('auto-updater:event', listener);
    };
  },
});

try {
  globalThis.__ELECTRON_API_BASE = apiBase;
} catch (err) {
  // Ignore if globalThis is unavailable.
}
