// Ponte entre o site do Coreto e o app de desktop: só o necessário para a tela
// "App de desktop" das configurações (versão, atualização, bandeja e abrir com o Windows)
// e os atalhos de mutar que valem com o Coreto em segundo plano ou com um jogo em primeiro plano.
// O site continua sem acesso ao Node; o processo principal confere a origem.
const { contextBridge, ipcRenderer } = require('electron');

const info = ipcRenderer.sendSync('desktop:info');

// Som da janela ou da tela compartilhada (ver "Som da janela" em main.js). Só existe quando o
// helper nativo está instalado.
const appAudio = info.appAudio
  ? {
      /** Recebe o PCM (16 bits, estéreo, 48 kHz) da captura em andamento. Devolve a função que cancela. */
      subscribe: (
        /** @type {(id: number, chunk: Uint8Array) => void} */ onData,
        /** @type {(id: number) => void} */ onEnd,
      ) => {
        const data = (/** @type {unknown} */ _event, /** @type {number} */ id, /** @type {Uint8Array} */ chunk) => onData(id, chunk);
        const end = (/** @type {unknown} */ _event, /** @type {number} */ id) => onEnd(id);
        ipcRenderer.on('desktop:app-audio', data);
        ipcRenderer.on('desktop:app-audio-end', end);
        return () => {
          ipcRenderer.removeListener('desktop:app-audio', data);
          ipcRenderer.removeListener('desktop:app-audio-end', end);
        };
      },
      /** Id da captura em andamento, ou `null` se o pedido de tela não trouxe som do helper. */
      active: () => ipcRenderer.invoke('desktop:app-audio-active'),
      stop: (/** @type {number} */ id) => ipcRenderer.send('desktop:app-audio-stop', id),
    }
  : undefined;

contextBridge.exposeInMainWorld('coretoDesktop', {
  version: info.version,
  platform: info.platform,
  appAudio,
  // Há o leitor de teclado nativo (atalhos que valem com um jogo em primeiro plano).
  keyWatcher: Boolean(info.keyWatcher),
  getCaptureName: () => ipcRenderer.invoke('desktop:capture-name'),
  // Pede ao app para retomar a transmissão com a tela ou janela de antes (sem abrir o seletor).
  resumeCapture: () => ipcRenderer.invoke('desktop:resume-capture'),
  getUpdateState: () => ipcRenderer.invoke('desktop:update-state'),
  checkForUpdates: () => ipcRenderer.invoke('desktop:check-updates'),
  installUpdate: () => ipcRenderer.send('desktop:install-update'),
  onUpdateState: (/** @type {(state: unknown) => void} */ listener) => {
    const handler = (/** @type {unknown} */ _event, /** @type {unknown} */ state) => listener(state);
    ipcRenderer.on('desktop:update-state', handler);
    return () => ipcRenderer.removeListener('desktop:update-state', handler);
  },
  getOpenAtLogin: () => ipcRenderer.invoke('desktop:get-open-at-login'),
  setOpenAtLogin: (/** @type {boolean} */ open) => ipcRenderer.invoke('desktop:set-open-at-login', Boolean(open)),
  getCloseToTray: () => ipcRenderer.invoke('desktop:get-close-to-tray'),
  setCloseToTray: (/** @type {boolean} */ enabled) => ipcRenderer.invoke('desktop:set-close-to-tray', Boolean(enabled)),
  setKeyBinds: (/** @type {unknown} */ binds) => ipcRenderer.invoke('desktop:set-key-binds', binds),
  // Quanto o Coreto e o computador estão usando agora, para o medidor de consumo do Diagnóstico.
  getUsage: () => ipcRenderer.invoke('desktop:usage'),
  // Clicar numa notificação traz a janela de volta, mesmo escondida na bandeja ou minimizada.
  focusWindow: () => ipcRenderer.send('desktop:focus-window'),
  onShortcut: (/** @type {(action: unknown) => void} */ listener) => {
    const handler = (/** @type {unknown} */ _event, /** @type {unknown} */ action) => listener(action);
    ipcRenderer.on('desktop:shortcut', handler);
    return () => ipcRenderer.removeListener('desktop:shortcut', handler);
  },
  // O atalho foi solto. O site também usa a existência disto para saber que o app lê os botões do mouse.
  onShortcutRelease: (/** @type {(action: unknown) => void} */ listener) => {
    const handler = (/** @type {unknown} */ _event, /** @type {unknown} */ action) => listener(action);
    ipcRenderer.on('desktop:shortcut-release', handler);
    return () => ipcRenderer.removeListener('desktop:shortcut-release', handler);
  },
});
