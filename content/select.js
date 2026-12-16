// VowShot — sobreposição para selecionar uma área da tela.
// Ao soltar o mouse, remove a sobreposição e avisa o service worker,
// que captura a aba e recorta a área escolhida.

(() => {
  if (window.__vowshotSelect) window.__vowshotSelect.cancel();

  const host = document.createElement('vowshot-select');
  host.style.cssText = 'all:initial;position:fixed;inset:0;z-index:2147483647;display:block;';
  const root = host.attachShadow({ mode: 'closed' });
  root.innerHTML = `
    <style>
      :host { all: initial; }
      .layer { position: fixed; inset: 0; cursor: crosshair; user-select: none; -webkit-user-select: none; }
      .shade { position: fixed; inset: 0; background: rgba(17, 12, 34, .38); }
      .box { position: fixed; border: 1.5px solid #A78BFA; box-shadow: 0 0 0 100vmax rgba(17,12,34,.45);
             background: transparent; pointer-events: none; display: none; }
      .box::after { content: ''; position: absolute; inset: 0; outline: 1px dashed rgba(255,255,255,.85); outline-offset: -4px; }
      .size { position: absolute; left: 0; top: -28px; font: 600 12px/1 'Segoe UI', system-ui, sans-serif;
              color: #fff; background: #7C3AED; padding: 6px 8px; border-radius: 6px; white-space: nowrap; }
      .hint { position: fixed; top: 18px; left: 50%; transform: translateX(-50%);
              font: 500 13px/1 'Segoe UI', system-ui, sans-serif; color: #fff; background: rgba(30, 27, 46, .92);
              padding: 11px 16px; border-radius: 999px; box-shadow: 0 8px 24px rgba(0,0,0,.25); pointer-events: none;
              display: flex; gap: 10px; align-items: center; }
      .hint b { background: rgba(255,255,255,.16); padding: 3px 7px; border-radius: 5px; font-weight: 600; }
      .dot { width: 8px; height: 8px; border-radius: 50%; background: #A78BFA; }
    </style>
    <div class="layer">
      <div class="shade"></div>
      <div class="box"><span class="size"></span></div>
      <div class="hint"><span class="dot"></span>Arraste para selecionar a área <b>Esc</b> cancela</div>
    </div>`;

  const layer = root.querySelector('.layer');
  const shade = root.querySelector('.shade');
  const box = root.querySelector('.box');
  const size = root.querySelector('.size');
  const hint = root.querySelector('.hint');

  let start = null;
  let rect = null;

  function cleanup() {
    window.removeEventListener('keydown', onKey, true);
    host.remove();
    if (window.__vowshotSelect === api) window.__vowshotSelect = null;
  }

  function onKey(e) {
    if (e.key === 'Escape') {
      e.preventDefault(); e.stopPropagation();
      cleanup();
      chrome.runtime.sendMessage({ type: 'vowshot:area-cancel' }).catch(() => {});
    }
  }

  function draw() {
    if (!rect) return;
    box.style.display = 'block';
    box.style.left = rect.left + 'px';
    box.style.top = rect.top + 'px';
    box.style.width = rect.width + 'px';
    box.style.height = rect.height + 'px';
    size.textContent = `${Math.round(rect.width)} × ${Math.round(rect.height)}`;
    size.style.top = rect.top < 34 ? '6px' : '-28px';
    size.style.left = rect.top < 34 ? '6px' : '0';
  }

  layer.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    layer.setPointerCapture(e.pointerId);
    start = { x: e.clientX, y: e.clientY };
    rect = { left: start.x, top: start.y, width: 0, height: 0 };
    shade.style.display = 'none';
    hint.style.display = 'none';
    draw();
  });

  layer.addEventListener('pointermove', (e) => {
    if (!start) return;
    const x = Math.min(Math.max(e.clientX, 0), innerWidth);
    const y = Math.min(Math.max(e.clientY, 0), innerHeight);
    rect = {
      left: Math.min(start.x, x), top: Math.min(start.y, y),
      width: Math.abs(x - start.x), height: Math.abs(y - start.y),
    };
    draw();
  });

  layer.addEventListener('pointerup', async () => {
    if (!start) return;
    start = null;
    if (!rect || rect.width < 5 || rect.height < 5) {
      rect = null;
      box.style.display = 'none';
      shade.style.display = '';
      hint.style.display = '';
      return;
    }
    const area = { ...rect };
    cleanup();
    // Espera a sobreposição sumir da tela antes da captura.
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    await new Promise((r) => setTimeout(r, 60));
    let links = [];
    try { links = window.__vowshot?.visibleLinks(area) || []; } catch { links = []; }
    chrome.runtime.sendMessage({
      type: 'vowshot:area',
      rect: area,
      innerW: innerWidth,
      innerH: innerHeight,
      dpr: devicePixelRatio,
      title: document.title,
      url: location.href,
      links,
    }).catch(() => {});
  });

  window.addEventListener('keydown', onKey, true);
  document.documentElement.appendChild(host);

  const api = { cancel: cleanup };
  window.__vowshotSelect = api;
})();
