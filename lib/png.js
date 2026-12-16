// Codificador PNG por faixas: monta PNGs maiores que o limite de um <canvas>
// (≈ 32.000 px de altura) sem precisar ter a imagem inteira num canvas só.

const SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes, crc = 0xffffffff) {
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return crc;
}

function chunk(type, data) {
  const typeBytes = new Uint8Array([...type].map((c) => c.charCodeAt(0)));
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  out.set(typeBytes, 4);
  out.set(data, 8);
  const crc = crc32(data, crc32(typeBytes));
  dv.setUint32(8 + data.length, (crc ^ 0xffffffff) >>> 0);
  return out;
}

/**
 * @param {number} width
 * @param {number} height
 * @param {(y:number, h:number) => Promise<Uint8ClampedArray|Uint8Array>} getBand  pixels RGBA das linhas [y, y+h)
 * @param {{bandHeight?:number, onProgress?:(f:number)=>void}} [opts]
 * @returns {Promise<Blob>}
 */
export async function encodePNG(width, height, getBand, opts = {}) {
  const bandHeight = opts.bandHeight || 512;
  const cs = new CompressionStream('deflate'); // zlib, exatamente o que o IDAT usa
  const writer = cs.writable.getWriter();
  const idats = [];
  const reading = (async () => {
    const reader = cs.readable.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.length) idats.push(chunk('IDAT', value));
    }
  })();

  const rowBytes = width * 3;
  const prev = new Uint8Array(rowBytes); // linha anterior (RGB) para o filtro "Up"
  for (let y = 0; y < height; y += bandHeight) {
    const h = Math.min(bandHeight, height - y);
    const rgba = await getBand(y, h);
    const out = new Uint8Array((rowBytes + 1) * h);
    for (let r = 0; r < h; r++) {
      let o = r * (rowBytes + 1);
      out[o++] = 2; // filtro Up
      let s = r * width * 4;
      for (let i = 0; i < rowBytes; i += 3, s += 4) {
        const R = rgba[s]; const G = rgba[s + 1]; const B = rgba[s + 2];
        out[o + i] = (R - prev[i]) & 255;
        out[o + i + 1] = (G - prev[i + 1]) & 255;
        out[o + i + 2] = (B - prev[i + 2]) & 255;
        prev[i] = R; prev[i + 1] = G; prev[i + 2] = B;
      }
    }
    await writer.ready;
    await writer.write(out);
    if (opts.onProgress) opts.onProgress((y + h) / height);
  }
  await writer.close();
  await reading;

  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  ihdr[8] = 8;  // bits por canal
  ihdr[9] = 2;  // RGB
  ihdr[10] = 0; // compressão deflate
  ihdr[11] = 0; // filtros padrão
  ihdr[12] = 0; // sem entrelaçamento

  return new Blob([SIGNATURE, chunk('IHDR', ihdr), ...idats, chunk('IEND', new Uint8Array(0))], { type: 'image/png' });
}
