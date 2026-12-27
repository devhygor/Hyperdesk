'use strict';
// Entrada segura (src/pake/pake.js): contas do CPace contra os vetores do rascunho do IETF, e a conversa
// inteira contra quem erra, escuta, altera ou finge.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const crypto = require('crypto');
const Noble = require('../src/pake/noble');
const Pake = require('../src/pake/pake');

const un = (h) => new Uint8Array(Buffer.from(h, 'hex'));
const hex = (u) => Buffer.from(u).toString('hex');

test('noble.js está em dia com a versão instalada da biblioteca', async () => {
  const { build, OUT } = require('../scripts/make-noble');
  assert.equal(await build(), fs.readFileSync(OUT, 'utf8'));
});

test('CPace: vetores do rascunho (ristretto255 + SHA-512, apêndice B.3)', () => {
  const { generatorString, generator, sharedPoint, isk, fromLE } = Pake._cpace;
  const prs = un('50617373776f7264');
  const ci = un('0a41696e69746961746f720a42726573706f6e646572');
  const sid = un('7e4b4791d6a8ef019b936c79fb7f2c57');
  const gs = generatorString(prs, ci, sid);
  assert.equal(gs.length, 168);
  assert.ok(hex(gs).startsWith('11435061636552697374726574746f3235350850617373776f72646400'));
  const g = generator(prs, ci, sid);
  assert.equal(hex(g.toBytes()), '5e25411ca1ad7c9debfd0b33ad987a95cefef2d3f15dcc8bd26415a5dfe2e15a');
  const ya = fromLE(un('da3d23700a9e5699258aef94dc060dfda5ebb61f02a5ea77fad53f4ff0976d08'));
  const yb = fromLE(un('d2316b454718c35362d83d69df6320f38578ed5984651435e2949762d900b80d'));
  const Ya = g.multiply(ya).toBytes(), Yb = g.multiply(yb).toBytes();
  assert.equal(hex(Ya), '383a85dd236978f17f8c8545b50dabc52a39fcdab2cf8bc531ce040ff77ca82d');
  assert.equal(hex(Yb), 'a6206309c0e8e5f579295e35997ac4300ab3fecec3c17f7b604f3e698fa1383c');
  const k = sharedPoint(ya, Yb);
  assert.equal(hex(k), 'fa1d0318864e2cacb26875f1b791c9ae83204fe8359addb53e95a2e98893853f');
  assert.deepEqual(sharedPoint(yb, Ya), k);
  assert.equal(hex(isk(sid, k, Ya, 'ADa', Yb, 'ADb')),
    'e91ccb2c0f5e0d0993a33956e3be59754f3f2b07db57631f5394452ea2e7b4354674eb1f5686c078462bf83bec72e8743df440108e638f3526d9b90e85be096f');
  assert.throws(() => sharedPoint(ya, new Uint8Array(32)), /ponto inválido/); // elemento neutro
  assert.throws(() => sharedPoint(ya, new Uint8Array(32).fill(255)));
});

const key = (s) => new Uint8Array(crypto.createHash('sha256').update(s).digest());
const INFO = { salt: 'ab'.repeat(16), iter: 120000, hostId: 'id-do-pc', hostName: 'Notebook' };

// os dois lados ligados por filas; "wire" guarda tudo o que passou pela rede
function pair({ keys = { code: key('123456'), password: key('senha boa') }, info = INFO } = {}) {
  const toC = [], toH = [], wire = [];
  const c = new Pake.Client((r) => { wire.push(r); toH.push(r); });
  const h = new Pake.Host({ write: (r) => { wire.push(r); toC.push(r); }, info, keyFor: (via) => keys[via] || null });
  h.start();
  return { c, h, toC, toH, wire, keys };
}
function enter(p, secret, via) {
  p.c.receive(p.toC.shift());
  p.c.prove(secret, via, 'PC da sala');
  p.h.reply(JSON.parse(p.toH.shift()));
  p.c.receive(p.toC.shift());
  return p.h.confirm(JSON.parse(p.toH.shift()));
}
function entered() {
  const p = pair();
  assert.deepEqual(enter(p, key('123456'), 'code'), { ok: true, via: 'code', name: 'PC da sala' });
  assert.equal(p.c.receive(p.toC.shift()), null);
  assert.ok(p.c.secure);
  return p;
}

test('com o código ou a senha certos, os dois lados entram e conversam selado', () => {
  const p = entered();
  p.h.send({ type: 'offer', sdp: 'maçã 🍎' });
  assert.deepEqual(p.c.receive(p.toC.shift()), { type: 'offer', sdp: 'maçã 🍎' });
  p.c.send({ type: 'answer', sdp: 'x' });
  assert.deepEqual(p.h.chan.open(p.toH.shift()), { type: 'answer', sdp: 'x' });
  const q = pair();
  assert.equal(enter(q, key('senha boa'), 'password').ok, true);
  q.c.receive(q.toC.shift());
  assert.ok(q.c.secure);
});

test('segredo errado, trocado de tipo ou inexistente não entra, e dá para tentar de novo', () => {
  assert.equal(enter(pair(), key('123456'), 'password').ok, false);
  assert.equal(enter(pair({ keys: { code: key('1') } }), key('x'), 'password').ok, false);
  const p = pair();
  assert.equal(enter(p, key('000000'), 'code').ok, false);
  assert.equal(p.h.chan, null);
  p.h.send({ type: 'auth-fail' });
  p.h.start();
  assert.equal(p.c.receive(p.toC.shift()).type, 'auth-fail');
  assert.equal(enter(p, key('123456'), 'code').ok, true);
  p.c.receive(p.toC.shift());
  assert.ok(p.c.secure);
});

