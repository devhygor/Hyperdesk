'use strict';
// Lado controlador: recebe o vídeo do outro PC e manda mouse/teclado pelo canal de dados.
const api = window.hmd;
const $ = (s) => document.querySelector(s);
const video = $('#v');
const stage = $('#stage');

let params = null;
let ws = null;
let link = null;         // entrada segura e mensagens seladas (src/pake/pake.js)
let legacy = false;      // o outro PC é de versão antiga e a pessoa aceitou conectar assim mesmo
let pc = null;
let input = null;
let moveCh = null; // canal sem ordem e sem reenvio, só para o movimento do mouse (outro PC numa versão antiga não tem)
let ctl = null;
let hostInfo = null;
let ended = false;
let lastFailed = false;
let triedSaved = false;
let triedAuto = false;
let usingSaved = false;
let pendingKey = null;   // chave derivada da última tentativa (para "lembrar")
let rememberAsked = false;
let connectedOnce = false;

const pressedKeys = new Set();
const pressedButtons = new Set();

const REASONS = {
  busy: 'Esse PC já está sendo controlado por outra pessoa.',
  disabled: 'Esse PC está com as conexões desligadas.',
  locked: 'Muitas tentativas erradas. Espere 5 minutos e tente de novo.',
  noscreen: 'O outro PC não encontrou nenhuma tela para mostrar.',
  capture: 'O outro PC não conseguiu capturar a tela.',
  old: 'O outro PC está com uma versão mais nova do Hyperdesk. Atualize este PC para conectar.',
};

// ---------------------------------------------------------------- utilidades
const hex = (u8) => [...u8].map((b) => b.toString(16).padStart(2, '0')).join('');
const unhex = (h) => new Uint8Array(h.match(/../g).map((x) => parseInt(x, 16)));
function normalizeSecret(s) {
  s = String(s ?? '').trim();
  return /^[\d\s]+$/.test(s) ? s.replace(/\s+/g, '') : s;
}
async function derive(secret, saltHex, iter) {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(normalizeSecret(secret)), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: unhex(saltHex), iterations: iter }, base, 256);
  return new Uint8Array(bits);
}
async function sendProof(key, via) {
  if (!legacy) return link.prove(key, via, params.myName);
  const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(hostInfo.nonce));
  send({ type: 'auth', proof: hex(new Uint8Array(sig)), name: params.myName });
}
const send = (m) => link?.send(m);
// Toda mensagem de mouse/teclado leva um número de sequência ("q"): o outro lado descarta movimento
// que chegar depois de um mais novo (o canal de movimento não garante ordem).
let seq = 0;
const sendIn = (o) => {
  if (input?.readyState !== 'open') return;
  // movimento ainda guardado sai antes (roda e teclado agem onde a seta está)
  if (pendingMove) { const p = pendingMove; pendingMove = null; sendMove(p, true); }
  o.q = ++seq;
  input.send(JSON.stringify(o));
};
// Movimento: vai pelo canal rápido quando existe. Se a rede estiver engasgada (muita coisa esperando
// para sair), guarda só a posição mais recente em vez de empilhar todas e a seta "correr atrás" depois.
let pendingMove = null;
let moveTimer = null;
function sendMove(o, force) {
  const ch = moveCh?.readyState === 'open' ? moveCh : input;
  if (ch?.readyState !== 'open') return;
  if (!force && ch.bufferedAmount > 4096) {
    pendingMove = o;
    if (!moveTimer) moveTimer = setTimeout(() => { moveTimer = null; const p = pendingMove; pendingMove = null; if (p) sendMove(p); }, 8);
    return;
  }
  pendingMove = null;
  o.q = ++seq;
  ch.send(JSON.stringify(o));
}
const sendCtl = (o) => { if (ctl?.readyState === 'open') ctl.send(JSON.stringify(o)); };

// ---------------------------------------------------------------- telas de status
function status(text, { spinner = true, closable = false } = {}) {
  $('#overlay').classList.remove('hidden');
  $('#authForm').classList.add('hidden');
  $('#oldCard').classList.add('hidden');
  $('#statusCard').classList.remove('hidden');
  $('#statusText').textContent = text;
  $('#spinner').classList.toggle('hidden', !spinner);
  $('#statusClose').classList.toggle('hidden', !closable);
}
function hideOverlay() { $('#overlay').classList.add('hidden'); }
function fail(text) {
  if (ended) return;
  ended = true;
  $('#dot').className = 'dot bad';
  api.send('hmd:viewer-state', 'bad');
  releaseAll();
  status(text, { spinner: false, closable: true });
  try { pc?.close(); } catch {}
  try { ws?.close(); } catch {}
}
$('#statusClose').onclick = () => api.send('hmd:viewer-close');

function askSecret() {
  $('#overlay').classList.remove('hidden');
  $('#statusCard').classList.add('hidden');
  $('#authForm').classList.remove('hidden');
  $('#authTitle').textContent = `Acessar ${hostInfo.hostName}`;
  $('#authError').classList.toggle('hidden', !lastFailed);
  $('#authGo').disabled = false;
  $('#secret').value = '';
  setTimeout(() => $('#secret').focus(), 30);
}
$('#authCancel').onclick = () => api.send('hmd:viewer-close');
$('#authForm').onsubmit = async (e) => {
  e.preventDefault();
  const secret = $('#secret').value;
  if (!secret.trim()) return;
  $('#authGo').disabled = true;
  rememberAsked = $('#remember').checked;
  status('Verificando…');
  pendingKey = await derive(secret, hostInfo.salt, hostInfo.iter);
  await sendProof(pendingKey, Pake.viaOf(secret));
};

