'use strict';
// Hyperdesk — processo principal.
// Cada PC roda o mesmo app e é, ao mesmo tempo:
//   • servidor: anuncia-se na rede (UDP), aceita uma conexão por vez (WebSocket p/ sinalização),
//     transmite a tela por WebRTC e aplica o mouse/teclado recebidos (SendInput);
//   • cliente: lista os PCs da rede e abre janelas de visualização para controlá-los.
const {
  app, BrowserWindow, ipcMain, desktopCapturer, screen, clipboard,
  Tray, Menu, nativeImage, safeStorage, shell, utilityProcess, MessageChannelMain, WebContentsView, Notification,
} = require('electron');
const path = require('path');
const os = require('os');
const fs = require('fs');
const crypto = require('crypto');
const dgram = require('dgram');
const http = require('http');
const net = require('net');
const { WebSocketServer, WebSocket } = require('ws');
const { WinHelper } = require('./input/winhelper');
const updater = require('./updater');
const autostart = require('./autostart');
const clip = require('./clipboard');
const engine = require('./engine');
const mobile = require('./mobile');
const Pake = require('./pake/pake');
const { Transfer } = require('./transfer');

const DEV = !app.isPackaged;
const env = (k) => (DEV ? process.env[k] : undefined);

// Perfis separados só para testar duas instâncias no mesmo PC (npm start com HMD_PROFILE=b).
if (env('HMD_PROFILE')) {
  app.setPath('userData', path.join(app.getPath('appData'), 'Hyperdesk-' + env('HMD_PROFILE')));
}
// ---------------------------------------------------------------- log em arquivo
// Tudo o que vai para o console também vai para <userData>/logs/hyperdesk.log (troca ao passar de
// 2 MB, guardando o anterior como .old), para dar para diagnosticar sem terminal aberto.
const LOG_DIR = path.join(app.getPath('userData'), 'logs');
const LOG_FILE = path.join(LOG_DIR, 'hyperdesk.log');
(() => {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > 2 * 1024 * 1024) {
      fs.renameSync(LOG_FILE, LOG_FILE + '.old');
    }
  } catch {}
  const write = (level, args) => {
    const line = `${new Date().toISOString()} ${level} ${args.map((a) => (a instanceof Error ? a.stack : typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}\n`;
    try { fs.appendFileSync(LOG_FILE, line); } catch {}
  };
  for (const [name, level] of [['log', 'INFO'], ['warn', 'WARN'], ['error', 'ERRO']]) {
    const orig = console[name].bind(console);
    console[name] = (...a) => { write(level, a); orig(...a); };
  }
  console.log(`[Hyperdesk] iniciando v${app.getVersion()} em ${process.platform} ${os.release()} ` +
    `(sessão ${process.env.XDG_SESSION_TYPE || '-'}, electron ${process.versions.electron})`);
  process.on('uncaughtException', (e) => console.error('[erro não tratado]', e));
  process.on('unhandledRejection', (e) => console.error('[promessa rejeitada]', e));
  app.on('render-process-gone', (_e, wc, d) => console.error('[processo de janela morreu]', wc.getURL().split('/').pop(), d.reason, d.exitCode));
  app.on('child-process-gone', (_e, d) => console.error('[processo interno morreu]', d.type, d.reason, d.exitCode, d.serviceName || ''));
})();

const PORT = Number(env('HMD_PORT')) || 47810;
const DISCOVERY_PORT = 47811;
const APP_ID = 'hyperdesk';
const PBKDF2_ITER = 120000;

const gotLock = env('HMD_PROFILE') ? true : app.requestSingleInstanceLock();
if (!gotLock) app.quit();

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
// Linux: a partir do Electron 38 o app já abre como Wayland nativo numa sessão Wayland (no Electron 33
// rodava via XWayland, e capturar a tela pelo PipeWire nessa mistura derrubava o processo principal).
// A captura no Wayland passa pelo portal do sistema (PipeWire), ligado por padrão.

// ---------------------------------------------------------------- configurações
let settings = {};
const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');

function loadSettings() {
  try { settings = JSON.parse(fs.readFileSync(settingsFile(), 'utf8')); } catch { settings = {}; }
  settings.deviceId ||= crypto.randomUUID();
  settings.salt ||= crypto.randomBytes(16).toString('hex');
  settings.allowIncoming ??= true;
  settings.showBanner ??= true; // faixa "Fulano está controlando este PC" no topo da tela
  settings.savedKeys ||= {};
  settings.secureHosts ||= {}; // PCs que já entraram com o PAKE (src/pake/pake.js), pelo id e pelo endereço
  settings.recent ||= [];
  saveSettings();
}

function saveSettings() {
  fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
  fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2));
}

const myName = () => settings.name || os.hostname();

function myIps() {
  const out = [];
  for (const [ifname, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family === 'IPv4' && !a.internal) out.push({ ifname, address: a.address, netmask: a.netmask });
    }
  }
  return out;
}

// ---------------------------------------------------------------- autenticação
// O segredo (código de 6 dígitos ou senha fixa) nunca passa pela rede: os dois lados derivam
// PBKDF2(segredo, salt) e provam um ao outro que têm a mesma chave por um PAKE (src/pake/pake.js).
// A senha fixa fica guardada só como chave derivada.
function normalizeSecret(s) {
  s = String(s ?? '').trim();
  return /^[\d\s]+$/.test(s) ? s.replace(/\s+/g, '') : s;
}

function deriveKey(secret) {
  return crypto.pbkdf2Sync(normalizeSecret(secret), Buffer.from(settings.salt, 'hex'), PBKDF2_ITER, 32, 'sha256');
}

const access = { code: '', codeKey: null, fails: 0 };

function newCode() {
  access.code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  access.codeKey = deriveKey(access.code);
  access.fails = 0;
  pushState();
}

const secretKey = (via) => (via === 'code' ? access.codeKey
  : settings.passwordKey ? Buffer.from(settings.passwordKey, 'hex') : null);

const fails = new Map(); // ip -> { count, until }
const locked = (ip) => (fails.get(ip)?.until || 0) > Date.now();
// o bloqueio é por IP, e na rede dá para trocar de IP: depois de alguns erros somados, o código muda
const MAX_CODE_FAILS = 10;
function registerFail(ip, via) {
  const f = fails.get(ip) || { count: 0, until: 0 };
  f.count++;
  if (f.count >= 5) { f.until = Date.now() + 5 * 60_000; f.count = 0; }
  fails.set(ip, f);
  if (via === 'code' && ++access.fails >= MAX_CODE_FAILS) {
    console.warn('[servidor] muitos códigos errados: trocando o código');
    newCode();
  }
}

const waiting = new Map(); // ip -> conexões abertas que ainda não entraram
const MAX_WAITING = 10;

// Quem controla está numa versão sem o PAKE: a tela dele só diz que a conexão foi recusada, então o aviso
// do que fazer aparece aqui
let oldNoticeAt = 0;
function noticeOldVersion(ip) {
  console.warn(`[servidor] ${ip} tentou conectar com uma versão antiga do Hyperdesk: recusado`);
  if (Date.now() - oldNoticeAt < 10 * 60_000) return;
  oldNoticeAt = Date.now();
  notify(`${ip} tentou controlar este PC com uma versão antiga do Hyperdesk. Atualize o Hyperdesk lá para conectar.`);
}

