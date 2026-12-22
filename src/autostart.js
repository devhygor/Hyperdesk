'use strict';
// "Abrir junto com o sistema". No Windows vai pela chave Run do usuário (setLoginItemSettings); no Linux,
// por um .desktop em ~/.config/autostart (o mesmo arquivo que o install.sh cria).
// O app aberto assim recebe --hidden e fica só na bandeja.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { app } = require('electron');

const HIDDEN_FLAG = '--hidden';

// no portátil o execPath é a cópia extraída na pasta temporária: o que tem de abrir é o .exe de fora
const winOptions = () => ({ path: process.env.PORTABLE_EXECUTABLE_FILE || process.execPath, args: [HIDDEN_FLAG] });
const desktopFile = () => path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'autostart', 'hyperdesk.desktop');

// rodando pelo npm start, o que iria para a inicialização é o electron.exe puro: não vale
const supported = () => app.isPackaged && ['win32', 'linux'].includes(process.platform);

function isOn() {
  if (!supported()) return false;
  if (process.platform === 'linux') return fs.existsSync(desktopFile());
  const s = app.getLoginItemSettings(winOptions());
  // desligado pelo Gerenciador de Tarefas: a chave existe, mas o Windows não abre
  return s.openAtLogin && s.executableWillLaunchAtLogin !== false;
}

function set(on) {
  if (!supported()) return;
  if (process.platform === 'win32') {
    app.setLoginItemSettings({ openAtLogin: !!on, enabled: !!on, ...winOptions() });
    return;
  }
  const file = desktopFile();
  if (!on) { fs.rmSync(file, { force: true }); return; }
  const exe = process.env.APPIMAGE || process.execPath;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `[Desktop Entry]\nType=Application\nName=Hyperdesk\nExec="${exe}" ${HIDDEN_FLAG}\nTerminal=false\n`);
}

module.exports = { supported, isOn, set, HIDDEN_FLAG };
