'use strict';
// Entrada no outro PC por PAKE (CPace, draft-irtf-cfrg-cpace, com ristretto255 e SHA-512), usada pelo
// processo principal, pela janela de controle e pela página do celular.
//
// O que garante, com um segredo curto como o código de 6 dígitos:
//   • quem só escuta a rede não consegue testar códigos fora dela: a troca gravada não serve para conferir palpite;
//   • quem finge ser um dos lados testa no máximo um palpite por tentativa;
//   • os dois lados provam que sabem o segredo (antes, só quem controlava provava);
//   • sai daqui uma chave de sessão que autentica toda a negociação do WebRTC. Como nela vai a impressão
//     digital do certificado DTLS, ninguém no meio consegue se enfiar no vídeo nem no mouse e teclado.
//
// Conversa (C = quem controla, H = PC controlado):
//   H→C hello         { v, nonce, salt, iter, hostId, hostName }
//   C→H pake          { via, nonce, y, name }     via: 'code' (6 dígitos) ou 'password' (senha fixa)
//   H→C pake-reply    { y }
//   C→H pake-confirm  { mac }                     C prova primeiro: um palpite errado é sempre contado por H
//   H→C pake-ok       { mac }                     H prova que é ele
//   depois disso, só mensagens seladas { b, m }
const Pake = (() => {
  const N = typeof Noble !== 'undefined' ? Noble : require('./noble');
  const VERSION = 2;
  const DSI = 'CPaceRistretto255';
  const HASH_BLOCK = 128; // bloco do SHA-512
  // voltas do PBKDF2 (PBKDF2_ITER do src/main.js): com poucas, um PC falso em "versão antiga" acharia a senha rápido
  const MIN_ITER = 120_000;
  const MAX_ITER = 2_000_000;
  const Point = N.ristretto255.Point;
  const ORDER = Point.Fn.ORDER;

  // ---------------------------------------------------------------- bytes
  const utf8 = (s) => new TextEncoder().encode(s);
  const bytes = (x) => (typeof x === 'string' ? utf8(x) : x);
  const hex = (u8) => Array.from(u8, (b) => b.toString(16).padStart(2, '0')).join('');
  const isHex = (h, len) => typeof h === 'string' && h.length === len * 2 && /^[0-9a-f]*$/.test(h);
  function unhex(h, len) {
    if (!isHex(h, len)) throw new Error('mensagem inválida');
    return Uint8Array.from({ length: len }, (_, i) => parseInt(h.slice(i * 2, i * 2 + 2), 16));
  }
  function concat(...parts) {
    const list = parts.map(bytes);
    const out = new Uint8Array(list.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of list) { out.set(p, at); at += p.length; }
    return out;
  }
  // tamanho em LEB128 antes de cada parte: partes diferentes nunca dão a mesma sequência de bytes
  function lvCat(...parts) {
    return concat(...parts.flatMap((p) => {
      p = bytes(p);
      const len = [];
      let n = p.length;
      do { len.push((n & 127) | (n > 127 ? 128 : 0)); n >>>= 7; } while (n);
      return [Uint8Array.from(len), p];
    }));
  }
  function equal(a, b) {
    if (a.length !== b.length) return false;
    let d = 0;
    for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
    return d === 0;
  }
  const hmac = (hash, key, data) => N.hmac(hash, key, bytes(data));

  // ---------------------------------------------------------------- CPace
  function generatorString(prs, ci, sid) {
    const pad = Math.max(0, HASH_BLOCK - 1 - lvCat(prs).length - lvCat(DSI).length);
    return lvCat(DSI, prs, new Uint8Array(pad), ci, sid);
  }
  const generator = (prs, ci, sid) => N.ristretto255_hasher.deriveToCurve(N.sha512(generatorString(prs, ci, sid)));
  const fromLE = (u8) => u8.reduceRight((n, b) => (n << 8n) | BigInt(b), 0n);
  // 64 bytes sorteados reduzidos pela ordem do grupo: sem tendência; zero não vale
  const randomScalar = () => (fromLE(N.randomBytes(64)) % (ORDER - 1n)) + 1n;
  function sharedPoint(scalar, theirY) {
    const p = Point.fromBytes(theirY); // recusa o que não for um ponto válido
    if (p.equals(Point.ZERO)) throw new Error('ponto inválido');
    return p.multiply(scalar).toBytes();
  }
  const isk = (sid, k, ya, ada, yb, adb) => N.sha512(concat(lvCat(`${DSI}_ISK`, sid, k), lvCat(ya, ada), lvCat(yb, adb)));

  // tudo o que os dois lados precisam estar vendo igual entra na conta: se alguém no meio trocar, falha
  const channelId = (hello, via) => lvCat('hyperdesk', String(VERSION), hello.hostId, hello.salt, String(hello.iter), via);

  // provas e chaves da sessão, uma para cada sentido (a prova de um lado não serve devolvida como a do outro)
  function sessionKeys(s) {
    const root = isk(s.sid, s.k, s.ya, s.name, s.yb, s.hostName);
    const macKey = N.sha512(concat('CPaceMac', s.sid, root));
    return {
      clientMac: hmac(N.sha512, macKey, lvCat('controla', s.ya, s.name)),
      hostMac: hmac(N.sha512, macKey, lvCat('controlado', s.yb, s.hostName)),
      toHost: hmac(N.sha512, root, 'hyperdesk controla->controlado'),
      toClient: hmac(N.sha512, root, 'hyperdesk controlado->controla'),
    };
  }

  // ---------------------------------------------------------------- mensagens seladas
  // HMAC com um contador por sentido: não dá para alterar, repetir, trocar a ordem nem devolver ao remetente
  function channel(sendKey, recvKey) {
    let sent = 0, received = 0;
    const mac = (key, n, body) => hmac(N.sha256, key, `${n}\n${body}`);
    return {
      seal(m) {
        const b = JSON.stringify(m);
        return JSON.stringify({ b, m: hex(mac(sendKey, sent++, b)) });
      },
      open(raw) {
        const e = JSON.parse(raw);
        if (typeof e?.b !== 'string' || !equal(unhex(e.m, 32), mac(recvKey, received, e.b))) throw new Error('mensagem adulterada');
        received++;
        return JSON.parse(e.b);
      },
    };
  }

  function checkHello(m) {
    if (!isHex(m.nonce, 16) || !isHex(m.salt, 16)) throw new Error('mensagem inválida');
    if (!Number.isInteger(m.iter) || m.iter < MIN_ITER || m.iter > MAX_ITER) throw new Error('número de voltas do PBKDF2 fora do normal');
  }
  const text = (s, max) => String(s ?? '').slice(0, max);

  // ---------------------------------------------------------------- quem controla
  // write(texto) manda pelo WebSocket. receive(texto) devolve a mensagem para a tela tratar, ou null quando
  // era só da entrada; dá erro se a mensagem foi adulterada ou se o outro lado não provou que é ele.
  class Client {
    constructor(write) {
      this.write = write;
      this.hello = null;
      this.step = 'start'; // start -> hello -> reply -> ok -> open; ou legacy
      this.chan = null;
    }

    get secure() { return !!this.chan; }

    // PC em versão antiga (mandou "challenge"): segue sem proteção, e só depois de a pessoa aceitar
    acceptLegacy() { if (this.step === 'old') this.step = 'legacy'; }

    // prs: chave derivada do segredo (PBKDF2)
    prove(prs, via, name) {
      if (this.step !== 'hello') return;
      const h = this.hello;
      const nonce = N.randomBytes(16);
      const s = { sid: concat(unhex(h.nonce, 16), nonce), name: text(name, 60), hostName: h.hostName };
      const y = randomScalar();
      s.ya = generator(prs, channelId(h, via), s.sid).multiply(y).toBytes();
      this.run = { s, y };
      this.step = 'reply';
      this.write(JSON.stringify({ type: 'pake', via, nonce: hex(nonce), y: hex(s.ya), name: s.name }));
    }

    send(m) {
      if (this.chan) this.write(this.chan.seal(m));
      else if (this.step === 'legacy') this.write(JSON.stringify(m));
    }

    receive(raw) {
      if (this.chan) return this.chan.open(raw);
      const m = JSON.parse(raw);
      if (this.step === 'legacy') {
        if (m?.type === 'challenge') checkHello(m);
        return m;
      }
      switch (m?.type) {
        case 'hello': {
          if (this.step !== 'start') return null;
          checkHello(m);
          this.hello = { nonce: m.nonce, salt: m.salt, iter: m.iter, hostId: text(m.hostId, 100), hostName: text(m.hostName, 100) };
          this.step = 'hello';
          return { type: 'hello', ...this.hello };
        }
        case 'challenge':
          if (this.step !== 'start') return null;
          checkHello(m);
          this.step = 'old';
          return m;
        case 'pake-reply': {
          if (this.step !== 'reply') return null;
          const { s, y } = this.run;
          s.yb = unhex(m.y, 32);
          s.k = sharedPoint(y, s.yb);
          this.keys = sessionKeys(s);
          this.run = null;
          this.step = 'ok';
          this.write(JSON.stringify({ type: 'pake-confirm', mac: hex(this.keys.clientMac) }));
          return null;
        }
        case 'pake-ok':
          if (this.step !== 'ok') return null;
          if (!equal(unhex(m.mac, 64), this.keys.hostMac)) throw new Error('o outro lado não provou que é ele');
          this.chan = channel(this.keys.toHost, this.keys.toClient);
          this.keys = null;
          this.step = 'open';
          return null;
        case 'auth-fail': // o PC manda um "hello" novo em seguida
          if (this.step !== 'ok') return null;
          this.step = 'start';
          return m;
        case 'error':
          return m;
        default: // nada mais vale antes de o outro lado provar quem é
          return null;
      }
    }
  }

  // ---------------------------------------------------------------- PC controlado
  // keyFor(via) devolve a chave derivada do código ou da senha fixa (null se não houver)
  class Host {
    constructor({ write, info, keyFor }) {
      this.write = write;
      this.info = { ...info, hostId: text(info.hostId, 100), hostName: text(info.hostName, 100) }; // e salt, iter
      this.keyFor = keyFor;
      this.chan = null;
      this.run = null;
    }

    start() {
      this.hello = { v: VERSION, nonce: hex(N.randomBytes(16)), ...this.info };
      this.run = null;
      this.write(JSON.stringify({ type: 'hello', ...this.hello }));
    }

    send(m) { this.write(this.chan ? this.chan.seal(m) : JSON.stringify(m)); }

    // m: mensagem "pake". Cada "hello" vale para uma tentativa só
    reply(m) {
      if (!this.hello) throw new Error('fora de hora');
      const h = this.hello;
      this.hello = null;
      const via = m.via === 'password' ? 'password' : 'code';
      const key = this.keyFor(via);
      const s = { sid: concat(unhex(h.nonce, 16), unhex(m.nonce, 16)), ya: unhex(m.y, 32), name: text(m.name, 60), hostName: h.hostName };
      const y = randomScalar();
      // sem senha definida, segue com uma chave sorteada: por fora é igual a errar a senha
      s.yb = generator(key || N.randomBytes(32), channelId(h, via), s.sid).multiply(y).toBytes();
      if (equal(s.ya, s.yb)) throw new Error('ponto inválido');
      s.k = sharedPoint(y, s.ya);
      this.run = { keys: sessionKeys(s), key, via, name: s.name };
      this.write(JSON.stringify({ type: 'pake-reply', y: hex(s.yb) }));
    }

    // m: mensagem "pake-confirm". Devolve { ok, via, name }; com ok, o canal já está selado
    confirm(m) {
      if (!this.run) throw new Error('fora de hora');
      const { keys, key, via, name } = this.run;
      this.run = null;
      // o código pode ter mudado no meio da troca: o antigo não vale mais
      const now = this.keyFor(via);
      const ok = !!key && !!now && equal(key, now) && isHex(m.mac, 64) && equal(unhex(m.mac, 64), keys.clientMac);
      if (ok) {
        this.write(JSON.stringify({ type: 'pake-ok', mac: hex(keys.hostMac) }));
        this.chan = channel(keys.toClient, keys.toHost);
      }
      return { ok, via, name };
    }
  }

  // o código tem sempre 6 dígitos e a senha fixa, pelo menos 8 caracteres
  const viaOf = (secret) => (/^\d{6}$/.test(String(secret).replace(/\s+/g, '')) ? 'code' : 'password');

  return { VERSION, Client, Host, viaOf, _cpace: { generatorString, generator, sharedPoint, isk, fromLE } };
})();
if (typeof module !== 'undefined') module.exports = Pake;
