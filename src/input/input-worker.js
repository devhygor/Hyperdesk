'use strict';
// Processo do mouse/teclado remotos (utilityProcess do Electron).
//
// Por que fora do processo principal: no Windows, quando o clique remoto cai numa área que arrasta
// ou redimensiona janela (a faixa do topo, a barra de título do próprio Hyperdesk) ou abre o menu
// da bandeja, o Windows prende a thread principal num laço próprio até o botão ser solto. Se o
// "soltar" passasse pelo principal, ele nunca chegaria: o PC controlado ficava travado para sempre
// (vídeo andando, nada obedecendo). Aqui o caminho é janela invisível -> MessagePort -> este
// processo -> injetor, sem passar pelo principal.
//
// Mensagens do principal (process.parentPort):
//   { t: 'port' } + ports[0]        canal direto com a janela invisível (host.js)
//   { t: 'session', screens, current }  telas da sessão (rect em pixels físicos) ou null sem sessão
//   { t: 'input', data }             mouse/teclado pelo caminho antigo (reserva)
//   { t: 'release' } | { t: 'restart' } | { t: 'stop' }
// Para o principal: { t: 'status', status } e { t: 'log', level, text }
const { Injector } = require('./injector');
const { KEYMAP } = require('./keymap');

const parent = process.parentPort;
const say = (m) => { try { parent.postMessage(m); } catch {} };
for (const level of ['log', 'warn', 'error']) {
  console[level] = (...a) => say({ t: 'log', level, text: a.map((x) => (typeof x === 'string' ? x : String(x))).join(' ') });
}

const injector = new Injector();
let lastStatus;
const pushStatus = () => {
  if (injector.status !== lastStatus) { lastStatus = injector.status; say({ t: 'status', status: injector.status || '' }); }
};
setInterval(pushStatus, 500);

let screens = [];
let current = null;
// Número de sequência ("q") que o viewer põe em cada mensagem. Os movimentos chegam por um canal sem
// ordem: um movimento mais velho que o último aplicado (movimento ou clique) é descartado, senão a
// seta voltaria para trás. Mensagens sem "q" (viewer antigo) passam como antes.
let lastSeq = 0;
let lastMove = null; // { q, px } último movimento aplicado
let seqSid = null;   // sessão a que lastSeq se refere (troca de tela na mesma sessão não zera)

function handleInput(str) {
  if (!current) return;
  let m;
  try { m = JSON.parse(str); } catch { return; }
  const scr = (m.s && screens.find((x) => x.sourceId === m.s)) || current;
  const r = scr.rect;
  const toPx = () => {
    const x = Math.min(Math.max(+m.x || 0, 0), 1);
    const y = Math.min(Math.max(+m.y || 0, 0), 1);
    return [r.x + x * (r.width - 1), r.y + y * (r.height - 1)];
  };
  const q = typeof m.q === 'number' ? m.q : 0;
  if (q && m.t === 'm' && q <= lastSeq) return;
  if (q > lastSeq) lastSeq = q;
  switch (m.t) {
    case 'm': {
      const px = toPx();
      if (q) lastMove = { q, px };
      injector.move(...px);
      break;
    }
    case 'b':
      if ('x' in m) injector.move(...toPx());
      injector.button(m.b | 0, !!m.d);
      // um movimento mais novo chegou antes deste clique (canais diferentes): o clique sai na posição
      // certa e a seta volta para a posição mais nova, para o arrasto seguir de onde a pessoa está
      if (q && lastMove && lastMove.q > q && 'x' in m) injector.move(...lastMove.px);
      break;
    case 'w': injector.wheel(+m.y || 0, +m.x || 0); break;
    case 'k': {
      const entry = KEYMAP[m.c];
      if (entry) injector.key(m.c, entry, !!m.d);
      break;
    }
    // texto pronto (teclado do celular): o caractere chega certo seja qual for o layout deste PC
    case 'x': if (typeof m.x === 'string') injector.text(m.x.slice(0, 2000)); break;
    case 'release': injector.releaseAll(); break;
  }
}

function setSession(s) {
  // posição pendente da sessão/tela anterior não vale mais
  injector.cancelMove();
  const sid = s ? s.sid ?? null : null;
  if (!s || sid !== seqSid) { lastSeq = 0; lastMove = null; seqSid = sid; }
  if (!s) {
    injector.releaseAll();
    screens = [];
    current = null;
    return;
  }
  screens = Array.isArray(s.screens) ? s.screens : [];
  current = screens.find((x) => x.sourceId === s.current) || null;
  const rs = screens.map((x) => x.rect);
  if (!rs.length) return;
  // área total das telas (o uinput do Linux converte para coordenada absoluta com ela)
  const x0 = Math.min(...rs.map((r) => r.x)), y0 = Math.min(...rs.map((r) => r.y));
  injector.layout({
    x: x0, y: y0,
    width: Math.max(...rs.map((r) => r.x + r.width)) - x0,
    height: Math.max(...rs.map((r) => r.y + r.height)) - y0,
  });
}

parent.on('message', (e) => {
  const m = e.data || {};
  switch (m.t) {
    case 'port': {
      const port = e.ports && e.ports[0];
      if (!port) return;
      port.on('message', (ev) => { if (typeof ev.data === 'string') handleInput(ev.data); });
      port.start();
      break;
    }
    case 'session': setSession(m.session); break;
    case 'input': if (typeof m.data === 'string') handleInput(m.data); break;
    case 'release': injector.releaseAll(); break;
    case 'restart': injector.restart(); break;
    case 'stop': injector.stop(); process.exit(0); break;
  }
});

injector.start();
