'use strict';
// Hyperdesk no celular: conecta num PC pela mesma sinalização do app (WebSocket + WebRTC), mostra a tela
// e transforma os toques em mouse e teclado. Página servida pelo próprio PC (src/mobile.js).
const $ = (s) => document.querySelector(s);
const show = (el, on) => $(el).classList.toggle('hidden', !on);
const video = $('#v');
const stage = $('#stage');
const typing = $('#typing');

const store = {
  get(k, def) { try { return JSON.parse(localStorage.getItem('hmd-' + k)) ?? def; } catch { return def; } },
  set(k, v) { try { localStorage.setItem('hmd-' + k, JSON.stringify(v)); } catch {} },
};

const REASONS = {
  busy: 'Esse PC já está sendo controlado por outra pessoa.',
  disabled: 'Esse PC está com as conexões desligadas.',
  locked: 'Muitas tentativas erradas. Espere 5 minutos e tente de novo.',
  noscreen: 'O PC não encontrou nenhuma tela para mostrar.',
  capture: 'O PC não conseguiu capturar a tela.',
  old: 'Esse PC está com uma versão mais nova. Feche e abra este app de novo a partir de um PC atualizado.',
};

// ---------------------------------------------------------------- lista de PCs
const DEFAULT_PORT = 47810;
const here = { host: location.hostname, port: Number(location.port) || 80 };
const addr = (p) => p.host + (p.port === DEFAULT_PORT ? '' : ':' + p.port);
let found = [];
let recent = store.get('recent', []); // [{ id, name, host, port }]

function pcButton(p, live) {
  const b = document.createElement('button');
  b.className = 'pc' + (live ? ' live' : '');
  const scr = document.createElement('span');
  scr.className = 'screen';
  const info = document.createElement('span');
  info.className = 'info';
  const name = document.createElement('b');
  name.textContent = p.name || p.host;
  const sub = document.createElement('span');
  sub.className = 'sub';
  sub.textContent = addr(p);
  info.append(name, sub);
  b.append(scr, info);
  b.onclick = () => open(p);
  return b;
}

function renderPcs() {
  const box = $('#pcs');
  box.textContent = '';
  for (const p of found) box.append(pcButton(p, true));
  const ids = new Set(found.map((p) => p.id));
  for (const p of recent.filter((r) => !ids.has(r.id))) {
    const row = document.createElement('div');
    row.className = 'pcrow';
    const x = document.createElement('button');
    x.className = 'forget';
    x.textContent = '✕';
    x.setAttribute('aria-label', `Esquecer ${p.name}`);
    x.onclick = () => {
      recent = store.get('recent', []).filter((r) => r.id !== p.id);
      store.set('recent', recent);
      forgetKey(p.id);
      renderPcs();
    };
    row.append(pcButton(p, false), x);
    box.append(row);
  }
}

async function loadPcs() {
  if ($('#home').classList.contains('hidden') || document.hidden) return;
  try {
    const r = await fetch('/pcs.json', { cache: 'no-store' });
    if (!r.ok) throw new Error(String(r.status));
    found = (await r.json()).map((p) => ({ id: p.id, name: p.name, ...(p.self ? here : { host: p.address, port: p.port }) }));
  } catch { found = []; }
  renderPcs();
}
setInterval(loadPcs, 4000);

$('#addForm').onsubmit = (e) => {
  e.preventDefault();
  const m = $('#addHost').value.trim().replace(/^(http|ws):\/\//i, '').match(/^([\w.-]+)(?::(\d+))?\/?$/);
  if (m) open({ host: m[1], port: Number(m[2]) || DEFAULT_PORT, name: '' });
};

// ---------------------------------------------------------------- telas
function page(name) {
  for (const p of ['home', 'gate', 'viewer']) show('#' + p, p === name);
  if (name !== 'viewer') { typing.blur(); show('#menu', false); }
  if (name === 'home') { renderPcs(); loadPcs(); }
}
function status(text, { spinner = true, retry = false } = {}) {
  page('gate');
  show('#authForm', false);
  show('#oldBox', false);
  show('#statusBox', true);
  show('#spinner', spinner);
  show('#retry', retry);
  $('#statusText').textContent = text;
}
function askSecret(failed) {
  page('gate');
  show('#statusBox', false);
  show('#authForm', true);
  show('#authError', failed);
  $('#authTitle').textContent = host.hostName;
  $('#secret').value = '';
  $('#secret').focus();
}
let toastTimer = null;
function toast(text, ms = 3000) {
  $('#toast').textContent = text;
  show('#toast', true);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => show('#toast', false), ms);
}

