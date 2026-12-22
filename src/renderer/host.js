'use strict';
// Lado controlado: captura a tela, manda por WebRTC e repassa o que chega pelos canais de dados.
const api = window.hmd;

let pc = null;
let stream = null;
let videoSender = null;
let ctl = null;
let pending = [];
let sid = 0; // número da sessão no main: tudo que sai daqui leva ele
// vagas extras do "Espalhar telas": cada uma é uma faixa de vídeo a mais, negociada já no começo
// e vazia até o outro lado pedir uma tela (aí entra com replaceTrack, sem renegociar)
let extras = []; // [{ sender, track }]
let videoCh = null; // quadros do motor de imagem nítida
let engineSkip = false; // atrasou: descarta até o próximo quadro inteiro

const MAX_BITRATE = 30_000_000;

// O que ceder quando falta rede ou CPU para mandar tudo. "maintain-resolution" (o que era usado sempre)
// mantém a resolução cheia e derruba os quadros: num notebook sem codificador de vídeo na placa, ou no
// Wi-Fi, o vídeo virava "slide show" e cada quadro chegava atrasado. No modo Fluidez cede um pouco de
// cada (balanced); no modo Nitidez continua segurando a resolução, para ler texto.
let quality = 'motion';
const degradation = () => (quality === 'detail' ? 'maintain-resolution' : 'balanced');

const IS_LINUX = navigator.userAgent.includes('Linux');

// Captura pelo getDisplayMedia: o main escolhe a tela no setDisplayMediaRequestHandler (no Wayland,
// abre o portal do sistema). O caminho antigo (getUserMedia + chromeMediaSourceId) derrubava o app no
// Wayland e, no Electron 44, ficava preso em ~38 fps no Windows; ele fica só de reserva no Windows.
async function capture(sourceId, width, height, audio, slot = 0) {
  try {
    const s = await navigator.mediaDevices.getDisplayMedia({
      video: {
        frameRate: { ideal: 60, max: 60 },
        ...(width && height ? { width: { max: width }, height: { max: height } } : {}),
      },
      audio: !!audio && !IS_LINUX, // som do sistema só existe no Windows
    });
    const t = s.getVideoTracks()[0];
    const st = t?.getSettings() || {};
    api.send('hmd:host-captured', { width: st.width || 0, height: st.height || 0, label: t?.label || '', slot, sourceId });
    api.send('hmd:log', `captura: ${st.width}x${st.height} a ${Math.round(st.frameRate || 0)} fps, som: ${s.getAudioTracks().length ? 'sim' : 'não'}`);
    return s;
  } catch (e) {
    if (IS_LINUX) throw e;
    api.send('hmd:log', 'getDisplayMedia falhou, usando o caminho antigo:', e.message);
    return captureLegacy(sourceId, width, height, audio);
  }
}

async function captureLegacy(sourceId, width, height, audio) {
  const video = {
    mandatory: {
      chromeMediaSource: 'desktop',
      chromeMediaSourceId: sourceId,
      maxWidth: width, maxHeight: height,
      minFrameRate: 30, maxFrameRate: 60,
    },
  };
  const c = { video };
  if (audio) c.audio = { mandatory: { chromeMediaSource: 'desktop' } };
  try {
    return await navigator.mediaDevices.getUserMedia(c);
  } catch (e) {
    if (!audio) throw e;
    delete c.audio; // sem áudio do sistema, mas segue com a imagem
    return navigator.mediaDevices.getUserMedia(c);
  }
}

