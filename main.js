const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');
const { app, BrowserWindow, dialog, ipcMain } = require('electron');
const { autoUpdater } = require('electron-updater');
const log = require('electron-log/main');
const getPortPromise = import('get-port').then((mod) => mod.default || mod);

app.disableHardwareAcceleration();
app.commandLine.appendSwitch('disable-gpu');

log.initialize();
log.transports.file.level = 'info';
autoUpdater.logger = log;
autoUpdater.autoDownload = true;
autoUpdater.autoInstallOnAppQuit = true;

const AUTO_UPDATE_EVENT_CHANNEL = 'auto-updater:event';

const sendAutoUpdateEvent = (status, payload = {}) => {
  if (mainWindow?.isDestroyed()) return;
  mainWindow?.webContents?.send(AUTO_UPDATE_EVENT_CHANNEL, {
    status,
    ...payload,
    timestamp: new Date().toISOString(),
  });
};

const registerAutoUpdateHandlers = () => {
  ipcMain.handle('auto-update:get-version', () => ({ version: app.getVersion() }));

  if (!app.isPackaged) {
    ipcMain.handle('auto-update:check', async () => ({ skipped: true }));
    ipcMain.handle('auto-update:download', async () => ({ skipped: true }));
    ipcMain.handle('auto-update:quit-and-install', async () => {
      app.quit();
      return { ok: true };
    });
    return;
  }

  autoUpdater.on('checking-for-update', () => {
    sendAutoUpdateEvent('checking');
  });

  autoUpdater.on('update-available', (info) => {
    sendAutoUpdateEvent('update-available', { version: info?.version || null });
  });

  autoUpdater.on('update-not-available', (info) => {
    sendAutoUpdateEvent('update-not-available', { version: info?.version || null });
  });

  autoUpdater.on('error', (error) => {
    const message = error?.message || String(error);
    log.error('Auto-update error', error);
    sendAutoUpdateEvent('error', { message });
  });

  autoUpdater.on('download-progress', (progress) => {
    sendAutoUpdateEvent('download-progress', {
      percent: progress?.percent ?? 0,
      transferred: progress?.transferred ?? 0,
      total: progress?.total ?? 0,
      bytesPerSecond: progress?.bytesPerSecond ?? 0,
    });
  });

  autoUpdater.on('update-downloaded', (info) => {
    const version = info?.version || null;
    sendAutoUpdateEvent('update-downloaded', { version });

    if (!mainWindow || mainWindow.isDestroyed()) {
      autoUpdater.quitAndInstall();
      return;
    }

    dialog
      .showMessageBox(mainWindow, {
        type: 'question',
        buttons: ['Restart Now', 'Later'],
        defaultId: 0,
        cancelId: 1,
        title: 'Update Ready',
        message: 'A new version of Exam Office is ready to install.',
        detail: 'Restart now to finish updating, or choose Later to install on next launch.',
      })
      .then((result) => {
        if (result.response === 0) {
          autoUpdater.quitAndInstall();
        }
      })
      .catch((err) => {
        log.error('Failed to present update dialog', err);
      });
  });

  ipcMain.handle('auto-update:check', async () => {
    try {
      const { updateInfo } = await autoUpdater.checkForUpdates();
      return { ok: true, version: updateInfo?.version || null };
    } catch (err) {
      log.error('Failed to check for updates', err);
      sendAutoUpdateEvent('error', { message: err?.message || String(err) });
      throw err;
    }
  });

  ipcMain.handle('auto-update:download', async () => {
    try {
      await autoUpdater.downloadUpdate();
      return { ok: true };
    } catch (err) {
      log.error('Failed to download update', err);
      sendAutoUpdateEvent('error', { message: err?.message || String(err) });
      throw err;
    }
  });

  ipcMain.handle('auto-update:quit-and-install', () => {
    autoUpdater.quitAndInstall();
    return { ok: true };
  });
};

const loadEnvFile = (filePath) => {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#'))
      .forEach((line) => {
        const separatorIndex = line.indexOf('=');
        if (separatorIndex <= 0) return;
        const key = line.slice(0, separatorIndex).trim();
        if (!key) return;
        let value = line.slice(separatorIndex + 1).trim();
        if (
          (value.startsWith('"') && value.endsWith('"')) ||
          (value.startsWith("'") && value.endsWith("'"))
        ) {
          value = value.slice(1, -1);
        }
        if (!(key in process.env)) {
          process.env[key] = value;
        }
      });
    return true;
  } catch (err) {
    log.warn?.(`Failed to load env file at ${filePath}: ${err.message}`);
    return false;
  }
};

const loadDesktopEnvOverrides = () => {
  const envCandidates = [
    path.join(__dirname, '.env.desktop'),
    path.join(__dirname, '..', 'desktop.env'),
  ];

  for (const envPath of envCandidates) {
    if (envPath && fs.existsSync(envPath)) {
      if (loadEnvFile(envPath)) {
        log.info?.(`Loaded desktop env overrides from ${envPath}`);
      }
      break;
    }
  }
};

let closeServer = null;
let serverPort = null;
let mainWindow = null;
let shuttingDown = false;

loadDesktopEnvOverrides();
registerAutoUpdateHandlers();

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const resolveServerEntry = () => {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'server', 'index.js');
  }
  return path.join(__dirname, '..', 'server', 'index.js');
};

