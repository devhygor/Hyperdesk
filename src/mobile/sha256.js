'use strict';
// SHA-256, HMAC e PBKDF2 em JavaScript puro. O navegador só oferece crypto.subtle em páginas https, e esta
// é servida em http pela rede de casa. Os 120 mil passos do PBKDF2 levam menos de 1 s.
const Sha = (() => {
  const K = new Int32Array(64), H0 = new Int32Array(8);
  // constantes: parte fracionária da raiz cúbica (K) e quadrada (H0) dos primeiros primos
  const frac = (x) => ((x - Math.floor(x)) * 0x100000000) | 0;
  for (let n = 2, i = 0; i < 64; n++) {
    let prime = true;
    for (let d = 2; d * d <= n; d++) if (n % d === 0) { prime = false; break; }
    if (!prime) continue;
    if (i < 8) H0[i] = frac(Math.sqrt(n));
    K[i++] = frac(Math.cbrt(n));
  }
  const W = new Int32Array(64);

  // mistura no estado "s" o bloco que está em W[0..15]
  function block(s) {
    for (let i = 16; i < 64; i++) {
      const x = W[i - 15], y = W[i - 2];
      W[i] = (W[i - 16] + W[i - 7]
        + (((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3))
        + (((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10))) | 0;
    }
    let a = s[0], b = s[1], c = s[2], d = s[3], e = s[4], f = s[5], g = s[6], h = s[7];
    for (let i = 0; i < 64; i++) {
      const t1 = (h + (((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7)))
        + ((e & f) ^ (~e & g)) + K[i] + W[i]) | 0;
      const t2 = ((((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10)))
        + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    s[0] += a; s[1] += b; s[2] += c; s[3] += d; s[4] += e; s[5] += f; s[6] += g; s[7] += h;
  }

  const bytesOf = (s) => {
    const out = new Uint8Array(32);
    const v = new DataView(out.buffer);
    for (let i = 0; i < 8; i++) v.setInt32(i * 4, s[i]);
    return out;
  };

  // termina um hash que já consumiu "before" bytes (múltiplo de 64) no estado "s"
  function finish(s, data, before) {
    const len = data.length;
    const buf = new Uint8Array(((len + 8) >> 6) * 64 + 64);
    buf.set(data);
    buf[len] = 0x80;
    const v = new DataView(buf.buffer);
    v.setUint32(buf.length - 4, (before + len) * 8);
    for (let at = 0; at < buf.length; at += 64) {
      for (let i = 0; i < 16; i++) W[i] = v.getInt32(at + i * 4);
      block(s);
    }
    return s;
  }

  function hmacStates(key) {
    if (key.length > 64) key = bytesOf(finish(H0.slice(), key, 0));
    const pad = (x) => {
      const p = new Uint8Array(64).fill(x);
      for (let i = 0; i < key.length; i++) p[i] ^= key[i];
      const v = new DataView(p.buffer);
      for (let i = 0; i < 16; i++) W[i] = v.getInt32(i * 4);
      const s = H0.slice();
      block(s);
      return s;
    };
    return { inner: pad(0x36), outer: pad(0x5c) };
  }

  // W recebe um resumo de 32 bytes como último bloco de um HMAC (64 bytes já consumidos)
  function loadDigest(d) {
    for (let i = 0; i < 8; i++) W[i] = d[i];
    W[8] = 0x80000000 | 0;
    W.fill(0, 9, 15);
    W[15] = 96 * 8;
  }

  function hmacWith(st, data) {
    const s = finish(st.inner.slice(), data, 64);
    loadDigest(s);
    const o = st.outer.slice();
    block(o);
    return o;
  }

  return {
    hmac: (key, data) => bytesOf(hmacWith(hmacStates(key), data)),
    // só o primeiro bloco (32 bytes), que é o tamanho usado pelo Hyperdesk
    pbkdf2: (secret, salt, iter) => {
      const st = hmacStates(secret);
      const first = new Uint8Array(salt.length + 4);
      first.set(salt);
      first[salt.length + 3] = 1;
      const u = hmacWith(st, first);
      const out = u.slice();
      for (let n = 1; n < iter; n++) {
        const s = st.inner.slice();
        loadDigest(u);
        block(s);
        loadDigest(s);
        u.set(st.outer);
        block(u);
        for (let i = 0; i < 8; i++) out[i] ^= u[i];
      }
      return bytesOf(out);
    },
  };
})();
if (typeof module !== 'undefined') module.exports = Sha;