// ---------------------------------------------------------------- senha
const utf8 = (s) => new TextEncoder().encode(s);
const hex = (u8) => [...u8].map((b) => b.toString(16).padStart(2, '0')).join('');
const unhex = (h) => new Uint8Array(h.match(/../g).map((x) => parseInt(x, 16)));
function normalizeSecret(s) {
  s = s.trim();
  return /^[\d\s]+$/.test(s) ? s.replace(/\s+/g, '') : s;
}
// guarda a chave derivada, nunca a senha
const savedKey = () => { const k = store.get('keys', {})[host.hostId]; return k?.salt === host.salt ? unhex(k.key) : null; };
function saveKey() { store.set('keys', { ...store.get('keys', {}), [host.hostId]: { salt: host.salt, key: hex(key) } }); }
function forgetKey(id) { const k = store.get('keys', {}); delete k[id]; store.set('keys', k); }

// ---------------------------------------------------------------- conexão
let pc = null;        // o PC escolhido { host, port, name }
let ws = null;
let rtc = null;
let link = null;      // entrada segura e mensagens seladas (src/pake/pake.js)
let legacy = false;   // PC em versão antiga, e a pessoa aceitou conectar assim mesmo
let host = null;      // o "hello" do PC ("challenge" nas versões antigas)
let key = null;
let via = null;       // como a chave entrou nesta tentativa: 'saved' | 'link' | 'typed' | 'again'
let fixedPass = false; // entrou com a senha fixa: dá para reconectar sozinho (o código muda a cada sessão)
let linkCode = null;   // código que veio no QR code
let live = false;      // imagem na tela
let retries = 0;
let retryTimer = null;
let ch = {};           // canais de dados: input, move, ctl
let canType = false;
let chain = Promise.resolve();

const sendWs = (m) => link?.send(m);

// code: só o do QR code, e só para o PC que o mostrou. Aberto outro PC, ele é esquecido: não pode ir para um
// PC falso que se anuncie na rede
function open(p, code = null) {
  pc = p;
  linkCode = code;
  key = null;
  fixedPass = false;
  retries = 0;
  connect();
}

function drop() {
  clearTimeout(retryTimer);
  releaseAll();
  live = false;
  const [w, r] = [ws, rtc];
  ws = rtc = link = null; // antes de fechar: os avisos de fechamento são ignorados
  ch = {};
  try { r?.close(); } catch {}
  try { w?.close(); } catch {}
  video.srcObject = null;
  $('#sound')?.remove();
  clipText = ''; // o texto era do PC anterior
  $('#clip').disabled = true;
}

function connect() {
  drop();
  host = null;
  via = null;
  legacy = false;
  status(`Conectando a ${pc.name || pc.host}…`);
  let me;
  try { me = ws = new WebSocket(`ws://${pc.host}:${pc.port}/?v=${Pake.VERSION}`); } catch { return fail('Endereço inválido.'); }
  const timer = setTimeout(() => { if (ws === me && !host) lost(); }, 8000);
  link = new Pake.Client((raw) => { if (me.readyState === 1) me.send(raw); });
  me.onmessage = (e) => {
    chain = chain.then(() => {
      if (ws !== me) return null;
      let m;
      try { m = link.receive(e.data); } catch (err) {
        console.error(err);
        fixedPass = false;
        return fail('A resposta não veio do PC certo ou foi alterada no caminho. A conexão foi encerrada por segurança.');
      }
      return m && onMsg(m);
    }).catch((err) => console.error(err));
  };
  me.onclose = () => { clearTimeout(timer); chain = chain.then(() => { if (ws === me) lost(); }); };
}

function fail(text) {
  drop();
  status(text, { spinner: false, retry: true });
}

// a conexão caiu: com a senha fixa tenta voltar sozinho (o iPhone corta a rede de quem vai para o fundo)
function lost() {
  const was = host;
  drop();
  if (fixedPass && retries < 5) {
    status('Reconectando…');
    retryTimer = setTimeout(connect, 400 * 2 ** retries++);
    return;
  }
  if (was) return fail('A conexão foi encerrada.');
  const away = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|\.ts\.net$/i.test(pc.host); // endereço do Tailscale
  fail(`Não consegui conectar a ${addr(pc)}. O Hyperdesk está aberto nesse PC e ` +
    (away ? 'o Tailscale está ligado nele e no celular?' : 'o celular está no mesmo Wi-Fi?'));
}

