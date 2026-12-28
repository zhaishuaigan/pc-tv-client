const { app, BrowserWindow, ipcMain, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
const https = require('https');

// 允许自动播放（打开即播放）
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0 Safari/537.36';

const REMOTE_SOURCES = [
  'https://peterhchina.github.io/iptv/CNTV-V4.m3u'
];

let mainWindow = null;
let splashWindow = null;
let splashShownAt = 0;
let startupDone = false;

function settingsPath() {
  return path.join(app.getPath('userData'), 'settings.json');
}

function readSettings() {
  try {
    return JSON.parse(fs.readFileSync(settingsPath(), 'utf8'));
  } catch (e) {
    return {};
  }
}

function writeSettings(data) {
  try {
    fs.mkdirSync(path.dirname(settingsPath()), { recursive: true });
    fs.writeFileSync(settingsPath(), JSON.stringify(data, null, 2), 'utf8');
  } catch (e) {
    console.error('保存设置失败:', e.message);
  }
}

/**
 * 带超时与重定向跟随的文本抓取
 */
function fetchText(url, redirectsLeft = 5) {
  return new Promise((resolve, reject) => {
    if (redirectsLeft < 0) return reject(new Error('重定向次数过多'));
    let parsed;
    try {
      parsed = new URL(url);
    } catch (e) {
      return reject(new Error('无效的源地址'));
    }
    const lib = parsed.protocol === 'https:' ? https : http;
    const req = lib.get(
      url,
      {
        headers: { 'User-Agent': USER_AGENT, Accept: '*/*' },
        timeout: 15000
      },
      (res) => {
        const code = res.statusCode || 0;
        if ([301, 302, 303, 307, 308].includes(code) && res.headers.location) {
          res.resume();
          const next = new URL(res.headers.location, url).href;
          return fetchText(next, redirectsLeft - 1).then(resolve, reject);
        }
        if (code !== 200) {
          res.resume();
          return reject(new Error('HTTP ' + code));
        }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        res.on('error', reject);
      }
    );
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.on('error', reject);
  });
}

function validPlaylist(text) {
  return typeof text === 'string' && /#EXTM3U/i.test(text) && /#EXTINF/i.test(text) && text.length > 500;
}

// 在线源不含 CCTV-1 时，从内置快照补入 CCTV-1 线路，保证打开即播中央一套
function bundledCctv1() {
  try {
    const lines = fs.readFileSync(path.join(__dirname, 'assets', 'channels.m3u'), 'utf8').split(/\r?\n/);
    const out = [];
    for (let i = 0; i < lines.length - 1; i++) {
      const line = lines[i].trim();
      if (/^#EXTINF/i.test(line) && /(?:^|,)\s*CCTV\s*[-—_]?\s*1(?:\s|$)/i.test(line)) {
        const url = lines[i + 1].trim();
        if (/^(https?:\/\/|rtmp:\/\/)/i.test(url)) out.push(line, url);
      }
    }
    return out.join('\n');
  } catch (e) {
    return '';
  }
}

async function refreshPlaylist() {
  const custom = (readSettings().customSource || '').trim();
  const candidates = custom ? [custom, ...REMOTE_SOURCES] : REMOTE_SOURCES;
  // 并发抓取所有源，合并后每个频道拥有多条备用线路
  const settled = await Promise.allSettled(candidates.map((url) => fetchText(url)));
  const sources = [];
  const errors = [];
  settled.forEach((result, i) => {
    if (result.status === 'fulfilled' && validPlaylist(result.value)) {
      sources.push({ text: result.value, source: candidates[i] });
    } else {
      errors.push(
        candidates[i] + ' -> ' +
        (result.status === 'fulfilled' ? '内容无效' : (result.reason && result.reason.message) || '请求失败')
      );
    }
  });
  if (!sources.length) return { ok: false, error: errors.join('\n') };
  const cctv1 = bundledCctv1();
  if (cctv1) {
    sources.forEach((s) => { s.text = s.text.replace(/\s*$/, '') + '\n' + cctv1 + '\n'; });
  }
  const settings = readSettings();
  settings.lastGoodSource = sources[0].source;
  settings.lastRefresh = new Date().toISOString();
  writeSettings(settings);
  return { ok: true, sources, source: sources[0].source, updatedAt: settings.lastRefresh };
}

function createSplash() {
  splashWindow = new BrowserWindow({
    width: 400,
    height: 248,
    frame: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    backgroundColor: '#08080b',
    show: true
  });
  splashWindow.center();
  splashWindow.loadFile(path.join(__dirname, 'splash.html'));
  splashShownAt = Date.now();
  splashWindow.on('closed', () => { splashWindow = null; });

  // 兜底：即使渲染进程未能上报，10 秒后也进入主窗口
  setTimeout(finishStartup, 10000);
}

function finishStartup() {
  if (startupDone) return;
  startupDone = true;
  if (mainWindow && !mainWindow.isVisible()) {
    mainWindow.show();
    mainWindow.focus();
  }
  if (splashWindow) {
    splashWindow.close();
    splashWindow = null;
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 820,
    minWidth: 760,
    minHeight: 480,
    frame: false,
    backgroundColor: '#08080b',
    show: false,
    title: '看电视',
    icon: path.join(__dirname, 'build', 'icon.ico'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: false, // 允许跨域读取直播流（HLS/FLV 分片）
      allowRunningInsecureContent: true,
      autoplayPolicy: 'no-user-gesture-required'
    }
  });

  mainWindow.on('enter-full-screen', () =>
    mainWindow && mainWindow.webContents.send('fullscreen-changed', true)
  );
  mainWindow.on('leave-full-screen', () =>
    mainWindow && mainWindow.webContents.send('fullscreen-changed', false)
  );
  mainWindow.on('maximize', () =>
    mainWindow && mainWindow.webContents.send('maximized-changed', true)
  );
  mainWindow.on('unmaximize', () =>
    mainWindow && mainWindow.webContents.send('maximized-changed', false)
  );

  mainWindow.loadFile(path.join(__dirname, 'index.html'));
}

