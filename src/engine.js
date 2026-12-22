'use strict';
// Motor próprio de imagem (experimental, só Windows): captura um monitor pela Windows Graphics Capture e
// codifica na placa NVIDIA em H.264 4:4:4 (cor em resolução cheia: texto colorido não borra), por um
// FFmpeg à parte. Precisa do FFmpeg 8 ou mais novo no PATH (ou em HMD_FFMPEG) e de uma placa NVIDIA.
// Não usa Electron: dá para testar com o Node puro.
const { spawn, execFile } = require('child_process');

const FFMPEG = process.env.HMD_FFMPEG || 'ffmpeg';

const encodeArgs = [
  '-c:v', 'h264_nvenc', '-profile:v', 'high444p', '-preset', 'p1', '-tune', 'ull', '-zerolatency', '1', '-delay', '0',
  '-rc', 'vbr', '-cq', '18', '-b:v', '0', '-maxrate', '60M', '-bufsize', '4M', '-bf', '0', '-g', '60',
];
const toYuv444 = 'scale=out_color_matrix=bt709:out_range=tv,format=yuv444p';

let probed = null;
// este PC consegue? (FFmpeg com a captura nova e a placa codificando em 4:4:4)
function probe() {
  if (process.platform !== 'win32') return Promise.resolve(false);
  probed ||= new Promise((resolve) => {
    const run = (args, cb) => execFile(FFMPEG, ['-hide_banner', '-loglevel', 'error', ...args], { windowsHide: true, timeout: 15_000 }, cb);
    run(['-h', 'filter=gfxcapture'], (e, out) => {
      if (e || !String(out).includes('hmonitor')) return resolve(false);
      run(['-f', 'lavfi', '-i', 'color=s=256x256:d=0.1', '-vf', toYuv444, ...encodeArgs, '-f', 'null', '-'], (e2) => resolve(!e2));
    });
  });
  return probed;
}

// Separa o FLV em quadros: cada etiqueta diz o próprio tamanho, então o quadro sai assim que chega
// inteiro (no H.264 puro só se sabe que acabou quando o seguinte começa: um quadro de atraso).
function flvReader({ onConfig, onFrame }) {
  let buf = Buffer.alloc(0);
  let header = true;
  return (chunk) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    if (header) {
      if (buf.length < 13) return;
      buf = buf.subarray(13);
      header = false;
    }
    while (buf.length >= 11) {
      const size = buf.readUIntBE(1, 3);
      if (buf.length < 11 + size + 4) return;
      const type = buf[0];
      const data = buf.subarray(11, 11 + size);
      buf = buf.subarray(11 + size + 4);
      if (type !== 9 || (data[0] & 0x0f) !== 7) continue; // só vídeo H.264
      if (data[1] === 0) {
        const description = Buffer.from(data.subarray(5));
        onConfig({ codec: `avc1.${description.subarray(1, 4).toString('hex')}`, description });
      } else if (data[1] === 1) onFrame(Buffer.from(data.subarray(5)), (data[0] >> 4) === 1);
    }
  };
}

/** Começa a capturar o monitor (HMONITOR). Devolve a função que para. */
function start({ hmonitor, onConfig, onFrame, onExit }) {
  const source = `gfxcapture=hmonitor=${hmonitor}:max_framerate=60,hwdownload,format=bgra,${toYuv444}`;
  const proc = spawn(FFMPEG, [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-filter_complex', source, '-fps_mode', 'passthrough',
    ...encodeArgs, '-flush_packets', '1', '-flvflags', 'no_duration_filesize', '-f', 'flv', 'pipe:1',
  ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let stopped = false;
  let errors = '';
  proc.stdout.on('data', flvReader({ onConfig, onFrame }));
  proc.stderr.on('data', (d) => { errors = (errors + d).slice(-600); });
  const end = (why) => { if (!stopped) { stopped = true; onExit?.(why); } };
  proc.on('error', (e) => end(e.message));
  proc.on('exit', (code) => end(errors.trim() || `o FFmpeg saiu (código ${code})`));
  return () => {
    stopped = true;
    try { proc.kill(); } catch {}
  };
}

module.exports = { probe, start, flvReader };
