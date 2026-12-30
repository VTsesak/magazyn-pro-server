const { app, BrowserWindow, Tray, Menu, nativeImage, ipcMain, dialog, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const { autoUpdater } = require('electron-updater');
const { MagazynServerEngine, generatePairCode } = require('./serverCore.cjs');
const { ensureDir } = require('./db.cjs');

app.setName('MagazynProServer');
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
  process.exit(0);
}

let mainWindow = null;
let tray = null;
let engine = null;
let isQuitting = false;

function getBootstrapConfigPath() {
  return path.join(app.getPath('appData'), 'MagazynProServer', 'bootstrap.json');
}

function getDataDir() {
  const defaultDir = path.join(app.getPath('appData'), 'MagazynProServer', 'data');
  try {
    const bp = getBootstrapConfigPath();
    if (fs.existsSync(bp)) {
      const cfg = JSON.parse(fs.readFileSync(bp, 'utf8'));
      if (cfg.dataDir) { ensureDir(cfg.dataDir); return cfg.dataDir; }
    }
  } catch {}
  ensureDir(defaultDir);
  return defaultDir;
}

function saveDataDir(dirPath) {
  const bp = getBootstrapConfigPath();
  ensureDir(path.dirname(bp));
  fs.writeFileSync(bp, JSON.stringify({ dataDir: dirPath }, null, 2), 'utf8');
}

function resolveIcon() {
  const candidates = [
    path.join(__dirname, '..', 'build', 'icon.png'),
    path.join(__dirname, '..', 'dist', 'icon.png'),
    path.join(__dirname, '..', 'public', 'icon.png'),
  ];
  return candidates.find(p => fs.existsSync(p));
}

function updateTrayMenu() {
  if (!tray) return;
  const onlineCount = engine ? engine.listClients().filter(c => c.status === 'online').length : 0;
  const running = Boolean(engine?.httpServer?.listening);
  tray.setToolTip(`Сервер Магазин Pro — ${running ? `Онлайн (ПК: ${onlineCount})` : 'Зупинено'}`);
  const menu = Menu.buildFromTemplate([
    { label: `Статус: ${running ? `● Онлайн (ПК: ${onlineCount})` : '○ Зупинено'}`, enabled: false },
    { type: 'separator' },
    { label: 'Відкрити панель', click: () => { if (mainWindow) { mainWindow.show(); mainWindow.focus(); } } },
    { label: 'Створити бекап зараз', click: () => { engine?.storeDb?.createBackup('permanent', 'manual', engine.config.mirrorDir); notifyRenderer(); } },
    { type: 'separator' },
    { label: 'Зупинити й вийти', click: async () => { isQuitting = true; if (engine) await engine.stop(); app.quit(); } },
  ]);
  tray.setContextMenu(menu);
}

function notifyRenderer() {
  updateTrayMenu();
  if (mainWindow && !mainWindow.isDestroyed() && engine) {
    mainWindow.webContents.send('server:state', engine.getDashboardState());
  }
}

function createWindow(startHidden = false) {
  const iconPath = resolveIcon();
  mainWindow = new BrowserWindow({
    width: 1080,
    height: 740,
    minWidth: 880,
    minHeight: 600,
    show: !startHidden,
    backgroundColor: '#F9FAFB',
    title: 'Сервер Магазин Pro',
    icon: iconPath,
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#FFFFFF', symbolColor: '#374151', height: 48 },
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  // Clicking X hides to System Tray instead of killing the server!
  mainWindow.on('close', (e) => {
    if (!isQuitting) {
      e.preventDefault();
      mainWindow.hide();
    }
  });

  const devUrl = process.env.VITE_DEV_SERVER_URL || 'http://127.0.0.1:5174';
  const distIndex = path.join(__dirname, '..', 'dist', 'index.html');
  if (!app.isPackaged && process.env.USE_DEV_SERVER === '1') mainWindow.loadURL(devUrl);
  else if (fs.existsSync(distIndex)) mainWindow.loadFile(distIndex);
  else mainWindow.loadURL(devUrl);
}

function createTray() {
  const iconPath = resolveIcon();
  const img = iconPath ? nativeImage.createFromPath(iconPath).resize({ width: 16, height: 16 }) : nativeImage.createEmpty();
  tray = new Tray(img);
  tray.on('double-click', () => { if (mainWindow) { mainWindow.show(); mainWindow.focus(); } });
  updateTrayMenu();
}

app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
});