// ---------------------------------------------------------------- servidor (este PC sendo controlado)
// Mouse/teclado remotos num processo à parte (src/input/input-worker.js), com canal direto da janela
// invisível até ele: se o principal ficar preso (o Windows prende a thread principal enquanto um clique
// arrasta janela ou abre o menu da bandeja), o "soltar o botão" ainda chega e o solta.
let inputProc = null;
let inputStatus = '';
let inputCrashes = 0;
const toInput = (m) => { try { inputProc?.postMessage(m); } catch {} };
function startInputWorker() {
  if (inputProc || app.isQuitting) return;
  const file = path.join(__dirname, 'input', 'input-worker.js').replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
  const proc = utilityProcess.fork(file, [], { serviceName: 'Hyperdesk mouse e teclado', stdio: 'pipe' });
  inputProc = proc;
  // erro antes de o processo conseguir falar com o principal (ex.: falha ao carregar) vai para o log
  proc.stdout?.on('data', (d) => console.log('[mouse/teclado]', String(d).trim()));
  proc.stderr?.on('data', (d) => console.error('[mouse/teclado]', String(d).trim()));
  proc.on('message', (m) => {
    if (m?.t === 'status') { inputStatus = m.status; pushState(); }
    else if (m?.t === 'log') (m.level === 'error' ? console.error : m.level === 'warn' ? console.warn : console.log)(m.text);
  });
  proc.on('exit', (code) => {
    if (inputProc !== proc) return;
    inputProc = null;
    if (app.isQuitting) return;
    inputCrashes++;
    console.error(`[mouse/teclado] o processo saiu (código ${code}): reabrindo`);
    setTimeout(startInputWorker, Math.min(30_000, 1000 * inputCrashes));
  });
  sendInputSession();
  connectInputPort();
}
// canal direto janela invisível -> processo do mouse/teclado (refeito se um dos dois reabrir)
function connectInputPort() {
  if (!inputProc || !hostWin || hostWin.isDestroyed()) return;
  const { port1, port2 } = new MessageChannelMain();
  inputProc.postMessage({ t: 'port' }, [port1]);
  hostWin.webContents.postMessage('hmd:input-port', null, [port2]);
}
// telas da sessão (o processo do mouse converte as coordenadas com elas); sem sessão, solta tudo
// ---------------------------------------------------------------- motor de imagem nítida (experimental)
// Liga a pedido do outro PC: o FFmpeg captura o monitor, a janela invisível manda os quadros por um canal
// de dados e o vídeo normal do WebRTC fica parado enquanto isso.
let engineStop = null;
let engineRun = 0;
function stopEngine() {
  engineRun++;
  engineStop?.();
  engineStop = null;
}
const toHost = (m) => hostWin?.webContents.send('hmd:host', m);
async function setEngine(on) {
  stopEngine();
  const run = engineRun;
  const s = session;
  if (!s) return;
  const fail = (error) => {
    if (run !== engineRun) return;
    stopEngine();
    console.warn('[motor] desligado:', error);
    toHost({ type: 'engine', on: false });
    sendCtlToViewer({ t: 'engine', available: true, on: false, error });
  };
  if (!on) { toHost({ type: 'engine', on: false }); return sendCtlToViewer({ t: 'engine', available: true, on: false }); }
  const scr = s.current;
  if (!scr || scr.all) return fail('escolha uma tela só (não funciona com "Todas as telas")');
  if (!(await engine.probe())) return fail('este PC não tem o FFmpeg 8 no PATH ou uma placa NVIDIA');
  const hmonitor = await winHelper.monitorAt(scr.rect.x + scr.rect.width / 2, scr.rect.y + scr.rect.height / 2);
  if (run !== engineRun || session !== s) return;
  if (!hmonitor) return fail('não achei o monitor');
  console.log(`[motor] capturando ${scr.label} (${scr.width}x${scr.height}) em 4:4:4`);
  toHost({ type: 'engine', on: true });
  sendCtlToViewer({ t: 'engine', available: true, on: true });
  engineStop = engine.start({
    hmonitor,
    onConfig: (c) => toHost({ type: 'engine-config', codec: c.codec, description: c.description.toString('base64') }),
    onFrame: (data, key) => toHost({ type: 'engine-frame', data, key }),
    onExit: fail,
  });
}

function sendInputSession() {
  toInput({
    t: 'session',
    session: session?.current
      ? { sid: session.sid, screens: session.screens.map(({ sourceId, rect }) => ({ sourceId, rect })), current: session.current.sourceId }
      : null,
  });
}
// Windows: área de transferência e vigia de janela de administrador num processo à parte
const winHelper = new WinHelper({ onForeground: (on, name) => onAdminForeground(on, name) });
const USE_HELPER = process.platform === 'win32';
clip.init(winHelper);
// último passo por onde o processo principal passou (o alarme de travamento mostra no log)
let lastStep = '-';
const step = (name) => { lastStep = `${name} às ${new Date().toISOString().slice(11, 19)}`; };
let wss = null;
let session = null; // { sid, ws, send, peer, ip, screens, current }
let sessionSeq = 0; // cada sessão tem um número: sinais atrasados de uma sessão antiga são descartados

// Batimento: se o PC controlador travar, desligar sem avisar ou perder a rede, a conexão TCP fica
// "meio aberta" e o evento 'close' nunca chega. Sem isto, este PC ficava "ocupado" até o WebRTC
// desistir (no log real, mais de 1 hora) e ninguém conseguia conectar de novo.
const PING_MS = 5_000;
const DEAD_MS = 20_000;
let lastTick = Date.now();
function startHeartbeat() {
  setInterval(() => {
    const now = Date.now();
    // se ESTE PC travou (o timer não rodou), não derruba quem estava conectado: só recomeça a contar
    const frozen = now - lastTick > PING_MS * 3;
    lastTick = now;
    for (const ws of wss?.clients || []) {
      if (frozen) ws.lastPong = now;
      if (now - (ws.lastPong || now) > DEAD_MS) {
        console.log('[servidor] o outro PC parou de responder: encerrando a conexão');
        ws.terminate(); // dispara o 'close', que encerra a sessão
        continue;
      }
      try { ws.ping(); } catch {}
    }
  }, PING_MS);
}

// Uma sessão está "morta" se o outro lado não responde há um tempo: aí uma conexão nova pode assumir.
const sessionStale = () => session && Date.now() - (session.ws.lastPong || 0) > PING_MS * 2;

function startServer() {
  // a mesma porta atende a sinalização (WebSocket) e a página para celular (src/mobile.js)
  const server = http.createServer(mobile.handler({
    enabled: () => settings.allowIncoming,
    pcs: () => [{ id: settings.deviceId, name: myName(), self: true }, ...peerList(true)],
  }));
  wss = new WebSocketServer({ server, maxPayload: 1 << 20 }); // repassa os erros do servidor http
  server.listen(PORT);
  wss.on('error', (e) => console.error('[servidor]', e.message));
  startHeartbeat();
  wss.on('connection', (ws, req) => {
    const ip = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
    const link = new Pake.Host({
      write: (raw) => { if (ws.readyState === 1) ws.send(raw); },
      info: { salt: settings.salt, iter: PBKDF2_ITER, hostId: settings.deviceId, hostName: myName() },
      keyFor: secretKey,
    });
    const send = (m) => link.send(m);
    ws.lastPong = Date.now();
    ws.on('pong', () => { ws.lastPong = Date.now(); });

    // segunda conexão do mesmo controlador, só para imagens e arquivos: entra com o número e a chave
    // que ele recebeu pelo canal cifrado da sessão
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/arquivos') {
      if (!session?.xferKey || session.ip !== ip || url.searchParams.get('id') !== session.xferId) return ws.close();
      session.xfer?.close();
      session.xfer = newTransfer(ws, session.xferKey, null);
      return;
    }

    if (!settings.allowIncoming) { send({ type: 'error', reason: 'disabled' }); return ws.close(); }
    if (sessionStale()) { console.log('[servidor] sessão anterior sem resposta: liberando'); endSession(); }
    // o mesmo PC reconectando (ex.: o app dele travou e foi reaberto) passa: a troca acontece depois da senha
    if (session && session.ip !== ip) { send({ type: 'error', reason: 'busy' }); return ws.close(); }
    // versões antigas não mandam o "v": recusa antes de elas mandarem a prova antiga, que dá para quebrar
    // fora da rede
    if (url.searchParams.get('v') !== String(Pake.VERSION)) {
      noticeOldVersion(ip);
      send({ type: 'error', reason: 'old' });
      return ws.close();
    }
    if (locked(ip)) { send({ type: 'error', reason: 'locked' }); return ws.close(); }

    // quem ainda não entrou ocupa memória e conta: poucos por IP
    if ((waiting.get(ip) || 0) >= MAX_WAITING) return ws.terminate();
    waiting.set(ip, (waiting.get(ip) || 0) + 1);
    let counted = true;
    const doneWaiting = () => {
      if (!counted) return;
      counted = false;
      const n = waiting.get(ip) - 1;
      if (n) waiting.set(ip, n); else waiting.delete(ip);
    };

    let authed = false;
    link.start();
    // 3 minutos para a pessoa digitar; depois de começar a troca, quem responde é o app, na hora
    const giveUp = (ms) => setTimeout(() => { if (!authed) ws.terminate(); }, ms);
    let timeout = giveUp(3 * 60_000);
    const patience = (ms) => { clearTimeout(timeout); timeout = giveUp(ms); };

    ws.on('message', async (raw) => {
      let m;
      let entry;
      try {
        m = link.chan ? link.chan.open(raw) : JSON.parse(raw);
        if (!authed) {
          if (m?.type === 'pake') { patience(10_000); return link.reply(m); }
          if (m?.type !== 'pake-confirm') return;
          // confere aqui também: várias conexões abertas ao mesmo tempo não rendem palpites a mais
          if (locked(ip)) { send({ type: 'error', reason: 'locked' }); return ws.close(); }
        }
      } catch (e) {
        console.warn(`[servidor] conexão de ${ip} encerrada: ${e.message}`);
        return ws.terminate();
      }

      if (!authed) {
        if (sessionStale()) endSession();
        if (session && session.ip !== ip) { send({ type: 'error', reason: 'busy' }); return ws.close(); }
        try { entry = link.confirm(m); } catch { return ws.terminate(); }
        if (!entry.ok) {
          registerFail(ip, entry.via);
          if (locked(ip)) { send({ type: 'error', reason: 'locked' }); return ws.close(); }
          send({ type: 'auth-fail' });
          patience(3 * 60_000);
          return link.start();
        }
        authed = true;
        clearTimeout(timeout);
        doneWaiting();
        fails.delete(ip);
        if (session) { // o mesmo PC voltou com a senha certa: a sessão antiga dele fica para trás
          console.log('[servidor] o mesmo PC reconectou: trocando a sessão antiga pela nova');
          endSession();
        }
        const mine = session = { sid: ++sessionSeq, ws, send, peer: entry.name || 'Outro PC', ip, screens: [], current: null };
        try {
          mine.screens = await listScreens();
        } catch (e) {
          console.error('[telas]', e);
        }
        // enquanto as telas eram listadas, esta conexão caiu ou o mesmo aparelho entrou de novo
        if (session !== mine) return ws.close();
        const first = session.screens.find((s) => s.primary) || session.screens[0];
        if (!first) { send({ type: 'error', reason: 'noscreen' }); return ws.close(); }
        send({ type: 'auth-ok', via: entry.via, screens: publicScreens(), current: first.sourceId, canVirtual: CAN_VIRTUAL, typing: true });
        startCapture(first, true);
        showBanner();
        pushState();
        return;
      }

      if (session?.ws !== ws) return;
      if (m.type === 'answer' || m.type === 'ice') hostWin?.webContents.send('hmd:host', { type: 'signal', data: m });
    });

    ws.on('close', () => {
      clearTimeout(timeout);
      doneWaiting();
      if (session?.ws === ws) endSession();
    });
    ws.on('error', () => {});
  });
}

