'use strict';
/* global Terminal, FitAddon */
/* global api */
const $= (s) => document.querySelector(s);

let state = { projects: [], settings: {}, restoreIds: [], activeId: null };
let activeId = null;
const terms = new Map();       // id -> { term, fit, el }
const running = new Set();
const attention = new Set();
const pendingRestart = new Set();

const project = (id) => state.projects.find((p) => p.id === id);

// ---------- 描画 ----------
function setState(s) {
  state = s;
  if (activeId && !project(activeId)) activeId = state.projects[0] ? state.projects[0].id : null;
  render();
}

function render() {
  const list = $('#list');
  list.replaceChildren();
  for (const p of state.projects) {
    const li = document.createElement('li');
    if (p.id === activeId) li.classList.add('active');
    if (running.has(p.id)) li.classList.add('running');
    if (attention.has(p.id)) li.classList.add('attention');
    if (!p.exists) li.classList.add('missing');
    const dot = document.createElement('span');
    dot.className = 'dot';
    const txt = document.createElement('div');
    txt.className = 'txt';
    const name = document.createElement('div');
    name.className = 'p-name';
    name.textContent = p.name;
    const pth = document.createElement('div');
    pth.className = 'p-path';
    pth.textContent = '‎' + p.path;
    txt.append(name, pth);
    li.append(dot, txt);
    li.title = p.path;
    li.addEventListener('click', () => select(p.id));
    li.addEventListener('dblclick', () => { if (!running.has(p.id)) start(p.id, 'continue'); });
    list.append(li);
  }

  const p = project(activeId);
  const isRunning = !!p && running.has(p.id);
  $('#tb-name').textContent = p ? p.name : 'CC Projects';
  $('#tb-path').textContent = p ? p.path : '';
  $('#tb-actions').hidden = !p;
  $('#btn-restart').disabled = !isRunning;
  $('#btn-stop').disabled = !isRunning;

  for (const [id, t] of terms) t.el.classList.toggle('active', id === activeId && running.has(id));

  $('#placeholder').hidden = isRunning;
  $('#ph-buttons').hidden = !p;
  $('#ph-empty').hidden = !!p;
  if (p) {
    $('#ph-title').textContent = p.name;
    $('#ph-msg').textContent = p.exists ? p.path : `フォルダが見つかりません: ${p.path}`;
    $('#ph-continue').disabled = !p.exists || !p.hasSessions;
    $('#ph-new').disabled = !p.exists;
    $('#ph-resume').disabled = !p.exists || !p.hasSessions;
  } else {
    $('#ph-title').textContent = 'プロジェクトを追加しましょう';
    $('#ph-msg').textContent = 'Claude Code で作業するフォルダを登録すると、ここからすぐに再開できます。';
  }

  $('#opt-restore').checked = !!state.settings.restoreOnLaunch;
  $('#opt-login').checked = !!state.settings.launchAtLogin;
}

function select(id) {
  if (!project(id)) return;
  activeId = id;
  attention.delete(id);
  api.setActive(id);
  render();
  const t = terms.get(id);
  if (t && running.has(id)) {
    safeFit(t);
    t.term.focus();
  }
}

// ---------- ターミナル ----------
function safeFit(t) {
  try { t.fit.fit(); } catch { /* 非表示時など */ }
}

function ensureTerm(id) {
  let t = terms.get(id);
  if (t) return t;
  const el = document.createElement('div');
  el.className = 'term';
  $('#terms').append(el);
  const term = new Terminal({
    fontFamily: '"Cascadia Mono", Consolas, "BIZ UDGothic", "MS Gothic", monospace',
    fontSize: 14,
    cursorBlink: true,
    scrollback: 10000,
    theme: { background: '#16171f', foreground: '#d5d8e6', cursor: '#d5d8e6', selectionBackground: '#44496b' },
  });
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  term.open(el);
  t = { term, fit, el };
  terms.set(id, t);

  term.onData((d) => api.write(id, d));
  term.onResize(({ cols, rows }) => api.resize(id, cols, rows));
  term.onBell(() => {
    if (id !== activeId || !document.hasFocus()) {
      attention.add(id);
      api.attention();
      render();
    }
  });

  const paste = async () => {
    const text = await api.clipboardRead();
    if (text) term.paste(text);
  };

  term.attachCustomKeyEventHandler((ev) => {
    if (ev.isComposing) return true;
    const ctrl = ev.ctrlKey && !ev.altKey;
    if (ctrl && ev.key === 'Tab') return false; // プロジェクト切替に使う
    if (ev.key === 'Enter' && ev.shiftKey && !ev.ctrlKey && !ev.altKey) {
      if (ev.type === 'keydown') {
        ev.preventDefault();
        api.write(id, '\x1b\r'); // Claude Code で改行
      }
      return false;
    }
    if (ev.type !== 'keydown') return true;
    if (ctrl && !ev.shiftKey && ev.key.toLowerCase() === 'c' && term.hasSelection()) {
      api.clipboardWrite(term.getSelection());
      term.clearSelection();
      ev.preventDefault();
      return false;
    }
    if (ctrl && ev.key.toLowerCase() === 'v') {
      ev.preventDefault();
      paste();
      return false;
    }
    return true;
  });

  el.addEventListener('contextmenu', (ev) => {
    ev.preventDefault();
    if (term.hasSelection()) {
      api.clipboardWrite(term.getSelection());
      term.clearSelection();
    } else {
      paste();
    }
  });

  // ファイルをドロップするとパスを入力
  el.addEventListener('dragover', (ev) => ev.preventDefault());
  el.addEventListener('drop', (ev) => {
    ev.preventDefault();
    const paths = [...ev.dataTransfer.files].map((f) => api.pathForFile(f)).filter(Boolean);
    if (paths.length) term.paste(paths.map((p) => (/\s/.test(p) ? `"${p}"` : p)).join(' '));
    term.focus();
  });
  return t;
}