$('#retry').onclick = () => { retries = 0; connect(); };
for (const b of document.querySelectorAll('.back')) b.onclick = () => { drop(); page('home'); };
$('#leave').onclick = () => { drop(); page('home'); };

// kind: 'code' ou 'password' (o PC confere só o que foi pedido)
function prove(k, how, kind) {
  key = k;
  via = how;
  const name = /iPad|Macintosh/.test(navigator.userAgent) ? 'iPad' : /Android/.test(navigator.userAgent) ? 'Celular Android' : 'iPhone';
  if (legacy) return sendWs({ type: 'auth', proof: hex(Sha.hmac(k, utf8(host.nonce))), name });
  link.prove(k, kind, name);
}
const derive = (secret) => Sha.pbkdf2(utf8(normalizeSecret(secret)), unhex(host.salt), Math.min(host.iter, 2_000_000));

$('#authForm').onsubmit = (e) => {
  e.preventDefault();
  const s = $('#secret').value;
  if (!s.trim() || !host) return;
  $('#secret').blur();
  status('Verificando…');
  setTimeout(() => { if (host) prove(derive(s), 'typed', Pake.viaOf(s)); }, 30); // deixa a tela atualizar antes da conta
};

// O PC respondeu como versão antiga. Se ele já entrou com a proteção nova antes, isso é sinal de alguém na
// rede se passando por ele para receber a prova antiga (que dá para quebrar): não deixa seguir
function onOldHost(m) {
  // o id da resposta pode ser inventado: vale também o do PC escolhido na lista e o endereço
  if ([m.hostId, pc.id, addr(pc)].some((k) => k && store.get('secure-' + k, false))) {
    fixedPass = false;
    return fail('Esse PC já usou a conexão segura antes e agora respondeu como uma versão antiga. Alguém na rede pode estar se passando por ele. Confira a versão do Hyperdesk lá.');
  }
  page('gate');
  show('#statusBox', false);
  show('#oldBox', true);
  $('#oldGo').onclick = () => {
    if (host !== m || !link) return;
    legacy = true;
    link.acceptLegacy();
    status('Conectando…');
    chain = chain.then(() => (host === m ? onMsg(m) : null)).catch((err) => console.error(err));
  };
}

async function onMsg(m) {
  switch (m.type) {
    case 'challenge': // versão antiga
      if (!legacy) { host = m; return onOldHost(m); }
    // falls through
    case 'hello': {
      const failed = via; // já houve uma tentativa nesta conexão
      host = m;
      if (!failed) {
        if (fixedPass && key) return prove(key, 'again', 'password');
        if (linkCode) { const c = linkCode; linkCode = null; return prove(derive(c), 'link', 'code'); }
        const k = savedKey();
        if (k) return prove(k, 'saved', 'password');
      }
      askSecret(!!failed && failed !== 'saved');
      break;
    }
    case 'auth-fail':
      if (via === 'saved' || via === 'again') { forgetKey(host.hostId); fixedPass = false; }
      break;
    case 'auth-ok': {
      fixedPass = m.via === 'password';
      if (fixedPass && via === 'typed' && $('#remember').checked) saveKey();
      canType = !!m.typing;
      if (link.secure) for (const k of [host.hostId, addr(pc)]) store.set('secure-' + k, true);
      const me = { id: host.hostId, name: host.hostName, host: pc.host, port: pc.port };
      recent = [me, ...store.get('recent', []).filter((r) => r.id !== me.id)].slice(0, 8);
      store.set('recent', recent);
      fillScreens(m.screens, m.current);
      status('Abrindo a tela…');
      break;
    }
    case 'error': fixedPass = false; fail(REASONS[m.reason] || 'O PC recusou a conexão.'); break;
    case 'offer': await onOffer(m.sdp); break;
    case 'ice': if (m.candidate) await rtc?.addIceCandidate(m.candidate).catch(() => {}); break;
  }
}

// pede ao PC para já começar com taxa alta (mesmo ajuste do viewer.js). Vai só na cópia enviada: o
// Safari pode recusar uma resposta local alterada
const boost = (sdp) => {
  let inVideo = false;
  return sdp.split('\r\n').map((l) => {
    if (l.startsWith('m=')) inVideo = l.startsWith('m=video');
    return inVideo && l.startsWith('a=fmtp:') && !l.includes('apt=')
      ? l + ';x-google-start-bitrate=6000;x-google-min-bitrate=300;x-google-max-bitrate=20000' : l;
  }).join('\r\n');
};