const IS_LINUX = process.platform === 'linux';
// id que o Chromium entende como "a área de trabalho inteira" (todas as telas numa imagem)
const ALL_SCREENS = 'screen:-1:0';
// nomes com que os drivers de monitor virtual costumam aparecer
const VIRTUAL_RE = /virtual|vdd|idd|mtt|parsec|spacedesk|dummy/i;
// quantas telas extras dá para mandar ao mesmo tempo (fora a principal)
const MAX_EXTRAS = 3;

async function listScreens() {
  step('listar telas');
  const displays = screen.getAllDisplays();
  const primary = screen.getPrimaryDisplay();
  // No Linux não chamamos o desktopCapturer aqui: no Wayland cada chamada abre a janela do sistema
  // para escolher a tela. A lista sai das telas do sistema, e a escolha de verdade é feita no portal.
  const sources = IS_LINUX
    ? displays.map((d) => ({ id: `display:${d.id}`, display_id: String(d.id) }))
    : await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
  const list = sources.map((s, i) => {
    const d = displays.find((x) => String(x.id) === s.display_id) || displays[i] || primary;
    // pixels físicos (o SendInput trabalha neles); dipToScreenRect só existe no Windows
    const rect = process.platform === 'win32'
      ? screen.dipToScreenRect(null, d.bounds)
      : { x: Math.round(d.bounds.x * d.scaleFactor), y: Math.round(d.bounds.y * d.scaleFactor),
          width: Math.round(d.bounds.width * d.scaleFactor), height: Math.round(d.bounds.height * d.scaleFactor) };
    const virtual = VIRTUAL_RE.test(d.label || '') || d.id === vdisp.displayId;
    return {
      sourceId: s.id,
      label: `Tela ${i + 1}${d.id === primary.id ? ' (principal)' : ''}${virtual ? ' (monitor virtual)' : ''}`,
      width: rect.width,
      height: rect.height,
      primary: d.id === primary.id,
      virtual,
      rect,
    };
  });
  // Windows: uma opção com todas as telas juntas numa imagem só (para quem só tem um monitor)
  if (process.platform === 'win32' && list.length > 1) {
    const x0 = Math.min(...list.map((s) => s.rect.x)), y0 = Math.min(...list.map((s) => s.rect.y));
    const x1 = Math.max(...list.map((s) => s.rect.x + s.rect.width)), y1 = Math.max(...list.map((s) => s.rect.y + s.rect.height));
    const rect = { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
    // a imagem sai reduzida para no máximo 1920 de largura: com 3840 o codificador cai para ~32 fps,
    // e quem usa esta opção tem um monitor só (não mostraria mais que isso). O mouse usa o rect inteiro.
    const k = Math.min(1, 1920 / rect.width);
    const width = Math.round(rect.width * k / 2) * 2, height = Math.round(rect.height * k / 2) * 2;
    list.push({ sourceId: ALL_SCREENS, label: 'Todas as telas', width, height, primary: false, all: true, rect });
  }
  return list;
}

const publicScreens = () =>
  (session?.screens || []).map(({ sourceId, label, width, height, primary, all, virtual }) =>
    ({ sourceId, label, width, height, primary, all: !!all, virtual: !!virtual }));


function startCapture(scr, first) {
  step('iniciar captura');
  session.current = scr;
  sendInputSession();
  const msg = {
    type: first ? 'start' : 'switch',
    sid: session.sid,
    sourceId: scr.sourceId, width: scr.width, height: scr.height,
    audio: !IS_LINUX && first, // som do sistema só no Windows (e só na primeira captura)
    // vagas de vídeo extras para o "Espalhar telas" (ficam vazias até o outro lado pedir)
    // (no GNOME sempre pelo menos uma: a tela virtual pode ser criada no meio da sessão)
    extras: Math.min(Math.max(session.screens.filter((s) => !s.all).length - 1, CAN_VIRTUAL ? 1 : 0), MAX_EXTRAS),
  };
  // A captura usa getDisplayMedia nos dois sistemas: o setDisplayMediaRequestHandler abaixo entrega
  // a tela pedida. É disparada com "gesto do usuário" porque a janela é invisível.
  pendingCapture = { sourceId: scr.sourceId, audio: msg.audio };
  hostWin.webContents
    .executeJavaScript(`window.__hmdHost(${JSON.stringify(msg)})`, true)
    .catch((e) => console.error('[servidor] captura:', e.message));
}

// Linux: o portal decide qual tela é capturada. Descobrimos qual é pelo tamanho do vídeo,
// para o mouse cair no lugar certo.
function onCaptured({ width, height, label, slot, sourceId }) {
  if (!session || !width || !height) return;
  console.log(`[servidor] capturando ${width}x${height} ${label || ''}${slot ? ` (vaga extra ${slot})` : ''}`);
  if (!IS_LINUX) return; // no Windows a tela é exatamente a pedida
  // várias telas do mesmo tamanho (ex.: a tela virtual igual à de verdade): fica com a pedida
  const same = session.screens.filter((s) => !s.all && s.width === width && s.height === height);
  const match = same.find((s) => s.sourceId === sourceId) || same[0]
    || session.screens.find((s) => Math.abs(s.width / s.height - width / height) < 0.01)
    || (slot ? null : session.current);
  if (slot) {
    if (match) sendCtlToViewer({ t: 'extra-screen', slot, sourceId: match.sourceId });
    return;
  }
  if (match && match !== session.current) {
    session.current = match;
    sendInputSession();
    sendCtlToViewer({ t: 'screens', screens: publicScreens(), current: match.sourceId });
  }
}

// Responde ao getDisplayMedia da janela invisível.
//   • Windows: entrega a tela pedida (pendingCapture) e, na primeira captura, o som do sistema;
//   • Linux: no Wayland a chamada abre o portal do sistema e a pessoa escolhe a tela.
// O caminho antigo (getUserMedia + chromeMediaSourceId) ficava preso em ~38 fps no Electron 44 e
// derrubava o app no Wayland.
let pendingCapture = null;

// Linux (Wayland): a janela do sistema para escolher a tela aparece no desktopCapturer.getSources.
// O Chromium guarda uma "chave de reabertura" do portal para a tela escolhida (enquanto o app estiver
// aberto): se pedirmos de novo a MESMA fonte, sem chamar getSources, a captura volta direto, sem
// perguntar. Por isso guardamos a fonte escolhida para cada tela pedida (a principal e a virtual) e
// só abrimos a janela do sistema na primeira vez, ou se a fonte guardada parar de funcionar.
const linuxSources = new Map(); // tela pedida (display:<id>) -> fonte escolhida no portal { id, name }
function linuxPick(callback) {
  const key = pendingCapture?.sourceId || 'principal';
  const saved = linuxSources.get(key);
  if (saved) {
    console.log(`[servidor] reabrindo a tela escolhida antes (${saved.name || saved.id}), sem perguntar`);
    linuxPending = { key, reused: true };
    return callback({ video: saved });
  }
  desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } }).then((sources) => {
    const src = sources[0];
    if (!src) return callback({});
    linuxSources.set(key, { id: src.id, name: src.name });
    linuxPending = { key, reused: false };
    callback({ video: src });
  }).catch((e) => { console.error('[servidor] portal:', e.message); callback({}); });
}
// se a fonte guardada falhar (o sistema esqueceu a permissão), a próxima vez pergunta de novo
let linuxPending = null;
function linuxCaptureFailed() {
  if (linuxPending) linuxSources.delete(linuxPending.key);
  linuxPending = null;
}

function setupDisplayMediaHandler() {
  const { session: electronSession } = require('electron');
  electronSession.defaultSession.setDisplayMediaRequestHandler(async (_req, callback) => {
    try {
      if (IS_LINUX) return linuxPick(callback);
      const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
      const wanted = IS_LINUX ? sources[0]
        : pendingCapture?.sourceId === ALL_SCREENS ? { id: ALL_SCREENS, name: 'Todas as telas' }
        : sources.find((s) => s.id === pendingCapture?.sourceId) || sources[0];
      if (!wanted) return callback({});
      const streams = { video: wanted };
      if (!IS_LINUX && pendingCapture?.audio) streams.audio = 'loopback';
      callback(streams);
    } catch (e) {
      console.error('[servidor] portal:', e.message);
      callback({});
    }
  });
}

