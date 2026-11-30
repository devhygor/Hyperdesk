'use strict';
const peer = new URLSearchParams(location.search).get('peer');
if (peer) document.getElementById('txt').textContent = `${peer} está controlando este PC`;
document.getElementById('stop').onclick = () => window.hmd.send('hmd:disconnect-session');
document.getElementById('hide').onclick = () => window.hmd.send('hmd:banner-hide');

// Arrastar a faixa sem -webkit-app-region: drag. Com ela, o clique iniciava o "mover janela" do Windows,
// que prende o processo principal até o botão ser solto; num clique remoto, o soltar nunca chegava e o
// PC controlado travava. Aqui o arraste é só a janela mudando de posição a cada movimento.
const pill = document.querySelector('.pill');
let last = null;
pill.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || e.target.closest('button')) return;
  last = [e.screenX, e.screenY];
  pill.setPointerCapture(e.pointerId);
});
pill.addEventListener('pointermove', (e) => {
  if (!last) return;
  const dx = e.screenX - last[0], dy = e.screenY - last[1];
  if (!dx && !dy) return;
  last = [e.screenX, e.screenY];
  window.hmd.send('hmd:banner-move', dx, dy);
});
const endDrag = () => { last = null; };
pill.addEventListener('pointerup', endDrag);
pill.addEventListener('pointercancel', endDrag);