// ---------- IPC ----------
// 渲染进程首屏就绪：至少展示 600ms 启动画面，避免一闪而过
ipcMain.on('app:ready', () => {
  const elapsed = Date.now() - splashShownAt;
  setTimeout(finishStartup, Math.max(0, 600 - elapsed));
});

ipcMain.handle('playlist:get-bundled', () => {
  try {
    return fs.readFileSync(path.join(__dirname, 'assets', 'channels.m3u'), 'utf8');
  } catch (e) {
    return null;
  }
});

ipcMain.handle('playlist:refresh', async () => refreshPlaylist());

ipcMain.handle('source:get', () => {
  const s = readSettings();
  return { customSource: s.customSource || '', lastGoodSource: s.lastGoodSource || '', lastRefresh: s.lastRefresh || '' };
});

ipcMain.handle('source:set', (event, url) => {
  const s = readSettings();
  s.customSource = String(url || '').trim();
  writeSettings(s);
  return true;
});

ipcMain.handle('channel-prefs:get', () => {
  const s = readSettings();
  return {
    favorites: Array.isArray(s.favorites) ? s.favorites : [],
    pinned: Array.isArray(s.pinned) ? s.pinned : [],
    deleted: Array.isArray(s.deleted) ? s.deleted : []
  };
});

ipcMain.handle('channel-prefs:set', (event, prefs) => {
  const s = readSettings();
  const clean = (v) => (Array.isArray(v) ? Array.from(new Set(v.filter((x) => typeof x === 'string' && x))) : []);
  s.favorites = clean(prefs && prefs.favorites);
  s.pinned = clean(prefs && prefs.pinned);
  s.deleted = clean(prefs && prefs.deleted);
  writeSettings(s);
  return true;
});

ipcMain.handle('window:state', () => {
  if (!mainWindow) return { maximized: false, fullscreen: false };
  return { maximized: mainWindow.isMaximized(), fullscreen: mainWindow.isFullScreen() };
});

ipcMain.on('window:minimize', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (win) win.minimize();
});
ipcMain.on('window:maximize', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win) return;
  win.isMaximized() ? win.unmaximize() : win.maximize();
});
ipcMain.on('window:close', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (win) win.close();
});
ipcMain.on('window:fullscreen', (event, flag) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (win) win.setFullScreen(!!flag);
});
ipcMain.on('window:exit-fullscreen', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (win && win.isFullScreen()) win.setFullScreen(false);
});
ipcMain.on('shell:open-external', (event, url) => {
  if (typeof url === 'string' && /^https?:\/\//i.test(url)) shell.openExternal(url);
});

// ---------- 生命周期 ----------
function startApp() {
  startupDone = false;
  createSplash();
  createWindow();
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
  app.whenReady().then(startApp);
  app.on('window-all-closed', () => app.quit());
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) startApp();
  });
}