function preferH264(transceiver) {
  // H.264 costuma ter codificação por hardware (NVENC/QuickSync/AMF)
  // o Chromium só aceita preferências que também existam na lista de recepção
  const send = RTCRtpSender.getCapabilities('video');
  const recv = RTCRtpReceiver.getCapabilities('video');
  if (!send || !recv || !transceiver.setCodecPreferences) return;
  const key = (c) => `${c.mimeType.toLowerCase()}|${c.clockRate}|${c.sdpFmtpLine || ''}`;
  const sendKeys = new Set(send.codecs.map(key));
  const caps = { codecs: recv.codecs.filter((c) => sendKeys.has(key(c)) || !/^video\/(h264|vp8|vp9|av1|h265)$/i.test(c.mimeType)) };
  const rank = (c) => {
    const m = c.mimeType.toLowerCase();
    if (m === 'video/h264') return /profile-level-id=42e0|packetization-mode=1/.test(c.sdpFmtpLine || '') ? 0 : 1;
    if (m === 'video/vp9') return 2;
    if (m === 'video/vp8') return 3;
    return 4;
  };
  const sorted = [...caps.codecs].sort((a, b) => rank(a) - rank(b));
  api.send('hmd:log', 'codecs:', sorted.slice(0, 6).map((c) => `${c.mimeType} ${c.sdpFmtpLine || ''}`).join(' | '));
  try { transceiver.setCodecPreferences(sorted); } catch (e) { api.send('hmd:log', 'setCodecPreferences falhou', e.message); }
}

// setParameters no mesmo sender não pode correr em paralelo (o segundo é recusado por usar
// parâmetros velhos): toda mudança passa por esta fila
let paramChain = Promise.resolve();
const withParams = (fn) => (paramChain = paramChain.then(fn, fn));

function tuneSender(sender) { return withParams(() => tuneSenderNow(sender)); }
async function tuneSenderNow(sender) {
  const p = sender.getParameters();
  if (!p.encodings || !p.encodings.length) p.encodings = [{}];
  p.encodings[0].maxBitrate = MAX_BITRATE;
  p.encodings[0].maxFramerate = 60;
  p.encodings[0].priority = 'high';
  p.encodings[0].networkPriority = 'high';
  p.encodings[0].scaleResolutionDownBy = 1;
  p.degradationPreference = degradation();
  try { await sender.setParameters(p); } catch (e) { console.warn('setParameters', e); }
}

let inputPort = null;
window.addEventListener('message', (e) => {
  if (e.source === window && e.data === 'hmd:input-port' && e.ports[0]) {
    try { inputPort?.close(); } catch {}
    inputPort = e.ports[0];
  }
});

async function start({ sourceId, width, height, audio, extras: nExtras = 0, sid: newSid }) {
  stop();
  sid = newSid;
  const my = sid;
  const me = pc = new RTCPeerConnection({ iceServers: [] });
  pc.onicecandidate = (e) => { if (e.candidate) api.send('hmd:host-signal', { type: 'ice', candidate: e.candidate.toJSON() }, my); };
  pc.onconnectionstatechange = () => api.send('hmd:host-state', me.connectionState, my);

  ctl = pc.createDataChannel('ctl', { ordered: true });
  ctl.onmessage = (e) => onCtl(e.data);
  ctl.onopen = () => api.send('hmd:host-ctl-open', my); // o principal manda a chave do canal de arquivos
  videoCh = pc.createDataChannel('video', { ordered: true });
  const input = pc.createDataChannel('input', { ordered: true });
  // direto para o processo do mouse/teclado, sem passar pelo principal (que o Windows pode prender
  // enquanto um clique arrasta uma janela); sem o canal, vai pelo principal
  const toInjector = (e) => (inputPort ? inputPort.postMessage(e.data) : api.send('hmd:host-input', e.data));
  input.onmessage = toInjector;
  // Movimento do mouse num canal à parte, sem ordem e sem reenvio. No canal "input" (confiável e em
  // ordem), um pacote perdido no Wi-Fi segura todos os seguintes até ser reenviado: a seta parava e
  // depois corria de uma vez. Aqui um movimento perdido não faz falta (o próximo já leva a posição
  // nova) e os atrasados são descartados pelo número de sequência no processo do mouse.
  // Cliques, roda e teclado continuam no "input". Um viewer antigo simplesmente não usa este canal.
  const move = pc.createDataChannel('move', { ordered: false, maxRetransmits: 0 });
  move.onmessage = toInjector;

  let s;
  try {
    s = await capture(sourceId, width, height, audio);
  } catch (e) {
    if (pc === me) api.send('hmd:host-error', e.message || String(e));
    return;
  }
  if (pc !== me) { s.getTracks().forEach((t) => t.stop()); return; } // a sessão mudou durante a captura
  stream = s;
  const vt = stream.getVideoTracks()[0];
  vt.contentHint = 'motion';
  const vtr = pc.addTransceiver(vt, { direction: 'sendonly', streams: [stream] });
  videoSender = vtr.sender;
  preferH264(vtr);
  const at = stream.getAudioTracks()[0];
  // som num stream próprio: no mesmo stream do vídeo o WebRTC atrasa o vídeo para sincronizar com ele
  if (at) pc.addTransceiver(at, { direction: 'sendonly', streams: [new MediaStream([at])] });
  for (let k = 0; k < nExtras; k++) {
    const tr = pc.addTransceiver('video', { direction: 'sendonly', streams: [new MediaStream()] });
    preferH264(tr);
    extras.push({ sender: tr.sender, track: null });
  }

  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  if (pc !== me) return;
  api.send('hmd:host-signal', { type: 'offer', sdp: pc.localDescription.sdp }, my);
  await tuneSender(videoSender);
  for (const x of extras) await tuneSender(x.sender);
  for (const m of pending) await onSignal(m);
  pending = [];
  startSenderStats();
}