async function onOffer(sdp) {
  const me = rtc = new RTCPeerConnection({ iceServers: [] });
  me.onicecandidate = (e) => { if (e.candidate && rtc === me) sendWs({ type: 'ice', candidate: e.candidate.toJSON() }); };
  me.ontrack = (e) => {
    if (e.track.kind === 'audio') return addSound(e.track);
    // as outras faixas de vídeo são as vagas do "Espalhar telas", que o celular não usa
    const videos = me.getTransceivers().filter((t) => t.receiver.track?.kind === 'video');
    if (videos.indexOf(e.transceiver) !== 0) return;
    video.srcObject = new MediaStream([e.track]);
    try { e.receiver.jitterBufferTarget = 0; } catch {}
    video.play().catch(() => {});
  };
  me.ondatachannel = (e) => {
    ch[e.channel.label] = e.channel;
    if (e.channel.label === 'ctl') e.channel.onmessage = onCtl;
    e.channel.onopen = ready;
    ready();
  };
  me.onconnectionstatechange = () => {
    if (rtc !== me) return;
    if (me.connectionState === 'connected') ready();
    if (me.connectionState === 'failed') lost();
  };
  await me.setRemoteDescription({ type: 'offer', sdp });
  await me.setLocalDescription(await me.createAnswer());
  if (rtc === me) sendWs({ type: 'answer', sdp: boost(me.localDescription.sdp) });
}

function ready() {
  if (live || rtc?.connectionState !== 'connected' || ch.input?.readyState !== 'open' || ch.ctl?.readyState !== 'open') return;
  live = true;
  retries = 0;
  page('viewer');
  sendCtl({ t: 'pause', on: document.hidden });
  if (quality !== 'motion') sendCtl({ t: 'quality', mode: quality });
  layout();
  if (!store.get('helped', false)) { store.set('helped', true); show('#helpBox', true); }
}

// indo para o fundo o PC para de mandar vídeo; na volta, se o iOS cortou a rede, reconecta
document.addEventListener('visibilitychange', () => {
  if (!live) { if (!document.hidden) loadPcs(); return; }
  releaseAll();
  sendCtl({ t: 'pause', on: document.hidden });
  if (document.hidden) return;
  video.play().catch(() => {});
  const me = rtc;
  setTimeout(() => {
    if (rtc === me && live && !document.hidden && me.connectionState !== 'connected') lost();
  }, 3000);
});
window.addEventListener('pagehide', releaseAll);

// ---------------------------------------------------------------- mensagens do PC
const sendCtl = (o) => { if (ch.ctl?.readyState === 'open') ch.ctl.send(JSON.stringify(o)); };
let clipText = '';
let adminAt = 0;
function onCtl(e) {
  let m;
  try { m = JSON.parse(e.data); } catch { return; }
  if (m.t === 'screens') fillScreens(m.screens, m.current);
  if (m.t === 'clip' && typeof m.text === 'string') { clipText = m.text; $('#clip').disabled = !clipText; }
  // o PC repete este aviso a cada 2 s enquanto a janela de administrador estiver na frente
  if (m.t === 'admin' && m.on && Date.now() - adminAt > 15_000) {
    adminAt = Date.now();
    toast('A janela da frente no PC está como administrador, e o Windows não deixa controlá-la daqui.', 6000);
  }
}
function fillScreens(list, current) {
  const sel = $('#screens');
  sel.textContent = '';
  for (const s of list || []) sel.append(new Option(s.label, s.sourceId, false, s.sourceId === current));
  show('#screensRow', (list || []).length > 1);
}
$('#screens').onchange = (e) => { releaseAll(); sendCtl({ t: 'screen', sourceId: e.target.value }); show('#menu', false); };

// o iOS só toca som depois de um toque da pessoa, por isso começa desligado
let soundOn = false;
function addSound(track) {
  $('#sound')?.remove();
  const a = document.createElement('audio');
  a.id = 'sound';
  a.srcObject = new MediaStream([track]);
  a.muted = !soundOn;
  document.body.append(a);
  if (soundOn) a.play().catch(() => setSound(false));
}
function setSound(on) {
  soundOn = on;
  $('#audio').textContent = on ? 'Som: ligado' : 'Som: desligado';
  const a = $('#sound');
  if (!a) return;
  a.muted = !on;
  if (on) a.play().catch(() => {}); else a.pause();
}
$('#audio').onclick = () => {
  if (!$('#sound')) return toast('Este PC não transmite som (só o Windows transmite).');
  setSound(!soundOn);
};

let quality = 'motion';
$('#quality').onclick = (e) => {
  quality = quality === 'motion' ? 'detail' : 'motion';
  e.target.textContent = quality === 'motion' ? 'Imagem: fluida' : 'Imagem: nítida';
  sendCtl({ t: 'quality', mode: quality });
};

