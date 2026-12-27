'use strict';
// Versão para celular: o próprio Hyperdesk entrega uma página (src/mobile/) na mesma porta da sinalização.
// O iPhone abre http://<ip deste PC>:47810 no Safari e, com "Adicionar à Tela de Início", ela vira um app
// em tela cheia. Assim não é preciso App Store nem conta de desenvolvedor da Apple.
//
// A página é pública na rede (não tem segredo nenhum nela); o acesso continua protegido pelo mesmo
// código/senha do WebSocket. Só os arquivos da lista abaixo são entregues.
const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, 'mobile');
const FILES = {
  '/': [path.join(DIR, 'index.html'), 'text/html; charset=utf-8'],
  '/app.js': [path.join(DIR, 'app.js'), 'text/javascript; charset=utf-8'],
  '/sha256.js': [path.join(DIR, 'sha256.js'), 'text/javascript; charset=utf-8'],
  '/noble.js': [path.join(__dirname, 'pake', 'noble.js'), 'text/javascript; charset=utf-8'],
  '/pake.js': [path.join(__dirname, 'pake', 'pake.js'), 'text/javascript; charset=utf-8'],
  '/style.css': [path.join(DIR, 'style.css'), 'text/css; charset=utf-8'],
  '/app.webmanifest': [path.join(DIR, 'app.webmanifest'), 'application/manifest+json'],
  '/icon.png': [path.join(__dirname, '..', 'assets', 'icon.png'), 'image/png'],
};

const HEADERS = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; manifest-src 'self'; " +
    "connect-src 'self' ws:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-cache', // depois de atualizar o PC, o celular pega a página nova
};

// Tailscale: 100.64.0.0/10 no IPv4 e fd7a:115c:a1e0::/48 no IPv6 (o Safari pode usar este com o nome do PC)
function isTailscale(ip) {
  const [a, b] = String(ip).split('.').map(Number);
  return (a === 100 && b >= 64 && b < 128) || /^fd7a:115c:a1e0:/i.test(ip);
}

// enabled(): conexões ligadas? · pcs(): PCs que este enxerga na rede (o primeiro é ele mesmo). Quem abriu
// a página pelo Tailscale pode estar fora de casa e não alcança o IP da rede local: recebe o do Tailscale
function handler({ enabled, pcs }) {
  return (req, res) => {
    const reply = (status, type, body) => {
      res.writeHead(status, { ...HEADERS, 'Content-Type': type });
      res.end(req.method === 'HEAD' ? undefined : body);
    };
    const text = (status, body) => reply(status, 'text/plain; charset=utf-8', body);
    if (req.method !== 'GET' && req.method !== 'HEAD') return text(405, 'Método não aceito.');
    if (!enabled()) return text(403, 'As conexões deste PC estão desligadas no Hyperdesk.');
    const url = String(req.url).split('?')[0];
    const away = isTailscale(String(req.socket.localAddress).replace(/^::ffff:/, ''));
    if (url === '/pcs.json') return reply(200, 'application/json; charset=utf-8', JSON.stringify(
      pcs().map(({ tailscale, ...p }) => (away && tailscale ? { ...p, address: tailscale } : p))));
    if (!Object.hasOwn(FILES, url)) return text(404, 'Não encontrado.');
    const [file, type] = FILES[url];
    fs.readFile(file, (e, data) => {
      if (e) { console.error('[celular]', e.message); return text(500, 'Erro ao ler o arquivo.'); }
      reply(200, type, data);
    });
  };
}

// Endereços para mostrar no QR code, do mais provável ao menos: placas virtuais (Docker, WSL, VirtualBox…)
// não são alcançadas pelo celular; o Tailscale (100.64.0.0/10) serve para fora de casa.
const VIRTUAL_IF = /docker|^br-|veth|virbr|vmnet|vmware|virtualbox|vbox|wsl|hyper-v|default switch/i;
function addresses(ips) {
  return ips
    .filter((i) => !VIRTUAL_IF.test(i.ifname) && !i.address.startsWith('169.254.'))
    .map((i) => ({ address: i.address, tailscale: isTailscale(i.address) }))
    .sort((x, y) => x.tailscale - y.tailscale);
}

// matriz do QR code: linhas de "0" e "1"
function qr(text) {
  const q = require('qrcode-generator')(0, 'M');
  q.addData(text);
  q.make();
  const n = q.getModuleCount();
  return Array.from({ length: n }, (_, y) => Array.from({ length: n }, (_, x) => (q.isDark(y, x) ? '1' : '0')).join(''));
}

module.exports = { handler, addresses, isTailscale, qr };