// diagnóstico: registra no log como está o envio (fps capturado x enviado, motivo de limitação):
// as 3 primeiras medições de cada sessão e, depois, só quando houver limitação
let statsTimer = null;
let statsCount = 0;
function startSenderStats() {
  clearInterval(statsTimer);
  statsCount = 0;
  const myPc = pc;
  let last = null;
  let slow = 0;
  statsTimer = setInterval(async () => {
    if (!pc || !videoSender) return clearInterval(statsTimer);
    // só a tela principal: as vagas extras do "Espalhar telas" também são vídeo
    const st = await videoSender.getStats();
    if (pc !== myPc) return; // a sessão mudou enquanto esperava
    let out = null, src = null;
    st.forEach((r) => {
      if (r.type === 'outbound-rtp' && r.kind === 'video') out = r;
      if (r.type === 'media-source' && r.kind === 'video') src = r;
    });
    if (!out) return;
    // quanto cada quadro leva aqui antes de sair: codificando e na fila de envio (a barra do outro lado
    // não enxergava isso, e é onde um codificador de placa pode segurar quadros)
    const per = (total, count) => {
      const n = (out[count] || 0) - (last?.[count] || 0);
      // ao trocar de codificador os contadores recomeçam: nada de número negativo
      return last && n > 0 ? Math.max(0, Math.round((((out[total] || 0) - (last[total] || 0)) / n) * 1000)) : 0;
    };
    const encMs = per('totalEncodeTime', 'framesEncoded');
    const sendMs = per('totalPacketSendDelay', 'packetsSent');
    last = out;
    // placa de vídeo entregando mais do que o limite: os quadros fazem fila e a tela chega atrasada (visto
    // numa Intel Iris Xe, até 600 ms). Depois de algumas medições assim, passa para o processador sozinho.
    // Com a tela quase parada a medida não vale
    if (!forcedSoftware && !usingSoftware && !autoSoftware && out.powerEfficientEncoder && (out.framesPerSecond || 0) >= 10) {
      slow = sendMs > SLOW_QUEUE_MS ? slow + 1 : Math.max(0, slow - 1);
      if (slow >= 3) {
        slow = 0;
        autoSoftware = true;
        api.send('hmd:log', `fila de envio em ${sendMs} ms com o codificador da placa: passando para o processador`);
        setSoftware();
      }
    }
    // conta para o outro lado o que está segurando o vídeo daqui (aparece na barra de quem controla)
    if (ctl?.readyState === 'open') {
      try {
        ctl.send(JSON.stringify({
          t: 'sstats', reason: out.qualityLimitationReason || 'none',
          fps: Math.round(out.framesPerSecond || 0), cap: Math.round(src?.framesPerSecond || 0),
          enc: out.encoderImplementation || '', hw: !!out.powerEfficientEncoder, encMs, sendMs, auto: autoSoftware, proc: usingSoftware,
        }));
      } catch {}
    }
    statsCount++;
    // no log: as 3 primeiras e, com limitação, uma a cada 10 s
    const limited = out.qualityLimitationReason && out.qualityLimitationReason !== 'none';
    if (statsCount > 3 && ((!limited && encMs + sendMs < 30) || statsCount % 5)) return;
    api.send('hmd:log', `envio: captura ${Math.round(src?.framesPerSecond || 0)} fps → enviado ${Math.round(out.framesPerSecond || 0)} fps ` +
      `${out.frameWidth}x${out.frameHeight} · limite: ${out.qualityLimitationReason || '-'} · codificador: ${out.encoderImplementation || '?'}` +
      `${out.powerEfficientEncoder ? ' (hardware)' : ''} · codificar ${encMs} ms · fila ${sendMs} ms`);
  }, 2000);
}