// O outro PC respondeu como versão antiga. Se ele já entrou com a proteção nova antes, isso é sinal de alguém
// na rede se passando por ele para receber a prova antiga (que dá para quebrar): não deixa seguir
async function onOldHost(m) {
  if (await api.invoke('hmd:is-secure-host', m.hostId)) {
    return fail('Este PC já usou a conexão segura antes e agora respondeu como uma versão antiga. Alguém na rede pode estar se passando por ele. Confira a versão do Hyperdesk lá.');
  }
  $('#statusCard').classList.add('hidden');
  $('#oldCard').classList.remove('hidden');
  $('#oldGo').onclick = () => {
    link.acceptLegacy();
    legacy = true;
    status('Conectando…');
    queue(() => onMsg(m));
  };
}
$('#oldCancel').onclick = () => api.send('hmd:viewer-close');

// ---------------------------------------------------------------- sinalização
function connect() {
  status(`Conectando a ${params.name || params.host}…`);
  const host = params.host.includes(':') ? `[${params.host}]` : params.host;
  ws = new WebSocket(`ws://${host}:${params.port}/?v=${Pake.VERSION}`);
  link = new Pake.Client((raw) => { if (ws.readyState === 1) ws.send(raw); });
  ws.onmessage = (e) => queue(async () => {
    if (ended) return;
    let m;
    try { m = link.receive(e.data); } catch (err) {
      api.send('hmd:log', 'conexão recusada:', err.message);
      return fail('A resposta não veio do PC certo ou foi alterada no caminho. A conexão foi encerrada por segurança.');
    }
    if (m) await onMsg(m);
  });
  ws.onclose = () => {
    if (ended) return;
    fail(connectedOnce ? 'A conexão foi encerrada pelo outro PC.' : `Não foi possível conectar a ${params.host}:${params.port}. O Hyperdesk está aberto lá e o firewall liberou?`);
  };
}

let chain = Promise.resolve();
const queue = (fn) => { chain = chain.then(fn).catch((e) => console.error(e)); };

async function onMsg(m) {
  switch (m.type) {
    case 'challenge': // versão antiga
      if (!legacy) return onOldHost(m);
    // falls through
    case 'hello': {
      hostInfo = m;
      $('#peer').textContent = m.hostName;
      if (!triedSaved) {
        triedSaved = true;
        const saved = await api.invoke('hmd:get-saved-key', m.hostId, m.salt);
        if (saved) { usingSaved = true; pendingKey = unhex(saved); status('Entrando com a senha salva…'); return sendProof(pendingKey, 'password'); }
      }
      if (params.autoSecret && !triedAuto) {
        triedAuto = true;
        pendingKey = await derive(params.autoSecret, m.salt, m.iter);
        return sendProof(pendingKey, Pake.viaOf(params.autoSecret));
      }
      askSecret();
      break;
    }
    case 'auth-fail':
      if (usingSaved) { usingSaved = false; await api.invoke('hmd:forget-key', hostInfo.hostId); }
      lastFailed = true;
      break;
    case 'auth-ok':
      connectedOnce = true;
      if (m.via === 'password' && rememberAsked && pendingKey && !usingSaved) {
        api.invoke('hmd:save-key', hostInfo.hostId, hostInfo.salt, hex(pendingKey), hostInfo.hostName);
      }
      api.invoke('hmd:viewer-connected', { hostId: hostInfo.hostId, hostName: hostInfo.hostName, secure: link.secure });
      remoteCanVirtual = !!m.canVirtual;
      fillScreens(m.screens, m.current);
      status('Abrindo a tela…');
      break;
    case 'error':
      fail(REASONS[m.reason] || 'O outro PC recusou a conexão.');
      break;
    case 'offer':
      await onOffer(m.sdp);
      break;
    case 'ice':
      if (pc && m.candidate) { try { await pc.addIceCandidate(m.candidate); } catch {} }
      break;
  }
}

// Tira o som do grupo de sincronia do vídeo. Com os dois no mesmo stream (msid), o WebRTC segura o
// vídeo para ficar junto do som ("lip sync"); entre dois PCs os relógios de áudio derivam e esse
// atraso foi crescendo até ~2,5 s no notebook. Num acesso remoto, o vídeo tem que sair na hora.
// (Feito aqui no lado que recebe para valer também com o outro PC numa versão antiga.)
function unsyncAudio(sdp) {
  let inAudio = false;
  return sdp.split('\r\n').map((l) => {
    if (l.startsWith('m=')) inAudio = l.startsWith('m=audio');
    if (!inAudio) return l;
    if (l.startsWith('a=msid:')) return l.replace(/^a=msid:\S+/, 'a=msid:hmd-som');
    return l.replace(/^(a=ssrc:\d+ msid:)\S+/, '$1hmd-som');
  }).join('\r\n');
}