app.whenReady().then(async () => {
  const startMinimized = process.argv.includes('--minimized');
  const dataDir = getDataDir();
  engine = new MagazynServerEngine(dataDir, { onStateChange: notifyRenderer });
  await engine.start();

  createTray();
  createWindow(startMinimized);

  ipcMain.handle('server:getState', () => engine.getDashboardState());
  ipcMain.handle('server:regenerateCode', () => {
    engine.saveConfig({ pairCode: generatePairCode() });
    return engine.getDashboardState();
  });
  ipcMain.handle('server:updateConfig', async (_e, patch) => {
    const portChanged = patch.port && Number(patch.port) !== Number(engine.config.port);
    engine.saveConfig(patch);
    if (patch.autoStartWindows !== undefined) {
      try {
        app.setLoginItemSettings({
          openAtLogin: Boolean(patch.autoStartWindows),
          args: ['--minimized'],
        });
      } catch {}
    }
    if (portChanged) {
      await engine.stop();
      engine = new MagazynServerEngine(engine.dataDir, { port: Number(patch.port), onStateChange: notifyRenderer });
      await engine.start();
    }
    notifyRenderer();
    return engine.getDashboardState();
  });
  ipcMain.handle('server:kickClient', (_e, { clientId, block }) => {
    engine.kickOrBlockClient(clientId, Boolean(block));
    return engine.getDashboardState();
  });
  ipcMain.handle('server:unblockClient', (_e, { clientId }) => {
    engine.unblockClient(clientId);
    return engine.getDashboardState();
  });
  ipcMain.handle('server:createBackup', (_e, { tier = 'permanent', label = 'manual' }) => {
    const res = engine.storeDb.createBackup(tier, label, engine.config.mirrorDir);
    notifyRenderer();
    return { res, state: engine.getDashboardState() };
  });
  ipcMain.handle('server:restoreBackup', (_e, { fullPath }) => {
    const res = engine.storeDb.restoreBackup(fullPath);
    notifyRenderer();
    return { res, state: engine.getDashboardState() };
  });
  ipcMain.handle('server:pickDir', async (_e, { title }) => {
    const res = await dialog.showOpenDialog(mainWindow, { title: title || 'Оберіть папку', properties: ['openDirectory', 'createDirectory'] });
    if (res.canceled || !res.filePaths[0]) return { ok: false };
    return { ok: true, dir: res.filePaths[0] };
  });
  ipcMain.handle('server:changeDataDir', async (_e, { newDir }) => {
    if (!newDir) return { ok: false };
    const oldDir = engine.dataDir;
    await engine.stop();
    ensureDir(newDir);
    // Copy DB + config if not present in destination (portable move/attach!)
    for (const f of ['store_crm.db', 'server_config.json', 'clients.json']) {
      const s = path.join(oldDir, f);
      const d = path.join(newDir, f);
      if (fs.existsSync(s) && !fs.existsSync(d)) fs.copyFileSync(s, d);
    }
    saveDataDir(newDir);
    engine = new MagazynServerEngine(newDir, { onStateChange: notifyRenderer });
    await engine.start();
    notifyRenderer();
    return { ok: true, state: engine.getDashboardState() };
  });
  ipcMain.handle('server:openPath', async (_e, target) => { if (target) await shell.openPath(target); return { ok: true }; });
  ipcMain.handle('server:quit', async () => { isQuitting = true; if (engine) await engine.stop(); app.quit(); });

  // Auto-updater (GitHub Releases: VTsesak/magazyn-pro-server)
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;
  ipcMain.handle('updater:check', async () => {
    try {
      if (!app.isPackaged) return { ok: true, status: 'dev', version: app.getVersion() };
      const r = await autoUpdater.checkForUpdates();
      return { ok: true, version: r?.updateInfo?.version || app.getVersion() };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });
  ipcMain.handle('updater:download', () => autoUpdater.downloadUpdate().then(() => ({ ok: true })));
  ipcMain.handle('updater:install', () => { isQuitting = true; setImmediate(() => autoUpdater.quitAndInstall(false, true)); return { ok: true }; });
});
