// VowShot — service worker: coordena as capturas.

import { newId, putTile, putCapture, pruneCaptures } from './lib/db.js';
import { getSettings } from './lib/settings.js';
import { isRestricted } from './lib/util.js';

const MIN_CAPTURE_INTERVAL = 550; // o Chrome permite ~2 capturas por segundo
const BRAND = '#7C3AED';

class CancelError extends Error {
  constructor() { super('Captura cancelada'); this.cancelled = true; }
}

let job = null;      // captura em andamento: { tabId, mode, progress, cancelled }
let lastGrab = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- menus e atalhos

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: 'vowshot-full', title: 'Capturar a página inteira', contexts: ['page', 'image', 'link', 'selection'] });
    chrome.contextMenus.create({ id: 'vowshot-visible', title: 'Capturar a área visível', contexts: ['page', 'image', 'link', 'selection'] });
    chrome.contextMenus.create({ id: 'vowshot-area', title: 'Selecionar uma área', contexts: ['page', 'image', 'link', 'selection'] });
  });
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  const mode = String(info.menuItemId).replace('vowshot-', '');
  startCapture(mode, tab);
});

chrome.commands.onCommand.addListener(async (command, tab) => {
  const mode = { 'capture-full': 'full', 'capture-visible': 'visible', 'capture-area': 'area' }[command];
  if (!mode) return;
  if (!tab) [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  startCapture(mode, tab);
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string') return;
  switch (msg.type) {
    case 'vowshot:start':
      chrome.tabs.get(msg.tabId).then((tab) => startCapture(msg.mode, tab)).catch(() => {});
      sendResponse({ ok: true });
      return;
    case 'vowshot:status':
      sendResponse(job ? { busy: true, mode: job.mode, progress: job.progress } : { busy: false });
      return;
    case 'vowshot:cancel':
      if (job) {
        job.cancelled = true;
        if (job.mode === 'area') {
          const tabId = job.tabId;
          endJob();
          chrome.scripting.executeScript({ target: { tabId }, func: () => window.__vowshotSelect && window.__vowshotSelect.cancel() }).catch(() => {});
        }
      }
      sendResponse({ ok: true });
      return;
    case 'vowshot:area':
      if (sender.tab) finishArea(msg, sender.tab);
      return;
    case 'vowshot:area-cancel':
      if (job && job.mode === 'area') endJob();
      return;
    default:
  }
});

// ---------------------------------------------------------------- utilidades

async function setBadge(tabId, text, color = BRAND) {
  try {
    await chrome.action.setBadgeBackgroundColor({ tabId, color });
    await chrome.action.setBadgeText({ tabId, text });
  } catch { /* aba fechada */ }
}

function endJob() {
  if (job) setBadge(job.tabId, '');
  job = null;
}

async function callTab(tabId, method, ...args) {
  const [res] = await chrome.scripting.executeScript({
    target: { tabId },
    func: async (m, a) => {
      try {
        const api = window.__vowshot;
        if (!api) return { err: 'VowShot não está carregado nesta página.' };
        return { ok: await api[m](...a) };
      } catch (e) {
        return { err: String((e && e.message) || e) };
      }
    },
    args: [method, args],
  });
  const r = res && res.result;
  if (!r) throw new Error('A página não respondeu.');
  if (r.err) throw new Error(r.err);
  return r.ok;
}

async function inject(tabId, file) {
  await chrome.scripting.executeScript({ target: { tabId }, files: [file] });
}

async function grab(windowId) {
  for (let attempt = 0; ; attempt++) {
    const wait = lastGrab + MIN_CAPTURE_INTERVAL - Date.now();
    if (wait > 0) await sleep(wait);
    lastGrab = Date.now(); // o limite do Chrome conta chamadas por segundo (início de cada uma)
    try {
      const dataUrl = await chrome.tabs.captureVisibleTab(windowId, { format: 'png' });
      return await (await fetch(dataUrl)).blob();
    } catch (e) {
      const msg = String(e && e.message);
      if (attempt < 4 && /MAX_CAPTURE|quota|per second|too many/i.test(msg)) { await sleep(700); continue; }
      throw e;
    }
  }
}

async function ensureStillActive(tab) {
  const t = await chrome.tabs.get(tab.id);
  if (!t.active) throw new Error('A captura foi interrompida porque você trocou de aba. Tente de novo e espere terminar.');
}

async function openEditor(id, tab) {
  const url = chrome.runtime.getURL(`pages/editor.html?id=${encodeURIComponent(id)}`);
  const props = { url, active: true };
  if (tab) {
    props.index = tab.index + 1;
    props.windowId = tab.windowId;
    props.openerTabId = tab.id;
  }
  try {
    await chrome.tabs.create(props);
  } catch {
    await chrome.tabs.create({ url, active: true });
  }
}

function friendlyError(e, url) {
  const msg = String((e && e.message) || e || '');
  if (/^file:/i.test(url || '') || /file:\/\//i.test(msg)) {
    return 'Para capturar arquivos locais, ative "Permitir acesso a URLs de arquivo" nos detalhes da extensão VowShot (chrome://extensions).';
  }
  if (/cannot be scripted|Cannot access|chrome:\/\/|extensions gallery|webstore/i.test(msg)) {
    return 'O Chrome não permite capturar esta página. Use a captura da "Tela do computador".';
  }
  if (/activeTab|permission|not in effect/i.test(msg)) {
    return 'Sem permissão nesta aba. Clique no ícone do VowShot (ou use o atalho) nesta aba para autorizar a captura.';
  }
  return msg || 'Erro desconhecido na captura.';
}

async function reportError(tab, e) {
  if (e && e.cancelled) return;
  console.error('[VowShot]', e);
  const message = friendlyError(e, tab && tab.url);
  try { await chrome.storage.session.set({ lastError: { message, at: Date.now() } }); } catch { /* ignora */ }
  if (!tab) return;
  setBadge(tab.id, '!', '#DC2626');
  setTimeout(() => setBadge(tab.id, ''), 6000);
  try {
    await inject(tab.id, 'content/capture.js');
    await callTab(tab.id, 'toast', message, 'error');
  } catch { /* página protegida: o popup mostra o erro */ }
}

// ---------------------------------------------------------------- capturas

async function startCapture(mode, tab) {
  if (!tab || tab.id == null) return;
  try { await chrome.storage.session.remove('lastError'); } catch { /* ignora */ }
  if (job && job.mode === 'area') endJob(); // seleção anterior abandonada
  if (job) {
    reportError(tab, new Error('Já existe uma captura em andamento. Aguarde terminar ou pressione Esc na página.'));
    return;
  }
  if (isRestricted(tab.url)) {
    reportError(tab, new Error('Cannot access chrome:// URL'));
    return;
  }
  try {
    if (mode === 'full') await captureFull(tab);
    else if (mode === 'visible') await captureVisible(tab);
    else if (mode === 'area') await startArea(tab);
  } catch (e) {
    endJob();
    reportError(tab, e);
  }
}

async function captureFull(tab) {
  const settings = await getSettings();
  job = { tabId: tab.id, mode: 'full', progress: 0, cancelled: false };
  const current = job;
  await setBadge(tab.id, '…');

  try {
    await inject(tab.id, 'content/capture.js');
  } catch (e) {
    // Páginas que não aceitam scripts (ex.: visualizador de PDF): captura só o que está visível.
    endJob();
    if (/file:/i.test(tab.url || '')) throw e;
    return captureVisible(tab, 'Esta página não permite rolagem automática; foi capturada apenas a área visível.');
  }

  const id = newId();
  const opts = {
    scrollDelay: settings.scrollDelay,
    maxHeight: settings.maxHeight,
    hideFixed: settings.hideFixed,
    disableAnimations: settings.disableAnimations,
  };

  try {
    const info = await callTab(tab.id, 'prepare', opts);
    let index = 0;
    let y = 0;
    let prevY = -1;
    let truncated = false;

    for (;;) {
      let rowPos = null;
      for (const x of info.columns) {
        if (current.cancelled) throw new CancelError();
        const pos = await callTab(tab.id, 'scrollTo', x, y, opts);
        if (!pos || pos.cancelled) throw new CancelError();
        await ensureStillActive(tab);
        const blob = await grab(tab.windowId);
        await putTile({ captureId: id, index: index++, blob, x: pos.x, y: pos.y, rect: pos.rect });
        rowPos = pos;
        const total = Math.max(1, Math.min(pos.scrollH, settings.maxHeight));
        current.progress = Math.min(99, Math.round(((pos.y + pos.rect.height) / total) * 100));
        setBadge(tab.id, `${current.progress}%`);
      }
      if (rowPos.last) {
        truncated = rowPos.scrollH > settings.maxHeight + 1;
        break;
      }
      if (rowPos.y <= prevY + 0.5) break; // a página não rola mais
      prevY = rowPos.y;
      // 1 px de sobreposição: em telas com escala fracionária (125%, 150%) a área
      // visível real é um pouco menor que a altura informada pelo navegador.
      y = rowPos.y + Math.max(1, rowPos.rect.height - 1);
    }

    let links = [];
    try { links = await callTab(tab.id, 'collectLinks'); } catch { links = []; }
    await callTab(tab.id, 'restore');

    await putCapture({
      id,
      kind: 'full',
      created: Date.now(),
      title: info.title || tab.title || '',
      url: info.url || tab.url || '',
      innerW: info.innerW,
      innerH: info.innerH,
      dpr: info.dpr,
      maxContentH: settings.maxHeight,
      tileCount: index,
      links,
      note: truncated
        ? `A página é muito longa e foi capturada até ${settings.maxHeight.toLocaleString('pt-BR')} px. Você pode aumentar esse limite nas configurações.`
        : '',
    });
    endJob();
    await pruneCaptures();
    await openEditor(id, tab);
  } catch (e) {
    try { await callTab(tab.id, 'restore'); } catch { /* ignora */ }
    endJob();
    throw e;
  }
}

async function captureVisible(tab, note = '') {
  job = { tabId: tab.id, mode: 'visible', progress: 0, cancelled: false };
  let info = null;
  let links = [];
  try {
    await inject(tab.id, 'content/capture.js');
    info = await callTab(tab.id, 'viewportInfo');
    links = await callTab(tab.id, 'visibleLinks', { left: 0, top: 0, width: info.clientW, height: info.clientH });
  } catch { info = null; links = []; }

  try {
    const blob = await grab(tab.windowId);
    const id = newId();
    const rect = info ? { left: 0, top: 0, width: info.clientW, height: info.clientH } : null;
    await putTile({ captureId: id, index: 0, blob, x: 0, y: 0, rect });
    await putCapture({
      id,
      kind: 'visible',
      created: Date.now(),
      title: (info && info.title) || tab.title || '',
      url: (info && info.url) || tab.url || '',
      innerW: info ? info.innerW : null,
      innerH: info ? info.innerH : null,
      dpr: info ? info.dpr : null,
      tileCount: 1,
      links,
      note,
    });
    endJob();
    await pruneCaptures();
    await openEditor(id, tab);
  } finally {
    endJob();
  }
}

async function startArea(tab) {
  job = { tabId: tab.id, mode: 'area', progress: 0, cancelled: false };
  await inject(tab.id, 'content/capture.js');
  await inject(tab.id, 'content/select.js');
  // A sobreposição avisa com 'vowshot:area' quando o usuário soltar o mouse.
  // Se o usuário sair da página sem selecionar, libera depois de 5 minutos.
  const mine = job;
  setTimeout(() => { if (job === mine) endJob(); }, 5 * 60 * 1000);
}

async function finishArea(msg, tab) {
  try {
    const blob = await grab(tab.windowId);
    const id = newId();
    await putTile({ captureId: id, index: 0, blob, x: 0, y: 0, rect: msg.rect });
    await putCapture({
      id,
      kind: 'area',
      created: Date.now(),
      title: msg.title || tab.title || '',
      url: msg.url || tab.url || '',
      innerW: msg.innerW,
      innerH: msg.innerH,
      dpr: msg.dpr,
      tileCount: 1,
      links: Array.isArray(msg.links) ? msg.links : [],
      note: '',
    });
    endJob();
    await pruneCaptures();
    await openEditor(id, tab);
  } catch (e) {
    endJob();
    reportError(tab, e);
  }
}
