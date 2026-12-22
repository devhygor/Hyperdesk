'use strict';
// Área de transferência deste PC: texto, imagem e arquivos, com a mesma cara nos dois sistemas.
//   item = { type: 'text', text } | { type: 'image', path: PNG em disco } | { type: 'files', paths }
// No Windows tudo vai pelo ajudante (winhelper), fora do processo principal. No Linux, pelo Electron:
// texto e imagem (copiar ARQUIVOS no Linux ainda não é lido; arraste para a janela).
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { clipboard, nativeImage } = require('electron');

const USE_HELPER = process.platform === 'win32';
let helper = null;
const linuxDir = path.join(os.tmpdir(), 'hyperdesk-clip');
let linuxImage = { key: '', path: '' };

const init = (winHelper) => { helper = winHelper; };

async function readLinux() {
  const formats = await clipboard.availableFormats();
  const text = String((await clipboard.readText()) ?? '');
  if (text || !formats.some((f) => f.startsWith('image/'))) return { type: 'text', text };
  const img = await clipboard.readImage();
  if (img.isEmpty()) return { type: 'text', text };
  const key = crypto.createHash('sha1').update(img.toBitmap()).digest('hex');
  if (key !== linuxImage.key) {
    fs.mkdirSync(linuxDir, { recursive: true });
    const file = path.join(linuxDir, `copia-${key}.png`);
    fs.writeFileSync(file, img.toPNG());
    linuxImage = { key, path: file };
  }
  return { type: 'image', path: linuxImage.path };
}

// null = não deu para ler agora (outro programa ocupado): o chamador mantém o que tinha.
// wait: espera a vez mesmo com uma leitura em andamento (usado logo depois de gravar).
async function read(wait) {
  if (USE_HELPER) return helper.read(wait);
  try { return await readLinux(); } catch { return null; }
}

async function write(item) {
  try {
    if (USE_HELPER) {
      if (item.type === 'text') await helper.write(item.text);
      else if (item.type === 'image') await helper.writeImage(item.path);
      else await helper.writeFiles(item.paths);
    } else if (item.type === 'text') await clipboard.writeText(item.text);
    else if (item.type === 'image') await clipboard.writeImage(nativeImage.createFromPath(item.path));
  } catch (e) {
    console.error('[área de transferência]', e.message);
  }
}

// identifica o conteúdo, para saber se mudou de verdade (e não mandar de volta o que acabou de chegar)
async function signature(item) {
  if (item.type === 'text') return `t:${item.text}`;
  if (item.type === 'files') return `f:${item.paths.join('|')}`;
  try {
    return `i:${crypto.createHash('sha1').update(await fs.promises.readFile(item.path)).digest('hex')}`;
  } catch {
    return `i:${item.path}`;
  }
}

module.exports = { init, read, write, signature };
