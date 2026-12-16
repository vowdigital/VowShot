// Gerador de PDF mínimo: páginas com imagens JPEG e links clicáveis.

const enc = new TextEncoder();

function num(n) {
  if (!Number.isFinite(n)) return '0';
  const s = (Math.round(n * 1000) / 1000).toFixed(3).replace(/\.?0+$/, '');
  return s === '-0' ? '0' : s;
}

function escapeLiteral(s) {
  return s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

// Texto para o dicionário /Info: ASCII simples ou UTF-16BE em hexadecimal.
function pdfText(s) {
  const str = String(s || '');
  if (/^[\x20-\x7e]*$/.test(str)) return `(${escapeLiteral(str)})`;
  let hex = 'FEFF';
  for (let i = 0; i < str.length; i++) hex += str.charCodeAt(i).toString(16).padStart(4, '0').toUpperCase();
  return `<${hex}>`;
}

function asciiUrl(url) {
  return String(url).replace(/[^\x21-\x7e]/g, (c) => encodeURIComponent(c));
}

function pdfDate(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `D:${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

export class PdfWriter {
  constructor() {
    this.parts = [];
    this.offset = 0;
    this.offsets = [];
    this.pageIds = [];
    this.nextId = 3; // 1 = Catalog, 2 = Pages
    this._push(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, 0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a])); // %PDF-1.4 + comentário binário
  }

  _push(data) {
    const part = typeof data === 'string' ? enc.encode(data) : data;
    this.parts.push(part);
    this.offset += part instanceof Blob ? part.size : part.byteLength;
  }

  _alloc() {
    return this.nextId++;
  }

  _obj(id, body) {
    this.offsets[id] = this.offset;
    this._push(`${id} 0 obj\n${body}\nendobj\n`);
  }

  /** Adiciona um JPEG (Blob ou Uint8Array). Retorna o id do objeto. */
  addJpeg(data, pxWidth, pxHeight) {
    const id = this._alloc();
    const length = data instanceof Blob ? data.size : data.byteLength;
    this.offsets[id] = this.offset;
    this._push(`${id} 0 obj\n<< /Type /XObject /Subtype /Image /Width ${pxWidth} /Height ${pxHeight} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${length} >>\nstream\n`);
    this._push(data);
    this._push('\nendstream\nendobj\n');
    return id;
  }

  /**
   * @param {{width:number, height:number,
   *          images:{id:number, x:number, y:number, w:number, h:number}[],
   *          links?:{x1:number, y1:number, x2:number, y2:number, url:string}[]}} page
   *   Coordenadas em pontos, origem no canto inferior esquerdo.
   */
  addPage(page) {
    const ops = page.images.map((im, i) => `q ${num(im.w)} 0 0 ${num(im.h)} ${num(im.x)} ${num(im.y)} cm /Im${i} Do Q`).join('\n');
    const contentId = this._alloc();
    this._obj(contentId, `<< /Length ${enc.encode(ops).length} >>\nstream\n${ops}\nendstream`);

    const annotIds = [];
    for (const l of page.links || []) {
      if (!l.url) continue;
      const id = this._alloc();
      const rect = [Math.min(l.x1, l.x2), Math.min(l.y1, l.y2), Math.max(l.x1, l.x2), Math.max(l.y1, l.y2)].map(num).join(' ');
      this._obj(id, `<< /Type /Annot /Subtype /Link /Rect [${rect}] /Border [0 0 0] /A << /S /URI /URI (${escapeLiteral(asciiUrl(l.url))}) >> >>`);
      annotIds.push(id);
    }

    const xobjects = page.images.map((im, i) => `/Im${i} ${im.id} 0 R`).join(' ');
    const pageId = this._alloc();
    this._obj(pageId,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${num(page.width)} ${num(page.height)}]` +
      ` /Resources << /XObject << ${xobjects} >> >> /Contents ${contentId} 0 R` +
      (annotIds.length ? ` /Annots [${annotIds.map((id) => `${id} 0 R`).join(' ')}]` : '') +
      ' >>');
    this.pageIds.push(pageId);
  }

  /** @returns {Blob} */
  finish(info = {}) {
    this._obj(2, `<< /Type /Pages /Kids [${this.pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${this.pageIds.length} >>`);
    this._obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
    const infoId = this._alloc();
    this._obj(infoId, `<< /Title ${pdfText(info.title || 'VowShot')} /Producer (VowShot) /Creator (VowShot) /CreationDate (${pdfDate()}) >>`);

    const xrefAt = this.offset;
    let xref = `xref\n0 ${this.nextId}\n0000000000 65535 f \n`;
    for (let id = 1; id < this.nextId; id++) {
      xref += `${String(this.offsets[id] || 0).padStart(10, '0')} 00000 n \n`;
    }
    this._push(xref);
    this._push(`trailer\n<< /Size ${this.nextId} /Root 1 0 R /Info ${infoId} 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`);
    return new Blob(this.parts, { type: 'application/pdf' });
  }
}
