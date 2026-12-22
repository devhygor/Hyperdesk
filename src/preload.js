'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const ok = (ch) => typeof ch === 'string' && ch.startsWith('hmd:');

// canal direto até o processo do mouse/teclado (só a janela invisível do host recebe): MessagePort não
// passa pelo contextBridge, então vai para a página por window.postMessage
ipcRenderer.on('hmd:input-port', (e) => window.postMessage('hmd:input-port', '*', e.ports));

contextBridge.exposeInMainWorld('hmd', {
  // caminho no disco de um arquivo arrastado para a janela
  pathForFile: (file) => { try { return webUtils.getPathForFile(file); } catch { return ''; } },
  invoke: (ch, ...a) => (ok(ch) ? ipcRenderer.invoke(ch, ...a) : Promise.reject(new Error('canal inválido'))),
  send: (ch, ...a) => { if (ok(ch)) ipcRenderer.send(ch, ...a); },
  on: (ch, fn) => {
    if (!ok(ch)) return () => {};
    const l = (_e, ...a) => fn(...a);
    ipcRenderer.on(ch, l);
    return () => ipcRenderer.removeListener(ch, l);
  },
});