// ---- tela virtual (Linux com GNOME/Wayland): um monitor a mais, criado pelo src/input/virtual_display.py
// pela API do próprio GNOME. Existe enquanto o script estiver aberto; some quando a sessão acaba.
const CAN_VIRTUAL = IS_LINUX && process.env.XDG_SESSION_TYPE === 'wayland'
  && /gnome/i.test(process.env.XDG_CURRENT_DESKTOP || '');
const vdisp = { proc: null, displayId: null, before: null };
function startVirtualDisplay(width, height) {
  step('criar tela virtual');
  if (!CAN_VIRTUAL) return Promise.resolve({ ok: false, error: 'só funciona no Linux com GNOME (Wayland)' });
  if (vdisp.proc) return Promise.resolve({ ok: true });
  const w = Math.min(Math.max(width | 0, 640), 7680), h = Math.min(Math.max(height | 0, 480), 4320);
  const { spawn } = require('child_process');
  const file = path.join(__dirname, 'input', 'virtual_display.py').replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
  vdisp.before = new Set(screen.getAllDisplays().map((d) => d.id));
  const proc = spawn('python3', ['-u', file, String(w), String(h)], { stdio: ['pipe', 'pipe', 'pipe'] });
  vdisp.proc = proc;
  console.log(`[tela virtual] criando ${w}x${h}`);
  return new Promise((resolve) => {
    let done = false;
    const finish = (r) => { if (!done) { done = true; resolve(r); } };
    proc.stdout.on('data', (d) => {
      const out = String(d);
      if (/^ready/m.test(out)) { console.log('[tela virtual] pronta'); finish({ ok: true }); }
      const e = out.match(/^error (.*)$/m);
      if (e) { console.error('[tela virtual]', e[1]); finish({ ok: false, error: e[1] }); stopVirtualDisplay(); }
    });
    proc.stderr.on('data', (d) => console.error('[tela virtual]', String(d).trim()));
    proc.on('error', (e) => { finish({ ok: false, error: `python3 não abriu: ${e.message}` }); });
    proc.on('exit', (code) => {
      if (vdisp.proc === proc) { vdisp.proc = null; vdisp.displayId = null; }
      console.log('[tela virtual] encerrada', code ?? '');
      finish({ ok: false, error: `o script saiu (código ${code})` });
    });
    setTimeout(() => finish({ ok: false, error: 'a tela virtual não ficou pronta em 25 s' }), 25_000);
  });
}
function stopVirtualDisplay() {
  const proc = vdisp.proc;
  if (!proc) return;
  vdisp.proc = null;
  vdisp.displayId = null;
  try { proc.stdin.write('quit\n'); } catch {}
  setTimeout(() => { try { proc.kill(); } catch {} }, 2000);
}

// telas apareceram/sumiram (tela virtual, monitor plugado): atualiza a lista da sessão e o mouse
let displaysTimer = null;
function onDisplaysChanged() {
  clearTimeout(displaysTimer);
  displaysTimer = setTimeout(async () => {
    step('telas mudaram');
    if (vdisp.proc && !vdisp.displayId && vdisp.before) {
      const nova = screen.getAllDisplays().find((d) => !vdisp.before.has(d.id));
      if (nova) vdisp.displayId = nova.id;
    }
    if (!session) return;
    session.screens = await listScreens().catch(() => session.screens);
    if (!session) return;
    session.current = session.screens.find((x) => x.sourceId === session.current?.sourceId)
      || session.screens.find((x) => x.primary) || session.screens[0];
    sendInputSession();
    console.log('[servidor] telas agora:', session.screens.map((x) => x.label).join(', '));
    sendCtlToViewer({ t: 'screens', screens: publicScreens(), current: session.current?.sourceId, canVirtual: CAN_VIRTUAL });
  }, 600);
}

function endSession() {
  step('encerrar sessão');
  if (!session) return;
  hostWin?.webContents.send('hmd:host', { type: 'stop' });
  try { session.ws.close(); } catch {}
  session.xfer?.close();
  session = null;
  stopEngine();
  sendInputSession(); // solta botões e teclas que ficaram apertados
  bannerHidden = false;
  stopVirtualDisplay();
  hideBanner();
  newCode(); // código novo a cada sessão
  pushState();
}

// ---- mensagens que chegam do PC controlador (via canal de dados do WebRTC)
async function handleCtl(str) {
  step('controle');
  if (!session) return;
  let m;
  try { m = JSON.parse(str); } catch { return; }
  if (m.t === 'screen') {
    session.screens = await listScreens().catch(() => session.screens);
    const scr = session.screens.find((s) => s.sourceId === m.sourceId);
    if (scr) {
      toInput({ t: 'release' });
      startCapture(scr, false);
      if (engineStop) setEngine(true);
      sendCtlToViewer({ t: 'screens', screens: publicScreens(), current: scr.sourceId });
    }
  } else if (m.t === 'engine') {
    await setEngine(!!m.on);
  } else if (m.t === 'virtual') {
    if (!m.on) { stopVirtualDisplay(); return; }
    const r = await startVirtualDisplay(m.width || 1920, m.height || 1080);
    sendCtlToViewer({ t: 'virtual', ok: r.ok, error: r.error });
    if (r.ok) onDisplaysChanged();
  } else if (m.t === 'extra') {
    const slot = m.slot | 0;
    if (slot < 1 || slot > MAX_EXTRAS) return;
    const scr = m.sourceId ? session.screens.find((x) => x.sourceId === m.sourceId && !x.all) : null;
    if (m.sourceId && !scr) return;
    if (scr) pendingCapture = { sourceId: scr.sourceId, audio: false };
    hostWin.webContents
      .executeJavaScript(`window.__hmdHost(${JSON.stringify({
        type: 'extra', slot, sourceId: scr?.sourceId || null, width: scr?.width, height: scr?.height,
      })})`, true)
      .catch((e) => console.error('[servidor] tela extra:', e.message));
  } else if (m.t === 'clip' && typeof m.text === 'string') {
    setClipboardFromRemote({ type: 'text', text: m.text });
  }
}

// Linux: libera o /dev/uinput para o usuário logado (mesma regra do install.sh), pedindo a senha
// pela janela do sistema (pkexec), e reabre o injetor.
function fixLinuxInput() {
  if (process.platform !== 'linux') return { ok: false, message: 'Só no Linux.' };
  const script = [
    'mkdir -p /etc/udev/rules.d /etc/modules-load.d',
    `printf '%s\\n' 'KERNEL=="uinput", MODE="0660", TAG+="uaccess", OPTIONS+="static_node=uinput"' > /etc/udev/rules.d/60-hyperdesk-uinput.rules`,
    'echo uinput > /etc/modules-load.d/hyperdesk-uinput.conf',
    'modprobe uinput || true',
    'udevadm control --reload-rules || true',
    'udevadm trigger --subsystem-match=misc --action=change || true',
  ].join(' && ');
  return new Promise((resolve) => {
    const { spawn } = require('child_process');
    const p = spawn('pkexec', ['sh', '-c', script], { stdio: 'ignore' });
    p.on('error', () => resolve({ ok: false, message: 'Não achei o pkexec. Rode o instalador pelo terminal (veja o README).' }));
    p.on('exit', (code) => {
      if (code !== 0) return resolve({ ok: false, message: code === 126 ? 'Cancelado.' : `Falhou (código ${code}).` });
      setTimeout(() => {
        toInput({ t: 'restart' });
        setTimeout(() => {
          pushState();
          const ok = inputStatus.startsWith('ok');
          resolve({ ok, message: ok ? 'Controle liberado.' : 'Regra criada. Se ainda não funcionar, saia e entre de novo na sessão.' });
        }, 3000);
      }, 800);
    });
  });
}

// ---------------------------------------------------------------- janela de administrador em primeiro plano
// O Windows descarta em silêncio o mouse/teclado enviados a uma janela de administrador (UIPI). Quem
// controla recebe um aviso enquanto isso durar, senão parece que o Hyperdesk travou.
const adminFg = { on: false, name: '' };
function onAdminForeground(on, name) {
  adminFg.on = on;
  adminFg.name = name;
  if (!session) return;
  if (on) console.warn(`[servidor] janela de administrador em primeiro plano (${name}): o Windows bloqueia o controle remoto nela`);
  sendCtlToViewer({ t: 'admin', on, name });
}
// repete enquanto durar (o canal pode abrir depois do aviso, e o viewer esconde se parar de receber)
setInterval(() => { if (session && adminFg.on) sendCtlToViewer({ t: 'admin', on: true, name: adminFg.name }); }, 2000);

const sendCtlToViewer =(m) => hostWin?.webContents.send('hmd:host', { type: 'ctl-send', data: JSON.stringify(m) });

// ---------------------------------------------------------------- área de transferência (nos dois sentidos)
// Texto vai pelo canal de dados do WebRTC; imagem e arquivos, pelo canal de transferência (abaixo).
//
// Evita o laço "a cópia daqui volta a ser a de lá": se o outro PC não conseguir gravar o que
// mandamos (no Wayland, um app sem foco não grava), ele relê o conteúdo antigo e o devolve. Por isso:
// - depois de gravar, relemos e guardamos o que ficou de fato (gravação falha não vira "cópia nova");
// - um conteúdo remoto igual ao último recebido, logo depois de uma cópia local, é eco e é ignorado;
// - leitura e gravação passam pela mesma fila, para o polling não ler no meio de uma gravação.
let lastClip = '';        // assinatura do que está na área de transferência daqui
let adoptClip = true;     // a próxima leitura só registra o que há, sem mandar
let lastRemoteClip = null;
let lastLocalSentAt = 0;
let clipBeforeLocal = null;
let clipQueue = Promise.resolve();
let polling = false;
const ECHO_WINDOW_MS = 5000;
const clipTask = (fn) => (clipQueue = clipQueue.then(fn, fn));

