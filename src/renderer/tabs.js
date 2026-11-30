'use strict';
// Barra de abas da janela de sessões. Cada aba é um PC sendo controlado; o conteúdo da aba ativa
// é desenhado pelo main logo abaixo desta barra.
const api = window.hmd;
const $ = (s) => document.querySelector(s);
const STATE_LABEL = { connecting: 'conectando', ok: 'conectado', bad: 'desconectado' };

let tabs = [];

function render(list, max) {
  tabs = list;
  const box = $('#tabs');
  box.innerHTML = '';
  for (const t of list) {
    const el = document.createElement('div');
    el.className = 'tab' + (t.active ? ' active' : '');
    el.setAttribute('role', 'tab');
    el.setAttribute('aria-selected', String(t.active));
    el.tabIndex = 0;
    el.title = `${t.title} · ${STATE_LABEL[t.state] || ''}`;
    const dot = document.createElement('span');
    dot.className = `dot ${t.state}`;
    const name = document.createElement('span');
    name.className = 'title';
    name.textContent = t.title;
    const x = document.createElement('button');
    x.className = 'close';
    x.title = `Desconectar de ${t.title}`;
    x.setAttribute('aria-label', x.title);
    x.textContent = '✕';
    x.onclick = (e) => { e.stopPropagation(); api.send('hmd:tab-close', t.id); };
    el.append(dot, name, x);
    el.onclick = () => api.send('hmd:tab-activate', t.id);
    // botão do meio fecha, como num navegador
    el.onauxclick = (e) => { if (e.button === 1) api.send('hmd:tab-close', t.id); };
    el.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); api.send('hmd:tab-activate', t.id); } };
    box.appendChild(el);
  }
  $('#new').disabled = list.length >= max;
  $('#new').title = list.length >= max ? `Limite de ${max} PCs ao mesmo tempo` : 'Conectar em outro PC';
  $('#count').textContent = list.length > 1 ? `${list.length}/${max}` : '';
}

api.on('hmd:tabs', render);
$('#new').onclick = () => api.send('hmd:tabs-new');

api.on('hmd:tabs-confirm-close', (n) => {
  $('#confirmText').textContent = `Fechar a janela desconecta de ${n} PCs.`;
  $('#confirm').classList.remove('hidden');
  $('#confirmNo').focus();
});
$('#confirmNo').onclick = () => { $('#confirm').classList.add('hidden'); api.send('hmd:tabs-focus-active'); };
$('#confirmYes').onclick = () => api.send('hmd:tabs-close-all');
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('#confirm').classList.contains('hidden')) $('#confirmNo').click();
});