// a resposta pede ao outro lado para já começar com taxa alta (rede local aguenta)
function boost(sdp) {
  let inVideo = false;
  return sdp.split('\r\n').map((l) => {
    if (l.startsWith('m=')) inVideo = l.startsWith('m=video');
    if (inVideo && l.startsWith('a=fmtp:') && !l.includes('apt=')) {
      // mínimo baixo: com 2 Mb/s de piso, num Wi-Fi fraco o WebRTC não podia baixar a taxa e os
      // quadros iam se acumulando na fila da rede (atraso crescente, o "lagadão" de vez em quando)
      return l + ';x-google-start-bitrate=8000;x-google-min-bitrate=300;x-google-max-bitrate=40000';
    }
    return l;
  }).join('\r\n');
}

async function onOffer(sdp) {
  try { pc?.close(); } catch {}
  moveCh = null;
  closeExtras();
  extraTracks.clear();
  pc = new RTCPeerConnection({ iceServers: [] });
  pc.onicecandidate = (e) => { if (e.candidate) send({ type: 'ice', candidate: e.candidate.toJSON() }); };
  pc.ontrack = (e) => {
    // a ordem das faixas de vídeo é a ordem das vagas do outro lado: 0 = tela principal, 1.. = extras
    const slot = e.track.kind === 'video'
      ? pc.getTransceivers().filter((t) => t.receiver.track?.kind === 'video').indexOf(e.transceiver) : 0;
    if (slot > 0) { extraTracks.set(slot, e.track); refreshSpreadButton(); return; }
    if (!video.srcObject) video.srcObject = new MediaStream([e.track]);
    else if (!video.srcObject.getTracks().includes(e.track)) video.srcObject.addTrack(e.track);
    try { e.receiver.playoutDelayHint = 0; } catch {}
    try { e.receiver.jitterBufferTarget = 0; } catch {}
  };
  pc.ondatachannel = (e) => {
    if (e.channel.label === 'input') input = e.channel;
    if (e.channel.label === 'move') { moveCh = e.channel; return; }
    if (e.channel.label === 'video') { e.channel.binaryType = 'arraybuffer'; e.channel.onmessage = onEngineData; return; }
    if (e.channel.label === 'ctl') {
      ctl = e.channel;
      ctl.onmessage = onCtl;
      ctl.addEventListener('open', () => { pausedSent = null; applyTabVisibility(); restoreEncoder(); });
    }
    e.channel.onopen = maybeReady;
  };
  pc.onconnectionstatechange = () => {
    const s = pc.connectionState;
    if (s === 'connected') { $('#dot').className = 'dot ok'; maybeReady(); }
    else if (s === 'disconnected') { $('#dot').className = 'dot'; }
    else if (s === 'failed') fail('A conexão de vídeo caiu.');
  };
  await pc.setRemoteDescription({ type: 'offer', sdp: unsyncAudio(sdp) });
  const ans = await pc.createAnswer();
  ans.sdp = boost(ans.sdp);
  await pc.setLocalDescription(ans);
  send({ type: 'answer', sdp: pc.localDescription.sdp });
}

let readyDone = false;
function maybeReady() {
  if (readyDone || pc?.connectionState !== 'connected' || input?.readyState !== 'open') return;
  readyDone = true;
  hideOverlay();
  startStats();
  flashBar();
  if (params.testInput) {
    // teste automático (só em desenvolvimento): leva o mouse do outro PC para o centro da tela
    setTimeout(() => { sendIn({ t: 'm', x: 0.5, y: 0.5 }); api.send('hmd:log', 'teste: mouse enviado para o centro'); }, 1500);
  }
}

function onCtl(e) {
  let m;
  try { m = JSON.parse(e.data); } catch { return; }
  if (m.t === 'clip' && typeof m.text === 'string') api.send('hmd:viewer-clip', m.text);
  if (m.t === 'engine') onEngineState(m);
  if (m.t === 'xfer') api.send('hmd:viewer-xfer', { key: m.key, id: m.id });
  if (m.t === 'screens') {
    if ('canVirtual' in m) remoteCanVirtual = !!m.canVirtual;
    fillScreens(m.screens, m.current);
    // a segunda tela pedida ao outro PC apareceu: espalha agora
    if (waitingVirtual && realScreens().length > 1) { waitingVirtual = false; clearTimeout(virtualTimer); toggleSpread(); }
  }
  if (m.t === 'virtual' && m.ok === false) {
    waitingVirtual = false;
    clearTimeout(virtualTimer);
    spreadNote(`Não deu para criar a 2ª tela no outro PC: ${m.error || 'erro desconhecido'}`);
  }
  if (m.t === 'sstats') { senderStats = { ...m, at: Date.now() }; showEncoder(); }
  if (m.t === 'admin') showAdminNote(!!m.on, String(m.name || ''));
  // Linux: a pessoa pode escolher outra tela no portal; o outro lado avisa qual ficou em cada vaga
  if (m.t === 'extra-screen') { const x = extraWins.get(m.slot); if (x) x.sourceId = m.sourceId; }
}
// o outro PC avisa (e repete a cada 2 s) quando a janela da frente é de administrador: o Windows
// descarta o mouse e o teclado enviados a ela, então aqui parece que travou
let adminTimer = null;
function showAdminNote(on, name) {
  const el = $('#adminNote');
  clearTimeout(adminTimer);
  if (!on) { el.classList.add('hidden'); return; }
  const prog = name && name !== '?' ? `«${name}»` : 'uma janela';
  el.textContent = `No outro PC, ${prog} está aberta como administrador e o Windows não deixa o Hyperdesk ` +
    'controlá-la. Clique em outra janela para continuar, ou use essa janela direto no outro PC.';
  el.classList.remove('hidden');
  adminTimer = setTimeout(() => el.classList.add('hidden'), 5000);
}
api.on('hmd:clip-local', (text) => sendCtl({ t: 'clip', text }));

