# Hyperdesk

Acesso remoto para os PCs de casa: veja a tela de outro PC e controle-o com o mouse e o teclado deste, com a mesma ideia do AnyDesk/RustDesk, mas direto pela rede local, sem servidor no meio.

O mesmo app é instalado em todos os PCs. Cada um pode **ser controlado** e **controlar** os outros, nos dois sentidos, entre Windows e Linux.

## Instalar

Escolha o seu caso. Em todos eles o Hyperdesk fica instalado e **se atualiza sozinho** depois.

> Precisa instalar em **todos** os PCs: tanto no que vai controlar quanto no que vai ser controlado.

### Windows 10 / 11

**Jeito mais fácil:** abra o **PowerShell** (menu Iniciar → digite "PowerShell" → Enter), cole a linha abaixo e aperte Enter:

```powershell
irm https://raw.githubusercontent.com/devhygor/Hyperdesk/main/install.ps1 | iex
```

Ele baixa a última versão e instala sozinho. Não aparece a tela "O Windows protegeu o computador".

**Ou pelo navegador:**

1. Abra a página de [**Releases**](https://github.com/devhygor/Hyperdesk/releases/latest) e baixe **`Hyperdesk-Setup-x.y.z.exe`**.
2. Dê dois cliques no arquivo. Se aparecer **"O Windows protegeu o computador"**, clique em **Mais informações → Executar assim mesmo** (aparece porque o app não tem assinatura digital paga).
3. Ele instala sozinho e abre. O atalho fica no menu Iniciar e na área de trabalho.

**Nos dois jeitos:** na primeira vez que o Hyperdesk abrir, o Windows pergunta sobre o firewall. Marque **Redes privadas** e clique em **Permitir acesso**. Sem isso, os outros PCs não acham este.

Para usar sem instalar (num pendrive, por exemplo), baixe `Hyperdesk-Portatil-x.y.z.exe`. Essa versão só avisa quando sai versão nova; não se atualiza sozinha.

### Linux (Ubuntu, Mint, Pop!_OS, Debian, Fedora, Arch, Manjaro, openSUSE…)

Abra o **Terminal** (`Ctrl+Alt+T` na maioria das distros), cole a linha abaixo e aperte Enter:

```bash
curl -fsSL https://raw.githubusercontent.com/devhygor/Hyperdesk/main/install.sh | bash
```

Se reclamar que o `curl` não existe, instale-o primeiro (`sudo apt install curl` no Ubuntu/Mint/Debian) e repita.

O instalador descobre sozinho qual é a sua distro e:

1. instala o que falta (o FUSE 2 que o AppImage precisa, que é o erro `libfuse.so.2`, o `python3` e a `libXtst`);
2. baixa a última versão para `~/.local/share/hyperdesk`;
3. cria o atalho no menu de aplicativos e o comando `hyperdesk`;
4. libera a permissão para os outros PCs controlarem o mouse e o teclado deste (`/dev/uinput`);
5. libera a rede de casa no firewall `ufw`, se ele estiver ligado;
6. faz o Hyperdesk abrir sozinho quando você entra na sessão, e já o abre.

Ele pede a sua senha uma vez (é o `sudo`, para instalar os pacotes e a permissão). Já foi testado no Ubuntu 24.04, Debian 12, Fedora 41 e Arch.

Opções:

```bash
# instalar sem abrir sozinho ao entrar na sessão
curl -fsSL https://raw.githubusercontent.com/devhygor/Hyperdesk/main/install.sh | bash -s -- --sem-iniciar-junto

# remover
curl -fsSL https://raw.githubusercontent.com/devhygor/Hyperdesk/main/install.sh | bash -s -- --remover
```

#### Instalar no Linux sem o script

<details>
<summary>Passo a passo manual por distro</summary>

1. Instale as dependências:

   | Distro | Comando |
   |---|---|
   | Ubuntu 24.04+ / Mint 22+ / Pop!_OS 24.04+ | `sudo apt install libfuse2t64 libxtst6 python3` |
   | Ubuntu 22.04 / Mint 21 / Debian 12 | `sudo apt install libfuse2 libxtst6 python3` |
   | Fedora | `sudo dnf install fuse-libs libXtst python3` |
   | Arch / Manjaro | `sudo pacman -S --needed fuse2 libxtst python` |
   | openSUSE | `sudo zypper install libfuse2 libXtst6 python3` |

   Instale **só** esses pacotes. No Ubuntu, não instale o pacote `fuse` sozinho: ele remove o `fuse3`, de que o sistema precisa.

2. Baixe `Hyperdesk-x.y.z-x86_64.AppImage` em [Releases](https://github.com/devhygor/Hyperdesk/releases/latest), e então:

   ```bash
   chmod +x Hyperdesk-*.AppImage
   ./Hyperdesk-*.AppImage
   ```

3. Libere o controle de mouse e teclado (só uma vez):

   ```bash
   echo 'KERNEL=="uinput", MODE="0660", TAG+="uaccess", OPTIONS+="static_node=uinput"' | sudo tee /etc/udev/rules.d/60-hyperdesk-uinput.rules
   echo uinput | sudo tee /etc/modules-load.d/hyperdesk-uinput.conf
   sudo modprobe uinput && sudo udevadm control --reload-rules && sudo udevadm trigger
   ```

4. **Só no Ubuntu 23.10 ou mais novo:** libere a sandbox do app no AppArmor (sem isso ele fecha com o erro `SUID sandbox helper`):

   ```bash
   printf '%s\n' 'abi <abi/4.0>,' 'include <tunables/global>' 'profile hyperdesk /{tmp/.mount_Hyper*,tmp/appimage_extracted_*}/hyperdesk flags=(unconfined) {' '  userns,' '}' | sudo tee /etc/apparmor.d/hyperdesk
   sudo apparmor_parser -r /etc/apparmor.d/hyperdesk
   ```

   Para isso funcionar, o arquivo precisa se chamar `Hyperdesk…AppImage` (o nome deve começar com "Hyper").

**Alternativa em Ubuntu/Mint/Debian:** o pacote `.deb` (`sudo apt install ./Hyperdesk-x.y.z-amd64.deb`) não precisa de FUSE, mas não se atualiza sozinho: ele só avisa e abre a página de download.

</details>

#### Bom saber no Linux

- Se faltar a permissão de controle, o app mostra um **aviso amarelo** com o botão **Liberar agora**, que pede a senha numa janela do sistema e resolve sem terminal.
- No **Wayland** (padrão no Ubuntu e no Fedora recentes), a cada conexão aparece **no PC Linux** uma janela do sistema para escolher a tela, e alguém precisa clicar em **Compartilhar** lá. É uma regra de segurança do próprio Wayland. Em distros que ainda têm a sessão **Xorg** na tela de login (engrenagem do canto), ela evita essa pergunta. O Ubuntu 25.10 e os mais novos já não têm essa opção.
- O som do Linux ainda não é transmitido (só a imagem).

#### Problemas comuns no Linux

| Mensagem | O que fazer |
|---|---|
| `error loading libfuse.so.2` | Rode o instalador de uma linha (ele instala o FUSE certo para a sua distro). |
| `The SUID sandbox helper binary was found, but is not configured correctly` | Bloqueio do AppArmor do Ubuntu 23.10+. Rode o instalador de uma linha de novo: ele cria o perfil que libera o Hyperdesk. |
| `!` amarelo ou `i` azul durante a instalação | São avisos, não erros. A instalação só falhou se aparecer `Erro:` em vermelho. |
| O app fecha depois de escolher a tela na janela do sistema (Wayland) | Corrigido na v0.1.2. Atualize (o app avisa, ou rode o instalador de uma linha de novo). |
| Qualquer outro problema | No app, abra **Sobre → Abrir logs** e mande o arquivo `hyperdesk.log` (ou use **Relatar um problema**). |

## Usar

1. Abra o Hyperdesk nos dois PCs.
2. No PC que vai controlar, o outro aparece em **Na sua rede**. Clique em **Conectar**.
3. Digite o **código de 6 dígitos** que aparece no outro PC, ou a **senha fixa** dele. Marque "lembrar" para não ter que digitar de novo.

Fora da rede de casa (pelo Tailscale, por exemplo), digite o IP no campo de conexão (`100.x.y.z` ou `ip:porta`).

Na janela de controle, a barra no topo some sozinha. Encoste o mouse no alto da janela para ela voltar. Nela dá para trocar de monitor, alternar entre Fluidez e Nitidez, ligar ou desligar o som, usar teclas que o sistema deste PC não deixa passar (Win, Alt+Tab, Ctrl+Shift+Esc…) e entrar em tela cheia (`Ctrl+Alt+Enter`).

A **seta local** vem ligada: a seta deste PC aparece por cima da imagem e anda sem atraso (a do outro PC vem dentro do vídeo). A barra mostra o **atraso estimado**; passe o mouse em cima para ver quanto vem do buffer, da decodificação e da rede.

Se o outro PC não estiver dando conta, a barra aparece sozinha com um aviso: **⚠ CPU do outro PC no limite** (ele está codificando o vídeo pelo processador, comum em notebook, principalmente na bateria ou no modo economia) ou **⚠ rede lenta** (Wi-Fi fraco ou ocupado). No modo **Fluidez** o vídeo baixa um pouco a resolução nessas horas para continuar rápido; no modo **Nitidez** ele segura a resolução e perde quadros.

### Pelo iPhone

Não tem nada para baixar na App Store: o próprio PC entrega o app para o celular.

1. Com o iPhone no mesmo Wi-Fi, aponte a câmera para o QR code em **Controlar pelo celular**, na janela do Hyperdesk do PC. Ele já conecta, porque o QR code leva o código de acesso.
2. Para virar um app em tela cheia, no Safari toque em **Compartilhar → Adicionar à Tela de Início**. Um ícone só serve para todos os PCs da casa: a lista mostra os que estão com o Hyperdesk aberto.
3. Defina uma **senha fixa** nos PCs e marque "Lembrar" no celular para entrar sem digitar o código e reconectar sozinho.

| Gesto | Modo Touchpad | Modo Toque |
|---|---|---|
| Um toque | clica onde está a seta | clica onde você tocou |
| Deslizar um dedo | move a seta | rola a página |
| Deslizar dois dedos | rola a página | move a imagem ampliada (sem zoom, rola) |
| Segurar, ou toque com dois dedos | botão direito | botão direito |
| Tocar e, no segundo toque, deslizar | arrasta | arrasta |
| Abrir ou fechar dois dedos | zoom | zoom |

**Teclado** abre o teclado do iPhone, com acentos, e uma fileira com Esc, Tab, Ctrl, Alt, Win e setas. Ctrl, Shift, Alt e Win valem para a próxima tecla.

- O ícone abre pelo PC em que foi criado: crie a partir de um PC que fica ligado. Se o IP dele mudar, aponte para o QR code de novo.
- **Fora de casa (dados móveis):** instale o [Tailscale](https://tailscale.com/download) no iPhone e nos PCs, com a mesma conta. No Hyperdesk, defina uma senha fixa, escolha o endereço marcado "(Tailscale)" embaixo do QR code e crie o ícone a partir dele: com o Tailscale ligado no celular, serve em casa e na rua. O ícone criado pelo endereço do Wi-Fi só abre em casa. Os outros PCs da lista também abrem de fora se tiverem o Tailscale ligado e esta versão do Hyperdesk ou mais nova.
- Se parar de conectar de fora, abra o app Tailscale no iPhone: o acesso expira de tempos em tempos e é preciso entrar de novo.
- Num PC Linux, os acentos dependem do layout do teclado dele: funcionam no ABNT2 e no americano internacional; no americano comum saem sem acento. Emoji e letras que o layout não tem são ignorados.
- Ainda não há troca de arquivos nem "Espalhar telas" pelo celular. O texto copiado no PC vai para o celular em **Mais → Copiar no celular o texto do PC**.
- A página vai pela rede de casa sem criptografia (http); o vídeo, o mouse e o teclado vão cifrados pelo WebRTC. A entrada segura não cobre a própria página: alguém no controle da rede poderia trocá-la por outra e pegar o código. Não use numa rede em que você não confia, ou abra pelo endereço do Tailscale, que cifra tudo, inclusive a página.

### Vários PCs ao mesmo tempo (abas)

Cada PC que você conecta abre numa **aba** da mesma janela, até 10 ao mesmo tempo. Clique em **+** na barra de abas para conectar em mais um, e use o ✕ (ou o botão do meio do mouse) para desconectar daquele PC. `Ctrl+Alt+PageUp` / `Ctrl+Alt+PageDown` troca de aba sem tirar a mão do teclado. Os outros atalhos continuam indo para o PC remoto.

Conectar de novo num PC que já está aberto só mostra a aba dele. As abas que não estão na frente ficam **mudas** e o PC delas **para de mandar vídeo** (economiza rede e processamento dos dois lados); ao voltar para a aba, a imagem volta na hora. Fechar a janela com várias abas pede confirmação. Em tela cheia, a barra de abas some.

### Vários monitores

- **Espalhar telas** (`Ctrl+Alt+E`): se o outro PC tem duas telas ou mais e este PC também, cada tela do outro PC abre em tela cheia num monitor deste. O mouse passa de um monitor para o outro como se fosse um PC só. Clique em **Juntar telas** para voltar.
- **Todas as telas**: na lista de telas, mostra todos os monitores do outro PC juntos numa imagem só (para quem controla de um notebook com uma tela). Só quando o PC controlado é Windows, e fica em torno de 30 fps.
- **Segunda tela no notebook Linux** (GNOME no Wayland, ex.: Ubuntu): se o notebook tem uma tela só e este PC tem duas, **Espalhar telas** pede ao notebook para criar uma segunda tela virtual, do tamanho do seu outro monitor. Ela aparece nas configurações de tela do GNOME como um monitor a mais. No notebook, a janela do sistema pede para escolher a tela compartilhada: escolha a nova (você pode clicar nela pela própria imagem). A tela some quando você clica em **Juntar telas** ou desconecta. Precisa de `python3-gi`, `gir1.2-gstreamer-1.0` e `gstreamer1.0-pipewire` (o instalador já instala).
- **Monitor virtual no Windows**: com um driver de monitor virtual no PC controlado (no Windows, o [Virtual Display Driver](https://github.com/VirtualDrivers/Virtual-Display-Driver)), a tela de mentira aparece como mais uma tela, marcada "(monitor virtual)", e funciona com as opções acima.

O texto copiado num PC vai sozinho para a área de transferência do outro.

Enquanto alguém controla, o PC mostra um aviso no topo com o botão **Desconectar**. O **✕** esconde o aviso até a conexão acabar, e a opção **Aviso no topo da tela**, no cartão Este PC, desliga ele de vez (a bandeja continua mostrando quem está controlando).

No Linux com Wayland, o sistema pede para escolher a tela na primeira conexão. Nas próximas, o Hyperdesk reabre a mesma tela sem perguntar, enquanto o app continuar aberto no outro PC. Depois de reiniciar o app ou o PC, ele pergunta mais uma vez.

## Copiar, colar e arquivos

- **Ctrl+C num PC, Ctrl+V no outro:** texto, imagem (um print, por exemplo) e arquivos ou pastas, nos dois sentidos. Imagens e arquivos levam um instante; o andamento aparece no canto da janela de controle. Limite de 4 GB por vez.
- **Arrastar para a janela:** o que você solta em cima da imagem vai para `Downloads\Hyperdesk` do outro PC.
- Os dois PCs precisam da mesma versão nova. No Linux, copiar arquivos ainda não é lido (arraste para a janela) e os recebidos vão para `Downloads/Hyperdesk`.

Se a imagem responder atrasada, a barra mostra quanto o outro PC leva para **codificar** cada quadro, e o botão **Codificador: automático / processador** troca na hora para um codificador sem a placa de vídeo (a volta para o automático vale na próxima conexão) (a escolha fica guardada por PC). No automático, se a placa de vídeo do outro PC começar a enfileirar quadros, ele passa sozinho para o processador.

### Imagem nítida (teste)

O botão **Imagem: padrão / nítida** na barra liga um motor próprio: o PC controlado captura o monitor pela placa de vídeo e manda em H.264 4:4:4 (texto colorido sem borrar). O botão só aparece quando o PC controlado é Windows, tem placa NVIDIA e o **FFmpeg 8** no `PATH` (`winget install Gyan.FFmpeg`). Não funciona com "Todas as telas".

Em **Este PC**, a opção **Abrir junto com o sistema** faz o Hyperdesk iniciar na bandeja ao ligar o computador.

## Segurança

- **O código e a senha não passam pela rede**, e quem grava a conexão não consegue descobri-los depois, testando um por um. Cada tentativa precisa ser feita no próprio PC, que bloqueia o endereço por 5 minutos após 5 erros e troca o código após 10.
- **Os dois lados se provam:** quem controla mostra que sabe o segredo e o PC controlado também. Um PC falso na rede não entra no lugar do seu, e uma negociação de vídeo alterada no caminho derruba a conexão.
- **PCs em versões antigas** (sem esta entrada segura, como a 0.1.21):
  - Um PC antigo **não controla** um PC atualizado: ele só mostra que a conexão foi recusada. Atualize-o. O PC atualizado avisa quando isso acontece.
  - Um PC atualizado ainda **pode controlar** um antigo, por exemplo para atualizá-lo à distância, depois de um aviso. Se o PC já tiver entrado com a proteção nova antes, não pode: seria sinal de alguém se passando por ele.
  - No celular, vale a versão do PC que abre a página: se for antigo, atualize-o primeiro.

## Atualizações

O app consulta as releases deste repositório ao abrir e a cada 6 horas. Quando sai versão nova, aparece uma notificação do sistema e uma faixa no topo da janela:

- **Instalador do Windows e AppImage**: o botão **Atualizar agora** baixa a versão nova, e **Reiniciar e atualizar** instala.
- **Portátil e .deb**: o botão **Baixar** abre a página da release.
- **Linux instalado pelo script**: é o AppImage, então se atualiza sozinho.

Para conferir na hora, abra **Sobre** (no canto superior direito) e clique em **Buscar atualização**. Essa tela também mostra a versão instalada, quem criou o app, os links do projeto e o botão **Abrir logs**.

Os logs ficam em `%APPDATA%\Hyperdesk\logs` no Windows e em `~/.config/Hyperdesk/logs` no Linux.

## Como funciona

| Parte | Como |
|---|---|
| Descoberta | UDP broadcast na porta 47811 a cada 2 s |
| Sinalização | WebSocket na porta 47810 (servidor dentro do app) |
| Celular | Página servida em http na mesma porta (`src/mobile.js` e `src/mobile/`), que usa a mesma sinalização e o mesmo WebRTC |
| Autenticação | PAKE nos dois sentidos (`src/pake/pake.js`): CPace com ristretto255 e SHA-512, sobre `PBKDF2(segredo, salt)`. A chave que sai dele autentica cada mensagem da sinalização (HMAC com contador), inclusive a impressão digital DTLS do WebRTC |
| Vídeo e som | WebRTC P2P (DTLS), H.264 preferido (codificação por hardware), até 60 fps / 30 Mb/s, resolução cheia. Som do sistema só no Windows |
| Mouse e teclado (Windows) | Canal de dados do WebRTC → `src/input/inject.ps1` (C# via Add-Type): `SetCursorPos` + `SendInput` por scancode (ABNT2 → ABNT2 sem tradução) |
| Mouse e teclado (Linux) | `src/input/inject_linux.py` (só python3): XTest no X11, `/dev/uinput` no Wayland, por código evdev |
| Atualização | `src/updater.js`: API de releases do GitHub + `electron-updater` |

## Desenvolvimento

```powershell
npm install
npm start
```

Para testar duas instâncias no mesmo PC (as variáveis só valem fora do app empacotado):

```powershell
$env:HMD_PROFILE='a'; $env:HMD_TEST_PASSWORD='teste12345'; npx electron .
```

```powershell
$env:HMD_PROFILE='b'; $env:HMD_PORT='47820'; $env:HMD_AUTOCONNECT='127.0.0.1:47810'; $env:HMD_AUTOSECRET='teste12345'; $env:HMD_STATS_LOG='1'; npx electron .
```

`HMD_AUTOCONNECT` aceita vários PCs separados por vírgula (um por aba). `HMD_SNAPSHOT=<pasta>` salva prints das janelas depois de 9 s (`HMD_SNAPSHOT_DELAY` muda o tempo). `HMD_VIEWER_JS` roda um JavaScript nas janelas do viewer antes do print, por exemplo `toggleSpread()`.

`npm test` confere a entrada segura contra os vetores do rascunho do CPace e contra os ataques que ela deve barrar. As contas de curva elíptica vêm do [@noble/curves](https://github.com/paulmillr/noble-curves), empacotado em `src/pake/noble.js`: depois de mudar a versão dele, rode `npm run noble`.

### Lançar uma versão

1. Mude `version` no `package.json` e faça commit.
2. `git tag v0.2.0 && git push origin main v0.2.0`

O GitHub Actions (`.github/workflows/release.yml`) gera os executáveis do Windows e do Linux e publica a release. Os apps instalados avisam sozinhos.

Para gerar localmente: `npm run dist:win` ou `npm run dist:linux` (o build do Linux precisa rodar no Linux).

## Limitações conhecidas

- Não controla janelas abertas como administrador nem a tela do UAC, a menos que o Hyperdesk também rode como administrador.
- Ctrl+Alt+Del não pode ser enviado (o Windows reserva essa combinação).
- O PC precisa estar logado e com o app aberto (ainda não roda como serviço).
- No Wayland com vários monitores, o mouse virtual cobre a área de todas as telas juntas; se ficar desalinhado, use uma tela só ou a sessão Xorg.

## Próximos passos

- Rodar como serviço (tela de login/UAC), mais de um controlador ao mesmo tempo.

## Licença

MIT
