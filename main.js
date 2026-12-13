'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell, clipboard, Menu } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const pty = require('@lydell/node-pty');

if (!app.requestSingleInstanceLock()) {
  app.quit();
  return;
}

let win = null;
let quitting = false;
const ptys = new Map(); // projectId -> pty process

// ---------- 保存データ ----------
const storeFile = () => path.join(app.getPath('userData'), 'store.json');
let store = { projects: [], openIds: [], activeId: null, settings: { restoreOnLaunch: true }, bounds: null };
let restoreIds = [];

function loadStore() {
  try {
    const data = JSON.parse(fs.readFileSync(storeFile(), 'utf8'));
    store = { ...store, ...data, settings: { ...store.settings, ...(data.settings || {}) } };
  } catch { /* 初回起動 */ }
  // 前回開いていたものは「復元候補」として渡し、実際に起動できたものだけ openIds に戻す
  restoreIds = store.settings.restoreOnLaunch ? store.openIds.slice() : [];
  store.openIds = [];
}

function saveStore() {
  try {
    const file = storeFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file + '.tmp', JSON.stringify(store, null, 2));
    fs.renameSync(file + '.tmp', file);
  } catch (e) {
    console.error('保存に失敗:', e);
  }
}

// ---------- Claude Code のセッション情報 ----------
const claudeProjectsDir = () => path.join(os.homedir(), '.claude', 'projects');
const encodeCwd = (p) => p.replace(/[^a-zA-Z0-9]/g, '-');
const normPath = (p) => path.resolve(p).toLowerCase();

function hasSessions(projectPath) {
  try {
    return fs.readdirSync(path.join(claudeProjectsDir(), encodeCwd(projectPath))).some((f) => f.endsWith('.jsonl'));
  } catch {
    return false;
  }
}

// ~/.claude/projects から、過去に Claude Code を使ったフォルダを探す
function scanClaudeProjects() {
  const root = claudeProjectsDir();
  const known = new Set(store.projects.map((p) => normPath(p.path)));
  const found = new Map();
  let dirs = [];
  try {
    dirs = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    return [];
  }
  for (const d of dirs) {
    try {
      const dir = path.join(root, d.name);
      const sessions = fs.readdirSync(dir)
        .filter((f) => f.endsWith('.jsonl'))
        .map((f) => ({ f, m: fs.statSync(path.join(dir, f)).mtimeMs }))
        .sort((a, b) => b.m - a.m);
      if (!sessions.length) continue;
      const fd = fs.openSync(path.join(dir, sessions[0].f), 'r');
      const buf = Buffer.alloc(256 * 1024);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      fs.closeSync(fd);
      const cwds = [...buf.toString('utf8', 0, n).matchAll(/"cwd":("(?:[^"\\]|\\.)*")/g)].map((m) => JSON.parse(m[1]));
      const cwd = cwds.find((c) => encodeCwd(c) === d.name) || cwds[0];
      if (!cwd) continue;
      const key = normPath(cwd);
      if (known.has(key) || !fs.existsSync(cwd)) continue;
      const prev = found.get(key);
      if (!prev || prev.lastUsed < sessions[0].m) {
        found.set(key, { path: cwd, name: path.basename(cwd) || cwd, lastUsed: sessions[0].m });
      }
    } catch { /* 読めないものは飛ばす */ }
  }
  return [...found.values()].sort((a, b) => b.lastUsed - a.lastUsed);
}

// ---------- Windows 起動時の自動起動 ----------
// args は Electron 側が引用符を付けるので、ここでは付けない（二重になると起動に失敗する）
const loginOpts = () => ({
  name: 'CC Projects',
  ...(app.isPackaged ? {} : { path: process.execPath, args: [app.getAppPath()] }),
});
const getLaunchAtLogin = () => {
  const s = app.getLoginItemSettings(loginOpts());
  // 引数付きの登録だと openAtLogin が false のままになるので、登録一覧も見る
  return s.openAtLogin || (s.launchItems || []).some((i) => i.name === 'CC Projects' && i.enabled);
};

function publicState() {
  return {
    projects: store.projects.map((p) => ({ ...p, hasSessions: hasSessions(p.path), exists: fs.existsSync(p.path) })),
    restoreIds,
    activeId: store.activeId,
    settings: { ...store.settings, launchAtLogin: getLaunchAtLogin() },
  };
}

function addPaths(paths) {
  const known = new Set(store.projects.map((p) => normPath(p.path)));
  let lastId = null;
  for (const raw of paths) {
    const p = path.resolve(raw);
    if (known.has(normPath(p))) continue;
    known.add(normPath(p));
    lastId = crypto.randomUUID();
    store.projects.push({ id: lastId, name: path.basename(p) || p, path: p, args: '' });
  }
  saveStore();
  return lastId;
}

// ---------- ターミナル (pty) ----------
function send(channel, ...args) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, ...args);
}