async function switchScreen({ sourceId, width, height }) {
  if (!pc || !videoSender) return;
  try {
    const s = await capture(sourceId, width, height, false);
    const nt = s.getVideoTracks()[0];
    nt.contentHint = videoSender.track?.contentHint || 'motion';
    const old = videoSender.track;
    await videoSender.replaceTrack(nt);
    old?.stop();
  } catch (e) {
    console.error('troca de tela', e);
  }
}

async function setExtra({ slot, sourceId, width, height }) {
  const x = extras[(slot | 0) - 1];
  if (!pc || !x) return;
  const old = x.track;
  x.track = null;
  if (sourceId) {
    try {
      const s = await capture(sourceId, width, height, false, slot);
      x.track = s.getVideoTracks()[0];
      x.track.contentHint = videoSender?.track?.contentHint || 'motion';
    } catch (e) {
      api.send('hmd:log', `tela extra ${slot} falhou:`, e.message);
      api.send('hmd:host-extra-error');
    }
  }
  try { await x.sender.replaceTrack(x.track); } catch (e) { api.send('hmd:log', 'replaceTrack extra:', e.message); }
  old?.stop();
}

// Quadros do motor de imagem: vão em pedaços (um quadro inteiro passa do limite de uma mensagem).
// 1º byte: 1 = começo do quadro, 2 = fim, 4 = quadro inteiro (chave).
const PIECE = 60_000;
function engineFrame({ data, key }) {
  if (videoCh?.readyState !== 'open') return;
  if (videoCh.bufferedAmount > 6_000_000) engineSkip = true; // a rede não está dando conta
  if (engineSkip) {
    if (!key || videoCh.bufferedAmount > 1_000_000) return;
    engineSkip = false;
  }
  for (let at = 0; at < data.length; at += PIECE) {
    const piece = data.subarray(at, at + PIECE);
    const msg = new Uint8Array(piece.length + 1);
    msg[0] = (at === 0 ? 1 : 0) | (at + PIECE >= data.length ? 2 : 0) | (key ? 4 : 0);
    msg.set(piece, 1);
    videoCh.send(msg);
  }
}

function onCtl(data) {
  let m;
  try { m = JSON.parse(data); } catch { return; }
  // a aba deste PC está escondida no outro lado: para de codificar e mandar a tela principal
  // (encodings.active = false; ao voltar, o WebRTC pede um quadro-chave e a imagem volta na hora).
  // As telas extras do "Espalhar telas" não são pausadas.
  if (m.t === 'pause') {
    hiddenThere = !!m.on;
    applyPause();
    return;
  }
  if (m.t === 'encoder') {
    forcedSoftware = !!m.software;
    if (forcedSoftware) setSoftware();
    return;
  }
  if (m.t === 'quality' && videoSender?.track) {
    quality = m.mode === 'detail' ? 'detail' : 'motion';
    videoSender.track.contentHint = quality;
    for (const x of [videoSender, ...extras.map((e) => e.sender)]) {
      withParams(async () => {
        try {
          const p = x.getParameters();
          p.degradationPreference = degradation();
          await x.setParameters(p);
        } catch (e) { api.send('hmd:log', `modo de qualidade: ${e.message}`); }
      });
    }
    return;
  }
  api.send('hmd:host-ctl', data);
}