function setClipboardFromRemote(item) {
  if (item.type === 'text' && item.text.length > 1_000_000) return;
  return clipTask(async () => {
    step('gravar área de transferência');
    const sig = await clip.signature(item);
    // eco: logo depois de uma cópia local, o outro lado devolve o que já tinha (o último que
    // recebemos dele, ou o que estava aqui antes da cópia)
    const isEcho = sig !== lastClip && Date.now() - lastLocalSentAt < ECHO_WINDOW_MS
      && (sig === lastRemoteClip || sig === clipBeforeLocal);
    lastRemoteClip = sig;
    if (isEcho) { console.log('[área de transferência] eco do outro PC ignorado'); return; }
    if (sig === lastClip) return;
    await clip.write(item);
    const back = await clip.read(true);
    if (!back) { adoptClip = true; return; }
    lastClip = await clip.signature(back);
    if (back.type !== item.type) console.warn(`[área de transferência] não consegui gravar o que chegou (${item.type})`);
  });
}

function pollClipboard() {
  if (polling) return; // a leitura anterior ainda não voltou
  polling = true;
  clipTask(async () => {
    step('ler área de transferência');
    const item = await clip.read();
    if (!item) return;
    const sig = await clip.signature(item);
    if (adoptClip) { adoptClip = false; lastClip = sig; return; }
    if (sig === lastClip) return;
    clipBeforeLocal = lastClip;
    lastClip = sig;
    if (item.type === 'text' && (!item.text || item.text.length > 1_000_000)) return;
    lastLocalSentAt = Date.now();
    if (item.type === 'text') {
      if (session) sendCtlToViewer({ t: 'clip', text: item.text });
      for (const wc of viewers.keys()) if (!wc.isDestroyed()) wc.send('hmd:clip-local', item.text);
      return;
    }
    // sem esperar: um arquivo grande não pode parar a fila da área de transferência
    const paths = item.type === 'image' ? [item.path] : item.paths;
    // arquivos que vieram do outro PC não voltam para ele (senão ficam indo e vindo)
    if (item.type === 'files' && paths.every((f) => f.startsWith(receivedDir() + path.sep))) return;
    for (const x of transfers()) x.send(paths, item.type === 'image' ? 'clip-image' : 'clip-files');
  }).catch((e) => console.error('[área de transferência]', e.message)).finally(() => { polling = false; });
}

// ---------------------------------------------------------------- imagens e arquivos (src/transfer.js)
const transfers = () => [session?.xfer, ...[...viewers.values()].map((t) => t.xfer)].filter((x) => x?.ready);
const receivedDir = () => path.join(app.getPath('temp'), 'hyperdesk-recebidos');
const downloadsDir = () => env('HMD_DOWNLOADS') || path.join(app.getPath('downloads'), 'Hyperdesk');

// o que é copiar/colar fica numa pasta temporária (quem cola faz a própria cópia); arrastado vai para
// Downloads. No Linux ainda não dá para pôr arquivos na área de transferência: também vão para Downloads.
function destFor(kind, id) {
  if (kind === 'drop' || (kind === 'clip-files' && !USE_HELPER)) return downloadsDir();
  return path.join(receivedDir(), id);
}

function cleanReceived() {
  try {
    for (const n of fs.readdirSync(receivedDir())) {
      const dir = path.join(receivedDir(), n);
      if (Date.now() - fs.statSync(dir).mtimeMs > 2 * 24 * 3600_000) fs.rmSync(dir, { recursive: true, force: true });
    }
  } catch {}
}

function notify(body, onClick) {
  if (!Notification.isSupported()) return;
  const n = new Notification({ title: 'Hyperdesk', body, icon: iconPath });
  if (onClick) n.on('click', onClick);
  n.show();
}

async function onReceived({ kind, paths, dir, started }) {
  console.log(`[arquivos] recebido (${kind}): ${paths.length} item(ns) em ${dir}`);
  if (kind === 'drop' || (kind === 'clip-files' && !USE_HELPER)) {
    notify(paths.length === 1 ? `Arquivo recebido: ${path.basename(paths[0])}` : `${paths.length} arquivos recebidos`,
      () => shell.showItemInFolder(paths[0]));
    return;
  }
  // copiaram outra coisa aqui enquanto o arquivo vinha: a cópia daqui é a mais nova
  if (lastLocalSentAt > started) return;
  await setClipboardFromRemote(kind === 'clip-image' ? { type: 'image', path: paths[0] } : { type: 'files', paths });
}

// tab: a aba deste PC (quando é este PC que controla); sem ela, este é o PC controlado
function newTransfer(ws, key, tab) {
  const report = (p) => { if (tab && !tab.view.webContents.isDestroyed()) tab.view.webContents.send('hmd:xfer', p); };
  return new Transfer(ws, Buffer.from(key, 'hex'), {
    server: !tab,
    destFor,
    onReceived: async (r) => {
      await onReceived(r);
      report({ received: r.kind });
    },
    onProgress: report,
    onError: (e, way) => {
      console.error(`[arquivos] ${way === 'send' ? 'envio' : 'recebimento'} falhou: ${e.message}`);
      if (tab) report({ error: e.message });
      else notify(`Não deu para transferir: ${e.message}`);
    },
  });
}

// o outro lado entregou a chave desta sessão: abre o canal de arquivos
function openViewerTransfer(tab, key, id) {
  if (!/^[0-9a-f]{64}$/.test(key) || !/^[0-9a-f]{16}$/.test(id)) return;
  const { host, port } = tab.params;
  const ws = new WebSocket(`ws://${host.includes(':') ? `[${host}]` : host}:${port}/arquivos?id=${id}`, { maxPayload: 1 << 20 });
  ws.on('error', (e) => console.error('[arquivos] não conectou:', e.message));
  ws.on('open', () => {
    if (![...viewers.values()].includes(tab)) return ws.close();
    tab.xfer?.close();
    tab.xfer = newTransfer(ws, key, tab);
  });
}

// ---------------------------------------------------------------- descoberta na rede local
const peers = new Map(); // id -> { id, name, port, address, tailscale, seen }
let udp = null;

function broadcastAddrs() {
  const out = new Set(['255.255.255.255']);
  for (const { address, netmask } of myIps()) {
    const a = address.split('.').map(Number);
    const m = netmask.split('.').map(Number);
    out.add(a.map((x, i) => (x & m[i]) | (~m[i] & 255)).join('.'));
  }
  return [...out];
}

function startDiscovery() {
  udp = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  udp.on('error', (e) => console.error('[descoberta]', e.message));
  udp.on('message', (buf, rinfo) => {
    let m;
    try { m = JSON.parse(buf); } catch { return; }
    if (m.app !== APP_ID || !m.id || m.id === settings.deviceId) return;
    const prev = peers.get(m.id);
    peers.set(m.id, {
      id: m.id, name: String(m.name || '').slice(0, 60), port: m.port | 0,
      address: prev?.address && Date.now() - prev.seen < 5000 ? prev.address : rinfo.address,
      // só para o celular fora de casa (src/mobile.js); versões antigas não mandam
      tailscale: net.isIPv4(m.tailscale) && mobile.isTailscale(m.tailscale) ? m.tailscale : null,
      seen: Date.now(),
    });
    if (!prev) pushPeers();
  });
  udp.bind(DISCOVERY_PORT, () => { try { udp.setBroadcast(true); } catch {} });

  setInterval(() => {
    if (!settings.allowIncoming) return;
    const tailscale = myIps().find((i) => mobile.isTailscale(i.address))?.address;
    const msg = Buffer.from(JSON.stringify({ app: APP_ID, v: 1, id: settings.deviceId, name: myName(), port: PORT, tailscale }));
    for (const addr of broadcastAddrs()) udp.send(msg, DISCOVERY_PORT, addr, () => {});
  }, 2000);

  setInterval(() => {
    let changed = false;
    for (const [id, p] of peers) if (Date.now() - p.seen > 7000) { peers.delete(id); changed = true; }
    if (changed) pushPeers();
  }, 3000);
}

const peerList = (withTailscale) => [...peers.values()].map(({ id, name, port, address, tailscale }) =>
  ({ id, name, port, address, ...(withTailscale && { tailscale }) }));
function pushPeers() { mainWin?.webContents.send('hmd:peers', peerList()); }

// ---------------------------------------------------------------- janelas
let mainWin = null;
let hostWin = null;
let bannerWin = null;
let tray = null;
// Sessões em que ESTE PC controla outros: cada uma é uma aba (WebContentsView com o viewer.html)
// dentro de uma janela só. webContents da aba -> { params, view, title, state }
const viewers = new Map();
let tabsWin = null;
let tabOrder = []; // webContents na ordem das abas
let activeTab = null;
const MAX_TABS = 10;
const TABBAR_H = 38;

