// VowShot — editor: monta a captura, permite anotar e exporta PNG / JPG / PDF.

import { getCapture, getTiles, putCapture, putTile, updateCapture, newId, pruneCaptures } from '../lib/db.js';
import { getSettings, saveSettings } from '../lib/settings.js';
import { sanitizeFileName, timestamp, downloadBlob } from '../lib/util.js';
import { encodePNG } from '../lib/png.js';
import { PdfWriter } from '../lib/pdf.js';

const SEG_H = 2048;               // altura de cada pedaço da imagem em memória
const MAX_SIDE = 32767;           // limite de lado de um <canvas>
const MAX_AREA = 120_000_000;     // acima disso, exporta por faixas
const PDF_MAX_PT = 14400;         // limite de página do formato PDF (200 polegadas)
const PDF_CHUNK = 4096;           // altura máxima de cada imagem dentro do PDF
const FONT = '"Segoe UI", system-ui, -apple-system, Roboto, Arial, sans-serif';
const TOOL_KEYS = { v: 'select', c: 'crop', r: 'rect', o: 'ellipse', a: 'arrow', p: 'pen', h: 'highlight', t: 'text', b: 'blur' };

const $ = (sel) => document.querySelector(sel);
const view = $('#view');
const stage = $('#stage');
const selBox = $('#sel-box');
const cropBox = $('#crop-box');

const S = {
  id: null,
  meta: null,
  settings: null,
  base: null,          // { width, height, scale, segs: [{ y, h, canvas, ctx }] }
  annotations: [],
  links: [],           // links da página, em px da imagem
  undo: [],
  redo: [],
  tool: 'select',
  color: '#7C3AED',
  stroke: 4,
  zoom: 1,
  fitMode: true,
  selected: null,
  hiddenAnn: null,
  draft: null,
  crop: null,
  drag: null,
  textEdit: null,
  displays: [],
  io: null,
};
let baseCounter = 0;

// ------------------------------------------------------------------ interface básica

function busy(text, frac = null) {
  $('#busy').hidden = false;
  $('#busy-text').textContent = text;
  $('#busy-bar').style.width = frac == null ? '0%' : `${Math.round(frac * 100)}%`;
}
function busyProgress(frac) {
  $('#busy-bar').style.width = `${Math.round(Math.min(1, Math.max(0, frac)) * 100)}%`;
}
function idle() { $('#busy').hidden = true; }
const nextPaint = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));