// "Codificador: processador": troca o H.264 (que o Chromium pode entregar à placa de vídeo) pelo VP8, que
// é sempre feito no processador. Troca na hora, sem renegociar (os dois já estão na oferta). Só há ida: o
// ajuste de taxa inicial da resposta (x-google-*) impede o Chromium de voltar ao H.264 na mesma conexão,
// então "automático" volta a valer na próxima
const SLOW_QUEUE_MS = 80;
let forcedSoftware = false;
let autoSoftware = false;
let usingSoftware = false;
function setSoftware() {
  return withParams(async () => {
    if (!videoSender || usingSoftware) return;
    try {
      const p = videoSender.getParameters();
      if (!p.encodings?.length) return;
      const vp8 = p.codecs.find((c) => c.mimeType.toLowerCase() === 'video/vp8');
      if (!vp8) return api.send('hmd:log', 'codificador de processador: VP8 não disponível nesta conexão');
      p.encodings[0].codec = { mimeType: vp8.mimeType, clockRate: vp8.clockRate, ...(vp8.sdpFmtpLine ? { sdpFmtpLine: vp8.sdpFmtpLine } : {}) };
      await videoSender.setParameters(p);
      usingSoftware = true;
      api.send('hmd:log', 'codificador: processador (VP8)');
    } catch (e) {
      api.send('hmd:log', `trocar codificador: ${e.message}`);
    }
  });
}

let paused = false;
// o vídeo normal para por dois motivos independentes: a aba escondida lá, ou o motor de imagem ligado
let hiddenThere = false;
let engineOn = false;
const applyPause = () => setPaused(hiddenThere || engineOn);
function setPaused(on) { return withParams(() => setPausedNow(on)); }
async function setPausedNow(on) {
  if (!videoSender || paused === on) return;
  try {
    const p = videoSender.getParameters();
    if (!p.encodings?.length) return;
    for (const e of p.encodings) e.active = !on;
    await videoSender.setParameters(p);
    paused = on; // só depois de aplicado: se falhar, o próximo pedido tenta de novo
    api.send('hmd:log', on ? 'vídeo normal pausado' : 'vídeo retomado');
  } catch (e) {
    api.send('hmd:log', `pausar vídeo: ${e.message}`);
  }
}

async function onSignal(m) {
  if (!pc) return;
  if (!pc.localDescription) { pending.push(m); return; }
  try {
    if (m.type === 'answer') await pc.setRemoteDescription({ type: 'answer', sdp: m.sdp });
    else if (m.type === 'ice' && m.candidate) await pc.addIceCandidate(m.candidate);
  } catch (e) {
    console.warn('sinalização', e);
  }
}

function stop() {
  paused = false;
  hiddenThere = false;
  engineOn = false;
  forcedSoftware = false;
  autoSoftware = false;
  usingSoftware = false;
  quality = 'motion';
  clearInterval(statsTimer);
  try { stream?.getTracks().forEach((t) => t.stop()); } catch {}
  for (const x of extras) try { x.track?.stop(); } catch {}
  extras = [];
  try { pc?.close(); } catch {}
  pc = null; stream = null; videoSender = null; ctl = null; videoCh = null; pending = [];
}

// a sinalização chega em ordem; processamos em fila para não aplicar ICE antes da resposta
let chain = Promise.resolve();
function handle(msg) {
  chain = chain.then(async () => {
    switch (msg.type) {
      case 'start': await start(msg); break;
      case 'switch': await switchScreen(msg); break;
      case 'extra': await setExtra(msg); break;
      case 'signal': await onSignal(msg.data); break;
      case 'engine': engineSkip = false; engineOn = !!msg.on; await applyPause(); break;
      case 'engine-config': if (videoCh?.readyState === 'open') videoCh.send(JSON.stringify({ codec: msg.codec, description: msg.description })); break;
      case 'engine-frame': engineFrame(msg); break;
      case 'ctl-send': if (ctl?.readyState === 'open') ctl.send(msg.data); break;
      case 'stop': stop(); break;
    }
  }).catch((e) => console.error(e));
}
api.on('hmd:host', handle);
// no Linux o main chama por aqui com executeJavaScript(…, userGesture=true): o getDisplayMedia
// pode exigir um "gesto do usuário", e esta janela é invisível
window.__hmdHost = (msg) => { handle(msg); return true; };