test('PBKDF2 do celular dá a mesma chave que o do PC', () => {
  const Sha = require('../src/mobile/sha256');
  const salt = crypto.randomBytes(16);
  for (const s of ['123456', 'senha com acentuação', 'x'.repeat(100)]) {
    assert.equal(hex(Sha.pbkdf2(new TextEncoder().encode(s), salt, 120000)), crypto.pbkdf2Sync(s, salt, 120000, 32, 'sha256').toString('hex'));
  }
});

test('cada "hello" vale um palpite só', () => {
  const p = pair();
  enter(p, key('000000'), 'code');
  assert.throws(() => p.h.confirm({ mac: '00'.repeat(64) }));
  assert.throws(() => p.h.reply({ via: 'code', nonce: '00'.repeat(16), y: '00'.repeat(32) }));
});

test('se o código mudar no meio da troca, o antigo não entra', () => {
  const p = pair();
  p.c.receive(p.toC.shift());
  p.c.prove(key('123456'), 'code', '');
  p.h.reply(JSON.parse(p.toH.shift()));
  p.c.receive(p.toC.shift());
  p.keys.code = key('654321');
  assert.equal(p.h.confirm(JSON.parse(p.toH.shift())).ok, false);
});

test('um PC falso, sem o segredo, não passa: nem inventando a prova, nem devolvendo a de quem controla', () => {
  for (const mac of ['00'.repeat(64), 'devolvida']) {
    const out = [];
    const c = new Pake.Client((r) => out.push(JSON.parse(r)));
    const fake = new Pake.Host({ write: (r) => c.receive(r), info: INFO, keyFor: () => key('palpite') });
    fake.start();
    c.prove(key('123456'), 'code', 'Notebook');
    if (mac === 'devolvida') c.receive(JSON.stringify({ type: 'pake-reply', y: out[0].y })); // espelha tudo
    else fake.reply(out[0]);
    assert.throws(() => c.receive(JSON.stringify({ type: 'pake-ok', mac: mac === 'devolvida' ? out[1].mac : mac })), /não provou/);
    assert.equal(c.secure, false);
  }
});

test('antes da prova, oferta, "auth-ok" e recuo para a versão antiga são ignorados', () => {
  const p = pair();
  const plain = (m) => p.c.receive(JSON.stringify(m));
  p.c.receive(p.toC.shift());
  for (const type of ['offer', 'ice', 'auth-ok', 'challenge', 'pake-ok', 'auth-fail']) assert.equal(plain({ type, mac: '' }), null, type);
  p.c.acceptLegacy();
  p.c.send({ type: 'answer' });
  assert.equal(p.toH.length, 0); // nada sai sem proteção
});

test('dados da apresentação alterados no caminho derrubam a entrada', () => {
  for (const [k, v] of Object.entries({ hostName: 'Outro', hostId: 'outro', salt: 'cd'.repeat(16), iter: 130000, nonce: '11'.repeat(16) })) {
    const p = pair();
    p.toC[0] = JSON.stringify({ ...JSON.parse(p.toC[0]), [k]: v });
    assert.equal(enter(p, key('123456'), 'code').ok, false, k);
  }
});

test('mensagem alterada, repetida, fora de ordem, devolvida ou sem selo é recusada', () => {
  const send = (p, ...list) => { for (const m of list) p.h.send(m); return p.toC.splice(0); };
  let p = entered();
  const [a] = send(p, { type: 'offer', sdp: 'a=fingerprint:sha-256 AA' });
  assert.throws(() => p.c.receive(a.replace('AA', 'BB')), /adulterada/);
  p = entered();
  const [b] = send(p, { type: 'offer' });
  p.c.receive(b);
  assert.throws(() => p.c.receive(b), /adulterada/);
  p = entered();
  const [, second] = send(p, { n: 1 }, { n: 2 });
  assert.throws(() => p.c.receive(second), /adulterada/);
  p = entered();
  p.c.send({ type: 'ice' });
  assert.throws(() => p.c.receive(p.toH[0]), /adulterada/);
  assert.throws(() => entered().c.receive(JSON.stringify({ type: 'offer', sdp: 'x' })), /adulterada/);
});

test('versão antiga só depois de a pessoa aceitar', () => {
  const out = [];
  const c = new Pake.Client((r) => out.push(r));
  const old = { type: 'challenge', nonce: '11'.repeat(16), ...INFO };
  assert.throws(() => c.receive(JSON.stringify({ ...old, iter: 1 })), /PBKDF2/);
  assert.equal(c.receive(JSON.stringify(old)).type, 'challenge');
  c.send({ type: 'auth' });
  assert.equal(c.receive('{"type":"offer"}'), null);
  assert.equal(out.length, 0);
  c.acceptLegacy();
  c.send({ type: 'auth' });
  assert.equal(out.length, 1);
  assert.equal(c.receive('{"type":"offer"}').type, 'offer');
  assert.throws(() => c.receive(JSON.stringify({ ...old, iter: 1 })), /PBKDF2/);
  assert.equal(c.secure, false);
});

test('código ou senha fixa, pelo formato', () => {
  assert.equal(Pake.viaOf(' 123 456 '), 'code');
  assert.equal(Pake.viaOf('12345678'), 'password');
  assert.equal(Pake.viaOf('minha senha'), 'password');
});