// navigator.clipboard só existe em https; o jeito antigo funciona em http, dentro de um toque
$('#clip').onclick = () => {
  const t = document.createElement('textarea');
  t.value = clipText;
  t.readOnly = true;
  document.body.append(t);
  t.select();
  t.setSelectionRange(0, clipText.length);
  const ok = document.execCommand('copy');
  t.remove();
  show('#menu', false);
  toast(ok ? 'Texto copiado no celular.' : 'O navegador não deixou copiar.');
};

// ---------------------------------------------------------------- imagem: zoom e posição
let zoom = 1;
let pan = { x: 0, y: 0 };       // canto da imagem dentro do palco
let cur = { x: 0.5, y: 0.5 };   // a seta, de 0 a 1 na tela do PC
let size = { w: 0, h: 0, W: 0, H: 0 }; // imagem ampliada (w, h) e palco (W, H)

function layout() {
  const W = stage.clientWidth, H = stage.clientHeight;
  const vw = video.videoWidth || 1920, vh = video.videoHeight || 1080;
  const fit = Math.min(W / vw, H / vh);
  size = { W, H, w: vw * fit * zoom, h: vh * fit * zoom };
  // menor que o palco: no centro; maior: sem deixar sobra nas bordas
  const place = (p, big, box) => (big <= box ? (box - big) / 2 : Math.min(0, Math.max(box - big, p)));
  pan = { x: place(pan.x, size.w, W), y: place(pan.y, size.h, H) };
  video.style.width = `${size.w}px`;
  video.style.height = `${size.h}px`;
  video.style.transform = `translate(${pan.x}px, ${pan.y}px)`;
  $('#cursor').style.transform = `translate(${pan.x + cur.x * size.w}px, ${pan.y + cur.y * size.h}px)`;
  show('#fit', zoom > 1.01);
}
// anda com a imagem ampliada para a seta não sair de vista
function follow() {
  const mx = size.W * 0.18, my = size.H * 0.18;
  const sx = pan.x + cur.x * size.w, sy = pan.y + cur.y * size.h;
  pan.x += Math.max(0, mx - sx) - Math.max(0, sx - (size.W - mx));
  pan.y += Math.max(0, my - sy) - Math.max(0, sy - (size.H - my));
  layout();
}
function zoomAt(z, x, y) {
  z = Math.min(8, Math.max(1, z));
  const k = z / zoom;
  pan = { x: x - (x - pan.x) * k, y: y - (y - pan.y) * k };
  zoom = z;
  layout();
}
$('#fit').onclick = () => { zoom = 1; layout(); };
video.addEventListener('resize', layout);
video.addEventListener('loadedmetadata', layout);
new ResizeObserver(() => { if (live) { layout(); if (mode === 'pad') follow(); } }).observe(stage);

// o teclado do iPhone cobre a página: o visualViewport diz quanto sobrou
function onViewport() {
  const v = window.visualViewport;
  if (!v) return;
  $('#viewer').style.setProperty('--height', `${v.height}px`);
  $('#viewer').style.setProperty('--top', `${v.offsetTop}px`);
}
window.visualViewport?.addEventListener('resize', onViewport);
window.visualViewport?.addEventListener('scroll', onViewport);
onViewport();

// ---------------------------------------------------------------- mouse
// "q" é o número de sequência que deixa o PC descartar movimento atrasado (ver src/input/input-worker.js)
let seq = 0;
const sendIn = (o) => {
  if (ch.input?.readyState !== 'open') return;
  flushMove();
  ch.input.send(JSON.stringify({ ...o, q: ++seq }));
};
// no máximo um movimento por quadro, sempre o mais novo
let moveFrame = 0;
function flushMove() {
  if (!moveFrame) return;
  cancelAnimationFrame(moveFrame);
  moveFrame = 0;
  const c = ch.move?.readyState === 'open' ? ch.move : ch.input;
  if (c?.readyState === 'open') c.send(JSON.stringify({ t: 'm', ...cur, q: ++seq }));
}
const queueMove = () => { moveFrame ||= requestAnimationFrame(flushMove); };

function setCursor(x, y) {
  const c = (v) => Math.min(1, Math.max(0, v));
  cur = { x: c(x), y: c(y) };
  if (mode === 'pad') follow(); else layout();
  queueMove();
}
const cursorAt = (p) => setCursor((p.x - pan.x) / size.w, (p.y - pan.y) / size.h);

