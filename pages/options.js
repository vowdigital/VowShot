// VowShot — página de configurações

import { getSettings, saveSettings } from '../lib/settings.js';

const $ = (s) => document.querySelector(s);
let savedTimer = null;

function flashSaved() {
  const el = $('#saved');
  el.classList.add('show');
  clearTimeout(savedTimer);
  savedTimer = setTimeout(() => el.classList.remove('show'), 1400);
}

async function save(patch) {
  await saveSettings(patch);
  flashSaved();
}

async function init() {
  const s = await getSettings();
  $('#version').textContent = chrome.runtime.getManifest().version;

  const delay = $('#scrollDelay');
  const delayOut = $('#scrollDelay-out');
  delay.value = s.scrollDelay;
  delayOut.textContent = `${s.scrollDelay} ms`;
  delay.addEventListener('input', () => { delayOut.textContent = `${delay.value} ms`; });
  delay.addEventListener('change', () => save({ scrollDelay: Number(delay.value) }));

  const q = $('#jpgQuality');
  const qOut = $('#jpgQuality-out');
  q.value = s.jpgQuality;
  qOut.textContent = `${Math.round(s.jpgQuality * 100)}%`;
  q.addEventListener('input', () => { qOut.textContent = `${Math.round(q.value * 100)}%`; });
  q.addEventListener('change', () => save({ jpgQuality: Number(q.value) }));

  const maxH = $('#maxHeight');
  if (![...maxH.options].some((o) => Number(o.value) === s.maxHeight)) {
    maxH.add(new Option(`${s.maxHeight.toLocaleString('pt-BR')} px`, String(s.maxHeight)));
  }
  maxH.value = String(s.maxHeight);
  maxH.addEventListener('change', () => save({ maxHeight: Number(maxH.value) }));

  for (const id of ['scale', 'pdfSize']) {
    const el = $(`#${id}`);
    el.value = s[id];
    el.addEventListener('change', () => save({ [id]: el.value }));
  }
  for (const id of ['hideFixed', 'disableAnimations', 'pdfLinks', 'pdfSmartBreaks']) {
    const el = $(`#${id}`);
    el.checked = !!s[id];
    el.addEventListener('change', () => save({ [id]: el.checked }));
  }

  $('#open-shortcuts').addEventListener('click', () => chrome.tabs.create({ url: 'chrome://extensions/shortcuts' }));
}

init();
