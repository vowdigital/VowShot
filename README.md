# VowShot

Extensão do Google Chrome para capturar a página inteira (rolando e montando a imagem parte por parte), uma área ou a tela do computador. Você edita a captura e baixa em **PNG**, **JPG** ou **PDF**. Também grava a tela em vídeo.

![VowShot](assets/logo-wordmark.png)

## Instalação

1. Abra `chrome://extensions` no Chrome.
2. Ligue o **Modo do desenvolvedor** (canto superior direito).
3. Clique em **Carregar sem compactação** e escolha esta pasta (`VowShot`, a que contém o `manifest.json`).
4. Fixe o VowShot na barra: clique no ícone de quebra-cabeça e depois no alfinete ao lado do VowShot.

Para atualizar depois de mudar algum arquivo, clique no botão de recarregar do cartão do VowShot em `chrome://extensions`.

## Como usar

Clique no ícone do VowShot. O popup tem três abas:

| Aba | O que faz |
|---|---|
| **Captura** | **Iniciar** captura a página inteira. Os cartões embaixo são: selecionar área, área visível e tela/janela do computador. |
| **Vídeo** | **Iniciar** grava a tela, uma janela ou uma aba. Os cartões ligam o microfone, o áudio do sistema e a câmera flutuante. |
| **Ferramentas** | Abre uma imagem no editor, as configurações e os atalhos. Também lista as capturas recentes. |

Também funciona pelo botão direito do mouse na página e pelos atalhos de teclado:

- `Alt+Shift+F`: página inteira
- `Alt+Shift+V`: área visível
- `Alt+Shift+S`: selecionar área
- `Esc`: cancela uma captura em andamento

Para mudar os atalhos, abra `chrome://extensions/shortcuts`.

## Captura da página inteira

- Rola a página sozinho, captura cada parte e junta tudo numa imagem só, sem emendas, inclusive em telas com escala de 125% ou 150%.
- Cabeçalhos fixos aparecem só no topo da imagem e rodapés fixos só no fim. Barras "sticky" não se repetem.
- Funciona em sites e aplicativos que rolam dentro de uma área interna (painéis, webmails, Notion e similares).
- Espera as imagens carregarem e desliga as animações durante a captura.
- Ao terminar, a página volta exatamente para onde estava.
- Páginas muito longas (acima de 32.000 px) também viram um único PNG.

## Editor

- Recortar, retângulo, elipse, seta, caneta, marca-texto, texto e desfoque (para esconder dados sensíveis).
- Cores, espessura, mover e apagar itens, desfazer e refazer (`Ctrl+Z` / `Ctrl+Y`), zoom (`Ctrl` + roda do mouse).
- **PNG**, **JPG** e **Copiar** (`Ctrl+C`).
- **PDF** em página única sem cortes, ou em A4/Carta (retrato ou paisagem, com ou sem margem).
  - Os links da página continuam clicáveis no PDF.
  - Em A4/Carta, a quebra de página evita cortar linhas de texto.
- Também abre imagens do computador: arraste o arquivo para o editor ou cole com `Ctrl+V`.

## Gravação de vídeo

- Grava a tela inteira, uma janela ou uma aba, ou só a câmera.
- Junta o áudio do sistema e o microfone.
- Pausar e retomar. Para parar, use a janelinha do VowShot, o ícone da extensão ou o botão "Interromper compartilhamento" do Chrome.
- Baixa em MP4 (ou WebM, se o Chrome não suportar MP4).

## Privacidade e permissões

Tudo fica neste computador. Nada é enviado para servidores e não há conta, marca d'água ou limite de tamanho. O histórico guarda as últimas 15 capturas.

| Permissão | Para quê |
|---|---|
| `activeTab` | Capturar a aba em que você clicou no VowShot (só quando você pede) |
| `scripting` | Rolar a página e esconder os elementos fixos durante a captura |
| `storage`, `unlimitedStorage` | Guardar configurações e capturas grandes |
| `contextMenus` | Itens no menu do botão direito |

## Limitações

- O Chrome não deixa nenhuma extensão capturar as próprias páginas internas dele (`chrome://`, Chrome Web Store). Nessas páginas, use a captura da tela do computador.
- Para capturar arquivos locais (`file://`), ative **Permitir acesso a URLs de arquivo** nos detalhes da extensão.
- O Chrome permite no máximo 2 capturas por segundo, então páginas longas levam alguns segundos. A altura máxima vem ajustada em 30.000 px e pode ser mudada nas configurações.
- Vídeos ficam na memória até você baixar. Gravações muito longas usam bastante memória.

## Estrutura

```
manifest.json         Configuração da extensão (Manifest V3)
background.js         Coordena as capturas (rolagem, captura, salvamento)
content/capture.js    Roda na página: rola, mede e esconde elementos fixos
content/select.js     Sobreposição para selecionar uma área
pages/popup.*         Popup da extensão
pages/editor.*        Editor e exportação
pages/recorder.*      Gravação de vídeo e captura da tela do computador
pages/options.*       Configurações
lib/pdf.js            Gerador de PDF (imagens + links clicáveis)
lib/png.js            Gerador de PNG por faixas (imagens gigantes)
lib/db.js             Banco local das capturas (IndexedDB)
assets/               Logo (SVG e PNG)
icons/                Ícones da extensão
```