const iconPath = path.join(__dirname, '..', 'assets', 'icon.png');
const webPrefs = (extra = {}) => ({
  preload: path.join(__dirname, 'preload.js'),
  contextIsolation: true,
  nodeIntegration: false,
  ...extra,
});

function state() {
  return {
    name: myName(),
    ips: myIps().map((i) => i.address),
    port: PORT,
    mobile: mobile.addresses(myIps()),
    code: access.code,
    allowIncoming: settings.allowIncoming,
    showBanner: settings.showBanner,
    hasPassword: !!settings.passwordKey,
    autostart: autostart.supported() ? autostart.isOn() : null,
    session: session ? { peer: session.peer, ip: session.ip } : null,
    recent: settings.recent,
    version: app.getVersion(),
    platform: process.platform,
    inputStatus,
  };
}
function pushState() { mainWin?.webContents.send('hmd:state', state()); updateTray(); }

function createMainWindow({ show = true } = {}) {
  mainWin = new BrowserWindow({
    show,
    width: 980, height: 680, minWidth: 760, minHeight: 560,
    backgroundColor: '#0b0d12', title: 'Hyperdesk', icon: iconPath,
    autoHideMenuBar: true,
    webPreferences: webPrefs(),
  });
  mainWin.setMenu(null);
  mainWin.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  mainWin.on('close', (e) => {
    // com acesso liberado, fechar só esconde (o PC continua controlável pela bandeja)
    if (!app.isQuitting && settings.allowIncoming) { e.preventDefault(); mainWin.hide(); }
  });
  mainWin.on('closed', () => { mainWin = null; });
}

function showMain() {
  if (!mainWin) createMainWindow();
  mainWin.show();
  mainWin.focus();
}

function createHostWindow() {
  // janela invisível que captura a tela e mantém o WebRTC do lado controlado
  hostWin = new BrowserWindow({
    show: false, width: 200, height: 100,
    webPreferences: webPrefs({ backgroundThrottling: false }),
  });
  hostWin.webContents.on('did-finish-load', connectInputPort);
  hostWin.loadFile(path.join(__dirname, 'renderer', 'host.html'));
}

function ensureTabsWin() {
  if (tabsWin && !tabsWin.isDestroyed()) return tabsWin;
  tabsWin = new BrowserWindow({
    width: 1280, height: 800 + TABBAR_H, minWidth: 480, minHeight: 320 + TABBAR_H,
    backgroundColor: '#05060a', title: 'Hyperdesk — sessões', icon: iconPath,
    autoHideMenuBar: true,
    webPreferences: webPrefs(),
  });
  tabsWin.setMenu(null);
  tabsWin.loadFile(path.join(__dirname, 'renderer', 'tabs.html'));
  tabsWin.webContents.on('did-finish-load', pushTabs);
  for (const ev of ['resize', 'enter-full-screen', 'leave-full-screen']) tabsWin.on(ev, layoutTabs);
  tabsWin.on('close', (e) => {
    // várias sessões abertas: confirma na própria barra de abas antes de desconectar todas
    if (app.isQuitting || tabsWin.forceClose || tabOrder.length < 2) return;
    e.preventDefault();
    tabsWin.webContents.send('hmd:tabs-confirm-close', tabOrder.length);
  });
  tabsWin.on('closed', () => {
    tabsWin = null;
    for (const wc of [...tabOrder]) closeTab(wc);
  });
  return tabsWin;
}

function layoutTabs() {
  if (!tabsWin || tabsWin.isDestroyed()) return;
  const [w, h] = tabsWin.getContentSize();
  const top = tabsWin.isFullScreen() ? 0 : TABBAR_H; // em tela cheia a barra some
  for (const wc of tabOrder) {
    const t = viewers.get(wc);
    if (!t) continue;
    t.view.setBounds({ x: 0, y: top, width: w, height: Math.max(0, h - top) });
    t.view.setVisible(wc === activeTab);
  }
}

function pushTabs() {
  if (!tabsWin || tabsWin.isDestroyed()) return;
  const active = viewers.get(activeTab);
  tabsWin.setTitle(active ? `Hyperdesk — ${active.title}` : 'Hyperdesk — sessões');
  tabsWin.webContents.send('hmd:tabs', tabOrder.map((wc) => {
    const t = viewers.get(wc);
    return { id: wc.id, title: t.title, state: t.state, active: wc === activeTab };
  }), MAX_TABS);
}

function activateTab(wc) {
  if (!viewers.has(wc)) return;
  activeTab = wc;
  layoutTabs();
  // a aba escondida pede ao outro PC para parar o vídeo e fica muda (volta ao ser mostrada)
  for (const x of tabOrder) if (!x.isDestroyed()) x.send('hmd:tab-visible', x === wc);
  if (!wc.isDestroyed()) wc.focus();
  pushTabs();
}

function closeTab(wc) {
  const t = viewers.get(wc);
  if (!t) return;
  viewers.delete(wc);
  t.xfer?.close();
  const idx = tabOrder.indexOf(wc);
  tabOrder = tabOrder.filter((x) => x !== wc);
  if (tabsWin && !tabsWin.isDestroyed()) { try { tabsWin.contentView.removeChildView(t.view); } catch {} }
  if (!wc.isDestroyed()) wc.close(); // fecha a página: o WebRTC e a conexão caem junto
  if (activeTab === wc) activeTab = null;
  if (!tabsWin || tabsWin.isDestroyed()) return;
  if (!tabOrder.length) { tabsWin.forceClose = true; tabsWin.close(); return; }
  if (!activeTab) activateTab(tabOrder[Math.min(idx, tabOrder.length - 1)]);
  else pushTabs();
}

function openViewer(params) {
  // o mesmo PC já aberto: só mostra a aba dele
  for (const [wc, t] of viewers) {
    if (t.params.host === params.host && t.params.port === params.port) {
      activateTab(wc);
      tabsWin.show();
      tabsWin.focus();
      return;
    }
  }
  if (viewers.size >= MAX_TABS) throw new Error(`Dá para controlar até ${MAX_TABS} PCs ao mesmo tempo. Feche uma aba antes.`);
  const win = ensureTabsWin();
  const view = new WebContentsView({ webPreferences: webPrefs({ backgroundThrottling: false }) });
  view.setBackgroundColor('#05060a');
  const wc = view.webContents;
  // "Espalhar telas": a aba abre extra.html com o nome "extra-<vaga>-<id do monitor>";
  // ela nasce sem moldura em cima do monitor pedido e entra em tela cheia lá
  wc.setWindowOpenHandler(({ url, frameName }) => {
    const mm = /^extra-(\d+)-(\d+)$/.exec(frameName || '');
    if (!mm || !url.endsWith('/extra.html')) return { action: 'deny' };
    const d = screen.getAllDisplays().find((x) => String(x.id) === mm[2]) || screen.getPrimaryDisplay();
    return {
      action: 'allow',
      overrideBrowserWindowOptions: {
        x: d.bounds.x, y: d.bounds.y, width: d.bounds.width, height: d.bounds.height,
        frame: false, backgroundColor: '#000000', autoHideMenuBar: true, icon: iconPath,
        title: 'Hyperdesk', webPreferences: webPrefs({ backgroundThrottling: false }),
      },
    };
  });
  wc.on('did-create-window', (child) => {
    child.setMenu(null);
    child.once('ready-to-show', () => child.setFullScreen(true));
    setTimeout(() => { if (!child.isDestroyed()) child.setFullScreen(true); }, 400);
  });
  wc.on('destroyed', () => closeTab(wc));
  viewers.set(wc, { params: { ...params, myName: myName() }, view, title: params.name || params.host, state: 'connecting' });
  tabOrder.push(wc);
  win.contentView.addChildView(view);
  wc.loadFile(path.join(__dirname, 'renderer', 'viewer.html'));
  activateTab(wc);
  win.show();
  win.focus();
}

let bannerHidden = false; // a pessoa fechou a faixa nesta sessão
function showBanner() {
  step('aviso no topo');
  hideBanner();
  if (!session || !settings.showBanner || bannerHidden) return;
  const wa = screen.getPrimaryDisplay().workArea;
  const w = 420, h = 46;
  bannerWin = new BrowserWindow({
    x: Math.round(wa.x + (wa.width - w) / 2), y: wa.y + 8, width: w, height: h,
    frame: false, resizable: false, movable: true, alwaysOnTop: true, skipTaskbar: true,
    transparent: true, hasShadow: false, show: false, focusable: true,
    webPreferences: webPrefs(),
  });
  bannerWin.setAlwaysOnTop(true, 'screen-saver');
  bannerWin.loadFile(path.join(__dirname, 'renderer', 'banner.html'), { query: { peer: session?.peer || '' } });
  bannerWin.once('ready-to-show', () => bannerWin?.showInactive());
  bannerWin.on('closed', () => { bannerWin = null; });
}
function hideBanner() { if (bannerWin && !bannerWin.isDestroyed()) bannerWin.destroy(); bannerWin = null; }

