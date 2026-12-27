'use strict';
const { spawn } = require('child_process');
const path = require('path');

// Mantém um processo PowerShell aberto com o SendInput compilado (Add-Type leva ~1-2 s na
// primeira vez, por isso ele sobe junto com o app e fica esperando comandos).
class Injector {
  constructor() {
    this.proc = null;
    this.ready = false;
    this.queue = [];
    this.keysDown = new Map(); // code -> keymap entry
    this.buttonsDown = new Set();
    // O que foi de fato entregue ao processo e ainda está apertado no sistema: id -> linha que solta.
    // Se o processo morre, isso vira "órfão": continua apertado no sistema sem ninguém para soltar,
    // e soltar é a primeira coisa que o próximo processo faz ao ficar pronto.
    this.held = new Map();
    this.orphans = new Map();
    this.retries = 0;
  }

  start() {
    if (this.proc) return;
    this.lastStart = Date.now();
    // dentro do app empacotado os scripts ficam fora do .asar (asarUnpack), senão o interpretador não lê
    const file = (name) => path.join(__dirname, name).replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
    this.ready = false;
    if (process.platform === 'win32') {
      this.proc = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file('inject.ps1')],
        { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
      );
    } else {
      this.proc = spawn('python3', ['-u', file('inject_linux.py')], { stdio: ['pipe', 'pipe', 'pipe'] });
    }
    this.proc.on('error', (e) => { this.status = `injetor não iniciou: ${e.message}`; console.error('[injetor]', this.status); });
    this.proc.stdout.on('data', (d) => {
      const out = String(d);
      if (/^error /m.test(out)) {
        this.status = out.match(/^error (.*)$/m)[1];
        console.error('[injetor]', this.status);
      }
      const m = out.match(/^ready ?(.*)$/m);
      if (!this.ready && m) {
        this.ready = true;
        this.retries = 0;
        this.status = `ok ${m[1]}`.trim();
        console.log('[injetor]', this.status);
        if (this.orphans.size) console.warn('[injetor] soltando o que o processo anterior deixou apertado:', this.orphans.size);
        for (const l of this.orphans.values()) this.proc.stdin.write(l + '\n');
        this.orphans.clear();
        for (const l of this.queue) this.proc.stdin.write(l + '\n');
        this.queue = [];
      }
    });
    this.proc.stderr.on('data', (d) => console.error('[injetor]', String(d).trim()));
    this.proc.stdin.on('error', () => {});
    const proc = this.proc;
    proc.on('exit', (code) => {
      console.error('[injetor] saiu com código', code);
      if (this.proc !== proc) return; // já foi substituído por um novo (restart)
      this.proc = null;
      this.ready = false;
      this.orphan();
      // morreu com algo apertado: reabre sozinho para soltar (sem isso só reabriria no próximo
      // comando, que pode nunca vir se a sessão acabou). Poucas tentativas, para não virar laço.
      if (this.orphans.size && this.retries < 5) {
        this.retries++;
        const t = setTimeout(() => { if (!this.proc) this.start(); }, 1000 * this.retries);
        if (t.unref) t.unref();
      }
    });
  }

  // o processo acabou: o que ele segurava continua apertado no sistema até alguém soltar
  orphan() {
    for (const [id, l] of this.held) this.orphans.set(id, l);
    this.held.clear();
    this.keysDown.clear();
    this.buttonsDown.clear();
  }

  write(line) {
    // se o processo morreu, tenta de novo no máximo a cada 10 s (evita laço se o python3 não existir)
    if (!this.proc && Date.now() - (this.lastStart || 0) > 10_000) this.start();
    if (!this.proc) return false;
    if (!this.ready) {
      // ainda subindo: de movimentos seguidos na fila só vale o último
      if (line[0] === 'M' && this.queue.length && this.queue[this.queue.length - 1][0] === 'M') this.queue.pop();
      this.queue.push(line);
      if (this.queue.length > 500) this.queue.shift();
      return true;
    }
    this.proc.stdin.write(line + '\n');
    return true;
  }

  // anota o que ficou apertado no sistema (só o que chegou a ser entregue ao processo)
  track(id, down, sent, releaseLine) {
    if (!sent) return;
    if (down) this.held.set(id, releaseLine); else this.held.delete(id);
  }

  // Movimentos são juntados: se o processo do injetor ainda não consumiu o que já foi escrito (pipe
  // cheio porque ele engasgou um instante), não faz sentido enfileirar cada posição intermediária e
  // a seta ficar "correndo atrás" depois. Guarda só a última e escreve quando o pipe esvaziar.
  // Antes de qualquer clique ou tecla, o movimento pendente sai primeiro, para manter a ordem.
  move(x, y) {
    this.nextMove = `M ${Math.round(x)} ${Math.round(y)}`;
    if (this.moveScheduled) return;
    this.moveScheduled = true;
    setImmediate(() => this.flushMove());
  }

  cancelMove() { this.nextMove = null; }

  flushMove(force) {
    if (!this.nextMove) { this.moveScheduled = false; return; }
    const stdin = this.ready && this.proc ? this.proc.stdin : null;
    // mais que umas 20 linhas ainda paradas no pipe: o injetor está atrasado, espera um pouco
    if (!force && stdin && stdin.writableLength > 256) {
      setTimeout(() => this.flushMove(), 4);
      return;
    }
    const line = this.nextMove;
    this.nextMove = null;
    this.moveScheduled = false;
    this.write(line);
  }

  // área total das telas (o modo uinput do Linux precisa para converter em coordenada absoluta)
  layout(r) { if (process.platform !== 'win32') this.write(`L ${r.x} ${r.y} ${r.width} ${r.height}`); }

  button(b, down) {
    this.flushMove(true);
    if (down) this.buttonsDown.add(b); else this.buttonsDown.delete(b);
    this.track(`b${b}`, down, this.write(`B ${b} ${down ? 1 : 0}`), `B ${b} 0`);
  }

  wheel(dy, dx) {
    this.flushMove(true);
    if (dy) this.write(`W ${Math.round(dy)}`);
    if (dx) this.write(`H ${Math.round(dx)}`);
  }

  key(code, entry, down) {
    this.flushMove(true);
    if (down) this.keysDown.set(code, entry); else this.keysDown.delete(code);
    const [scan, ext, vk] = entry;
    const line = (d) => (vk ? `V ${vk} ${d}` : `K ${scan} ${ext ? 1 : 0} ${d}`);
    this.track(`k${code}`, down, this.write(line(down ? 1 : 0)), line(0));
  }

  // texto em UTF-8 (base64, para caber numa linha)
  text(s) {
    this.flushMove(true);
    if (s) this.write(`T ${Buffer.from(s, 'utf8').toString('base64')}`);
  }

  // solta tudo que ficou apertado (queda de conexão no meio de um Ctrl, por exemplo)
  releaseAll() {
    for (const [code, entry] of [...this.keysDown]) this.key(code, entry, false);
    for (const b of [...this.buttonsDown]) this.button(b, false);
  }

  stop() {
    if (this.proc) { try { this.proc.kill(); } catch {} }
    this.proc = null;
    this.ready = false;
    this.queue = [];
    this.orphan();
  }

  // reabre o processo (ex.: depois de liberar o /dev/uinput no Linux)
  restart() {
    this.stop();
    this.status = '';
    this.lastStart = 0;
    this.start();
  }
}

module.exports = { Injector };
