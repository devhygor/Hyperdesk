'use strict';
// Arquivos e imagens entre os dois PCs, por uma segunda conexão WebSocket (mesma porta, /arquivos),
// cifrada com AES-256-GCM. A chave é sorteada a cada sessão e entregue pelo canal de dados do WebRTC
// (que já é cifrado), só depois da senha. Vale para os dois sentidos.
// Não usa Electron: dá para testar com o Node puro.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const fsp = fs.promises;
const CHUNK = 256 * 1024;
const MAX_ENTRIES = 4000; // a lista vai numa mensagem só
const MAX_TOTAL = 4 * 1024 ** 3;
const T_JSON = 0;
const T_DATA = 1;

// ---- nomes: o que chega do outro PC não pode sair da pasta de destino
const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i;
function safeSegment(s) {
  // eslint-disable-next-line no-control-regex
  let n = String(s).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '');
  if (!n) return '_';
  if (RESERVED.test(n)) n = `_${n}`;
  return n.slice(0, 200);
}
function safeRel(rel) {
  const parts = String(rel).split('/');
  if (!parts.length || parts.some((p) => !p || p === '.' || p === '..')) throw new Error(`nome inválido: ${rel}`);
  return parts.map(safeSegment);
}
// "foto.png" já existe? "foto (2).png"
function freeName(dir, name, taken) {
  const ext = path.extname(name), base = name.slice(0, name.length - ext.length);
  let out = name;
  for (let i = 2; taken.has(out.toLowerCase()) || fs.existsSync(path.join(dir, out)); i++) out = `${base} (${i})${ext}`;
  taken.add(out.toLowerCase());
  return out;
}

// lista o que mandar: arquivos soltos e pastas inteiras (atalhos simbólicos ficam de fora)
async function walk(paths) {
  const entries = [];
  let total = 0;
  const taken = new Set();
  async function add(abs, rel) {
    const st = await fsp.lstat(abs);
    if (st.isDirectory()) {
      entries.push({ rel, dir: true, size: 0 });
      for (const n of await fsp.readdir(abs)) await add(path.join(abs, n), `${rel}/${n}`);
    } else if (st.isFile()) {
      entries.push({ rel, abs, size: st.size });
      total += st.size;
    }
    if (entries.length > MAX_ENTRIES) throw new Error(`são mais de ${MAX_ENTRIES} itens: compacte a pasta antes`);
    if (total > MAX_TOTAL) throw new Error('são mais de 4 GB de uma vez');
  }
  for (const p of paths) {
    let name = path.basename(p) || 'disco';
    for (let i = 2; taken.has(name.toLowerCase()); i++) name = `${path.basename(p)} (${i})`;
    taken.add(name.toLowerCase());
    await add(p, name);
  }
  return { entries, total };
}

class Transfer {
  /**
   * @param ws      WebSocket já aberto
   * @param key     32 bytes
   * @param server  true no PC controlado (muda o nonce: cada sentido tem o seu)
   * @param destFor (kind, id) -> pasta onde gravar o que chegar
   */
  constructor(ws, key, { server, destFor, onReceived, onProgress, onError }) {
    this.ws = ws;
    this.key = key;
    this.sendDir = server ? 1 : 0;
    this.recvDir = server ? 0 : 1;
    this.sendN = 0n;
    this.recvN = 0n;
    this.destFor = destFor;
    this.onReceived = onReceived || (() => {});
    this.onProgress = onProgress || (() => {});
    this.onError = onError || (() => {});
    this.cur = null; // o que está chegando
    this.ready = false;
    this.closed = false;
    this.sendQueue = Promise.resolve();
    let chain = Promise.resolve();
    let waiting = 0;
    ws.on('message', (raw) => {
      let plain;
      try { plain = this.open(raw); } catch { ws.close(); return; } // chave errada ou dado adulterado
      waiting++;
      ws.pause(); // o disco dita o ritmo: não acumula tudo na memória
      chain = chain.then(() => this.handle(plain, server))
        .catch((e) => this.abort(e))
        .finally(() => { if (--waiting === 0) ws.resume(); });
    });
    ws.on('close', () => { this.closed = true; chain = chain.then(() => this.abort(new Error('a conexão caiu'))); });
    ws.on('error', () => {});
    if (!server) this.json({ m: 'hello' }).catch(() => {});
  }

  // ---- cifra
  iv(dir, n) {
    const iv = Buffer.alloc(12);
    iv[0] = dir;
    iv.writeBigUInt64BE(n, 4);
    return iv;
  }

  seal(type, body) {
    const c = crypto.createCipheriv('aes-256-gcm', this.key, this.iv(this.sendDir, this.sendN++));
    return Buffer.concat([c.update(Buffer.from([type])), c.update(body), c.final(), c.getAuthTag()]);
  }

  open(raw) {
    const d = crypto.createDecipheriv('aes-256-gcm', this.key, this.iv(this.recvDir, this.recvN++));
    d.setAuthTag(raw.subarray(raw.length - 16));
    return Buffer.concat([d.update(raw.subarray(0, raw.length - 16)), d.final()]);
  }

  frame(type, body) {
    return new Promise((resolve, reject) => {
      if (this.closed || this.ws.readyState !== 1) return reject(new Error('sem conexão'));
      this.ws.send(this.seal(type, body), (e) => (e ? reject(e) : resolve()));
    });
  }

  json(o) { return this.frame(T_JSON, Buffer.from(JSON.stringify(o))); }

  // ---- envio (um de cada vez, na ordem pedida)
  send(paths, kind) {
    const job = this.sendQueue.then(() => this.sendNow(paths, kind));
    this.sendQueue = job.catch((e) => this.onError(e, 'send'));
    return this.sendQueue;
  }