function trayIcon() {
  const img = nativeImage.createFromPath(iconPath);
  return img.isEmpty() ? img : img.resize({ width: 16, height: 16 });
}
function createTray() {
  tray = new Tray(trayIcon());
  tray.on('click', showMain);
  updateTray();
}
function updateTray() {
  step('ícone da bandeja');
  if (!tray) return;
  const status = session ? `${session.peer} está controlando este PC` :
    settings.allowIncoming ? `Código: ${access.code}` : 'Acesso desligado';
  tray.setToolTip(`Hyperdesk — ${status}`);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: status, enabled: false },
    { type: 'separator' },
    ...(updater.info().state === 'available'
      ? [{ label: `Nova versão ${updater.info().latest} disponível`, click: showMain }] : []),
    { label: 'Abrir', click: showMain },
    ...(session ? [{ label: 'Desconectar quem está controlando', click: endSession }] : []),
    { label: 'Permitir conexões', type: 'checkbox', checked: settings.allowIncoming, click: (i) => setAllow(i.checked) },
    { type: 'separator' },
    { label: 'Sair', click: () => { app.isQuitting = true; app.quit(); } },
  ]));
}

function setAllow(v) {
  settings.allowIncoming = !!v;
  saveSettings();
  if (!v && session) endSession();
  pushState();
}

// ---------------------------------------------------------------- IPC
function registerIpc() {
  // tela principal
  ipcMain.handle('hmd:get-state', () => state());
  ipcMain.handle('hmd:get-update', () => updater.info());
  ipcMain.handle('hmd:update-check', () => updater.check());
  ipcMain.handle('hmd:update-install', () => updater.install());
  ipcMain.handle('hmd:update-open', () => shell.openExternal(updater.info().url));
  ipcMain.handle('hmd:open-logs', () => shell.openPath(LOG_DIR));
  ipcMain.handle('hmd:about', () => ({
    version: app.getVersion(),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
    os: `${process.platform === 'win32' ? 'Windows' : process.platform === 'linux' ? 'Linux' : process.platform} ${os.release()} (${process.arch})`,
    session: process.env.XDG_SESSION_TYPE || '',
    input: inputStatus,
    autoUpdate: updater.canAutoInstall(),
    logDir: LOG_DIR,
  }));
  ipcMain.handle('hmd:open-url', (_e, url) => {
    // só links do próprio projeto
    if (/^https:\/\/github\.com\/devhygor(\/|$)/.test(String(url))) shell.openExternal(url);
  });
  ipcMain.handle('hmd:fix-linux-input', () => fixLinuxInput());
  ipcMain.handle('hmd:update-restart', () => { app.isQuitting = true; updater.restart(); });
  ipcMain.handle('hmd:get-peers', () => peerList());
  ipcMain.handle('hmd:qr', (_e, text) => mobile.qr(String(text).slice(0, 200)));
  ipcMain.handle('hmd:new-code', () => { newCode(); return state(); });
  ipcMain.handle('hmd:set-allow', (_e, v) => { setAllow(v); return state(); });
  ipcMain.handle('hmd:set-banner', (_e, v) => {
    settings.showBanner = !!v;
    saveSettings();
    if (v) { bannerHidden = false; showBanner(); } else hideBanner();
    pushState();
    return state();
  });
  ipcMain.handle('hmd:set-autostart', (_e, v) => {
    try { autostart.set(!!v); } catch (e) { console.error('[abrir com o sistema]', e.message); }
    pushState();
    return state();
  });
  // o "x" da faixa: some só até a sessão acabar (a bandeja continua mostrando quem controla)
  ipcMain.on('hmd:banner-hide', () => { bannerHidden = true; hideBanner(); });
  ipcMain.on('hmd:banner-move', (_e, dx, dy) => {
    if (!bannerWin || bannerWin.isDestroyed()) return;
    const [x, y] = bannerWin.getPosition();
    bannerWin.setPosition(Math.round(x + (+dx || 0)), Math.round(y + (+dy || 0)));
  });
  ipcMain.handle('hmd:set-name', (_e, name) => {
    settings.name = String(name || '').trim().slice(0, 40) || undefined;
    saveSettings(); pushState(); return state();
  });
  ipcMain.handle('hmd:set-password', (_e, pass) => {
    pass = normalizeSecret(pass);
    if (!pass) delete settings.passwordKey;
    else {
      if (pass.length < 8) throw new Error('A senha precisa ter pelo menos 8 caracteres.');
      settings.passwordKey = deriveKey(pass).toString('hex');
    }
    saveSettings(); pushState(); return state();
  });
  ipcMain.handle('hmd:disconnect-session', () => { endSession(); });
  ipcMain.on('hmd:disconnect-session', () => endSession());
  ipcMain.handle('hmd:connect', (_e, p) => {
    const host = String(p?.host || '').trim();
    if (!host) throw new Error('Informe o IP ou nome do PC.');
    let port = Number(p.port) || 47810;
    let h = host;
    const m = host.match(/^([^:\[\]]+):(\d+)$/); // "ip:porta"
    if (m) { h = m[1]; port = Number(m[2]); }
    openViewer({ host: h, port, name: p.name || '', id: String(p.id || '') });
  });
  ipcMain.handle('hmd:remove-recent', (_e, host) => {
    settings.recent = settings.recent.filter((r) => r.host !== host);
    saveSettings(); pushState();
  });

  // janela de visualização (este PC controlando outro)
  ipcMain.handle('hmd:viewer-ready', (e) => {
    const p = viewers.get(e.sender)?.params;
    if (!p) return null;
    return {
      ...p,
      autoSecret: env('HMD_AUTOSECRET'),
      testInput: !!env('HMD_TEST_INPUT'),
      statsLog: !!env('HMD_STATS_LOG'),
    };
  });
  ipcMain.handle('hmd:get-saved-key', (_e, hostId, salt) => {
    const s = settings.savedKeys[hostId];
    if (!s || s.salt !== salt || !safeStorage.isEncryptionAvailable()) return null;
    try { return safeStorage.decryptString(Buffer.from(s.key, 'base64')); } catch { return null; }
  });
  ipcMain.handle('hmd:save-key', (_e, hostId, salt, keyHex, hostName) => {
    if (!safeStorage.isEncryptionAvailable()) return false;
    settings.savedKeys[hostId] = {
      salt, name: hostName, key: safeStorage.encryptString(String(keyHex)).toString('base64'),
    };
    saveSettings(); return true;
  });
  // o id que veio na resposta pode ser inventado: vale também o do PC escolhido na lista e o endereço
  ipcMain.handle('hmd:is-secure-host', (e, hostId) => {
    const p = viewers.get(e.sender)?.params;
    return [hostId, p?.id, p && `${p.host}:${p.port}`].some((k) => k && Object.hasOwn(settings.secureHosts, String(k)));
  });
  ipcMain.handle('hmd:forget-key', (_e, hostId) => { delete settings.savedKeys[hostId]; saveSettings(); });
  ipcMain.handle('hmd:viewer-connected', (e, info) => {
    const t = viewers.get(e.sender);
    if (!t) return;
    const p = t.params;
    // já entrou com a conexão segura: daqui em diante, este PC não aceita mais ele como "versão antiga"
    if (info.secure) for (const k of [info.hostId, `${p.host}:${p.port}`]) settings.secureHosts[k] = true;
    t.title = String(info.hostName || p.name || p.host).slice(0, 60);
    t.state = 'ok';
    pushTabs();
    settings.recent = [
      { host: p.host, port: p.port, name: info.hostName || p.name || p.host, hostId: info.hostId, at: Date.now() },
      ...settings.recent.filter((r) => !(r.host === p.host && r.port === p.port)),
    ].slice(0, 8);
    saveSettings(); pushState();
  });
  ipcMain.handle('hmd:viewer-displays', (e) => {
    const win = viewers.has(e.sender) ? tabsWin : BrowserWindow.fromWebContents(e.sender);
    const mine = win && !win.isDestroyed() ? screen.getDisplayMatching(win.getBounds()).id : null;
    return { mine, displays: screen.getAllDisplays().map((d) => ({ id: d.id, bounds: d.bounds })) };
  });
  ipcMain.handle('hmd:viewer-fullscreen', (e, v) => {
    const win = viewers.has(e.sender) ? tabsWin : BrowserWindow.fromWebContents(e.sender);
    if (!win || win.isDestroyed()) return false;
    win.setFullScreen(typeof v === 'boolean' ? v : !win.isFullScreen());
    return win.isFullScreen();
  });
  // abas: o viewer avisa o estado e pede para fechar/trocar; a barra de abas escolhe/fecha
  const tabById = (id) => tabOrder.find((wc) => wc.id === id);
  ipcMain.on('hmd:viewer-state', (e, st) => {
    const t = viewers.get(e.sender);
    if (t && ['connecting', 'ok', 'bad'].includes(st)) { t.state = st; pushTabs(); }
  });
  ipcMain.on('hmd:viewer-close', (e) => closeTab(e.sender));
  ipcMain.on('hmd:tab-cycle', (e, dir) => {
    if (tabOrder.length < 2) return;
    const i = tabOrder.indexOf(e.sender);
    if (i < 0) return;
    activateTab(tabOrder[(i + (dir < 0 ? -1 : 1) + tabOrder.length) % tabOrder.length]);
  });
  ipcMain.on('hmd:tab-activate', (_e, id) => { const wc = tabById(id); if (wc) activateTab(wc); });
  ipcMain.on('hmd:tab-close', (_e, id) => { const wc = tabById(id); if (wc) closeTab(wc); });
  ipcMain.on('hmd:tabs-new', () => showMain());
  ipcMain.on('hmd:tabs-close-all', () => {
    if (!tabsWin || tabsWin.isDestroyed()) return;
    tabsWin.forceClose = true;
    tabsWin.close();
  });
  ipcMain.on('hmd:tabs-focus-active', () => { if (activeTab && !activeTab.isDestroyed()) activeTab.focus(); });
  ipcMain.on('hmd:viewer-clip', (_e, text) => { if (typeof text === 'string') setClipboardFromRemote({ type: 'text', text }); });
  ipcMain.on('hmd:viewer-xfer', (e, m) => {
    const t = viewers.get(e.sender);
    if (t) openViewerTransfer(t, String(m?.key), String(m?.id));
  });
  // arquivos arrastados para a janela: vão para a pasta Downloads do outro PC
  ipcMain.on('hmd:viewer-drop', (e, paths) => {
    const t = viewers.get(e.sender);
    if (!t || !Array.isArray(paths)) return;
    const list = paths.filter((p) => typeof p === 'string' && path.isAbsolute(p));
    if (!list.length) return;
    if (!t.xfer?.ready) return e.sender.send('hmd:xfer', { error: 'o outro PC precisa estar com esta versão do Hyperdesk' });
    t.xfer.send(list, 'drop');
  });
  ipcMain.on('hmd:host-ctl-open', (_e, sid) => {
    if (!session || sid !== session.sid) return;
    session.xferKey = crypto.randomBytes(32).toString('hex');
    session.xferId = crypto.randomBytes(8).toString('hex');
    sendCtlToViewer({ t: 'xfer', key: session.xferKey, id: session.xferId });
    engine.probe().then((ok) => { if (ok && session?.sid === sid) sendCtlToViewer({ t: 'engine', available: true, on: false }); });
  });
  ipcMain.on('hmd:log', (_e, ...a) => console.log('[viewer]', ...a));

  // janela invisível do servidor
  ipcMain.on('hmd:host-signal', (_e, data, sid) => { if (session && sid === session.sid) session.send(data); });
  ipcMain.on('hmd:host-input', (_e, str) => toInput({ t: 'input', data: str })); // reserva: sem o canal direto
  ipcMain.on('hmd:host-ctl', (_e, str) => handleCtl(str));
  // 'disconnected' pode voltar sozinho (oscilação do Wi-Fi), mas se durar 15 s a sessão acaba:
  // esperar o 'failed' do WebRTC pode demorar muito e deixa o PC ocupado
  let rtcDownTimer = null;
  ipcMain.on('hmd:host-state', (_e, st, sid) => {
    if (!session || sid !== session.sid) return; // estado de uma sessão que já acabou
    console.log('[servidor] webrtc:', st);
    clearTimeout(rtcDownTimer);
    if (st === 'failed' || st === 'closed') endSession();
    else if (st === 'disconnected') {
      const s = session;
      rtcDownTimer = setTimeout(() => {
        if (session && session === s) { console.log('[servidor] vídeo caído há 15 s: encerrando a sessão'); endSession(); }
      }, 15_000);
    }
  });
  ipcMain.on('hmd:host-captured', (_e, info) => { linuxPending = null; onCaptured(info || {}); });
  ipcMain.on('hmd:host-extra-error', () => linuxCaptureFailed());
  ipcMain.on('hmd:host-error', (_e, msg) => {
    console.error('[servidor] captura:', msg);
    // Linux: a tela guardada não abriu mais (o sistema esqueceu a permissão): pergunta de novo, uma vez
    if (IS_LINUX && linuxPending?.reused && session?.current) {
      linuxCaptureFailed();
      console.log('[servidor] a tela guardada não abriu: pedindo para escolher de novo');
      return startCapture(session.current, true);
    }
    linuxCaptureFailed();
    session?.send({ type: 'error', reason: 'capture', detail: String(msg) });
    endSession();
  });
}