const buttons = new Set();
function button(b, down) {
  if (down === buttons.has(b)) return;
  if (down) { modsDown(); buttons.add(b); } else buttons.delete(b);
  sendIn({ t: 'b', b, d: down, ...cur });
  if (!down) modsUp();
}
const click = (b) => { button(b, true); button(b, false); };

let wheel = { x: 0, y: 0 };
function scroll(dx, dy) {
  // o conteúdo acompanha o dedo, como no iPhone
  wheel.x -= dx * 3;
  wheel.y += dy * 3;
  const x = Math.trunc(wheel.x), y = Math.trunc(wheel.y);
  if (!x && !y) return;
  wheel.x -= x;
  wheel.y -= y;
  sendIn({ t: 'w', x, y });
}

// ---------------------------------------------------------------- gestos
let mode = store.get('mode', 'pad'); // 'pad' = touchpad · 'touch' = toque direto
function renderMode() {
  $('#mode').textContent = mode === 'pad' ? 'Touchpad' : 'Toque';
  $('#cursor').style.display = mode === 'pad' ? '' : 'none';
}
$('#mode').onclick = () => {
  mode = mode === 'pad' ? 'touch' : 'pad';
  store.set('mode', mode);
  renderMode();
  if (mode === 'pad') follow();
  toast(mode === 'pad' ? 'Touchpad: deslize para mover a seta, toque para clicar.' : 'Toque: toque direto no que quer clicar.');
};
renderMode();

const TAP_MS = 280, HOLD_MS = 480, SLOP = 9;
let g = null;         // gesto em andamento
let tapTimer = null;  // toque dado: o botão fica apertado um instante, esperando um possível "toque e arraste"
let tapAt = null;

const pts = (e) => {
  const r = stage.getBoundingClientRect();
  return [...e.targetTouches].map((t) => ({ x: t.clientX - r.left, y: t.clientY - r.top }));
};
const mid = (p) => ({ x: (p[0].x + p[1].x) / 2, y: (p[0].y + p[1].y) / 2 });
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

function endTap() {
  if (!tapTimer) return false;
  clearTimeout(tapTimer);
  tapTimer = null;
  button(0, false);
  return true;
}

stage.addEventListener('touchstart', (e) => {
  e.preventDefault();
  if (video.paused) video.play().catch(() => {}); // modo pouca energia: o iOS só toca depois de um toque
  show('#menu', false);
  const p = pts(e);
  if (p.length === 1) {
    g = { fingers: 1, start: p[0], last: p[0], at: e.timeStamp, moved: false, again: false };
    if (tapTimer) {
      // segundo toque logo depois do primeiro: se deslizar, arrasta (o botão ainda está apertado)
      if (dist(p[0], tapAt) < 40) { clearTimeout(tapTimer); tapTimer = null; g.again = true; } else endTap();
    }
    if (!g.again) {
      const me = g;
      g.hold = setTimeout(() => {
        if (g !== me || me.moved) return;
        me.done = true;
        if (mode === 'touch') cursorAt(me.start);
        click(2);
      }, HOLD_MS);
    }
    return;
  }
  clearTimeout(g?.hold);
  endTap();
  if (p.length === 2) {
    button(0, false);
    const quick = !g || (!g.moved && !g.done);
    g = { fingers: 2, mid: mid(p), start: mid(p), span: dist(...p), firstSpan: dist(...p), at: g?.at ?? e.timeStamp, moved: !quick, first: g?.start || p[0] };
  } else if (g) g.done = true; // três dedos: nada
}, { passive: false });

stage.addEventListener('touchmove', (e) => {
  e.preventDefault();
  if (!g || g.done) return;
  const p = pts(e);
  if (g.fingers === 1 && p.length === 1) {
    const dt = Math.max(1, e.timeStamp - (g.lastAt || g.at));
    const dx = p[0].x - g.last.x, dy = p[0].y - g.last.y;
    if (!g.moved) {
      if (dist(p[0], g.start) < SLOP) return;
      g.moved = true;
      clearTimeout(g.hold);
    }
    g.last = p[0];
    g.lastAt = e.timeStamp;
    if (mode === 'touch') {
      if (g.again) return cursorAt(p[0]);
      if (!g.placed) { g.placed = true; cursorAt(g.start); } // a roda age na janela embaixo da seta
      return scroll(dx, dy);
    }
    // devagar é preciso, rápido atravessa a tela
    const k = Math.min(2.6, 0.7 + (Math.hypot(dx, dy) / dt) * 1.1);
    setCursor(cur.x + (dx * k) / size.w, cur.y + (dy * k) / size.h);
    return;
  }
  if (g.fingers === 2 && p.length === 2) {
    const m = mid(p), span = dist(...p);
    if (!g.kind) {
      const spread = Math.abs(span - g.firstSpan), slide = dist(m, g.start);
      if (spread > 18 && spread > slide) g.kind = 'zoom';
      else if (slide > SLOP) g.kind = mode === 'touch' && zoom > 1.01 ? 'pan' : 'scroll';
      else return;
      g.moved = true;
      g.mid = m;
      g.span = span;
      return;
    }
    const dx = m.x - g.mid.x, dy = m.y - g.mid.y;
    if (g.kind === 'scroll') scroll(dx, dy);
    else {
      pan.x += dx;
      pan.y += dy;
      if (g.kind === 'zoom') zoomAt((zoom * span) / Math.max(20, g.span), m.x, m.y); else layout();
    }
    g.mid = m;
    g.span = span;
  }
}, { passive: false });

