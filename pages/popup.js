// VowShot — popup

import { listCaptures, deleteCapture } from '../lib/db.js';
import { getSettings, saveSettings } from '../lib/settings.js';
import { isRestricted } from '../lib/util.js';

const $ = (s) => document.querySelector(s);
let tab = null;
let settings = null;

// ---------------------------------------------------------------- abas

function showTab(name) {
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('on', t.dataset.tab === name));
  document.querySelectorAll('.panel').forEach((p) => { p.hidden = p.dataset.panel !== name; });
  localStorage.setItem('vowshot-tab', name);
  if (name === 'tools') loadRecent();
}

// ---------------------------------------------------------------- dicas rápidas

function setupTips() {
  const tip = $('#tip');
  let timer = null;
  document.querySelectorAll('[data-tip]').forEach((el) => {
    el.addEventListener('mouseenter', () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        tip.textContent = el.dataset.tip;
        const r = el.getBoundingClientRect();
        tip.classList.add('show');
        const tw = tip.offsetWidth;
        const left = Math.min(Math.max(6, r.left + r.width / 2 - tw / 2), document.documentElement.clientWidth - tw - 6);
        const below = r.bottom + 6 + tip.offsetHeight < document.documentElement.clientHeight;
        tip.style.left = `${left}px`;
        tip.style.top = below ? `${r.bottom + 6}px` : `${r.top - tip.offsetHeight - 6}px`;
      }, 250);
    });
    el.addEventListener('mouseleave', () => { clearTimeout(timer); tip.classList.remove('show'); });
  });
}

// ---------------------------------------------------------------- status

function showStatus(text, { error = false, button = null, onClick = null } = {}) {
  const box = $('#status');
  box.hidden = false;
  box.classList.toggle('error', error);
  $('#status-text').textContent = text;
  const btn = $('#status-btn');
  btn.hidden = !button;
  if (button) {
    btn.textContent = button;
    btn.onclick = onClick;
  }
}
function hideStatus() { $('#status').hidden = true; }

// ---------------------------------------------------------------- captura

async function start(mode) {
  if (!tab) return;
  await chrome.runtime.sendMessage({ type: 'vowshot:start', mode, tabId: tab.id });
  window.close();
}

async function openRecorder(mode, extra = '') {
  const url = chrome.runtime.getURL(`pages/recorder.html?mode=${mode}${extra}`);
  const w = 440; const h = 520;
  let left; let top;
  try {
    const cur = await chrome.windows.getCurrent();
    left = Math.round(cur.left + (cur.width - w) / 2);
    top = Math.round(cur.top + Math.max(40, (cur.height - h) / 3));
  } catch { /* posição padrão */ }
  await chrome.windows.create({ url, type: 'popup', width: w, height: h, left, top, focused: true });
  window.close();
}

// ---------------------------------------------------------------- vídeo

function renderToggles() {
  $('#opt-mic').classList.toggle('on', !!settings.recMic);
  $('#opt-sys').classList.toggle('on', !!settings.recSystemAudio);
  $('#opt-cam').classList.toggle('on', !!settings.recCamera);
}

function toggle(key) {
  settings[key] = !settings[key];
  saveSettings({ [key]: settings[key] });
  renderToggles();
}

