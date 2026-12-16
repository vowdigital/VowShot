// VowShot — gravação de tela/câmera e captura da tela do computador.

import { newId, putTile, putCapture, pruneCaptures } from '../lib/db.js';
import { getSettings, saveSettings } from '../lib/settings.js';
import { timestamp, formatBytes, downloadBlob } from '../lib/util.js';

const $ = (s) => document.querySelector(s);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const params = new URLSearchParams(location.search);
const MODE = params.get('mode') === 'shot' ? 'shot' : 'video';

const R = {
  settings: null,
  source: 'screen',
  streams: [],
  audioCtx: null,
  recorder: null,
  chunks: [],
  mime: '',
  elapsed: 0,
  resumedAt: 0,
  paused: false,
  timer: null,
  blob: null,
  blobUrl: null,
  saved: false,
  camStream: null,
};

function show(id) {
  document.querySelectorAll('.screen').forEach((s) => { s.hidden = s.id !== id; });
}

let toastTimer = null;
function toast(msg, kind = '', ms = 3500) {
  const el = $('#toast');
  el.textContent = msg;
  el.className = `toast show ${kind}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = 'toast'; }, ms);
}

function setupError(msg) {
  show('s-setup');
  const el = $('#setup-err');
  el.textContent = msg;
  el.hidden = !msg;
}

function explain(e) {
  const name = e && e.name;
  if (name === 'NotAllowedError') return 'Nada foi compartilhado (a escolha foi cancelada ou a permissão negada).';
  if (name === 'NotFoundError') return 'Nenhum dispositivo encontrado (câmera ou microfone).';
  if (name === 'NotReadableError') return 'O dispositivo está em uso por outro programa.';
  return (e && e.message) || String(e);
}

function needsGesture(e) {
  return e && (e.name === 'InvalidStateError' || /activation|gesture/i.test(e.message || ''));
}

function stopStreams() {
  for (const s of R.streams) s.getTracks().forEach((t) => t.stop());
  R.streams = [];
  if (R.audioCtx) { R.audioCtx.close().catch(() => {}); R.audioCtx = null; }
  R.camStream = null;
}

// Janela desta página, só se for a janelinha "popup" aberta pelo VowShot
// (nunca minimiza nem redimensiona uma janela normal do navegador).
async function myPopupWindow() {
  try {
    const w = await chrome.windows.getCurrent();
    return w && w.type === 'popup' ? w : null;
  } catch { return null; }
}

// Uma janela normal do navegador, diferente da janela desta página.
async function browserWindow() {
  try {
    const self = await chrome.windows.getCurrent();
    const all = await chrome.windows.getAll({ windowTypes: ['normal'] });
    const others = all.filter((w) => w.id !== self.id);
    return others.find((w) => w.focused) || others[0] || null;
  } catch { return null; }
}

async function closeSelf() {
  try {
    const me = await chrome.tabs.getCurrent();
    if (me) { await chrome.tabs.remove(me.id); return; }
  } catch { /* ignora */ }
  window.close();
}

// ================================================================ captura da tela (imagem)

async function grabFrame(stream) {
  const track = stream.getVideoTracks()[0];
  if ('ImageCapture' in window) {
    try {
      const ic = new ImageCapture(track);
      return await Promise.race([ic.grabFrame(), sleep(2500).then(() => { throw new Error('timeout'); })]);
    } catch { /* tenta pelo <video> */ }
  }
  const video = document.createElement('video');
  video.muted = true;
  video.srcObject = stream;
  await video.play();
  await new Promise((r) => (video.requestVideoFrameCallback ? video.requestVideoFrameCallback(() => r()) : setTimeout(r, 300)));
  const bmp = await createImageBitmap(video);
  video.pause();
  video.srcObject = null;
  return bmp;
}

async function takeScreenshot() {
  show('s-busy');
  $('#busy-text').textContent = 'Escolha a tela ou a janela que deseja capturar…';
  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: 30 } },
      audio: false,
      selfBrowserSurface: 'exclude',
      surfaceSwitching: 'exclude',
      monitorTypeSurfaces: 'include',
    });
  } catch (e) {
    if (needsGesture(e)) { setupError(''); return; }
    setupError(explain(e));
    return;
  }
  R.streams.push(stream);
  $('#busy-text').textContent = 'Capturando…';
  const track = stream.getVideoTracks()[0];
  const surface = track.getSettings().displaySurface;
  const win = await myPopupWindow();
  try {
    // Esconde esta janelinha para ela não aparecer na captura da tela inteira.
    if (surface === 'monitor' && win) {
      await chrome.windows.update(win.id, { state: 'minimized' });
      await sleep(800);
    } else {
      await sleep(350);
    }
    const bmp = await grabFrame(stream);
    stopStreams();
    const canvas = document.createElement('canvas');
    canvas.width = bmp.width;
    canvas.height = bmp.height;
    canvas.getContext('2d').drawImage(bmp, 0, 0);
    bmp.close();
    const blob = await new Promise((res, rej) => canvas.toBlob((b) => (b ? res(b) : rej(new Error('Falha ao gerar a imagem'))), 'image/png'));
    const id = newId();
    const w = canvas.width; const h = canvas.height;
    await putTile({ captureId: id, index: 0, blob, x: 0, y: 0, rect: { left: 0, top: 0, width: w, height: h } });
    const label = track.label || '';
    await putCapture({
      id, kind: 'desktop', created: Date.now(),
      title: surface === 'monitor' ? 'Tela do computador' : (label || 'Janela'),
      url: '', innerW: w, innerH: h, tileCount: 1, links: [], note: '',
    });
    await pruneCaptures();
    const url = chrome.runtime.getURL(`pages/editor.html?id=${encodeURIComponent(id)}`);
    const target = await browserWindow();
    if (target) {
      await chrome.tabs.create({ url, windowId: target.id, active: true });
      await chrome.windows.update(target.id, { focused: true });
    } else {
      await chrome.windows.create({ url, type: 'normal', focused: true });
    }
    await closeSelf();
  } catch (e) {
    stopStreams();
    if (win) chrome.windows.update(win.id, { state: 'normal', focused: true }).catch(() => {});
    setupError(`Não foi possível capturar: ${explain(e)}`);
  }
}

// ================================================================ gravação de vídeo

function pickMime(hasAudio) {
  const list = hasAudio
    ? ['video/mp4;codecs=avc1.640028,mp4a.40.2', 'video/mp4;codecs=avc1,mp4a.40.2', 'video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm']
    : ['video/mp4;codecs=avc1.640028', 'video/mp4;codecs=avc1', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];
  return list.find((m) => window.MediaRecorder && MediaRecorder.isTypeSupported(m)) || '';
}

function fmtTime(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

function currentElapsed() {
  return R.paused ? R.elapsed : R.elapsed + (Date.now() - R.resumedAt);
}

async function publishState(active) {
  try {
    if (active) {
      await chrome.storage.session.set({ recording: { startedAt: Date.now(), elapsed: R.elapsed, resumedAt: R.resumedAt, paused: R.paused } });
      await chrome.action.setBadgeBackgroundColor({ color: '#DC2626' });
      await chrome.action.setBadgeText({ text: R.paused ? '||' : 'REC' });
    } else {
      await chrome.storage.session.remove('recording');
      await chrome.action.setBadgeText({ text: '' });
    }
  } catch { /* ignora */ }
}

async function startRecording() {
  const opts = {
    mic: $('#o-mic').checked,
    sys: $('#o-sys').checked,
    cam: $('#o-cam').checked,
  };
  saveSettings({ recMic: opts.mic, recSystemAudio: opts.sys, recCamera: opts.cam }).catch(() => {});
  const camOnly = R.source === 'camera';
  show('s-busy');
  $('#busy-text').textContent = camOnly ? 'Ligando a câmera…' : 'Escolha a tela, a janela ou a aba que deseja gravar…';
  $('#rec-warn').hidden = true;

  let display = null; let mic = null; let cam = null;
  const warnings = [];
  try {
    if (camOnly) {
      cam = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } }, audio: false });
      R.streams.push(cam);
    } else {
      display = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: 30 } },
        audio: opts.sys,
        selfBrowserSurface: 'exclude',
        surfaceSwitching: 'include',
        systemAudio: opts.sys ? 'include' : 'exclude',
        monitorTypeSurfaces: 'include',
      });
      R.streams.push(display);
      if (opts.sys && !display.getAudioTracks().length) warnings.push('O áudio do sistema não foi compartilhado (marque “Compartilhar áudio” na janela do Chrome).');
    }
  } catch (e) {
    stopStreams();
    if (needsGesture(e)) { setupError(''); return; }
    setupError(explain(e));
    return;
  }

  if (opts.mic) {
    try {
      mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
      R.streams.push(mic);
    } catch (e) {
      warnings.push(`Microfone indisponível: ${explain(e)}`);
    }
  }
  if (opts.cam && !camOnly) {
    try {
      cam = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 640 }, height: { ideal: 480 } }, audio: false });
      R.streams.push(cam);
    } catch (e) {
      warnings.push(`Câmera indisponível: ${explain(e)}`);
    }
  }

  const videoTrack = (camOnly ? cam : display).getVideoTracks()[0];
  const audioIn = [...(display ? display.getAudioTracks() : []), ...(mic ? mic.getAudioTracks() : [])];
  let audioOut = audioIn;
  if (audioIn.length > 1) {
    R.audioCtx = new AudioContext();
    const dest = R.audioCtx.createMediaStreamDestination();
    for (const t of audioIn) R.audioCtx.createMediaStreamSource(new MediaStream([t])).connect(dest);
    audioOut = dest.stream.getAudioTracks();
  }
  const stream = new MediaStream([videoTrack, ...audioOut]);
  R.mime = pickMime(audioOut.length > 0);
  try {
    R.recorder = new MediaRecorder(stream, { ...(R.mime ? { mimeType: R.mime } : {}), videoBitsPerSecond: 5_000_000, audioBitsPerSecond: 128_000 });
  } catch (e) {
    stopStreams();
    setupError(`O Chrome não conseguiu iniciar a gravação: ${explain(e)}`);
    return;
  }
  R.chunks = [];
  R.recorder.ondataavailable = (ev) => { if (ev.data && ev.data.size) R.chunks.push(ev.data); };
  R.recorder.onstop = finishRecording;
  videoTrack.addEventListener('ended', () => stopRecording());

  R.elapsed = 0;
  R.paused = false;
  R.resumedAt = Date.now();
  R.recorder.start(1000);
  R.saved = false;

  const prev = $('#cam-preview');
  if (cam) {
    R.camStream = cam;
    prev.srcObject = cam;
    prev.hidden = false;
    prev.play().catch(() => {});
    $('#btn-pip').hidden = camOnly || !document.pictureInPictureEnabled;
    if (!camOnly) openPip().catch(() => {});
  } else {
    prev.hidden = true;
    $('#btn-pip').hidden = true;
  }

  if (warnings.length) {
    $('#rec-warn').textContent = warnings.join(' ');
    $('#rec-warn').hidden = false;
  }
  updatePauseUi();
  show('s-rec');
  clearInterval(R.timer);
  R.timer = setInterval(() => { $('#timer').textContent = fmtTime(currentElapsed()); }, 250);
  $('#timer').textContent = '00:00';
  publishState(true);
}

async function openPip() {
  const v = $('#cam-preview');
  if (!R.camStream || !document.pictureInPictureEnabled) return;
  if (v.readyState < 1) await new Promise((r) => v.addEventListener('loadedmetadata', r, { once: true }));
  await v.requestPictureInPicture();
}

function updatePauseUi() {
  $('#s-rec').classList.toggle('paused', R.paused);
  $('#rec-state').textContent = R.paused ? 'Pausado' : 'Gravando';
  const btn = $('#btn-pause');
  btn.querySelector('span').textContent = R.paused ? 'Retomar' : 'Pausar';
  btn.querySelector('use').setAttribute('href', R.paused ? '#i-play' : '#i-pause');
}

function togglePause() {
  const rec = R.recorder;
  if (!rec || rec.state === 'inactive') return;
  if (rec.state === 'recording') {
    rec.pause();
    R.elapsed += Date.now() - R.resumedAt;
    R.paused = true;
  } else {
    rec.resume();
    R.resumedAt = Date.now();
    R.paused = false;
  }
  updatePauseUi();
  publishState(true);
}

function stopRecording() {
  const rec = R.recorder;
  if (!rec || rec.state === 'inactive') return;
  if (!R.paused) R.elapsed += Date.now() - R.resumedAt;
  R.paused = true;
  rec.stop();
}

async function finishRecording() {
  clearInterval(R.timer);
  if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {});
  stopStreams();
  publishState(false);
  const type = (R.mime || 'video/webm').split(';')[0];
  R.blob = new Blob(R.chunks, { type });
  R.chunks = [];
  if (R.blobUrl) URL.revokeObjectURL(R.blobUrl);
  R.blobUrl = URL.createObjectURL(R.blob);
  const ext = type.includes('mp4') ? 'mp4' : 'webm';
  $('#btn-download-text').textContent = `Baixar ${ext.toUpperCase()}`;
  $('#result-info').textContent = `${fmtTime(R.elapsed)} · ${formatBytes(R.blob.size)} · ${ext.toUpperCase()}`;
  const v = $('#result');
  v.src = R.blobUrl;
  // Corrige a duração "infinita" de vídeos WebM gravados no navegador.
  v.addEventListener('loadedmetadata', function fix() {
    v.removeEventListener('loadedmetadata', fix);
    if (v.duration === Infinity) {
      v.currentTime = 1e101;
      v.addEventListener('timeupdate', function back() {
        v.removeEventListener('timeupdate', back);
        v.currentTime = 0;
      });
    }
  });
  show('s-done');
  const win = await myPopupWindow();
  if (win) {
    const w = Math.max(win.width, 860); const h = Math.max(win.height, 640);
    chrome.windows.update(win.id, { state: 'normal', focused: true, width: w, height: h }).catch(() => {});
  }
}

function downloadVideo() {
  if (!R.blob) return;
  const ext = R.blob.type.includes('mp4') ? 'mp4' : 'webm';
  downloadBlob(R.blob, `VowShot - Gravação - ${timestamp()}.${ext}`);
  R.saved = true;
  toast('Vídeo salvo. Verifique seus downloads.');
}

// ================================================================ início

function setSource(v) {
  R.source = v;
  document.querySelectorAll('#source button').forEach((b) => b.classList.toggle('on', b.dataset.v === v));
  $('#o-sys-wrap').hidden = v === 'camera';
  $('#o-cam-wrap').hidden = v === 'camera';
  $('#setup-text').textContent = v === 'camera'
    ? 'Grava somente a câmera, com o microfone se marcado.'
    : 'Escolha a tela inteira, uma janela ou uma aba do Chrome.';
}

async function init() {
  R.settings = await getSettings();
  $('#o-mic').checked = !!R.settings.recMic;
  $('#o-sys').checked = !!R.settings.recSystemAudio;
  $('#o-cam').checked = !!R.settings.recCamera;
  document.querySelectorAll('#source button').forEach((b) => b.addEventListener('click', () => setSource(b.dataset.v)));
  setSource('screen');

  $('#btn-pause').addEventListener('click', togglePause);
  $('#btn-stop').addEventListener('click', stopRecording);
  $('#btn-pip').addEventListener('click', () => openPip().catch((e) => toast(`Não foi possível abrir a câmera flutuante: ${explain(e)}`, 'error')));
  $('#btn-download').addEventListener('click', downloadVideo);
  $('#btn-again').addEventListener('click', () => {
    if (R.blob && !R.saved && !confirm('O vídeo atual ainda não foi baixado. Gravar de novo mesmo assim?')) return;
    R.blob = null;
    setupError('');
  });

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === 'vowshot:rec-stop') stopRecording();
  });

  window.addEventListener('beforeunload', (e) => {
    const recording = R.recorder && R.recorder.state !== 'inactive';
    if (recording || (R.blob && !R.saved)) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
  window.addEventListener('pagehide', () => {
    if (R.recorder && R.recorder.state !== 'inactive') publishState(false);
  });

  if (MODE === 'shot') {
    document.title = 'VowShot — Capturar a tela';
    $('#mode-label').textContent = 'Captura da tela';
    $('#setup-title').textContent = 'Capturar a tela do computador';
    $('#setup-text').textContent = 'Escolha a tela inteira ou uma janela. A imagem abre no editor.';
    $('#setup-ico').querySelector('use').setAttribute('href', '#i-desktop');
    $('#btn-start').querySelector('use').setAttribute('href', '#i-desktop');
    $('#btn-start-text').textContent = 'Escolher tela ou janela';
    $('#video-opts').hidden = true;
    $('#btn-start').addEventListener('click', takeScreenshot);
    takeScreenshot();
  } else {
    $('#btn-start').addEventListener('click', startRecording);
    startRecording();
  }
}

init();
