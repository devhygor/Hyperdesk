'use strict';
// Junta num arquivo só (src/pake/noble.js) as partes do @noble/curves que o src/pake/pake.js usa. O mesmo
// arquivo serve ao processo principal, à janela de controle e à página do celular, que não têm empacotador.
// Rode "npm run noble" depois de mudar a versão da biblioteca; o "npm test" confere se está em dia.
const path = require('path');
const fs = require('fs');
const { version } = require('../node_modules/@noble/curves/package.json');

const OUT = path.join(__dirname, '..', 'src', 'pake', 'noble.js');

async function build() {
  const r = await require('esbuild').build({
    stdin: {
      contents: `
        export { ristretto255, ristretto255_hasher } from '@noble/curves/ed25519.js';
        export { sha512, sha256 } from '@noble/hashes/sha2.js';
        export { hmac } from '@noble/hashes/hmac.js';
        export { randomBytes } from '@noble/hashes/utils.js';`,
      resolveDir: path.join(__dirname, '..'),
    },
    bundle: true, write: false, format: 'iife', globalName: 'Noble', target: 'es2020', minifySyntax: true, minifyWhitespace: true,
    legalComments: 'none', charset: 'ascii',
    banner: { js: `/* Gerado por scripts/make-noble.js: não edite. @noble/curves ${version} (MIT, (c) 2022 Paul Miller, paulmillr.com) */` },
    footer: { js: "if (typeof module !== 'undefined') module.exports = Noble;" },
  });
  return r.outputFiles[0].text;
}

module.exports = { build, OUT };
if (require.main === module) build().then((js) => { fs.writeFileSync(OUT, js); console.log(`${OUT}: ${js.length} bytes`); });