let toastTimer = null;
function toast(message, kind = '', ms = 3200) {
  const el = $('#toast');
  el.textContent = message;
  el.className = `toast show ${kind}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = 'toast'; }, ms);
}

// ------------------------------------------------------------------ canvas

function makeCanvas(w, h, readFrequently = false) {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', readFrequently ? { willReadFrequently: true } : undefined);
  return { canvas, ctx };
}
const fitsCanvas = (w, h) => w <= MAX_SIDE && h <= MAX_SIDE && w * h <= MAX_AREA;
function toBlob(canvas, type, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Não foi possível gerar a imagem (memória insuficiente?).'))), type, quality);
  });
}
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

// ------------------------------------------------------------------ montagem da captura

// Escala real entre px CSS e px da imagem capturada. O devicePixelRatio é exato;
// innerWidth/innerHeight são arredondados (ex.: 805,6 px vira 806 em telas a 125%).
function captureScale(meta, img) {
  if (!meta.innerW) return { sx: 1, sy: 1 };
  const mx = img.width / meta.innerW;
  const my = meta.innerH ? img.height / meta.innerH : mx;
  const d = meta.dpr;
  if (d && Math.abs(mx - d) < 0.05 && Math.abs(my - d) < 0.05) return { sx: d, sy: d };
  return { sx: mx, sy: my };
}

async function compose(meta, tiles, scaleMode) {
  const first = await createImageBitmap(tiles[0].blob);
  const s0 = captureScale(meta, first);
  const f = scaleMode === '1x' && s0.sx > 1 ? 1 / s0.sx : 1;
  const kX = s0.sx * f;
  const kY = s0.sy * f;

  // Onde cada parte entra na imagem final. As partes se sobrepõem 1 px de propósito:
  // a seguinte cobre a anterior, então nunca sobra fresta.
  const place = (t, iw, ih, s) => {
    const r = t.rect || { left: 0, top: 0, width: iw / s.sx, height: ih / s.sy };
    const sx0 = clamp(Math.round(r.left * s.sx), 0, iw);
    const sx1 = clamp(Math.round((r.left + r.width) * s.sx), 0, iw);
    const sy0 = clamp(Math.round(r.top * s.sy), 0, ih);
    const sy1 = clamp(Math.round((r.top + r.height) * s.sy), 0, ih);
    const sw = sx1 - sx0;
    const sh = sy1 - sy0;
    return {
      sx0, sy0, sw, sh,
      dx: Math.round(t.x * kX), dy: Math.round(t.y * kY),
      dw: Math.max(1, Math.round(sw * f)), dh: Math.max(1, Math.round(sh * f)),
    };
  };

  let W = 1;
  let H = 1;
  for (const t of tiles) {
    const p = place(t, first.width, first.height, s0);
    W = Math.max(W, p.dx + p.dw);
    H = Math.max(H, p.dy + p.dh);
  }
  if (meta.maxContentH) H = Math.min(H, Math.max(1, Math.round(meta.maxContentH * kY)));
  if (W > MAX_SIDE) throw new Error('A captura é larga demais para ser montada.');

  const segs = [];
  for (let y = 0; y < H; y += SEG_H) {
    const h = Math.min(SEG_H, H - y);
    const { canvas, ctx } = makeCanvas(W, h);
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, W, h);
    ctx.imageSmoothingQuality = 'high';
    segs.push({ y, h, canvas, ctx });
  }

  for (let i = 0; i < tiles.length; i++) {
    const t = tiles[i];
    const img = i === 0 ? first : await createImageBitmap(t.blob);
    const p = place(t, img.width, img.height, i === 0 ? s0 : captureScale(meta, img));
    if (p.sw > 0 && p.sh > 0) {
      for (const s of segs) {
        if (p.dy + p.dh <= s.y || p.dy >= s.y + s.h) continue;
        s.ctx.drawImage(img, p.sx0, p.sy0, p.sw, p.sh, p.dx, p.dy - s.y, p.dw, p.dh);
      }
    }
    img.close();
    busyProgress((i + 1) / tiles.length);
    if (i % 4 === 3) await nextPaint();
  }

  const links = (meta.links || [])
    .map((l) => ({ x: l.x * kX, y: l.y * kY, w: l.w * kX, h: l.h * kY, href: l.href }))
    .filter((l) => l.y < H && l.x < W && l.y + l.h > 0 && l.x + l.w > 0);

  return { base: { width: W, height: H, scale: kX, segs, v: ++baseCounter }, links };
}

// ------------------------------------------------------------------ anotações

const unit = () => (S.base ? S.base.scale : 1);
const strokePx = () => Math.max(1, S.stroke * unit());
const textSize = () => Math.round((12 + S.stroke * 2) * unit());
const blurBlock = () => Math.max(4, Math.round((4 + S.stroke * 1.5) * unit()));

function norm(a) {
  const x = a.w < 0 ? a.x + a.w : a.x;
  const y = a.h < 0 ? a.y + a.h : a.y;
  return { x, y, w: Math.abs(a.w), h: Math.abs(a.h) };
}
function pad(r, p) { return { x: r.x - p, y: r.y - p, w: r.w + 2 * p, h: r.h + 2 * p }; }
function union(a, b) {
  if (!a) return b;
  if (!b) return a;
  const x = Math.min(a.x, b.x); const y = Math.min(a.y, b.y);
  return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
}
function intersects(a, b) {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

const measureCtx = document.createElement('canvas').getContext('2d');
const textFont = (size) => `700 ${size}px ${FONT}`;
function measureText(a) {
  measureCtx.font = textFont(a.size);
  const lines = a.text.split('\n');
  a.w = Math.max(1, ...lines.map((l) => measureCtx.measureText(l).width));
  a.h = lines.length * a.size * 1.25;
}

function bbox(a) {
  const sh = 8 * unit();
  switch (a.type) {
    case 'rect':
    case 'ellipse':
      return pad(norm(a), a.width / 2 + sh);
    case 'blur':
      return pad(norm(a), 1);
    case 'arrow': {
      const p = Math.max(10, a.width * 4.2) + a.width + sh;
      return {
        x: Math.min(a.x1, a.x2) - p, y: Math.min(a.y1, a.y2) - p,
        w: Math.abs(a.x2 - a.x1) + 2 * p, h: Math.abs(a.y2 - a.y1) + 2 * p,
      };
    }
    case 'pen':
    case 'highlight': {
      let x0 = Infinity; let y0 = Infinity; let x1 = -Infinity; let y1 = -Infinity;
      for (const [x, y] of a.points) { if (x < x0) x0 = x; if (y < y0) y0 = y; if (x > x1) x1 = x; if (y > y1) y1 = y; }
      return pad({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, a.width / 2 + sh);
    }
    case 'text':
      return pad({ x: a.x, y: a.y, w: a.w || 1, h: a.h || a.size }, a.size * 0.25);
    default:
      return { x: 0, y: 0, w: 0, h: 0 };
  }
}

function isLight(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
  if (!m) return false;
  const n = parseInt(m[1], 16);
  const r = (n >> 16) & 255; const g = (n >> 8) & 255; const b = n & 255;
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255 > 0.72;
}

function tracePath(ctx, pts) {
  ctx.beginPath();
  ctx.moveTo(pts[0][0], pts[0][1]);
  if (pts.length === 1) { ctx.lineTo(pts[0][0] + 0.01, pts[0][1]); return; }
  for (let i = 1; i < pts.length - 1; i++) {
    const mx = (pts[i][0] + pts[i + 1][0]) / 2;
    const my = (pts[i][1] + pts[i + 1][1]) / 2;
    ctx.quadraticCurveTo(pts[i][0], pts[i][1], mx, my);
  }
  const last = pts[pts.length - 1];
  ctx.lineTo(last[0], last[1]);
}

function drawBlur(ctx, a) {
  const r0 = norm(a);
  const W = S.base.width; const H = S.base.height;
  const x = clamp(Math.floor(r0.x), 0, W); const y = clamp(Math.floor(r0.y), 0, H);
  const x2 = clamp(Math.ceil(r0.x + r0.w), 0, W); const y2 = clamp(Math.ceil(r0.y + r0.h), 0, H);
  const w = x2 - x; const h = y2 - y;
  if (w < 1 || h < 1) return;
  const block = a.block;
  const cols = Math.max(1, Math.ceil(w / block));
  const rows = Math.max(1, Math.ceil(h / block));
  const key = `${x},${y},${w},${h},${block},${S.base.v}`;
  if (a._key !== key) {
    const { canvas, ctx: sctx } = makeCanvas(cols, rows);
    sctx.imageSmoothingQuality = 'high';
    const fx = cols / w; const fy = rows / h;
    for (const seg of S.base.segs) {
      const top = Math.max(y, seg.y); const bot = Math.min(y + h, seg.y + seg.h);
      if (bot <= top) continue;
      sctx.drawImage(seg.canvas, x, top - seg.y, w, bot - top, 0, (top - y) * fy, w * fx, (bot - top) * fy);
    }
    a._px = canvas;
    a._key = key;
  }
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, w, h);
  ctx.clip();
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(a._px, x, y, cols * block, rows * block);
  ctx.restore();
}

function drawAnn(ctx, a) {
  const u = unit();
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  const shadow = () => {
    ctx.shadowColor = 'rgba(17, 12, 34, .28)';
    ctx.shadowBlur = 4 * u;
    ctx.shadowOffsetY = 1 * u;
  };
  switch (a.type) {
    case 'rect': {
      const r = norm(a);
      shadow();
      ctx.strokeStyle = a.color;
      ctx.lineWidth = a.width;
      const rad = Math.min(4 * u, r.w / 2, r.h / 2);
      ctx.beginPath();
      ctx.roundRect(r.x, r.y, r.w, r.h, rad);
      ctx.stroke();
      break;
    }
    case 'ellipse': {
      const r = norm(a);
      shadow();
      ctx.strokeStyle = a.color;
      ctx.lineWidth = a.width;
      ctx.beginPath();
      ctx.ellipse(r.x + r.w / 2, r.y + r.h / 2, r.w / 2, r.h / 2, 0, 0, Math.PI * 2);
      ctx.stroke();
      break;
    }
    case 'arrow': {
      const { x1, y1, x2, y2 } = a;
      const len = Math.hypot(x2 - x1, y2 - y1);
      if (len < 0.5) break;
      const ang = Math.atan2(y2 - y1, x2 - x1);
      const head = Math.min(len * 0.6, Math.max(10 * u, a.width * 4.2));
      const half = head * 0.55;
      const bx = x2 - head * Math.cos(ang);
      const by = y2 - head * Math.sin(ang);
      shadow();
      ctx.strokeStyle = a.color;
      ctx.fillStyle = a.color;
      ctx.lineWidth = a.width;
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(bx + head * 0.25 * Math.cos(ang), by + head * 0.25 * Math.sin(ang));
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(x2, y2);
      ctx.lineTo(bx + half * Math.sin(ang), by - half * Math.cos(ang));
      ctx.lineTo(bx - half * Math.sin(ang), by + half * Math.cos(ang));
      ctx.closePath();
      ctx.lineWidth = Math.max(1, a.width * 0.4);
      ctx.fill();
      ctx.stroke();
      break;
    }
    case 'pen':
      shadow();
      ctx.strokeStyle = a.color;
      ctx.lineWidth = a.width;
      tracePath(ctx, a.points);
      ctx.stroke();
      break;
    case 'highlight':
      ctx.globalCompositeOperation = 'multiply';
      ctx.globalAlpha = 0.42;
      ctx.strokeStyle = a.color;
      ctx.lineWidth = a.width;
      tracePath(ctx, a.points);
      ctx.stroke();
      break;
    case 'text': {
      ctx.font = textFont(a.size);
      ctx.textBaseline = 'top';
      const lines = a.text.split('\n');
      ctx.lineWidth = Math.max(2, a.size * 0.16);
      ctx.strokeStyle = isLight(a.color) ? 'rgba(17,12,34,.85)' : '#FFFFFF';
      lines.forEach((line, i) => {
        const ty = a.y + i * a.size * 1.25 + a.size * 0.1;
        ctx.strokeText(line, a.x, ty);
        ctx.fillStyle = a.color;
        ctx.fillText(line, a.x, ty);
      });
      break;
    }
    case 'blur':
      drawBlur(ctx, a);
      break;
    default:
  }
  ctx.restore();
}

function cloneAnns(list) {
  return JSON.parse(JSON.stringify(list, (k, v) => (k.startsWith('_') ? undefined : v)));
}

function moveAnn(a, orig, dx, dy) {
  switch (a.type) {
    case 'arrow':
      a.x1 = orig.x1 + dx; a.y1 = orig.y1 + dy; a.x2 = orig.x2 + dx; a.y2 = orig.y2 + dy;
      break;
    case 'pen':
    case 'highlight':
      a.points = orig.points.map(([x, y]) => [x + dx, y + dy]);
      break;
    default:
      a.x = orig.x + dx; a.y = orig.y + dy;
  }
}

function distToSeg(p, x1, y1, x2, y2) {
  const dx = x2 - x1; const dy = y2 - y1;
  const l2 = dx * dx + dy * dy;
  let t = l2 ? ((p.x - x1) * dx + (p.y - y1) * dy) / l2 : 0;
  t = clamp(t, 0, 1);
  return Math.hypot(p.x - (x1 + t * dx), p.y - (y1 + t * dy));
}

function hitTest(p) {
  const tol = 6 / S.zoom;
  for (let i = S.annotations.length - 1; i >= 0; i--) {
    const a = S.annotations[i];
    if (a.type === 'arrow') {
      if (distToSeg(p, a.x1, a.y1, a.x2, a.y2) <= a.width / 2 + tol) return a;
    } else if (a.type === 'pen' || a.type === 'highlight') {
      const pts = a.points;
      const lim = a.width / 2 + tol;
      if (pts.length === 1 && Math.hypot(p.x - pts[0][0], p.y - pts[0][1]) <= lim) return a;
      for (let k = 1; k < pts.length; k++) {
        if (distToSeg(p, pts[k - 1][0], pts[k - 1][1], pts[k][0], pts[k][1]) <= lim) return a;
      }
    } else {
      const r = a.type === 'text' ? bbox(a) : pad(norm(a), (a.width || 0) / 2 + tol);
      if (p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h) return a;
    }
  }
  return null;
}

// ------------------------------------------------------------------ pintura

function paint(ctx, y0, h, { draft = false, clip = null } = {}) {
  const W = S.base.width;
  ctx.save();
  let cx = 0; let cw = W; let top = y0; let bot = y0 + h;
  if (clip) {
    cx = clamp(Math.floor(clip.x), 0, W);
    cw = clamp(Math.ceil(clip.x + clip.w), 0, W) - cx;
    top = Math.max(y0, Math.floor(clip.y));
    bot = Math.min(y0 + h, Math.ceil(clip.y + clip.h));
    if (cw <= 0 || bot <= top) { ctx.restore(); return; }
    ctx.beginPath();
    ctx.rect(cx, top - y0, cw, bot - top);
    ctx.clip();
  }
  ctx.fillStyle = '#fff';
  ctx.fillRect(cx, top - y0, cw, bot - top);
  for (const seg of S.base.segs) {
    const t = Math.max(top, seg.y); const b = Math.min(bot, seg.y + seg.h);
    if (b <= t) continue;
    ctx.drawImage(seg.canvas, cx, t - seg.y, cw, b - t, cx, t - y0, cw, b - t);
  }
  ctx.translate(0, -y0);
  const region = { x: cx, y: top, w: cw, h: bot - top };
  for (const a of S.annotations) {
    if (a === S.hiddenAnn) continue;
    if (intersects(bbox(a), region)) drawAnn(ctx, a);
  }
  if (draft && S.draft && intersects(bbox(S.draft), region)) drawAnn(ctx, S.draft);
  ctx.restore();
}

function renderSeg(i, clip = null) {
  const c = S.displays[i];
  const seg = S.base.segs[i];
  if (!c || !c._live || !seg) return;
  if (c.width !== S.base.width || c.height !== seg.h) {
    c.width = S.base.width;
    c.height = seg.h;
    clip = null;
  }
  paint(c.getContext('2d'), seg.y, seg.h, { draft: true, clip: clip ? pad(clip, 2) : null });
}

let dirty = null;
let rafPending = false;
function invalidate(rect = null) {
  if (!rect) dirty = 'all';
  else if (dirty !== 'all') dirty = union(dirty, rect);
  if (!rafPending) {
    rafPending = true;
    requestAnimationFrame(flush);
  }
}
function flush() {
  rafPending = false;
  const d = dirty;
  dirty = null;
  if (!d || !S.base) return;
  S.base.segs.forEach((seg, i) => {
    if (d === 'all') renderSeg(i);
    else if (d.y < seg.y + seg.h && d.y + d.h > seg.y) renderSeg(i, d);
  });
}

// ------------------------------------------------------------------ visualização e zoom

function setupView() {
  view.querySelectorAll('canvas.layer').forEach((c) => c.remove());
  if (S.io) S.io.disconnect();
  S.io = new IntersectionObserver((entries) => {
    for (const e of entries) {
      const c = e.target;
      const i = Number(c.dataset.i);
      if (e.isIntersecting) {
        c._live = true;
        renderSeg(i);
      } else {
        c._live = false;
        c.width = 0;
        c.height = 0;
      }
    }
  }, { root: stage, rootMargin: '1200px 0px' });

  const overlay = $('#overlay');
  S.displays = S.base.segs.map((seg, i) => {
    const c = document.createElement('canvas');
    c.className = 'layer';
    c.dataset.i = String(i);
    c.width = 0;
    c.height = 0;
    c._live = false;
    view.insertBefore(c, overlay);
    return c;
  });
  view.hidden = false;
  $('#empty').hidden = true;
  applyZoom();
  S.displays.forEach((c) => S.io.observe(c));
}

function applyZoom() {
  if (!S.base) return;
  const z = S.zoom;
  const W = S.base.width; const H = S.base.height;
  const cssW = Math.max(1, Math.round(W * z));
  view.style.width = `${cssW}px`;
  view.style.height = `${Math.max(1, Math.round(H * z))}px`;
  S.base.segs.forEach((seg, i) => {
    const c = S.displays[i];
    if (!c) return;
    const top = Math.round(seg.y * z);
    const bottom = Math.round((seg.y + seg.h) * z);
    c.style.top = `${top}px`;
    c.style.width = `${cssW}px`;
    c.style.height = `${Math.max(1, bottom - top)}px`;
  });
  $('#zoom-val').textContent = `${Math.round(z * S.base.scale * 100)}%`;
  updateSelBox();
  updateCropBox();
  if (S.textEdit) positionTextEditor();
}

function setZoom(z, anchor = null) {
  if (!S.base) return;
  z = clamp(z, 0.03, 8);
  let ix = 0; let iy = 0;
  if (anchor) {
    const r = view.getBoundingClientRect();
    ix = (anchor.clientX - r.left) / S.zoom;
    iy = (anchor.clientY - r.top) / S.zoom;
  }
  S.zoom = z;
  applyZoom();
  if (anchor) {
    const r2 = view.getBoundingClientRect();
    stage.scrollLeft += r2.left + ix * z - anchor.clientX;
    stage.scrollTop += r2.top + iy * z - anchor.clientY;
  }
}

function fitZoom() {
  if (!S.base) return;
  const avail = Math.max(200, stage.clientWidth - 48);
  S.fitMode = true;
  setZoom(Math.min(avail / S.base.width, 1 / S.base.scale));
}
function zoomBy(factor) {
  S.fitMode = false;
  const r = stage.getBoundingClientRect();
  setZoom(S.zoom * factor, { clientX: r.left + r.width / 2, clientY: r.top + r.height / 3 });
}

function updateSelBox() {
  if (!S.selected || !S.base) { selBox.hidden = true; return; }
  const b = bbox(S.selected);
  const z = S.zoom;
  selBox.hidden = false;
  selBox.style.left = `${b.x * z}px`;
  selBox.style.top = `${b.y * z}px`;
  selBox.style.width = `${b.w * z}px`;
  selBox.style.height = `${b.h * z}px`;
}

function updateCropBox() {
  if (!S.crop) { cropBox.hidden = true; return; }
  const z = S.zoom;
  cropBox.hidden = false;
  cropBox.style.left = `${S.crop.x * z}px`;
  cropBox.style.top = `${S.crop.y * z}px`;
  cropBox.style.width = `${S.crop.w * z}px`;
  cropBox.style.height = `${S.crop.h * z}px`;
  const label = $('#crop-size');
  label.textContent = `${Math.round(S.crop.w)} × ${Math.round(S.crop.h)} px`;
  label.style.top = S.crop.y * z < 30 ? '6px' : '-26px';
  label.style.left = S.crop.y * z < 30 ? '6px' : '0';
}

function updateMeta() {
  const m = S.meta || {};
  $('#meta-title').textContent = m.title || 'Captura sem título';
  const a = $('#meta-url');
  if (m.url) { a.href = m.url; a.textContent = m.url; a.hidden = false; } else { a.hidden = true; }
  $('#meta-size').textContent = S.base ? `${S.base.width.toLocaleString('pt-BR')} × ${S.base.height.toLocaleString('pt-BR')} px` : '';
  document.title = `VowShot — ${m.title || 'Editor'}`;
}

// ------------------------------------------------------------------ histórico

function snapshot() { return { base: S.base, links: S.links, anns: cloneAnns(S.annotations) }; }
function updateUndoButtons() {
  $('#btn-undo').disabled = !S.undo.length;
  $('#btn-redo').disabled = !S.redo.length;
  $('#btn-delete').disabled = !S.selected;
}
function pushUndo() {
  S.undo.push(snapshot());
  if (S.undo.length > 40) S.undo.shift();
  S.redo = [];
  updateUndoButtons();
}
function restoreSnapshot(snap) {
  const baseChanged = snap.base !== S.base;
  S.base = snap.base;
  S.links = snap.links;
  S.annotations = snap.anns;
  select(null);
  if (baseChanged) setupView(); else invalidate();
  updateMeta();
}
function undo() {
  commitText();
  if (!S.undo.length) return;
  S.redo.push(snapshot());
  restoreSnapshot(S.undo.pop());
  updateUndoButtons();
}
function redo() {
  commitText();
  if (!S.redo.length) return;
  S.undo.push(snapshot());
  restoreSnapshot(S.redo.pop());
  updateUndoButtons();
}

// ------------------------------------------------------------------ seleção

function select(a) {
  S.selected = a;
  updateSelBox();
  updateUndoButtons();
}

function deleteSelected() {
  if (!S.selected) return;
  pushUndo();
  const b = bbox(S.selected);
  S.annotations = S.annotations.filter((x) => x !== S.selected);
  select(null);
  invalidate(b);
}

function applyStyleToSelected(change) {
  const a = S.selected;
  if (!a) return;
  pushUndo();
  const before = bbox(a);
  change(a);
  if (a.type === 'text') measureText(a);
  invalidate(union(before, bbox(a)));
  updateSelBox();
}

// ------------------------------------------------------------------ texto

function positionTextEditor() {
  const t = S.textEdit;
  if (!t) return;
  const z = S.zoom;
  t.ta.style.left = `${t.p.x * z}px`;
  t.ta.style.top = `${t.p.y * z}px`;
  t.ta.style.fontSize = `${t.size * z}px`;
  const probe = { text: t.ta.value || ' ', size: t.size };
  measureText(probe);
  t.ta.style.width = `${Math.max(60, (probe.w + t.size) * z)}px`;
  t.ta.style.height = `${Math.max(t.size * 1.3, probe.h + t.size * 0.3) * z}px`;
}

function openTextEditor(p, existing = null) {
  commitText();
  const ta = document.createElement('textarea');
  ta.className = 'text-editor';
  ta.spellcheck = false;
  ta.value = existing ? existing.text : '';
  const color = existing ? existing.color : S.color;
  ta.style.color = color;
  ta.style.fontFamily = FONT;
  ta.style.textShadow = isLight(color) ? '0 0 2px rgba(0,0,0,.8)' : '0 0 2px #fff';
  view.appendChild(ta);
  S.textEdit = { ta, p: existing ? { x: existing.x, y: existing.y } : p, size: existing ? existing.size : textSize(), color, existing };
  if (existing) { S.hiddenAnn = existing; invalidate(bbox(existing)); }
  positionTextEditor();
  ta.addEventListener('input', positionTextEditor);
  ta.addEventListener('keydown', (ev) => {
    ev.stopPropagation();
    if (ev.key === 'Escape') { ev.preventDefault(); cancelText(); }
    else if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); commitText(); }
  });
  ta.addEventListener('blur', () => setTimeout(() => {
    if (S.textEdit && S.textEdit.ta === ta) commitText();
  }, 0));
  ta.addEventListener('pointerdown', (ev) => ev.stopPropagation());
  setTimeout(() => ta.focus(), 0);
}

function cancelText() {
  const t = S.textEdit;
  if (!t) return;
  S.textEdit = null;
  t.ta.remove();
  if (t.existing) { S.hiddenAnn = null; invalidate(bbox(t.existing)); }
}

function commitText() {
  const t = S.textEdit;
  if (!t) return;
  S.textEdit = null;
  const text = t.ta.value.replace(/\s+$/, '');
  t.ta.remove();
  S.hiddenAnn = null;
  if (t.existing) {
    const before = bbox(t.existing);
    if (text !== t.existing.text) {
      pushUndo();
      if (!text) {
        S.annotations = S.annotations.filter((x) => x !== t.existing);
        if (S.selected === t.existing) select(null);
      } else {
        t.existing.text = text;
        measureText(t.existing);
      }
    }
    invalidate(union(before, bbox(t.existing)));
    updateSelBox();
    return;
  }
  if (!text) return;
  pushUndo();
  const a = { type: 'text', x: t.p.x, y: t.p.y, text, color: t.color, size: t.size };
  measureText(a);
  S.annotations.push(a);
  invalidate(bbox(a));
}

// ------------------------------------------------------------------ recorte

function applyCrop() {
  if (!S.crop || !S.base) return;
  const W = S.base.width; const H = S.base.height;
  const x = clamp(Math.round(S.crop.x), 0, W);
  const y = clamp(Math.round(S.crop.y), 0, H);
  const w = clamp(Math.round(S.crop.w), 0, W - x);
  const h = clamp(Math.round(S.crop.h), 0, H - y);
  if (w < 4 || h < 4) return;
  pushUndo();
  const old = S.base;
  const segs = [];
  for (let sy = 0; sy < h; sy += SEG_H) {
    const sh = Math.min(SEG_H, h - sy);
    const { canvas, ctx } = makeCanvas(w, sh);
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, w, sh);
    for (const s of old.segs) {
      const top = Math.max(y + sy, s.y); const bot = Math.min(y + sy + sh, s.y + s.h);
      if (bot <= top) continue;
      ctx.drawImage(s.canvas, x, top - s.y, w, bot - top, 0, top - (y + sy), w, bot - top);
    }
    segs.push({ y: sy, h: sh, canvas, ctx });
  }
  S.base = { width: w, height: h, scale: old.scale, segs, v: ++baseCounter };
  for (const a of S.annotations) moveAnn(a, cloneAnns([a])[0], -x, -y);
  S.links = S.links
    .map((l) => {
      const x1 = Math.max(l.x, x); const y1 = Math.max(l.y, y);
      const x2 = Math.min(l.x + l.w, x + w); const y2 = Math.min(l.y + l.h, y + h);
      if (x2 - x1 < 1 || y2 - y1 < 1) return null;
      return { x: x1 - x, y: y1 - y, w: x2 - x1, h: y2 - y1, href: l.href };
    })
    .filter(Boolean);
  S.crop = null;
  setTool('select');
  setupView();
  if (S.fitMode) fitZoom();
  updateMeta();
  toast('Recorte aplicado. Use Ctrl+Z para desfazer.');
}

// ------------------------------------------------------------------ ferramentas

function setTool(tool) {
  commitText();
  if (S.tool === 'crop' && tool !== 'crop') {
    S.crop = null;
    updateCropBox();
  }
  S.tool = tool;
  document.querySelectorAll('.tool[data-tool]').forEach((b) => b.classList.toggle('on', b.dataset.tool === tool));
  view.className = `view tool-${tool}`;
  $('#crop-bar').hidden = tool !== 'crop';
  $('#btn-crop-apply').disabled = true;
  if (tool !== 'select') select(null);
}

function setColor(color) {
  S.color = color;
  document.querySelectorAll('.swatch[data-color]').forEach((s) => s.classList.toggle('on', s.dataset.color.toLowerCase() === color.toLowerCase()));
  $('#color-input').value = /^#[0-9a-f]{6}$/i.test(color) ? color : '#7C3AED';
  $('#stroke-dot').style.setProperty('--c', color);
  if (S.selected && S.selected.type !== 'blur') applyStyleToSelected((a) => { a.color = color; });
}

function setStroke(v, applyToSelected = true) {
  S.stroke = v;
  $('#stroke').value = String(v);
  $('#stroke-dot').style.setProperty('--d', `${Math.min(18, 2 + v)}px`);
  if (applyToSelected && S.selected) {
    applyStyleToSelected((a) => {
      if (a.type === 'text') a.size = textSize();
      else if (a.type === 'blur') a.block = blurBlock();
      else if (a.type === 'highlight') a.width = strokePx() * 4;
      else a.width = strokePx();
    });
  }
}

// ------------------------------------------------------------------ ponteiro

function toImage(e) {
  const r = view.getBoundingClientRect();
  return { x: (e.clientX - r.left) / S.zoom, y: (e.clientY - r.top) / S.zoom };
}

function clampToImage(r) {
  const W = S.base.width; const H = S.base.height;
  const x1 = clamp(r.x, 0, W); const y1 = clamp(r.y, 0, H);
  const x2 = clamp(r.x + r.w, 0, W); const y2 = clamp(r.y + r.h, 0, H);
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}

function onPointerDown(e) {
  if (e.button !== 0 || !S.base) return;
  if (S.textEdit) { commitText(); return; }
  const p = toImage(e);
  const t = S.tool;
  if (t === 'text') {
    e.preventDefault();
    openTextEditor(p);
    return;
  }
  view.setPointerCapture(e.pointerId);
  if (t === 'select') {
    const hit = hitTest(p);
    select(hit);
    if (hit) S.drag = { kind: 'move', start: p, orig: cloneAnns([hit])[0], ann: hit, moved: false };
    return;
  }
  if (t === 'crop') {
    S.drag = { kind: 'crop', start: p };
    S.crop = { x: p.x, y: p.y, w: 0, h: 0 };
    updateCropBox();
    $('#btn-crop-apply').disabled = true;
    return;
  }
  select(null);
  if (t === 'pen' || t === 'highlight') {
    S.draft = { type: t, points: [[p.x, p.y]], color: S.color, width: t === 'highlight' ? strokePx() * 4 : strokePx() };
  } else if (t === 'arrow') {
    S.draft = { type: 'arrow', x1: p.x, y1: p.y, x2: p.x, y2: p.y, color: S.color, width: strokePx() };
  } else if (t === 'blur') {
    S.draft = { type: 'blur', x: p.x, y: p.y, w: 0, h: 0, block: blurBlock() };
  } else {
    S.draft = { type: t, x: p.x, y: p.y, w: 0, h: 0, color: S.color, width: strokePx() };
  }
  S.drag = { kind: 'draw', start: p, prevBox: bbox(S.draft) };
}

function onPointerMove(e) {
  if (!S.base) return;
  if (!S.drag) {
    if (S.tool === 'select') view.classList.toggle('moving', !!hitTest(toImage(e)));
    return;
  }
  const p = toImage(e);
  const d = S.drag;
  if (d.kind === 'move') {
    const dx = p.x - d.start.x; const dy = p.y - d.start.y;
    if (!d.moved && Math.hypot(dx, dy) * S.zoom < 3) return;
    if (!d.moved) { pushUndo(); d.moved = true; }
    const before = bbox(d.ann);
    moveAnn(d.ann, d.orig, dx, dy);
    invalidate(union(before, bbox(d.ann)));
    updateSelBox();
  } else if (d.kind === 'crop') {
    S.crop = clampToImage(norm({ x: d.start.x, y: d.start.y, w: p.x - d.start.x, h: p.y - d.start.y }));
    updateCropBox();
  } else if (d.kind === 'draw') {
    const a = S.draft;
    if (a.type === 'pen' || a.type === 'highlight') {
      const last = a.points[a.points.length - 1];
      if (Math.hypot(p.x - last[0], p.y - last[1]) * S.zoom >= 1.5) a.points.push([p.x, p.y]);
    } else if (a.type === 'arrow') {
      a.x2 = p.x; a.y2 = p.y;
    } else {
      let w = p.x - d.start.x; let h = p.y - d.start.y;
      if (e.shiftKey) { const m = Math.max(Math.abs(w), Math.abs(h)); w = Math.sign(w || 1) * m; h = Math.sign(h || 1) * m; }
      a.w = w; a.h = h;
    }
    const box = bbox(a);
    invalidate(union(d.prevBox, box));
    d.prevBox = box;
  }
}

function onPointerUp() {
  const d = S.drag;
  S.drag = null;
  if (!d) return;
  if (d.kind === 'draw') {
    const a = S.draft;
    S.draft = null;
    const min = 3 / S.zoom;
    let ok = true;
    if (a.type === 'arrow') ok = Math.hypot(a.x2 - a.x1, a.y2 - a.y1) >= min * 2;
    else if (a.type === 'rect' || a.type === 'ellipse' || a.type === 'blur') ok = Math.abs(a.w) >= min && Math.abs(a.h) >= min;
    if (ok) {
      if ('w' in a) { const r = norm(a); a.x = r.x; a.y = r.y; a.w = r.w; a.h = r.h; }
      pushUndo();
      S.annotations.push(a);
    }
    invalidate(union(d.prevBox, ok ? bbox(a) : null));
  } else if (d.kind === 'crop') {
    $('#btn-crop-apply').disabled = !(S.crop && S.crop.w >= 4 && S.crop.h >= 4);
  }
}

function onDoubleClick(e) {
  if (!S.base || S.tool !== 'select') return;
  const hit = hitTest(toImage(e));
  if (hit && hit.type === 'text') openTextEditor(null, hit);
}

// ------------------------------------------------------------------ exportação

function baseName() {
  const m = S.meta || {};
  let host = '';
  try { host = new URL(m.url).hostname; } catch { host = ''; }
  const title = sanitizeFileName(m.title || host || 'captura') || 'captura';
  return `VowShot - ${title} - ${timestamp(new Date(m.created || Date.now()))}`;
}

async function renderFullBlob(type, quality) {
  const { width: W, height: H } = S.base;
  const { canvas, ctx } = makeCanvas(W, H);
  paint(ctx, 0, H);
  try {
    return await toBlob(canvas, type, quality);
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

function bandReader() {
  const W = S.base.width;
  const { canvas, ctx } = makeCanvas(W, 512, true);
  return async (y, h) => {
    if (canvas.height !== h) canvas.height = h;
    paint(ctx, y, h);
    return ctx.getImageData(0, 0, W, h).data;
  };
}

function guard(fn) {
  return async (...args) => {
    if (!S.base || !$('#busy').hidden) return;
    commitText();
    try {
      await fn(...args);
    } catch (e) {
      console.error(e);
      toast(`Erro: ${e.message || e}`, 'error', 6000);
    } finally {
      idle();
    }
  };
}

const exportPNG = guard(async () => {
  const { width: W, height: H } = S.base;
  busy('Gerando PNG…');
  await nextPaint();
  let blob;
  if (fitsCanvas(W, H)) blob = await renderFullBlob('image/png');
  else blob = await encodePNG(W, H, bandReader(), { bandHeight: 512, onProgress: busyProgress });
  downloadBlob(blob, `${baseName()}.png`);
  toast('PNG pronto. Verifique seus downloads.');
});

const exportJPG = guard(async () => {
  const { width: W, height: H } = S.base;
  if (!fitsCanvas(W, H) || W > 65500 || H > 65500) {
    toast('A imagem é grande demais para JPG. Baixe em PNG ou PDF.', 'error', 5000);
    return;
  }
  busy('Gerando JPG…');
  await nextPaint();
  const blob = await renderFullBlob('image/jpeg', S.settings.jpgQuality);
  downloadBlob(blob, `${baseName()}.jpg`);
  toast('JPG pronto. Verifique seus downloads.');
});

const copyImage = guard(async () => {
  const { width: W, height: H } = S.base;
  if (!fitsCanvas(W, H)) {
    toast('A imagem é grande demais para copiar. Baixe em PNG ou PDF.', 'error', 5000);
    return;
  }
  busy('Copiando…');
  await navigator.clipboard.write([new ClipboardItem({ 'image/png': renderFullBlob('image/png') })]);
  toast('Imagem copiada. Cole com Ctrl+V onde quiser.');
});

// Procura uma linha de cor uniforme (espaço entre linhas de texto) perto do corte.
function findBreak(target, minY) {
  const W = S.base.width;
  const h = target - minY;
  if (h < 8) return target;
  const { canvas, ctx } = makeCanvas(W, h, true);
  paint(ctx, minY, h);
  const data = ctx.getImageData(0, 0, W, h).data;
  canvas.width = 0;
  const step = Math.max(1, Math.floor(W / 700));
  const samples = Math.ceil(W / step);
  const allowed = Math.floor(samples * 0.004);
  for (let row = h - 1; row >= 0; row--) {
    const o = row * W * 4;
    const r0 = data[o]; const g0 = data[o + 1]; const b0 = data[o + 2];
    let bad = 0;
    for (let x = step; x < W; x += step) {
      const i = o + x * 4;
      if (Math.abs(data[i] - r0) > 14 || Math.abs(data[i + 1] - g0) > 14 || Math.abs(data[i + 2] - b0) > 14) {
        if (++bad > allowed) break;
      }
    }
    if (bad <= allowed) return minY + row + 1;
  }
  return target;
}

function pdfLayout(opts) {
  const W = S.base.width; const H = S.base.height; const scale = S.base.scale;
  if (opts.pdfSize === 'single') {
    let ptPerPx = 0.75 / scale;
    if (W * ptPerPx > PDF_MAX_PT) ptPerPx = PDF_MAX_PT / W;
    const rows = Math.floor(PDF_MAX_PT / ptPerPx);
    return { fixed: false, ptPerPx, margin: 0, rows, pages: Math.ceil(H / rows) };
  }
  let [pw, ph] = opts.pdfSize === 'letter' ? [612, 792] : [595.28, 841.89];
  if (opts.pdfOrientation === 'landscape') [pw, ph] = [ph, pw];
  const margin = opts.pdfMargin === 'small' ? 28 : 0;
  const ptPerPx = (pw - 2 * margin) / W;
  const rows = Math.max(1, Math.floor((ph - 2 * margin) / ptPerPx));
  return { fixed: true, pw, ph, ptPerPx, margin, rows, pages: Math.ceil(H / rows) };
}

const exportPDF = guard(async (opts) => {
  const W = S.base.width; const H = S.base.height;
  const L = pdfLayout(opts);
  busy('Gerando PDF…', 0);
  await nextPaint();

  const slices = [];
  for (let y = 0; y < H;) {
    let end = Math.min(H, y + L.rows);
    if (L.fixed && end < H && opts.pdfSmartBreaks) end = findBreak(end, y + Math.floor(L.rows * 0.82));
    if (end <= y) end = Math.min(H, y + L.rows);
    slices.push([y, end]);
    y = end;
  }

  const pdf = new PdfWriter();
  const { canvas, ctx } = makeCanvas(W, Math.min(PDF_CHUNK + 1, H));
  const quality = Math.max(0.85, S.settings.jpgQuality || 0.92);
  let done = 0;
  for (const [y0, y1] of slices) {
    const pageW = L.fixed ? L.pw : W * L.ptPerPx;
    const pageH = L.fixed ? L.ph : (y1 - y0) * L.ptPerPx;
    const images = [];
    for (let cy = y0; cy < y1; cy += PDF_CHUNK) {
      const ch = Math.min(PDF_CHUNK, y1 - cy);
      const extra = cy + ch < y1 ? 1 : 0; // 1 linha extra evita frestas entre as imagens
      const rows = ch + extra;
      if (canvas.height !== rows) canvas.height = rows;
      paint(ctx, cy, rows);
      const blob = await toBlob(canvas, 'image/jpeg', quality);
      const id = pdf.addJpeg(blob, W, rows);
      const top = L.margin + (cy - y0) * L.ptPerPx;
      const hPt = rows * L.ptPerPx;
      images.push({ id, x: L.margin, y: pageH - top - hPt, w: W * L.ptPerPx, h: hPt });
      done += ch;
      busyProgress(done / H);
      await nextPaint();
    }
    const links = !opts.pdfLinks ? [] : S.links
      .filter((l) => l.y < y1 && l.y + l.h > y0)
      .map((l) => {
        const ly0 = Math.max(l.y, y0); const ly1 = Math.min(l.y + l.h, y1);
        return {
          x1: L.margin + l.x * L.ptPerPx,
          x2: L.margin + (l.x + l.w) * L.ptPerPx,
          y1: pageH - (L.margin + (ly1 - y0) * L.ptPerPx),
          y2: pageH - (L.margin + (ly0 - y0) * L.ptPerPx),
          url: l.href,
        };
      });
    pdf.addPage({ width: pageW, height: pageH, images, links });
  }
  canvas.width = 0;
  const blob = pdf.finish({ title: (S.meta && S.meta.title) || 'VowShot' });
  downloadBlob(blob, `${baseName()}.pdf`);
  toast(`PDF pronto (${slices.length} ${slices.length === 1 ? 'página' : 'páginas'}). Verifique seus downloads.`);
});

// ------------------------------------------------------------------ painel do PDF

const pdfOpts = {};
function refreshPdfPanel() {
  document.querySelectorAll('.seg[data-name]').forEach((seg) => {
    const v = pdfOpts[seg.dataset.name];
    seg.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.v === v));
  });
  const paged = pdfOpts.pdfSize !== 'single';
  document.querySelectorAll('.pdf-panel .paged-only').forEach((el) => { el.hidden = !paged; });
  $('#pdf-links').checked = !!pdfOpts.pdfLinks;
  $('#pdf-smart').checked = !!pdfOpts.pdfSmartBreaks;
  if (!S.base) return;
  const L = pdfLayout(pdfOpts);
  const hint = $('#pdf-hint');
  if (!paged) {
    hint.textContent = L.pages > 1
      ? `A captura inteira em páginas longas, sem cortes. Por causa do limite do formato PDF, ela será dividida em ${L.pages} partes.`
      : 'A captura inteira em uma única página longa, sem cortes.';
  } else {
    const name = pdfOpts.pdfSize === 'letter' ? 'Carta' : 'A4';
    hint.textContent = `Cerca de ${L.pages} ${L.pages === 1 ? 'página' : 'páginas'} ${name}, com a largura da captura ajustada à página.`;
  }
}

function togglePdfPanel(force) {
  const panel = $('#pdf-panel');
  const show = force ?? panel.hidden;
  panel.hidden = !show;
  if (show) refreshPdfPanel();
}

// ------------------------------------------------------------------ abrir imagem

async function openFile(file) {
  if (!file || !/^image\//.test(file.type)) {
    toast('Escolha um arquivo de imagem (PNG, JPG, WebP…).', 'error');
    return;
  }
  busy('Abrindo imagem…');
  try {
    const bmp = await createImageBitmap(file);
    const w = bmp.width; const h = bmp.height;
    bmp.close();
    const id = newId();
    const blob = new Blob([await file.arrayBuffer()], { type: file.type });
    await putTile({ captureId: id, index: 0, blob, x: 0, y: 0, rect: { left: 0, top: 0, width: w, height: h } });
    await putCapture({
      id, kind: 'file', created: Date.now(),
      title: (file.name || 'Imagem colada').replace(/\.[^.]+$/, ''), url: '',
      innerW: w, innerH: h, tileCount: 1, links: [], note: '',
    });
    await pruneCaptures();
    location.href = `editor.html?id=${encodeURIComponent(id)}`;
  } catch (e) {
    idle();
    toast(`Não foi possível abrir a imagem: ${e.message || e}`, 'error', 6000);
  }
}

function showEmpty(title, text) {
  view.hidden = true;
  $('#empty').hidden = false;
  if (title) $('#empty-title').textContent = title;
  if (text) $('#empty-text').textContent = text;
  $('#toolbar').style.visibility = 'hidden';
  ['#btn-copy', '#btn-jpg', '#btn-png', '#btn-pdf'].forEach((s) => { $(s).disabled = true; });
  $('#meta-title').textContent = 'Editor do VowShot';
  $('#meta-url').hidden = true;
}

async function makeThumb() {
  if (!S.base || !S.id || (S.meta && S.meta.thumb)) return;
  const tw = 320;
  const k = tw / S.base.width;
  const th = Math.max(1, Math.min(220, Math.round(S.base.height * k)));
  const { canvas, ctx } = makeCanvas(tw, th);
  ctx.imageSmoothingQuality = 'high';
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, tw, th);
  const rowsNeeded = Math.ceil(th / k);
  for (const seg of S.base.segs) {
    if (seg.y >= rowsNeeded) break;
    const h = Math.min(seg.h, rowsNeeded - seg.y);
    ctx.drawImage(seg.canvas, 0, 0, S.base.width, h, 0, seg.y * k, tw, h * k);
  }
  try {
    const thumb = await toBlob(canvas, 'image/jpeg', 0.75);
    await updateCapture(S.id, { thumb, width: S.base.width, height: S.base.height });
  } catch { /* opcional */ }
}

// ------------------------------------------------------------------ eventos

function bindUI() {
  $('#brand').addEventListener('click', (e) => e.preventDefault());

  document.querySelectorAll('.tool[data-tool]').forEach((b) => b.addEventListener('click', () => setTool(b.dataset.tool)));
  document.querySelectorAll('.swatch[data-color]').forEach((s) => s.addEventListener('click', () => setColor(s.dataset.color)));
  $('#color-input').addEventListener('input', (e) => setColor(e.target.value));
  $('#stroke').addEventListener('input', (e) => setStroke(Number(e.target.value), false));
  $('#stroke').addEventListener('change', (e) => setStroke(Number(e.target.value), true));

  $('#btn-undo').addEventListener('click', undo);
  $('#btn-redo').addEventListener('click', redo);
  $('#btn-delete').addEventListener('click', deleteSelected);
  $('#btn-zoom-in').addEventListener('click', () => zoomBy(1.25));
  $('#btn-zoom-out').addEventListener('click', () => zoomBy(1 / 1.25));
  $('#zoom-val').addEventListener('click', () => { S.fitMode = false; setZoom(1 / S.base.scale); });
  $('#btn-fit').addEventListener('click', fitZoom);

  $('#btn-crop-apply').addEventListener('click', applyCrop);
  $('#btn-crop-cancel').addEventListener('click', () => setTool('select'));

  $('#btn-png').addEventListener('click', () => exportPNG());
  $('#btn-jpg').addEventListener('click', () => exportJPG());
  $('#btn-copy').addEventListener('click', () => copyImage());
  $('#btn-pdf').addEventListener('click', (e) => { e.stopPropagation(); togglePdfPanel(); });
  $('#pdf-panel').addEventListener('click', (e) => e.stopPropagation());
  document.addEventListener('click', () => togglePdfPanel(false));
  document.querySelectorAll('.seg[data-name] button').forEach((b) => b.addEventListener('click', () => {
    pdfOpts[b.closest('.seg').dataset.name] = b.dataset.v;
    refreshPdfPanel();
  }));
  $('#pdf-links').addEventListener('change', (e) => { pdfOpts.pdfLinks = e.target.checked; });
  $('#pdf-smart').addEventListener('change', (e) => { pdfOpts.pdfSmartBreaks = e.target.checked; });
  $('#btn-pdf-go').addEventListener('click', () => {
    togglePdfPanel(false);
    saveSettings({ ...pdfOpts }).catch(() => {});
    exportPDF({ ...pdfOpts });
  });

  const fileInput = $('#file-input');
  const pick = () => fileInput.click();
  $('#btn-open').addEventListener('click', pick);
  $('#btn-open-2').addEventListener('click', pick);
  fileInput.addEventListener('change', () => { if (fileInput.files[0]) openFile(fileInput.files[0]); });

  const dz = $('#dropzone');
  document.addEventListener('dragover', (e) => { e.preventDefault(); dz.classList.add('drag'); });
  document.addEventListener('dragleave', (e) => { if (!e.relatedTarget) dz.classList.remove('drag'); });
  document.addEventListener('drop', (e) => {
    e.preventDefault();
    dz.classList.remove('drag');
    const file = [...(e.dataTransfer?.files || [])].find((f) => /^image\//.test(f.type));
    if (file) openFile(file);
  });
  document.addEventListener('paste', (e) => {
    if (S.base) return;
    const item = [...(e.clipboardData?.items || [])].find((i) => /^image\//.test(i.type));
    if (item) openFile(item.getAsFile());
  });

  view.addEventListener('pointerdown', onPointerDown);
  view.addEventListener('pointermove', onPointerMove);
  view.addEventListener('pointerup', onPointerUp);
  view.addEventListener('pointercancel', onPointerUp);
  view.addEventListener('dblclick', onDoubleClick);

  stage.addEventListener('wheel', (e) => {
    if (!S.base || !(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    S.fitMode = false;
    setZoom(S.zoom * (e.deltaY < 0 ? 1.1 : 1 / 1.1), e);
  }, { passive: false });

  let resizeTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => { if (S.fitMode) fitZoom(); }, 120);
  });

  document.addEventListener('keydown', (e) => {
    if (e.target instanceof HTMLElement && e.target.matches('input, textarea, select')) return;
    const k = e.key.toLowerCase();
    const mod = e.ctrlKey || e.metaKey;
    if (mod && k === 'z' && !e.shiftKey) { e.preventDefault(); undo(); }
    else if (mod && (k === 'y' || (k === 'z' && e.shiftKey))) { e.preventDefault(); redo(); }
    else if (mod && k === 'c') { if (S.base) { e.preventDefault(); copyImage(); } }
    else if (mod && k === 's') { e.preventDefault(); exportPNG(); }
    else if (mod && (k === '=' || k === '+')) { e.preventDefault(); zoomBy(1.25); }
    else if (mod && k === '-') { e.preventDefault(); zoomBy(1 / 1.25); }
    else if (mod && k === '0') { e.preventDefault(); fitZoom(); }
    else if (mod || e.altKey) { /* deixa o navegador tratar */ }
    else if (k === 'delete' || k === 'backspace') { if (S.selected) { e.preventDefault(); deleteSelected(); } }
    else if (k === 'escape') { if (!$('#pdf-panel').hidden) togglePdfPanel(false); else if (S.tool === 'crop') setTool('select'); else select(null); }
    else if (k === 'enter' && S.tool === 'crop') applyCrop();
    else if (TOOL_KEYS[k] && S.base) setTool(TOOL_KEYS[k]);
  });
}

// ------------------------------------------------------------------ início

async function init() {
  S.settings = await getSettings();
  for (const k of ['pdfSize', 'pdfOrientation', 'pdfMargin', 'pdfLinks', 'pdfSmartBreaks']) pdfOpts[k] = S.settings[k];
  bindUI();
  setTool('select');
  setColor('#7C3AED');
  setStroke(4, false);
  updateUndoButtons();

  const id = new URLSearchParams(location.search).get('id');
  if (!id) { showEmpty(); return; }

  busy('Montando a captura…', 0);
  try {
    const meta = await getCapture(id);
    if (!meta) { idle(); showEmpty('Captura não encontrada', 'Ela pode ter sido apagada do histórico. Abra outra imagem ou faça uma nova captura.'); return; }
    const tiles = await getTiles(id);
    if (!tiles.length) { idle(); showEmpty('Captura vazia', 'Não há imagens salvas para esta captura. Tente capturar de novo.'); return; }
    S.id = id;
    S.meta = meta;
    const { base, links } = await compose(meta, tiles, S.settings.scale);
    S.base = base;
    S.links = links;
    setupView();
    updateMeta();
    fitZoom();
    idle();
    if (meta.note) toast(meta.note, 'info', 9000);
    setTimeout(makeThumb, 300);
  } catch (e) {
    console.error(e);
    idle();
    showEmpty('Não foi possível montar a captura', String(e.message || e));
  }
}

init();