// ---------------------------------------------------------------- imagens e arquivos
// quem transfere é o processo principal; aqui só o andamento, embaixo da tela
let xferTimer = null;
function showXfer(text, hideAfter) {
  const el = $('#xfer');
  clearTimeout(xferTimer);
  el.textContent = text;
  el.classList.remove('hidden');
  if (hideAfter) xferTimer = setTimeout(() => el.classList.add('hidden'), hideAfter);
}
const size = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.ceil(n / 1e3)} KB`);
api.on('hmd:xfer', (p) => {
  if (p.error) return showXfer(`Não deu para transferir: ${p.error}`, 8000);
  if (p.received === 'drop') return showXfer('Arquivos recebidos na pasta Downloads\\Hyperdesk deste PC.', 4000);
  if (p.received) return showXfer('Chegou do outro PC: já dá para colar (Ctrl+V).', 3000);
  const what = p.dir === 'send' ? 'Enviando' : 'Recebendo';
  if (!p.end) return showXfer(`${what} ${p.total ? Math.floor((p.done / p.total) * 100) : 100}% de ${size(p.total)}…`);
  if (p.dir === 'send') showXfer(p.done >= p.total ? `Enviado (${size(p.total)}).` : 'Envio interrompido.', 3000);
});

// ---------------------------------------------------------------- imagem nítida (motor próprio, experimental)
// O outro PC manda H.264 4:4:4 pelo canal "video"; aqui decodifica (no processador: a placa não lê
// 4:4:4) e desenha num canvas por cima do vídeo normal, que fica parado enquanto isso.
const canvas = $('#nitida');
const paint = canvas.getContext('2d', { desynchronized: true });
let engineOn = false;      // o outro PC está mandando
let engineWanted = false;  // o botão está ligado
let decoder = null;
let parts = [];
let needKey = true;
let engineCount = { frames: 0, bytes: 0, ms: 0 };
const sentAt = new Map();

function closeDecoder() {
  try { decoder?.close(); } catch {}
  decoder = null;
  parts = [];
  sentAt.clear();
}
function setEngineOn(on) {
  engineOn = on;
  if (!on) closeDecoder();
  canvas.classList.toggle('hidden', !on);
}
function onEngineState(m) {
  $('#engine').classList.toggle('hidden', !m.available);
  if (m.error) { engineWanted = false; showXfer(`Imagem nítida desligada: ${m.error}`, 10_000); }
  setEngineOn(!!m.on);
  $('#engine').textContent = engineWanted ? 'Imagem: nítida' : 'Imagem: padrão';
}
function onEngineData(e) {
  if (typeof e.data === 'string') {
    const c = JSON.parse(e.data);
    closeDecoder();
    needKey = true;
    let n = 0;
    decoder = new VideoDecoder({
      output: (frame) => {
        const t = sentAt.get(frame.timestamp);
        sentAt.delete(frame.timestamp);
        if (t) engineCount.ms += performance.now() - t;
        engineCount.frames++;
        if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
          canvas.width = frame.displayWidth;
          canvas.height = frame.displayHeight;
        }
        paint.drawImage(frame, 0, 0);
        frame.close();
      },
      error: (err) => {
        api.send('hmd:log', 'imagem nítida: decodificador falhou:', err.message);
        engineWanted = false;
        sendCtl({ t: 'engine', on: false });
        showXfer('Imagem nítida: este PC não conseguiu decodificar.', 8000);
      },
    });
    decoder.configure({ codec: c.codec, description: Uint8Array.from(atob(c.description), (x) => x.charCodeAt(0)), optimizeForLatency: true });
    decoder.next = () => n++;
    return;
  }
  const piece = new Uint8Array(e.data);
  if (piece[0] & 1) parts = [];
  parts.push(piece.subarray(1));
  if (!(piece[0] & 2) || decoder?.state !== 'configured') return;
  const key = !!(piece[0] & 4);
  if (needKey && !key) return;
  needKey = false;
  const data = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let at = 0;
  for (const p of parts) { data.set(p, at); at += p.length; }
  parts = [];
  const timestamp = decoder.next();
  sentAt.set(timestamp, performance.now());
  engineCount.bytes += data.length;
  decoder.decode(new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp, data }));
}
function engineStats() {
  const c = engineCount;
  engineCount = { frames: 0, bytes: 0, ms: 0 };
  const text = `${canvas.width}×${canvas.height} · ${c.frames} fps · ${((c.bytes * 8) / 1e6).toFixed(1)} Mb/s · ` +
    `decodificar ~${c.frames ? (c.ms / c.frames).toFixed(1) : '0'} ms · fila ${decoder?.decodeQueueSize || 0}`;
  $('#stats').textContent = text;
  return text;
}
$('#engine').onclick = (e) => {
  engineWanted = !engineWanted;
  e.target.textContent = engineWanted ? 'Imagem: nítida' : 'Imagem: padrão';
  sendCtl({ t: 'engine', on: engineWanted });
  e.target.blur();
};
// o que está na tela agora (para converter a posição do mouse)
const shown = {
  get videoWidth() { return engineOn && canvas.width ? canvas.width : video.videoWidth; },
  get videoHeight() { return engineOn && canvas.width ? canvas.height : video.videoHeight; },
};

// ---------------------------------------------------------------- barra de ferramentas
function fillScreens(list, current) {
  screensList = list || [];
  if (current) currentScreen = current;
  refreshSpreadButton();
  const sel = $('#screens');
  sel.innerHTML = '';
  for (const s of list || []) {
    const o = document.createElement('option');
    o.value = s.sourceId;
    o.textContent = `${s.label} · ${s.width}×${s.height}`;
    sel.appendChild(o);
  }
  if (current) sel.value = current;
  sel.classList.toggle('hidden', (list || []).length < 2);
}
$('#screens').onchange = (e) => { releaseAll(); sendCtl({ t: 'screen', sourceId: e.target.value }); e.target.blur(); };

let quality = 'motion';
$('#quality').onclick = (e) => {
  quality = quality === 'motion' ? 'detail' : 'motion';
  e.target.textContent = quality === 'motion' ? 'Fluidez' : 'Nitidez';
  sendCtl({ t: 'quality', mode: quality });
  e.target.blur();
};
// guardado por PC: quem precisa do processador precisa sempre
const encoderKey = () => `hmd-software-${hostInfo?.hostId || ''}`;
let software = false;
// "automático (processador)": o outro PC trocou sozinho porque a placa de vídeo dele estava atrasando
function showEncoder() {
  $('#encoder').textContent = software ? 'Codificador: processador'
    : senderStats?.auto ? 'Codificador: automático (processador)'
    : senderStats?.proc ? 'Codificador: automático na próxima conexão' : 'Codificador: automático';
}
$('#encoder').onclick = (e) => {
  software = !software;
  try { localStorage.setItem(encoderKey(), software ? '1' : '0'); } catch {}
  showEncoder();
  sendCtl({ t: 'encoder', software });
  e.target.blur();
};
function restoreEncoder() {
  try { software = localStorage.getItem(encoderKey()) === '1'; } catch {}
  showEncoder();
  if (software) sendCtl({ t: 'encoder', software });
}
let userMuted = false;
$('#audio').onclick = (e) => {
  userMuted = !userMuted;
  applyTabVisibility();
  e.target.textContent = userMuted ? 'Som: mudo' : 'Som: ligado';
  e.target.blur();
};

// Aba escondida (outra sessão na frente): fica muda e pede ao outro PC para parar o vídeo (ele manda
// imagem preta, quase sem banda); volta tudo ao ser mostrada. Com "Espalhar telas" aberto, as telas
// extras continuam à vista, então não pausa.
let tabVisible = true;
let pausedSent = null;
function applyTabVisibility() {
  video.muted = userMuted || !tabVisible;
  const pause = !tabVisible && !extraWins.size;
  if (pause === pausedSent || ctl?.readyState !== 'open') return;
  pausedSent = pause;
  sendCtl({ t: 'pause', on: pause });
  if (engineWanted) sendCtl({ t: 'engine', on: !pause }); // o motor também para de capturar
}
api.on('hmd:tab-visible', (v) => {
  tabVisible = !!v;
  if (!tabVisible) releaseAll();
  applyTabVisibility();
});
// Seta local ligada por padrão: ela anda na hora. A seta do outro PC vem dentro do vídeo e chega
// sempre com o atraso da transmissão inteira, e é isso que mais dá a sensação de "lag".
function setLocalCursor(on) {
  document.body.classList.toggle('local-cursor', on);
  if (typeof extraWins !== 'undefined') for (const { win } of extraWins.values()) try { win.document.body.classList.toggle('local-cursor', on); } catch {}
  $('#cursor').textContent = on ? 'Seta local: sim' : 'Seta local: não';
  try { localStorage.setItem('hmd-local-cursor', on ? '1' : '0'); } catch {}
}
let savedCursor = null;
try { savedCursor = localStorage.getItem('hmd-local-cursor'); } catch {}
setLocalCursor(savedCursor !== '0');
$('#cursor').onclick = (e) => {
  setLocalCursor(!document.body.classList.contains('local-cursor'));
  e.target.blur();
};
$('#spread').onclick = (e) => { releaseAll(); toggleSpread(); e.target.blur(); };
$('#fs').onclick = async (e) => { await api.invoke('hmd:viewer-fullscreen'); e.target.blur(); };
$('#close').onclick = () => api.send('hmd:viewer-close');
$('#keysBtn').onclick = (e) => { $('#keys').classList.toggle('open'); e.stopPropagation(); };
document.addEventListener('click', () => $('#keys').classList.remove('open'));
for (const b of document.querySelectorAll('[data-combo]')) {
  b.onclick = () => {
    const codes = b.dataset.combo.split('+');
    for (const c of codes) sendIn({ t: 'k', c, d: true });
    for (const c of [...codes].reverse()) sendIn({ t: 'k', c, d: false });
    $('#keys').classList.remove('open');
    b.blur();
  };
}

// a barra some sozinha; volta ao encostar o mouse no topo
let barTimer = null;
function flashBar() {
  document.body.classList.remove('bar-hidden');
  clearTimeout(barTimer);
  barTimer = setTimeout(() => {
    if (!$('#bar').matches(':hover') && !$('#keys').classList.contains('open')) document.body.classList.add('bar-hidden');
  }, 2500);
}
$('#hotzone').addEventListener('mouseenter', flashBar);
$('#bar').addEventListener('mouseleave', flashBar);
window.addEventListener('mousemove', (e) => { if (e.clientY < 6) flashBar(); });

// ---------------------------------------------------------------- mouse e teclado
// O mesmo código serve para a janela principal e para as janelas extras de "Espalhar telas".
// Nas extras, cada mensagem leva "s" (a tela do outro PC que aquela janela mostra).
function videoPoint(e, clamp, st, vid) {
  const vw = vid.videoWidth, vh = vid.videoHeight;
  if (!vw || !vh) return null;
  const r = st.getBoundingClientRect();
  const s = Math.min(r.width / vw, r.height / vh);
  const w = vw * s, h = vh * s;
  let x = (e.clientX - (r.left + (r.width - w) / 2)) / w;
  let y = (e.clientY - (r.top + (r.height - h) / 2)) / h;
  if (clamp) { x = Math.min(Math.max(x, 0), 1); y = Math.min(Math.max(y, 0), 1); }
  else if (x < 0 || y < 0 || x > 1 || y > 1) return null;
  return { x, y };
}

function typingInForm() { return !$('#overlay').classList.contains('hidden'); }

function attachInput(win, st, vid, screenId) {
  const tag = (o) => { const sid = screenId(); if (sid) o.s = sid; return o; };
  st.addEventListener('pointerdown', (e) => { try { st.setPointerCapture(e.pointerId); } catch {} });
  st.addEventListener('mousemove', (e) => {
    const p = videoPoint(e, pressedButtons.size > 0, st, vid);
    if (p) sendMove(tag({ t: 'm', x: p.x, y: p.y }));
  });
  st.addEventListener('mousedown', (e) => {
    e.preventDefault();
    win.focus();
    const p = videoPoint(e, true, st, vid);
    if (!p) return;
    pressedButtons.add(e.button);
    pendingMove = null; // o clique já leva a posição (e é mais novo)
    sendIn(tag({ t: 'b', b: e.button, d: true, x: p.x, y: p.y }));
  });
  win.addEventListener('mouseup', (e) => {
    if (!pressedButtons.has(e.button)) return;
    e.preventDefault();
    pressedButtons.delete(e.button);
    const p = videoPoint(e, true, st, vid);
    sendIn(tag({ t: 'b', b: e.button, d: false, ...(p || {}) }));
  });
  st.addEventListener('contextmenu', (e) => e.preventDefault());
  st.addEventListener('auxclick', (e) => e.preventDefault());

  let wheelY = 0, wheelX = 0;
  st.addEventListener('wheel', (e) => {
    e.preventDefault();
    const mult = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? 800 : 1;
    // ~100 px por clique da roda no Chromium -> 120 unidades no Windows
    wheelY += (-e.deltaY * mult * 1.2) / (win.devicePixelRatio || 1);
    wheelX += (e.deltaX * mult * 1.2) / (win.devicePixelRatio || 1);
    const y = Math.trunc(wheelY), x = Math.trunc(wheelX);
    if (y || x) { sendIn({ t: 'w', y, x }); wheelY -= y; wheelX -= x; }
  }, { passive: false });

  win.addEventListener('keydown', (e) => {
    if (win === window && typingInForm()) return;
    if (e.ctrlKey && e.altKey && e.code === 'Enter') {
      e.preventDefault();
      releaseAll();
      if (win === window) api.invoke('hmd:viewer-fullscreen');
      return;
    }
    if (e.ctrlKey && e.altKey && e.code === 'KeyE') { e.preventDefault(); releaseAll(); toggleSpread(); return; }
    // trocar de aba (as outras combinações continuam indo para o outro PC)
    if (e.ctrlKey && e.altKey && (e.code === 'PageUp' || e.code === 'PageDown')) {
      e.preventDefault();
      releaseAll();
      api.send('hmd:tab-cycle', e.code === 'PageUp' ? -1 : 1);
      return;
    }
    e.preventDefault();
    pressedKeys.add(e.code);
    sendIn({ t: 'k', c: e.code, d: true }); // repetições também vão: o Windows não repete tecla injetada
  }, true);
  win.addEventListener('keyup', (e) => {
    if (win === window && typingInForm()) return;
    e.preventDefault();
    if (!pressedKeys.delete(e.code) && e.code !== 'PrintScreen') return;
    if (e.code === 'PrintScreen') sendIn({ t: 'k', c: e.code, d: true }); // o Windows só entrega o keyup do Print
    sendIn({ t: 'k', c: e.code, d: false });
  }, true);
  win.addEventListener('blur', () => releaseAll());
  // arrastar arquivos para cima da imagem manda para o outro PC
  win.addEventListener('dragover', (e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
  win.addEventListener('drop', (e) => {
    e.preventDefault();
    if (win === window && typingInForm()) return;
    const paths = [...e.dataTransfer.files].map((f) => win.hmd.pathForFile(f)).filter(Boolean);
    if (paths.length) api.send('hmd:viewer-drop', paths);
  });
}
attachInput(window, stage, shown, () => null);

// ---------------------------------------------------------------- espalhar telas
// Cada tela do outro PC numa janela própria, em tela cheia, num monitor deste PC. As janelas extras
// são abertas daqui (window.open) e rodam no mesmo processo: dá para entregar o vídeo direto a elas.
let screensList = [];
let currentScreen = null;
const extraTracks = new Map(); // vaga -> faixa de vídeo recebida
var extraWins = new Map();     // (var: a seta local consulta antes desta linha) vaga -> { win, sourceId }
let localDisplays = { displays: [], mine: null };

const realScreens = () => screensList.filter((s) => !s.all);
// O outro PC pode ter uma tela só, mas saber criar uma segunda de mentira (Linux com GNOME):
// aí "Espalhar telas" pede a tela virtual, espera ela aparecer na lista e espalha.
let remoteCanVirtual = false;
let waitingVirtual = false;
let virtualTimer = null;
let askedVirtual = false; // fomos nós que pedimos a tela virtual (ao juntar, pedimos para tirar)
function spreadNote(text) {
  $('#spread').title = text;
  $('#stats').textContent = text;
  flashBar();
}
async function refreshSpreadButton() {
  try { localDisplays = await api.invoke('hmd:viewer-displays'); } catch {}
  const remoteOk = realScreens().length > 1 || remoteCanVirtual;
  const can = remoteOk && localDisplays.displays.length > 1 && extraTracks.size > 0;
  $('#spread').classList.toggle('hidden', !can && !extraWins.size);
  $('#spread').textContent = extraWins.size ? 'Juntar telas' : waitingVirtual ? 'Criando a 2ª tela…' : 'Espalhar telas';
}

function openExtra(slot, sourceId, display) {
  const scr = screensList.find((s) => s.sourceId === sourceId);
  const w = window.open('extra.html', `extra-${slot}-${display.id}`, 'popup');
  if (!w) return;
  extraWins.set(slot, { win: w, sourceId });
  sendCtl({ t: 'extra', slot, sourceId });
  let done = false;
  const setup = () => {
    const d = w.document;
    const st = d.getElementById('stage');
    const vid = d.getElementById('v');
    if (done || !st || !vid) return;
    done = true;
    d.title = `Hyperdesk — ${scr?.label || 'tela'}`;
    vid.srcObject = new MediaStream([extraTracks.get(slot)]);
    d.body.classList.toggle('local-cursor', document.body.classList.contains('local-cursor'));
    attachInput(w, st, vid, () => extraWins.get(slot)?.sourceId || null);
    w.addEventListener('beforeunload', () => {
      if (extraWins.get(slot)?.win !== w) return;
      extraWins.delete(slot);
      sendCtl({ t: 'extra', slot, sourceId: null });
      refreshSpreadButton();
    });
  };
  // a janela nova começa em about:blank e troca para extra.html: espera o documento certo
  const poll = setInterval(() => {
    try { if (w.closed) return clearInterval(poll); if (w.document.getElementById('v')) { clearInterval(poll); setup(); } } catch {}
  }, 50);
}

async function toggleSpread() {
  if (extraWins.size) return closeExtras();
  if (waitingVirtual) return;
  await refreshSpreadButton();
  const others = localDisplays.displays.filter((d) => d.id !== localDisplays.mine);
  if (realScreens().length < 2 && remoteCanVirtual && others.length) {
    // pede a segunda tela do tamanho do meu outro monitor
    waitingVirtual = true;
    askedVirtual = true;
    sendCtl({ t: 'virtual', on: true, width: others[0].bounds.width, height: others[0].bounds.height });
    spreadNote('Criando a segunda tela no outro PC… (lá pode aparecer a janela do sistema para escolher a tela)');
    virtualTimer = setTimeout(() => {
      if (!waitingVirtual) return;
      waitingVirtual = false;
      spreadNote('A segunda tela não apareceu no outro PC.');
      refreshSpreadButton();
    }, 25_000);
    refreshSpreadButton();
    return;
  }
  const remote = realScreens().filter((s) => s.sourceId !== currentScreen);
  const n = Math.min(others.length, remote.length, extraTracks.size);
  if (!n) return;
  for (let k = 0; k < n; k++) openExtra(k + 1, remote[k].sourceId, others[k]);
  api.invoke('hmd:viewer-fullscreen', true);
  refreshSpreadButton();
}
function closeExtras() {
  for (const [slot, { win }] of [...extraWins]) {
    extraWins.delete(slot);
    sendCtl({ t: 'extra', slot, sourceId: null });
    try { win.close(); } catch {}
  }
  if (askedVirtual) { askedVirtual = false; sendCtl({ t: 'virtual', on: false }); }
  refreshSpreadButton();
}
window.addEventListener('beforeunload', () => { for (const { win } of extraWins.values()) try { win.close(); } catch {} });

function releaseAll() {
  for (const c of pressedKeys) sendIn({ t: 'k', c, d: false });
  for (const b of pressedButtons) sendIn({ t: 'b', b, d: false });
  pressedKeys.clear();
  pressedButtons.clear();
}

// ---------------------------------------------------------------- estatísticas
// Mostra na barra (e grava no log) quanto atraso cada parte põe: a espera do buffer de vídeo,
// a decodificação neste PC e a rede. Assim dá para saber de onde vem o "lag".
let prev = null;
let prevA = null;
let senderStats = null; // o que o outro PC conta do envio (a cada 2 s): motivo de limitação, fps, codificador
const LIMIT_TEXT = { cpu: 'CPU do outro PC no limite', bandwidth: 'rede lenta', other: 'limitado' };
let statsTick = 0;
let lastLimit = null;
let lastLogged = 0;
const mainTrackId = () => video.srcObject?.getVideoTracks()[0]?.id;
function startStats() {
  setInterval(async () => {
    if (!pc) return;
    const st = await pc.getStats();
    let v = null, a = null, rtt = null;
    const codecs = {};
    st.forEach((r) => {
      if (r.type === 'inbound-rtp' && r.kind === 'audio') a = r;
      // só a tela principal (as vagas extras do "Espalhar telas" também são vídeo)
      if (r.type === 'inbound-rtp' && r.kind === 'video' && r.trackIdentifier === mainTrackId()) v = r;
      if (r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded') rtt = r.currentRoundTripTime;
      if (r.type === 'codec') codecs[r.id] = r.mimeType;
    });
    if (!v) return;
    if (engineOn) {
      const text = engineStats();
      if (params.statsLog) api.send('hmd:log', `imagem nítida: ${text}`);
      return;
    }
    const codec = (codecs[v.codecId] || '').split('/')[1] || '';
    const d = (k) => (v[k] || 0) - (prev?.[k] || 0);
    const dt = prev ? (v.timestamp - prev.timestamp) / 1000 : 0;
    const mbps = dt > 0 ? (d('bytesReceived') * 8) / dt / 1e6 : 0;
    const emitted = d('jitterBufferEmittedCount');
    const bufferMs = emitted > 0 ? (d('jitterBufferDelay') / emitted) * 1000 : 0;
    // alvo do buffer e o mínimo imposto (sincronia com o som ou jitterBufferTarget)
    const targetMs = emitted > 0 ? (d('jitterBufferTargetDelay') / emitted) * 1000 : 0;
    const minMs = emitted > 0 ? (d('jitterBufferMinimumDelay') / emitted) * 1000 : 0;
    const aEmit = (a?.jitterBufferEmittedCount || 0) - (prevA?.jitterBufferEmittedCount || 0);
    const audioMs = aEmit > 0 ? (((a.jitterBufferDelay || 0) - (prevA?.jitterBufferDelay || 0)) / aEmit) * 1000 : 0;
    prevA = a;
    const decoded = d('framesDecoded');
    const decodeMs = decoded > 0 ? (d('totalDecodeTime') / decoded) * 1000 : 0;
    const dropped = d('framesDropped');
    const netMs = rtt != null ? (rtt * 1000) / 2 : 0;
    // o que o outro PC gasta antes de mandar (só nas versões que informam)
    const remoteMs = senderStats && Date.now() - senderStats.at < 6000 ? (senderStats.encMs || 0) + (senderStats.sendMs || 0) : 0;
    const delay = Math.round(bufferMs + decodeMs + netMs + remoteMs);
    prev = v;
    if (!dt) return;
    const fps = Math.round(v.framesPerSecond || 0);
    const ss = senderStats && Date.now() - senderStats.at < 6000 ? senderStats : null;
    const limit = ss && LIMIT_TEXT[ss.reason];
    $('#stats').textContent = `${v.frameWidth}×${v.frameHeight} · ${fps} fps · ${mbps.toFixed(1)} Mb/s · atraso ~${delay} ms${codec ? ` · ${codec}` : ''}` +
      (ss?.encMs != null ? ` · codificar ${ss.encMs} ms` : '') +
      (limit ? ` · ⚠ ${limit}` : '');
    $('#stats').title = `buffer ${Math.round(bufferMs)} ms · decodificar ${decodeMs.toFixed(1)} ms · rede ${Math.round(netMs)} ms` +
      ` · decodificador: ${v.decoderImplementation || '?'}${v.powerEfficientDecoder ? ' (placa de vídeo)' : ''}` +
      (ss ? ` · outro PC: captura ${ss.cap} fps, envia ${ss.fps} fps, codificador ${ss.enc || '?'}${ss.hw ? ' (placa de vídeo)' : ' (processador)'}` +
        `${ss.encMs != null ? `, codificar ${ss.encMs} ms, fila de envio ${ss.sendMs} ms` : ''}` : '');
    // aviso na barra quando o outro PC começa a ficar limitado (a barra aparece sozinha)
    if (limit && !lastLimit) flashBar();
    lastLimit = limit;
    // no log: as 5 primeiras medições e, depois, a cada 30 s quando estiver ruim
    statsTick++;
    const bad = !pausedSent && (delay > 60 || fps < 45 || dropped > 2);
    const now = Date.now();
    if (params.statsLog || statsTick <= 5 || (bad && now - lastLogged > 30_000)) {
      lastLogged = now;
      api.send('hmd:log', `recebendo: ${v.frameWidth}x${v.frameHeight} ${fps} fps ${mbps.toFixed(1)} Mb/s · atraso ~${delay} ms ` +
        `(buffer ${Math.round(bufferMs)} [alvo ${Math.round(targetMs)}, mínimo ${Math.round(minMs)}], decodificar ${decodeMs.toFixed(1)}, ` +
        `rede ${Math.round(netMs)}; som ${Math.round(audioMs)}) · perdidos ${dropped} ` +
        `· decodificador ${v.decoderImplementation || '?'}${v.powerEfficientDecoder ? ' (hardware)' : ''}` +
        (ss ? ` · outro PC: limite ${ss.reason}, envia ${ss.fps} fps, codificador ${ss.enc || '?'}${ss.hw ? ' (hardware)' : ''}` +
          `, codificar ${ss.encMs ?? '?'} ms, fila ${ss.sendMs ?? '?'} ms` : ''));
    }
  }, 1000);
}

// ---------------------------------------------------------------- início
(async () => {
  params = await api.invoke('hmd:viewer-ready');
  if (!params) return fail('Janela sem destino.');
  $('#peer').textContent = params.name || params.host;
  connect();
})();