// ---------------------------------------------------------------- inicialização
app.on('second-instance', showMain);
app.on('window-all-closed', (e) => e.preventDefault?.());
app.on('before-quit', () => { app.isQuitting = true; stopEngine(); toInput({ t: 'stop' }); winHelper.stop(); stopVirtualDisplay(); });

app.whenReady().then(() => {
  if (!gotLock) return;
  loadSettings();
  if (env('HMD_TEST_PASSWORD')) settings.passwordKey = deriveKey(env('HMD_TEST_PASSWORD')).toString('hex');
  newCode();
  registerIpc();
  startInputWorker();
  winHelper.start();
  startServer();
  startDiscovery();
  setupDisplayMediaHandler();
  createHostWindow();
  // aberto junto com o sistema (--hidden): começa só na bandeja
  createMainWindow({ show: !process.argv.includes(autostart.HIDDEN_FLAG) });
  createTray();
  for (const ev of ['display-added', 'display-removed', 'display-metrics-changed']) screen.on(ev, onDisplaysChanged);
  cleanReceived();
  if (!env('HMD_NOCLIP')) setInterval(pollClipboard, 700); // HMD_NOCLIP: teste com duas instâncias no mesmo PC
  // alarme de travamento: se o processo principal ficar parado (nada roda), registra quanto tempo
  // e o que estava acontecendo, para achar a causa pelo log
  let beat = Date.now();
  setInterval(() => {
    const gap = Date.now() - beat - 500;
    if (gap > 1500) console.error(`[travou] o processo principal ficou parado ${(gap / 1000).toFixed(1)} s` +
      ` (sessão: ${session ? session.peer : 'nenhuma'}, último passo: ${lastStep})`);
    beat = Date.now();
  }, 500);
  updater.start({
    changed: (u) => { mainWin?.webContents.send('hmd:update', u); updateTray(); },
    clicked: showMain,
  });
  // o IP mudou (outro Wi-Fi, roteador reiniciado): atualiza o endereço e o QR code na janela
  let lastIps = JSON.stringify(myIps());
  setInterval(() => {
    const ips = JSON.stringify(myIps());
    if (ips !== lastIps) { lastIps = ips; pushState(); }
  }, 5000);
  // o injetor demora um pouco a subir; atualiza o aviso de "controle indisponível" na tela
  setTimeout(pushState, 4000);
  console.log(`[Hyperdesk] ${myName()} pronto na porta ${PORT}`);

  if (env('HMD_SNAPSHOT')) {
    // desenvolvimento: salva prints das janelas para conferir o visual
    setTimeout(async () => {
      const dir = env('HMD_SNAPSHOT');
      fs.mkdirSync(dir, { recursive: true });
      console.log('[snapshot] faixa no topo antes do JS:', bannerWin && !bannerWin.isDestroyed() ? 'visível' : 'escondida');
      if (bannerWin && !bannerWin.isDestroyed()) fs.writeFileSync(path.join(dir, 'banner.png'), (await bannerWin.webContents.capturePage()).toPNG());
      if (mainWin && env('HMD_SNAPSHOT_JS')) { await mainWin.webContents.executeJavaScript(env('HMD_SNAPSHOT_JS'), true); await new Promise((r) => setTimeout(r, 2500)); }
      console.log('[snapshot] faixa no topo depois do JS:', bannerWin && !bannerWin.isDestroyed() ? 'visível' : 'escondida');
      if (mainWin) fs.writeFileSync(path.join(dir, 'main.png'), (await mainWin.webContents.capturePage()).toPNG());
      // HMD_VIEWER_JS: roda JS nas janelas do viewer antes do print (ex.: "toggleSpread()")
      if (env('HMD_VIEWER_JS')) {
        for (const w of viewers.keys()) {
          const r = await w.executeJavaScript(env('HMD_VIEWER_JS'), true).catch((e) => `erro: ${e.message}`);
          console.log('[snapshot] js do viewer:', JSON.stringify(r));
        }
        await new Promise((r) => setTimeout(r, 4000));
      }
      let i = 0;
      for (const w of viewers.keys()) fs.writeFileSync(path.join(dir, `viewer${i++}.png`), (await w.capturePage()).toPNG());
      if (tabsWin && !tabsWin.isDestroyed()) fs.writeFileSync(path.join(dir, 'tabs.png'), (await tabsWin.webContents.capturePage()).toPNG());
      let k = 0;
      for (const w of BrowserWindow.getAllWindows()) {
        if (w === tabsWin || w === mainWin || w === hostWin || w === bannerWin || !w.isVisible()) continue;
        console.log('[snapshot] janela extra', k, JSON.stringify(w.getBounds()), 'tela cheia:', w.isFullScreen());
        fs.writeFileSync(path.join(dir, `extra${k++}.png`), (await w.webContents.capturePage()).toPNG());
      }
      console.log('[snapshot] salvo em', dir);
    }, Number(env('HMD_SNAPSHOT_DELAY')) || 9000);
  }

  if (env('HMD_AUTOCONNECT')) {
    // vários separados por vírgula: um por aba
    for (const alvo of env('HMD_AUTOCONNECT').split(',')) {
      const [h, p] = alvo.trim().split(':');
      openViewer({ host: h, port: Number(p) || 47810, name: 'teste' });
    }
  }
});
