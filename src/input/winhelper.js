'use strict';
const { spawn } = require('child_process');
const path = require('path');

// Cliente do winhelper.ps1 (só no Windows): lê/grava a área de transferência e avisa quando a janela
// em primeiro plano é de administrador. Tudo fora do processo principal: se a leitura travar (o
// programa dono da área de transferência ocupado), quem espera é o ajudante, não o mouse e o teclado.
const REPLY_TIMEOUT_MS = 2000; // quem pediu desiste e segue com o valor antigo
const SLOW_TIMEOUT_MS = 15_000; // gravar imagem grande leva mais que isso de texto
const STUCK_RESTART_MS = 20_000; // resposta presa há tanto tempo: reinicia o ajudante

class WinHelper {
  constructor({ onForeground } = {}) {
    this.onForeground = onForeground || (() => {});
    this.proc = null;
    this.ready = false;
    this.pending = []; // { resolve, at, timer, done }
    this.lastItem = null; // o que o ajudante leu por último ("=" quer dizer: isto não mudou)
    this.buf = '';
    this.lastStart = 0;
  }

  start() {
    if (this.proc || process.platform !== 'win32') return;
    this.lastStart = Date.now();
    const file = path.join(__dirname, 'winhelper.ps1').replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
    const proc = spawn('powershell.exe',
      ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', file],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc = proc;
    this.ready = false;
    this.lastItem = null;
    this.buf = '';
    proc.on('error', (e) => console.error('[ajudante] não iniciou:', e.message));
    proc.stdout.on('data', (d) => {
      if (this.proc !== proc) return;
      this.buf += String(d);
      let i;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i).replace(/\r$/, '');
        this.buf = this.buf.slice(i + 1);
        this.onLine(line);
      }
    });
    proc.stderr.on('data', (d) => console.error('[ajudante]', String(d).trim()));
    proc.stdin.on('error', () => {});
    proc.on('exit', (code) => {
      if (this.proc !== proc) return;
      console.error('[ajudante] saiu com código', code);
      this.proc = null;
      this.ready = false;
      this.flush();
    });
  }

  onLine(line) {
    if (line === 'ready') { this.ready = true; console.log('[ajudante] ok'); return; }
    if (line.startsWith('F ')) {
      const [, on, name] = line.split(' ');
      this.onForeground(on === '1', name ? Buffer.from(name, 'base64').toString('utf8') : '');
      return;
    }
    let value = null;
    const text = () => Buffer.from(line.slice(2), 'base64').toString('utf8');
    if (line === '=') value = this.lastItem;
    else if (line.startsWith('T ')) value = this.lastItem = { type: 'text', text: text() };
    else if (line.startsWith('I ')) value = this.lastItem = { type: 'image', path: text() };
    else if (line.startsWith('H ')) value = this.lastItem = { type: 'files', paths: text().split('\n') };
    else if (line.startsWith('K ')) value = line === 'K 1';
    else if (line.startsWith('N ')) value = line.slice(2);
    else return;
    const p = this.pending.shift();
    if (p && !p.done) { p.done = true; clearTimeout(p.timer); p.resolve(value); }
  }

  // responde null a todos que ainda esperam (o ajudante morreu ou foi reiniciado)
  flush() {
    for (const p of this.pending) if (!p.done) { p.done = true; clearTimeout(p.timer); p.resolve(null); }
    this.pending = [];
  }

  request(line, always = false, timeout = REPLY_TIMEOUT_MS) {
    if (!this.proc && Date.now() - this.lastStart > 10_000) this.start();
    if (!this.proc || !this.ready) return Promise.resolve(null);
    const oldest = this.pending[0];
    if (oldest) {
      // o ajudante ainda está preso numa leitura: não empilha pedidos
      if (Date.now() - oldest.at > STUCK_RESTART_MS) {
        console.error('[ajudante] área de transferência presa há mais de 20 s: reiniciando');
        this.restart();
        return Promise.resolve(null);
      }
      if (!always) return Promise.resolve(null);
    }
    return new Promise((resolve) => {
      const p = { resolve, at: Date.now(), done: false };
      p.timer = setTimeout(() => { if (!p.done) { p.done = true; resolve(null); } }, timeout);
      this.pending.push(p);
      this.proc.stdin.write(line + '\n');
    });
  }

  // { type: 'text'|'image'|'files', ... }, ou null se não respondeu a tempo
  read(always) { return this.request('R', always, always ? SLOW_TIMEOUT_MS : REPLY_TIMEOUT_MS); }
  // a gravação entra na fila mesmo com uma leitura em andamento (o conteúdo do outro PC não se perde)
  put(cmd, value) { return this.request(`${cmd} ${Buffer.from(value, 'utf8').toString('base64')}`, true, SLOW_TIMEOUT_MS); }
  write(text) { return this.put('W', text); }
  writeImage(file) { return this.put('WI', file); }
  writeFiles(paths) { return this.put('WH', paths.join('\n')); }

  // HMONITOR do ponto (pixels físicos), em texto; null se não respondeu
  monitorAt(x, y) { return this.request(`M ${Math.round(x)} ${Math.round(y)}`, true); }

  stop() {
    const proc = this.proc;
    this.proc = null;
    this.ready = false;
    this.flush();
    if (proc) { try { proc.kill(); } catch {} }
  }

  restart() { this.stop(); this.lastStart = 0; this.start(); }
}

module.exports = { WinHelper };