async function start(id, mode, opts = {}) {
  if (running.has(id) || !project(id)) return;
  const t = ensureTerm(id);
  safeFit(t);
  t.term.reset();
  const r = await api.start(id, mode, t.term.cols, t.term.rows);
  if (!r.ok) {
    if (!opts.silent) alert(r.error || '起動に失敗しました');
    return;
  }
  running.add(id);
  if (opts.select === false) render();
  else select(id);
}

api.onData((id, data) => {
  const t = terms.get(id);
  if (t) t.term.write(data);
});

api.onExit((id) => {
  running.delete(id);
  if (pendingRestart.delete(id)) start(id, 'continue');
  else render();
});

let fitTimer = 0;
function fitAll() {
  cancelAnimationFrame(fitTimer);
  fitTimer = requestAnimationFrame(() => {
    for (const [id, t] of terms) if (running.has(id)) safeFit(t);
  });
}
new ResizeObserver(fitAll).observe($('#terms'));

// ---------- 操作 ----------
async function addByPicker() {
  const r = await api.pickProject();
  setState(r.state);
  if (r.addedId) select(r.addedId);
}

async function openScan() {
  const found = await api.scan();
  const box = $('#scan-list');
  box.replaceChildren();
  if (!found.length) {
    box.textContent = '追加できるフォルダは見つかりませんでした。';
  }
  for (const f of found) {
    const label = document.createElement('label');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.value = f.path;
    const txt = document.createElement('div');
    const n = document.createElement('div');
    n.textContent = f.name;
    const p = document.createElement('div');
    p.className = 's-path';
    p.textContent = f.path;
    txt.append(n, p);
    const date = document.createElement('span');
    date.className = 's-date';
    date.textContent = new Date(f.lastUsed).toLocaleDateString('ja-JP');
    label.append(cb, txt, date);
    box.append(label);
  }
  const dlg = $('#dlg-scan');
  dlg.returnValue = '';
  dlg.showModal();
}

$('#dlg-scan').addEventListener('close', async (ev) => {
  if (ev.target.returnValue !== 'ok') return;
  const paths = [...document.querySelectorAll('#scan-list input:checked')].map((c) => c.value);
  if (!paths.length) return;
  const r = await api.addPaths(paths);
  setState(r.state);
  if (r.addedId) select(r.addedId);
});

function openEdit() {
  const p = project(activeId);
  if (!p) return;
  $('#ed-name').value = p.name;
  $('#ed-path').value = p.path;
  $('#ed-args').value = p.args || '';
  const dlg = $('#dlg-edit');
  dlg.returnValue = '';
  dlg.showModal();
}

$('#dlg-edit').addEventListener('close', async (ev) => {
  if (ev.target.returnValue !== 'ok' || !activeId) return;
  setState(await api.updateProject(activeId, {
    name: $('#ed-name').value,
    path: $('#ed-path').value,
    args: $('#ed-args').value,
  }));
});

$('#btn-add').addEventListener('click', addByPicker);
$('#ph-add').addEventListener('click', addByPicker);
$('#btn-scan').addEventListener('click', openScan);
$('#ph-scan').addEventListener('click', openScan);
$('#ph-continue').addEventListener('click', () => start(activeId, 'continue'));
$('#ph-new').addEventListener('click', () => start(activeId, 'new'));
$('#ph-resume').addEventListener('click', () => start(activeId, 'resume'));
$('#btn-stop').addEventListener('click', () => api.kill(activeId));
$('#btn-restart').addEventListener('click', () => {
  if (!running.has(activeId)) return;
  pendingRestart.add(activeId);
  api.kill(activeId);
});
$('#btn-folder').addEventListener('click', () => api.openFolder(activeId));
$('#btn-up').addEventListener('click', async () => setState(await api.moveProject(activeId, -1)));
$('#btn-down').addEventListener('click', async () => setState(await api.moveProject(activeId, 1)));
$('#btn-edit').addEventListener('click', openEdit);
$('#btn-remove').addEventListener('click', async () => {
  const p = project(activeId);
  if (!p) return;
  if (!confirm(`「${p.name}」を一覧から削除しますか？\n（フォルダや会話履歴は消えません）`)) return;
  const id = p.id;
  const t = terms.get(id);
  setState(await api.removeProject(id));
  if (t) {
    t.term.dispose();
    t.el.remove();
    terms.delete(id);
  }
  running.delete(id);
  attention.delete(id);
  render();
});

$('#opt-restore').addEventListener('change', async (e) => setState(await api.setSettings({ restoreOnLaunch: e.target.checked })));
$('#opt-login').addEventListener('change', async (e) => setState(await api.setSettings({ launchAtLogin: e.target.checked })));

window.addEventListener('keydown', (ev) => {
  if (ev.ctrlKey && ev.key === 'Tab' && state.projects.length) {
    ev.preventDefault();
    const i = state.projects.findIndex((p) => p.id === activeId);
    const n = state.projects.length;
    select(state.projects[(i + (ev.shiftKey ? -1 : 1) + n) % n].id);
  }
}, true);

window.addEventListener('focus', () => {
  if (activeId && attention.delete(activeId)) render();
});

// ---------- 起動 ----------
(async () => {
  const s = await api.getState();
  state = s;
  activeId = project(s.activeId) ? s.activeId : (s.projects[0] ? s.projects[0].id : null);
  render();
  // 前回開いていたセッションを続きから再開
  for (const id of s.restoreIds || []) {
    if (project(id)) await start(id, 'continue', { select: false, silent: true });
  }
  if (activeId) select(activeId);
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(fitAll);
})();