function onTouchEnd(e) {
  e.preventDefault();
  if (!g) return;
  if (g.fingers === 2) {
    if (e.touches.length) return; // espera os dois dedos saírem
    if (!g.moved && !g.done && e.timeStamp - g.at < TAP_MS * 1.5) {
      if (mode === 'touch') cursorAt(g.first);
      click(2);
    }
    // a seta pode ter ficado fora de vista depois do zoom: volta para o centro do que se vê
    if (g.kind === 'zoom' && mode === 'pad') {
      const sx = pan.x + cur.x * size.w, sy = pan.y + cur.y * size.h;
      if (sx < 0 || sy < 0 || sx > size.W || sy > size.H) cursorAt({ x: size.W / 2, y: size.H / 2 });
    }
    g = null;
    return;
  }
  clearTimeout(g.hold);
  const me = g;
  if (e.touches.length) return;
  g = null;
  if (me.again) {
    button(0, false);
    if (!me.moved) click(0); // dois toques parados: clique duplo
    return;
  }
  if (me.moved || me.done) return;
  if (mode === 'touch') cursorAt(me.start);
  button(0, true);
  tapAt = me.start;
  tapTimer = setTimeout(endTap, 170);
}
stage.addEventListener('touchend', onTouchEnd, { passive: false });
stage.addEventListener('touchcancel', () => { clearTimeout(g?.hold); g = null; releaseAll(); });
// o Safari tem o próprio zoom por pinça, que ignora o user-scalable
for (const ev of ['gesturestart', 'gesturechange', 'contextmenu']) document.addEventListener(ev, (e) => e.preventDefault());

// ---------------------------------------------------------------- teclado
const mods = new Set(); // Ctrl/Shift/Alt/Win tocados: valem para a próxima tecla ou clique
let modsHeld = [];
function renderMods() {
  for (const b of document.querySelectorAll('[data-mod]')) b.classList.toggle('on', mods.has(b.dataset.mod));
}
function modsDown() {
  if (modsHeld.length) return;
  modsHeld = [...mods];
  mods.clear();
  renderMods();
  for (const c of modsHeld) sendIn({ t: 'k', c, d: true });
}
function modsUp() {
  for (const c of modsHeld.reverse()) sendIn({ t: 'k', c, d: false });
  modsHeld = [];
}
function press(code) {
  modsDown();
  sendIn({ t: 'k', c: code, d: true });
  sendIn({ t: 'k', c: code, d: false });
  modsUp();
}
function releaseAll() {
  clearTimeout(tapTimer);
  tapTimer = null;
  for (const b of [...buttons]) button(b, false);
  modsUp();
  mods.clear();
  renderMods();
}

const codeOf = (c) => (/^[a-z]$/i.test(c) ? 'Key' + c.toUpperCase() : /^\d$/.test(c) ? 'Digit' + c
  : { ' ': 'Space', '\n': 'Enter', '\t': 'Tab', '-': 'Minus', '=': 'Equal', ',': 'Comma', '.': 'Period' }[c]);

function typeText(s) {
  // o iOS troca aspas e travessões pelos "bonitos", que estragam comando e senha
  s = s.replace(/[“”]/g, '"').replace(/[‘’]/g, "'").replace(/—/g, '--').replace(/\u00a0/g, ' ');
  // com Ctrl/Alt/Win tocado, a próxima letra vira atalho (precisa ser tecla, não texto)
  if (mods.size && s) {
    const c = String.fromCodePoint(s.codePointAt(0));
    const code = codeOf(c);
    if (code) { press(code); s = s.slice(c.length); }
  }
  if (!s) return;
  if (!canType) return toast('Atualize o Hyperdesk nesse PC para digitar pelo celular.');
  const chars = Array.from(s);
  for (let i = 0; i < chars.length; i += 500) sendIn({ t: 'x', x: chars.slice(i, i + 500).join('') });
}