const resolveRendererEntry = () => {
  if (app.isPackaged) {
    return path.join(__dirname, 'client', 'dist', 'index.html');
  }
  return path.join(__dirname, '..', 'client', 'dist', 'index.html');
};

const resolveAppIcon = () => {
  if (app.isPackaged) {
    return path.join(__dirname, 'build', 'icon.png');
  }
  return path.join(__dirname, 'build', 'icon.png');
};

const ensureDataDirectories = () => {
  const baseDir = app.isPackaged
    ? app.getPath('userData')
    : path.join(__dirname, '..', 'server');

  const cacheDir = process.env.SQLITE_CACHE_DIR || path.join(baseDir, 'cache-data');
  const uploadDir = process.env.UPLOAD_ROOT || path.join(baseDir, 'uploads');

  fs.mkdirSync(cacheDir, { recursive: true });
  fs.mkdirSync(uploadDir, { recursive: true });

  return { cacheDir, uploadDir };
};

const waitForBackendReady = async (healthUrl, timeoutMs = 20000) => {
  const startedAt = Date.now();

  while (Date.now() - startedAt < timeoutMs) {
    try {
      const response = await fetch(healthUrl, { cache: 'no-store' });
      if (response.ok) {
        return;
      }
    } catch (err) {
      // Server not ready yet; swallow and retry.
    }
    await wait(400);
  }

  throw new Error(`Timed out waiting for backend at ${healthUrl}`);
};

const ensureBackend = async () => {
  if (serverPort) {
    return serverPort;
  }

  const preferredPort = Number(process.env.PORT) || 10000;
  const getPort = await getPortPromise;
  const candidatePorts = [preferredPort];
  for (let p = preferredPort + 1; p < preferredPort + 10; p += 1) {
    candidatePorts.push(p);
  }

  const port = await getPort({ port: candidatePorts });
  serverPort = port;

  const { cacheDir, uploadDir } = ensureDataDirectories();

  process.env.PORT = String(port);
  process.env.NODE_ENV = process.env.NODE_ENV || 'production';
  process.env.RUN_BACKFILL = process.env.RUN_BACKFILL || 'false';
  process.env.CACHE_FLUSH_INTERVAL_MS = process.env.CACHE_FLUSH_INTERVAL_MS || '60000';
  process.env.ELECTRON_API_BASE = `http://127.0.0.1:${port}/api`;
  process.env.UPLOAD_ROOT = uploadDir;
  process.env.SQLITE_CACHE_DIR = cacheDir;
  process.env.DISABLE_SQLITE_CACHE = process.env.DISABLE_SQLITE_CACHE || 'true';

  if (!closeServer) {
    const serverEntry = resolveServerEntry();
    const serverModuleUrl = pathToFileURL(serverEntry).href;
    try {
      process.chdir(path.dirname(serverEntry));
      const serverModule = await import(serverModuleUrl);
      closeServer = serverModule.closeServer;
    } catch (err) {
      log.error('Failed to boot backend', err);
      throw err;
    }
  }

  try {
    await waitForBackendReady(`${process.env.ELECTRON_API_BASE}/env`);
    log.info(`Backend ready on port ${port}`);
  } catch (err) {
    log.error('Backend failed to start', err);
    throw err;
  }

  return port;
};


const createWindow = async () => {
  try {
    await ensureBackend();
  } catch (err) {
    await dialog.showMessageBox({
      type: 'error',
      title: 'Backend Failed to Start',
      message: 'The embedded API failed to start. Please inspect the logs and try again.',
      detail: String(err?.message || err),
    });
    app.quit();
    return;
  }

  const indexPath = resolveRendererEntry();

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    show: false,
    icon: resolveAppIcon(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  await mainWindow.loadFile(indexPath);

  mainWindow.webContents.on('console-message', (_event, level, message, line, sourceId) => {
    log.info(`[console:${level}] ${message} (${sourceId}:${line})`);
  });

  const shouldOpenDevTools =
    String(process.env.ELECTRON_OPEN_DEVTOOLS || '').toLowerCase() === 'true';
  if (!app.isPackaged && shouldOpenDevTools) {
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  }

  mainWindow.once('ready-to-show', () => {
    mainWindow?.show();
  });

  log.info('Renderer loaded from', indexPath);
};

const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;

  try {
    if (closeServer) {
      await closeServer();
      closeServer = null;
    }
  } catch (err) {
    log.error('Error while shutting down backend', err);
  } finally {
    app.exit();
  }
};

app
  .whenReady()
  .then(async () => {
    await createWindow();
    if (app.isPackaged) {
      try {
        await autoUpdater.checkForUpdatesAndNotify();
      } catch (err) {
        log.warn('Initial auto-update check failed', err);
      }
    }
  })
  .catch((err) => {
    log.error('Failed to initialise application', err);
    app.quit();
  });

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow().catch((err) => {
      log.error('Failed to recreate window', err);
      app.quit();
    });
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('before-quit', (event) => {
  if (shuttingDown) return;
  event.preventDefault();
  shutdown();
});

process.on('uncaughtException', (err) => {
  log.error('Uncaught exception', err);
});

process.on('unhandledRejection', (reason) => {
  log.error('Unhandled rejection', reason);
});