  async sendNow(paths, kind) {
    const { entries, total } = await walk(paths);
    if (!entries.length) return;
    const id = crypto.randomBytes(6).toString('hex');
    await this.json({ m: 'begin', id, kind, total, entries: entries.map(({ rel, dir, size }) => ({ rel, dir, size })) });
    let done = 0;
    const progress = this.throttle('send', kind, total);
    progress(0);
    try {
      for (const e of entries) {
        if (e.dir || !e.size) continue;
        const h = await fsp.open(e.abs, 'r');
        try {
          let left = e.size;
          while (left > 0) {
            const buf = Buffer.allocUnsafe(Math.min(CHUNK, left));
            const { bytesRead } = await h.read(buf, 0, buf.length, null);
            if (!bytesRead) throw new Error(`o arquivo mudou durante o envio: ${e.rel}`);
            await this.frame(T_DATA, buf.subarray(0, bytesRead));
            left -= bytesRead;
            done += bytesRead;
            progress(done);
          }
        } finally { await h.close(); }
      }
    } catch (err) {
      await this.json({ m: 'cancel', id }).catch(() => {});
      this.onProgress({ dir: 'send', kind, done, total, end: true });
      throw err;
    }
    await this.json({ m: 'end', id });
    this.onProgress({ dir: 'send', kind, done: total, total, end: true });
  }

  throttle(dir, kind, total) {
    let last = 0;
    return (done) => {
      if (Date.now() - last < 200) return;
      last = Date.now();
      this.onProgress({ dir, kind, done, total });
    };
  }

  // ---- recebimento
  async handle(plain, server) {
    if (plain[0] === T_DATA) return this.data(plain.subarray(1));
    const m = JSON.parse(plain.subarray(1).toString());
    if (m.m === 'hello') {
      this.ready = true;
      if (server) await this.json({ m: 'hello' });
    } else if (m.m === 'begin') await this.begin(m);
    else if (m.m === 'end') await this.end();
    else if (m.m === 'cancel') await this.abort(new Error('o outro PC cancelou o envio'));
  }

  async begin(m) {
    if (this.cur) await this.abort(new Error('envio anterior incompleto'));
    const kind = ['clip-files', 'clip-image', 'drop'].includes(m.kind) ? m.kind : 'drop';
    if (!Array.isArray(m.entries) || m.entries.length > MAX_ENTRIES || !(m.total >= 0 && m.total <= MAX_TOTAL)) {
      throw new Error('envio recusado: grande demais');
    }
    const dir = this.destFor(kind, String(m.id).replace(/[^0-9a-f]/g, '') || 'x');
    await fsp.mkdir(dir, { recursive: true });
    const tops = new Map(); // nome que veio -> nome usado aqui
    const taken = new Set();
    const files = [];
    let sum = 0;
    for (const e of m.entries) {
      const parts = safeRel(e.rel);
      if (!tops.has(parts[0])) tops.set(parts[0], freeName(dir, parts[0], taken));
      parts[0] = tops.get(parts[0]);
      const abs = path.join(dir, ...parts);
      if (e.dir) { await fsp.mkdir(abs, { recursive: true }); continue; }
      const size = Number(e.size);
      if (!Number.isSafeInteger(size) || size < 0) throw new Error('tamanho inválido');
      sum += size;
      files.push({ abs, size });
    }
    if (sum !== m.total) throw new Error('tamanhos não conferem');
    this.cur = { kind, dir, started: Date.now(), files, i: 0, written: 0, done: 0, total: m.total, handle: null,
      paths: [...tops.values()].map((n) => path.join(dir, n)), progress: this.throttle('recv', kind, m.total) };
    this.cur.progress(0);
    await this.nextFile();
  }

  // abre o próximo arquivo; os vazios já ficam prontos
  async nextFile() {
    const c = this.cur;
    while (c.i < c.files.length) {
      const f = c.files[c.i];
      await fsp.mkdir(path.dirname(f.abs), { recursive: true });
      c.handle = await fsp.open(f.abs, 'wx'); // nunca grava por cima de um arquivo que já existe
      c.written = 0;
      if (f.size) return;
      await c.handle.close();
      c.handle = null;
      c.i++;
    }
  }

  async data(buf) {
    const c = this.cur;
    if (!c) return; // sobra de um envio que foi abandonado
    const f = c.files[c.i];
    if (!f || !c.handle || c.written + buf.length > f.size) throw new Error('dados a mais');
    await c.handle.write(buf);
    c.written += buf.length;
    c.done += buf.length;
    c.progress(c.done);
    if (c.written === f.size) {
      await c.handle.close();
      c.handle = null;
      c.i++;
      await this.nextFile();
    }
  }

  async end() {
    const c = this.cur;
    if (!c) return;
    if (c.i < c.files.length) throw new Error('o envio acabou antes da hora');
    this.cur = null;
    this.onProgress({ dir: 'recv', kind: c.kind, done: c.total, total: c.total, end: true });
    await this.onReceived({ kind: c.kind, paths: c.paths, dir: c.dir, started: c.started });
  }

  async abort(err) {
    const c = this.cur;
    if (!c) return;
    this.cur = null;
    if (c.handle) {
      await c.handle.close().catch(() => {});
      await fsp.rm(c.files[c.i].abs, { force: true }).catch(() => {}); // o pela metade
    }
    this.onProgress({ dir: 'recv', kind: c.kind, done: c.done, total: c.total, end: true });
    this.onError(err, 'recv');
  }

  close() {
    this.closed = true;
    try { this.ws.close(); } catch {}
  }
}

module.exports = { Transfer, walk, safeRel };
