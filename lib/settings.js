// Configurações do VowShot (chrome.storage.sync)

export const DEFAULTS = {
  // Captura da página inteira
  scrollDelay: 350,          // espera extra (ms) depois de cada rolagem
  maxHeight: 30000,          // altura máxima capturada, em px da página
  hideFixed: true,           // cabeçalhos fixos só na primeira tela, rodapés fixos só na última
  disableAnimations: true,   // desliga transições e animações durante a captura
  scale: 'device',           // 'device' = resolução da tela | '1x' = arquivos menores

  // Exportação
  jpgQuality: 0.92,
  pdfSize: 'single',         // 'single' | 'a4' | 'letter'
  pdfOrientation: 'portrait',// 'portrait' | 'landscape'
  pdfMargin: 'none',         // 'none' | 'small'
  pdfLinks: true,            // links clicáveis no PDF
  pdfSmartBreaks: true,      // evita cortar linhas de texto entre páginas

  // Gravação
  recMic: true,
  recSystemAudio: true,
  recCamera: false,
};

export async function getSettings() {
  try {
    const stored = await chrome.storage.sync.get(DEFAULTS);
    return { ...DEFAULTS, ...stored };
  } catch {
    return { ...DEFAULTS };
  }
}

export async function saveSettings(patch) {
  await chrome.storage.sync.set(patch);
}