let recTimer = null;
async function refreshRecording() {
  const { recording } = await chrome.storage.session.get('recording');
  const active = !!(recording && recording.startedAt);
  $('#rec-start').hidden = active;
  $('#rec-stop').hidden = !active;
  clearInterval(recTimer);
  if (active) {
    const tick = () => {
      const ms = recording.paused ? recording.elapsed : recording.elapsed + (Date.now() - recording.resumedAt);
      const s = Math.max(0, Math.floor(ms / 1000));
      $('#rec-time').textContent = `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
    };
    tick();
    recTimer = setInterval(tick, 500);
  }
  return active;
}

// ---------------------------------------------------------------- recentes

function relTime(t) {
  const diff = (Date.now() - t) / 1000;
  if (diff < 60) return 'agora';
  if (diff < 3600) return `há ${Math.floor(diff / 60)} min`;
  if (diff < 86400) return `há ${Math.floor(diff / 3600)} h`;
  return new Date(t).toLocaleDateString('pt-BR', { day: '2-digit', month: 'short' });
}

const KIND = { full: 'Página inteira', visible: 'Área visível', area: 'Área', desktop: 'Tela', file: 'Imagem' };

async function loadRecent() {
  const list = $('#recent-list');
  list.textContent = '';
  let items = [];
  try { items = await listCaptures(12); } catch { items = []; }
  $('#recent-empty').hidden = items.length > 0;
  for (const c of items) {
    const li = document.createElement('li');
    li.className = 'item';
    const th = document.createElement('div');
    th.className = 'thumb';
    if (c.thumb) {
      const url = URL.createObjectURL(c.thumb);
      th.style.backgroundImage = `url("${url}")`;
    }
    const body = document.createElement('div');
    body.className = 'item-body';
    const title = document.createElement('div');
    title.className = 'item-title';
    title.textContent = c.title || 'Sem título';
    const sub = document.createElement('div');
    sub.className = 'item-sub';
    sub.textContent = [KIND[c.kind] || 'Captura', relTime(c.created), c.width ? `${c.width}×${c.height}` : ''].filter(Boolean).join(' · ');
    body.append(title, sub);
    const del = document.createElement('button');
    del.className = 'item-del';
    del.title = 'Apagar do histórico';
    del.innerHTML = '<svg class="icon"><use href="#i-x"/></svg>';
    del.addEventListener('click', async (e) => {
      e.stopPropagation();
      await deleteCapture(c.id);
      loadRecent();
    });
    li.append(th, body, del);
    li.addEventListener('click', () => {
      chrome.tabs.create({ url: chrome.runtime.getURL(`pages/editor.html?id=${encodeURIComponent(c.id)}`) });
      window.close();
    });
    list.append(li);
  }
}

// ---------------------------------------------------------------- início

async function init() {
  settings = await getSettings();
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

  document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => showTab(t.dataset.tab)));
  showTab(localStorage.getItem('vowshot-tab') || 'capture');
  setupTips();

  $('#go-full').addEventListener('click', () => start('full'));
  $('#go-area').addEventListener('click', () => start('area'));
  $('#go-visible').addEventListener('click', () => start('visible'));
  $('#go-desktop').addEventListener('click', () => openRecorder('shot'));

  renderToggles();
  $('#opt-mic').addEventListener('click', () => toggle('recMic'));
  $('#opt-sys').addEventListener('click', () => toggle('recSystemAudio'));
  $('#opt-cam').addEventListener('click', () => toggle('recCamera'));
  $('#rec-start').addEventListener('click', () => openRecorder('video'));
  $('#rec-stop').addEventListener('click', async () => {
    await chrome.runtime.sendMessage({ type: 'vowshot:rec-stop' }).catch(() => {});
    setTimeout(refreshRecording, 400);
  });

  $('#t-open').addEventListener('click', () => { chrome.tabs.create({ url: chrome.runtime.getURL('pages/editor.html') }); window.close(); });
  $('#t-settings').addEventListener('click', () => { chrome.runtime.openOptionsPage(); window.close(); });
  $('#t-shortcuts').addEventListener('click', () => { chrome.tabs.create({ url: 'chrome://extensions/shortcuts' }); window.close(); });

  // Página protegida? (sem URL = o Chrome não deu acesso a esta aba)
  let restricted = !!tab && isRestricted(tab.url);
  if (tab && !tab.url && !restricted) {
    try {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => true });
    } catch {
      restricted = true;
    }
  }
  if (restricted) {
    ['#go-full', '#go-area', '#go-visible'].forEach((s) => { $(s).disabled = true; });
    showStatus('O Chrome não permite capturar esta página. Você ainda pode capturar a tela do computador.');
  } else if (tab && /^file:/i.test(tab.url || '')) {
    const allowed = await chrome.extension.isAllowedFileSchemeAccess();
    if (!allowed) showStatus('Para capturar arquivos locais, ative "Permitir acesso a URLs de arquivo" nos detalhes da extensão.');
  }

  // Captura em andamento?
  const status = await chrome.runtime.sendMessage({ type: 'vowshot:status' }).catch(() => null);
  if (status && status.busy) {
    showStatus(status.mode === 'area' ? 'Aguardando você selecionar a área na página…' : `Capturando a página… ${status.progress || 0}%`, {
      button: 'Cancelar',
      onClick: async () => { await chrome.runtime.sendMessage({ type: 'vowshot:cancel' }); hideStatus(); },
    });
  } else {
    const { lastError } = await chrome.storage.session.get('lastError');
    if (lastError && Date.now() - lastError.at < 5 * 60 * 1000) {
      showStatus(lastError.message, { error: true });
      chrome.storage.session.remove('lastError');
    }
  }

  if (await refreshRecording()) showTab('video');
}

init();