function startPty(id, mode, cols, rows) {
  if (ptys.has(id)) return { ok: true };
  const p = store.projects.find((x) => x.id === id);
  if (!p) return { ok: false, error: 'プロジェクトが見つかりません' };
  if (!fs.existsSync(p.path)) return { ok: false, error: `フォルダが見つかりません: ${p.path}` };

  let cmd = 'claude';
  if (mode === 'continue' && hasSessions(p.path)) cmd += ' --continue';
  else if (mode === 'resume') cmd += ' --resume';
  if (p.args && p.args.trim()) cmd += ' ' + p.args.trim();

  const env = { ...process.env };
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;

  let proc;
  try {
    // claude 終了後も PowerShell が残るので、そのまま git 等の作業ができる
    proc = pty.spawn('powershell.exe', ['-NoLogo', '-NoExit', '-Command', cmd], {
      name: 'xterm-256color',
      cols: Math.max(cols || 120, 20),
      rows: Math.max(rows || 30, 5),
      cwd: p.path,
      env,
    });
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
  ptys.set(id, proc);
  if (!store.openIds.includes(id)) store.openIds.push(id);
  saveStore();

  proc.onData((data) => send('pty:data', id, data));
  proc.onExit(() => {
    if (ptys.get(id) === proc) ptys.delete(id);
    if (!quitting) {
      store.openIds = store.openIds.filter((x) => x !== id);
      saveStore();
    }
    send('pty:exit', id);
  });
  return { ok: true };
}

function killPty(id) {
  const proc = ptys.get(id);
  if (proc) {
    try { proc.kill(); } catch { /* 既に終了 */ }
  }
}

// ---------- IPC ----------
ipcMain.handle('state:get', () => publicState());

ipcMain.handle('project:pick', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: 'プロジェクトのフォルダを選択',
    properties: ['openDirectory', 'multiSelections'],
  });
  const addedId = r.canceled ? null : addPaths(r.filePaths);
  return { state: publicState(), addedId };
});

ipcMain.handle('project:addPaths', (_e, paths) => {
  const addedId = addPaths(paths);
  return { state: publicState(), addedId };
});

ipcMain.handle('project:update', (_e, id, patch) => {
  const p = store.projects.find((x) => x.id === id);
  if (p) {
    if (typeof patch.name === 'string' && patch.name.trim()) p.name = patch.name.trim();
    if (typeof patch.path === 'string' && patch.path.trim()) p.path = path.resolve(patch.path.trim());
    if (typeof patch.args === 'string') p.args = patch.args.trim();
    saveStore();
  }
  return publicState();
});

ipcMain.handle('project:remove', (_e, id) => {
  killPty(id);
  store.projects = store.projects.filter((x) => x.id !== id);
  store.openIds = store.openIds.filter((x) => x !== id);
  if (store.activeId === id) store.activeId = null;
  saveStore();
  return publicState();
});

ipcMain.handle('project:move', (_e, id, delta) => {
  const i = store.projects.findIndex((x) => x.id === id);
  const j = i + delta;
  if (i >= 0 && j >= 0 && j < store.projects.length) {
    const [p] = store.projects.splice(i, 1);
    store.projects.splice(j, 0, p);
    saveStore();
  }
  return publicState();
});

ipcMain.handle('scan:claude', () => scanClaudeProjects());

ipcMain.handle('settings:set', (_e, patch) => {
  if (typeof patch.restoreOnLaunch === 'boolean') store.settings.restoreOnLaunch = patch.restoreOnLaunch;
  if (typeof patch.launchAtLogin === 'boolean') {
    app.setLoginItemSettings({ openAtLogin: patch.launchAtLogin, ...loginOpts() });
  }
  saveStore();
  return publicState();
});

ipcMain.handle('pty:start', (_e, id, mode, cols, rows) => startPty(id, mode, cols, rows));
ipcMain.on('pty:write', (_e, id, data) => { const p = ptys.get(id); if (p) p.write(data); });
ipcMain.on('pty:resize', (_e, id, cols, rows) => {
  const p = ptys.get(id);
  if (p && cols > 0 && rows > 0) { try { p.resize(cols, rows); } catch { /* 終了直後 */ } }
});
ipcMain.on('pty:kill', (_e, id) => killPty(id));

ipcMain.on('active:set', (_e, id) => { store.activeId = id; saveStore(); });
ipcMain.on('folder:open', (_e, id) => {
  const p = store.projects.find((x) => x.id === id);
  if (p) shell.openPath(p.path);
});
ipcMain.on('clipboard:write', (_e, text) => clipboard.writeText(String(text)));
ipcMain.handle('clipboard:read', () => clipboard.readText());
ipcMain.on('window:attention', () => {
  if (win && !win.isDestroyed() && !win.isFocused()) win.flashFrame(true);
});

// ---------- ウィンドウ ----------
function createWindow() {
  const b = store.bounds || {};
  win = new BrowserWindow({
    width: b.width || 1280,
    height: b.height || 800,
    x: b.x,
    y: b.y,
    minWidth: 760,
    minHeight: 420,
    backgroundColor: '#16171f',
    title: 'CC Projects',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
    },
  });
  if (b.maximized) win.maximize();
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.on('focus', () => win.flashFrame(false));

  win.on('close', (e) => {
    if (!quitting && ptys.size > 0) {
      const choice = dialog.showMessageBoxSync(win, {
        type: 'question',
        buttons: ['終了する', 'キャンセル'],
        defaultId: 0,
        cancelId: 1,
        title: 'CC Projects',
        message: `実行中のセッションが ${ptys.size} 件あります。終了しますか？`,
        detail: '会話は保存されており、次回起動時に続きから自動で再開されます。',
      });
      if (choice === 1) {
        e.preventDefault();
        return;
      }
    }
    quitting = true;
    store.bounds = { ...win.getNormalBounds(), maximized: win.isMaximized() };
    saveStore();
  });
}

app.on('second-instance', () => {
  if (win) {
    if (win.isMinimized()) win.restore();
    win.focus();
  }
});

app.on('before-quit', () => {
  quitting = true;
  for (const id of [...ptys.keys()]) killPty(id);
});

app.on('window-all-closed', () => app.quit());

app.whenReady().then(() => {
  Menu.setApplicationMenu(null);
  loadStore();
  createWindow();
});