// O teclado do celular não manda teclas, só muda o texto do campo (corretor, ditado e acentos trocam o
// que já estava lá). Então comparamos antes e depois: o que sumiu vira Backspace, o que apareceu é digitado.
// Os espaços no começo existem para o Backspace ter o que apagar com o campo "vazio".
const PAD = ' '.repeat(40);
let before = PAD;
function resetTyping() {
  typing.value = before = PAD;
  typing.setSelectionRange(PAD.length, PAD.length);
}
let composing = false;
function syncTyping() {
  const a = Array.from(before), b = Array.from(typing.value);
  let same = 0;
  while (same < a.length && same < b.length && a[same] === b[same]) same++;
  for (let i = same; i < a.length; i++) press('Backspace');
  typeText(b.slice(same).join(''));
  before = typing.value;
  if (!composing && (before.length < 10 || before.length > 400 || before.endsWith('\n'))) resetTyping();
}
typing.addEventListener('compositionstart', () => { composing = true; });
typing.addEventListener('compositionend', () => { composing = false; syncTyping(); });
typing.addEventListener('input', syncTyping);
typing.addEventListener('focus', () => { document.body.classList.add('kb-open'); show('#keys', true); $('#kb').classList.add('on'); resetTyping(); });
typing.addEventListener('blur', () => { document.body.classList.remove('kb-open'); show('#keys', false); $('#kb').classList.remove('on'); });

// teclado de verdade ligado ao iPhone/iPad: as teclas que não escrevem texto e os atalhos
typing.addEventListener('keydown', (e) => {
  const special = /^(Escape|Tab|Arrow\w+|Home|End|Page\w+|Delete|F\d+)$/.test(e.code);
  const combo = (e.ctrlKey || e.altKey || e.metaKey) && /^(Key|Digit|Space|Enter|Backspace)/.test(e.code);
  if (!special && !combo) return;
  if (combo && e.altKey && !e.ctrlKey && !e.metaKey) return; // Option escreve símbolos no iOS
  e.preventDefault();
  if (e.ctrlKey) mods.add('ControlLeft');
  if (e.metaKey) mods.add('ControlLeft'); // Cmd+C no iPad é o Ctrl+C do PC
  if (e.shiftKey) mods.add('ShiftLeft');
  if (e.altKey) mods.add('AltLeft');
  press(e.code);
});

// ---------------------------------------------------------------- botões
// não tira o foco do campo de texto (o teclado fecharia)
for (const b of document.querySelectorAll('#keys button, #bar button')) b.addEventListener('mousedown', (e) => e.preventDefault());
$('#kb').onclick = () => {
  show('#menu', false);
  if (document.activeElement === typing) typing.blur(); else typing.focus({ preventScroll: true });
};
$('#more').onclick = () => { typing.blur(); show('#menu', $('#menu').classList.contains('hidden')); };
for (const b of document.querySelectorAll('[data-key]')) b.onclick = () => press(b.dataset.key);
for (const b of document.querySelectorAll('[data-mod]')) {
  b.onclick = () => {
    const c = b.dataset.mod;
    // segundo toque: aperta a tecla sozinha (Win abre o menu Iniciar)
    if (mods.delete(c)) press(c); else mods.add(c);
    renderMods();
  };
}
for (const b of document.querySelectorAll('[data-combo]')) {
  b.onclick = () => {
    const codes = b.dataset.combo.split('+');
    for (const c of codes) sendIn({ t: 'k', c, d: true });
    for (const c of codes.reverse()) sendIn({ t: 'k', c, d: false });
    show('#menu', false);
  };
}
$('#help').onclick = () => { show('#menu', false); show('#helpBox', true); };
$('#helpClose').onclick = () => show('#helpBox', false);

// ---------------------------------------------------------------- início
const standalone = navigator.standalone || matchMedia('(display-mode: standalone)').matches;
show('#installTip', !standalone && /iPhone|iPad|Macintosh/.test(navigator.userAgent));
page('home');
const fromQr = /^#codigo=(\d{6})$/.exec(location.hash);
if (location.hash) history.replaceState(null, '', location.pathname); // o código não fica no endereço nem no atalho
if (fromQr) open({ ...here, name: '' }, fromQr[1]);
