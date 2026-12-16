// VowShot — script injetado na página para a captura da página inteira.
// O service worker chama os métodos de window.__vowshot, um passo de cada vez:
// prepare() → scrollTo() para cada parte → collectLinks() → restore().

(() => {
  if (window.__vowshot && typeof window.__vowshot.restore === 'function') {
    try { window.__vowshot.restore(); } catch { /* ignora */ }
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // requestAnimationFrame com limite de tempo (rAF pausa se a aba ficar oculta).
  const frame = () => new Promise((r) => {
    let done = false;
    const finish = () => { if (!done) { done = true; r(); } };
    requestAnimationFrame(finish);
    setTimeout(finish, 120);
  });

  const BASE_CSS = `
    html, body, * { scrollbar-width: none !important; }
    ::-webkit-scrollbar { display: none !important; width: 0 !important; height: 0 !important; }
    html, body, * { scroll-behavior: auto !important; scroll-snap-type: none !important; }
  `;
  const NO_ANIM_CSS = `
    *, *::before, *::after {
      transition-duration: 0s !important; transition-delay: 0s !important;
      animation-duration: 0s !important; animation-delay: 0s !important;
      animation-iteration-count: 1 !important; caret-color: transparent !important;
    }
  `;

  let state = null;

  // ---- estilos inline com restauração ----
  function setStyle(el, prop, value) {
    let saved = state.saved.get(el);
    if (!saved) { saved = {}; state.saved.set(el, saved); }
    if (!(prop in saved)) saved[prop] = [el.style.getPropertyValue(prop), el.style.getPropertyPriority(prop)];
    el.style.setProperty(prop, value, 'important');
  }
  function resetStyle(el, prop) {
    const saved = state.saved.get(el);
    if (!saved || !(prop in saved)) return;
    const [value, priority] = saved[prop];
    if (value) el.style.setProperty(prop, value, priority); else el.style.removeProperty(prop);
    delete saved[prop];
  }

  // ---- qual elemento rola? ----
  function scrollRangeOfDocument() {
    const se = document.scrollingElement || document.documentElement;
    return Math.max(0, se.scrollHeight - innerHeight);
  }

  function findInnerScroller() {
    const vpArea = innerWidth * innerHeight;
    let best = null; let bestArea = 0;
    const candidates = document.body ? [document.body, ...document.body.querySelectorAll('*')] : [];
    for (const el of candidates) {
      if (el.scrollHeight - el.clientHeight <= 4) continue;
      const oy = getComputedStyle(el).overflowY;
      if (oy !== 'auto' && oy !== 'scroll' && oy !== 'overlay') continue;
      const r = el.getBoundingClientRect();
      const w = Math.max(0, Math.min(r.right, innerWidth) - Math.max(r.left, 0));
      const h = Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0));
      const area = w * h;
      if (area > bestArea) { best = el; bestArea = area; }
    }
    if (!best || bestArea < vpArea * 0.25) return null;
    return best;
  }

  function chooseScroller() {
    const docRange = scrollRangeOfDocument();
    if (docRange > innerHeight * 0.5) return null; // a própria página rola
    const inner = findInnerScroller();
    if (!inner) return null;
    const innerRange = inner.scrollHeight - inner.clientHeight;
    return innerRange > docRange ? inner : null;
  }

  // ---- medidas ----
  // rect: área capturada dentro da janela (px CSS); offX/offY: deslocamento entre o
  // início do conteúdo rolável e o canto do rect (quando o contêiner está cortado).
  function metrics() {
    const s = state.scroller;
    if (s) {
      const r = s.getBoundingClientRect();
      const left = r.left + s.clientLeft;
      const top = r.top + s.clientTop;
      const L = Math.max(0, left);
      const T = Math.max(0, top);
      const R = Math.min(innerWidth, left + s.clientWidth);
      const B = Math.min(innerHeight, top + s.clientHeight);
      return {
        rect: { left: L, top: T, width: Math.max(1, R - L), height: Math.max(1, B - T) },
        offX: L - left, offY: T - top,
        scrollW: s.scrollWidth, scrollH: s.scrollHeight,
      };
    }
    const de = document.documentElement;
    const se = document.scrollingElement || de;
    const standards = document.compatMode === 'CSS1Compat';
    const vw = (standards ? de.clientWidth : document.body?.clientWidth) || innerWidth;
    const vh = (standards ? de.clientHeight : document.body?.clientHeight) || innerHeight;
    return {
      rect: { left: 0, top: 0, width: vw, height: vh },
      offX: 0, offY: 0,
      scrollW: Math.max(se.scrollWidth, vw),
      scrollH: Math.max(se.scrollHeight, document.body ? document.body.scrollHeight : 0, vh),
    };
  }

  function getScroll() {
    const s = state.scroller;
    return s ? { x: s.scrollLeft, y: s.scrollTop } : { x: window.scrollX, y: window.scrollY };
  }
  function setScroll(x, y) {
    const target = state.scroller || window;
    target.scrollTo({ left: Math.max(0, x), top: Math.max(0, y), behavior: 'instant' });
  }

  // ---- elementos fixos e "sticky" ----
  function scanFixed() {
    const vh = innerHeight;
    const all = document.body ? document.body.querySelectorAll('*') : [];
    for (const el of all) {
      if (state.fixed.has(el) || state.stuck.has(el)) continue;
      if (el.id === '__vowshot_toast') continue;
      const pos = getComputedStyle(el).position;
      if (pos === 'fixed') {
        const r = el.getBoundingClientRect();
        if (r.width < 1 || r.height < 1) continue;
        const tall = r.height > vh * 0.6;
        state.fixed.set(el, !tall && (r.top + r.bottom) / 2 > vh / 2 ? 'bottom' : 'top');
      } else if (pos === 'sticky') {
        // Vira "relative": fica no lugar natural em vez de se repetir em cada parte.
        state.stuck.add(el);
        setStyle(el, 'position', 'relative');
        setStyle(el, 'top', 'auto');
        setStyle(el, 'bottom', 'auto');
        setStyle(el, 'left', 'auto');
        setStyle(el, 'right', 'auto');
      }
    }
  }

  function hide(el) {
    if (state.hidden.has(el)) return;
    setStyle(el, 'transition', 'none');
    setStyle(el, 'visibility', 'hidden');
    setStyle(el, 'opacity', '0');
    state.hidden.add(el);
  }
  function unhide(el) {
    if (!state.hidden.has(el)) return;
    resetStyle(el, 'visibility');
    resetStyle(el, 'opacity');
    state.hidden.delete(el);
  }

  function applyFixedVisibility(firstRow, lastRow, firstCol) {
    scanFixed();
    for (const [el, where] of state.fixed) {
      if (!el.isConnected) continue;
      const show = firstCol && ((where === 'top' && firstRow) || (where === 'bottom' && lastRow));
      if (show) unhide(el); else hide(el);
    }
  }

  function waitImages(timeout) {
    const vw = innerWidth; const vh = innerHeight;
    const pending = [];
    for (const img of document.images) {
      if (img.complete) continue;
      const r = img.getBoundingClientRect();
      if (r.width === 0 || r.bottom < 0 || r.top > vh || r.right < 0 || r.left > vw) continue;
      pending.push(new Promise((res) => {
        img.addEventListener('load', res, { once: true });
        img.addEventListener('error', res, { once: true });
      }));
    }
    if (!pending.length) return Promise.resolve();
    return Promise.race([Promise.all(pending), sleep(timeout)]);
  }

  function insideFixed(el) {
    for (let n = el; n && n !== document.body; n = n.parentElement) {
      if (state && state.fixed.has(n)) return true;
    }
    return false;
  }

  function linkHref(a) {
    const href = a.href;
    if (typeof href !== 'string') return null; // <a> dentro de SVG
    return /^(https?:|mailto:|tel:)/i.test(href) ? href : null;
  }

  // Links visíveis dentro de um retângulo da janela, em coordenadas relativas a ele.
  function visibleLinks(area) {
    const out = [];
    for (const a of document.querySelectorAll('a[href]')) {
      const href = linkHref(a);
      if (!href) continue;
      for (const r of a.getClientRects()) {
        if (r.width < 2 || r.height < 2) continue;
        const x1 = Math.max(r.left, area.left), y1 = Math.max(r.top, area.top);
        const x2 = Math.min(r.right, area.left + area.width), y2 = Math.min(r.bottom, area.top + area.height);
        if (x2 - x1 < 2 || y2 - y1 < 2) continue;
        out.push({ x: x1 - area.left, y: y1 - area.top, w: x2 - x1, h: y2 - y1, href });
        if (out.length >= 3000) return out;
      }
    }
    return out;
  }

  const api = {
    async prepare(opts) {
      if (state) api.restore();
      state = {
        opts,
        saved: new Map(),
        fixed: new Map(),
        stuck: new Set(),
        hidden: new Set(),
        cancelled: false,
        origWin: [window.scrollX, window.scrollY],
        scroller: null,
        origEl: null,
      };

      const style = document.createElement('style');
      style.id = '__vowshot_style';
      style.textContent = BASE_CSS + (opts.disableAnimations ? NO_ANIM_CSS : '');
      (document.head || document.documentElement).appendChild(style);
      state.style = style;

      state.onKey = (e) => { if (e.key === 'Escape') state.cancelled = true; };
      window.addEventListener('keydown', state.onKey, true);

      if (document.fonts && document.fonts.ready) await Promise.race([document.fonts.ready, sleep(1500)]);
      await frame();

      const scroller = chooseScroller();
      if (scroller) {
        state.scroller = scroller;
        state.origEl = [scroller.scrollLeft, scroller.scrollTop];
      }
      if (opts.hideFixed) scanFixed();

      setScroll(0, 0);
      await frame(); await frame();

      const m = metrics();
      // Colunas: só se a página realmente rola na horizontal.
      const columns = [0];
      if (m.scrollW > m.rect.width + 2) {
        setScroll(m.scrollW, 0);
        await frame();
        const canScrollX = getScroll().x > 0.5;
        setScroll(0, 0);
        await frame();
        if (canScrollX) {
          const maxW = Math.min(m.scrollW, 16000);
          const stepX = Math.max(1, m.rect.width - 1); // 1 px de sobreposição
          for (let x = stepX; x < maxW - 1; x += stepX) columns.push(x);
        }
      }

      return {
        mode: scroller ? 'element' : 'window',
        rect: m.rect,
        innerW: innerWidth,
        innerH: innerHeight,
        dpr: devicePixelRatio,
        columns,
        scrollH: m.scrollH,
        title: document.title,
        url: location.href,
      };
    },

    // x, y: posição desejada (coordenadas do conteúdo) do canto superior esquerdo da parte.
    async scrollTo(x, y, opts) {
      if (!state) throw new Error('Captura não preparada');
      if (state.cancelled) return { cancelled: true };
      const before = metrics();
      setScroll(x - before.offX, y - before.offY);
      await frame();
      await sleep(Math.max(0, opts.scrollDelay ?? 350));
      await waitImages(1500);

      const m = metrics();
      const p = getScroll();
      const posX = p.x + m.offX;
      const posY = p.y + m.offY;
      const limitH = Math.min(m.scrollH, opts.maxHeight || Infinity);
      const lastRow = posY + m.rect.height >= limitH - 1;
      const firstRow = p.y <= 0.5;
      const firstCol = p.x <= 0.5;
      if (opts.hideFixed) applyFixedVisibility(firstRow, lastRow, firstCol);
      await frame(); await frame();

      return {
        x: posX, y: posY,
        rect: m.rect,
        scrollH: m.scrollH,
        last: lastRow,
        cancelled: state.cancelled,
      };
    },

    // Links da página inteira, em coordenadas do conteúdo capturado (px CSS).
    collectLinks() {
      if (!state) return [];
      const m = metrics();
      const p = getScroll();
      const posX = p.x + m.offX; const posY = p.y + m.offY;
      const maxH = Math.min(m.scrollH, state.opts.maxHeight || Infinity);
      const out = [];
      const s = state.scroller;
      for (const a of document.querySelectorAll('a[href]')) {
        const href = linkHref(a);
        if (!href) continue;
        if (s && !s.contains(a)) continue;
        if (insideFixed(a)) continue;
        for (const r of a.getClientRects()) {
          if (r.width < 2 || r.height < 2) continue;
          const x = r.left - m.rect.left + posX;
          const y = r.top - m.rect.top + posY;
          if (y > maxH || y + r.height < 0 || x + r.width < 0) continue;
          out.push({ x, y, w: r.width, h: r.height, href });
          if (out.length >= 3000) return out;
        }
      }
      return out;
    },

    visibleLinks(area) {
      return visibleLinks(area);
    },

    viewportInfo() {
      const de = document.documentElement;
      return {
        clientW: de.clientWidth || innerWidth,
        clientH: de.clientHeight || innerHeight,
        innerW: innerWidth,
        innerH: innerHeight,
        dpr: devicePixelRatio,
        title: document.title,
        url: location.href,
      };
    },

    isCancelled() {
      return !!(state && state.cancelled);
    },

    restore() {
      if (!state) return;
      const st = state;
      state = null;
      window.removeEventListener('keydown', st.onKey, true);
      for (const [el, saved] of st.saved) {
        for (const [prop, [value, priority]] of Object.entries(saved)) {
          if (value) el.style.setProperty(prop, value, priority); else el.style.removeProperty(prop);
        }
      }
      st.style?.remove();
      if (st.scroller && st.origEl) {
        st.scroller.scrollTo({ left: st.origEl[0], top: st.origEl[1], behavior: 'instant' });
      }
      window.scrollTo({ left: st.origWin[0], top: st.origWin[1], behavior: 'instant' });
    },

    toast(message, kind) {
      let host = document.getElementById('__vowshot_toast');
      if (host) host.remove();
      host = document.createElement('div');
      host.id = '__vowshot_toast';
      host.style.cssText = 'all:initial;position:fixed;z-index:2147483647;top:16px;right:16px;';
      const root = host.attachShadow({ mode: 'open' });
      const color = kind === 'error' ? '#DC2626' : '#7C3AED';
      root.innerHTML = `<div style="font:500 13px/1.45 'Segoe UI',system-ui,sans-serif;color:#1E1B2E;background:#fff;
        border-left:4px solid ${color};border-radius:10px;padding:12px 16px;max-width:340px;
        box-shadow:0 10px 30px rgba(30,27,46,.18)"><b style="color:${color}">VowShot</b><br></div>`;
      root.firstElementChild.append(document.createTextNode(message));
      document.documentElement.appendChild(host);
      setTimeout(() => host.remove(), 6000);
    },
  };

  window.__vowshot = api;
})();
