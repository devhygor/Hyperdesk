#!/usr/bin/env python3
"""Injetor de mouse/teclado do Hyperdesk para Linux (sem dependências além do python3).

Mesmo protocolo do inject.ps1 do Windows, uma linha por comando:
  L x y w h        área total das telas (para o modo uinput mapear coordenadas absolutas)
  M x y            move o mouse para (x, y)
  B botao 1|0      0 esq, 1 meio, 2 dir, 3 voltar, 4 avançar
  W delta          roda vertical (120 = um clique; positivo = para cima)
  H delta          roda horizontal (positivo = para a direita)
  K codigo _ 1|0   tecla pelo código evdev (KEY_*)
  T base64         digita um texto (UTF-8) com as teclas do layout do sistema (ver "texto" abaixo)

Modos:
  xtest  - X11 (ou apps XWayland), via libXtst
  uinput - Wayland (ou qualquer sessão), cria um teclado e um "tablet" virtuais em /dev/uinput;
           precisa de permissão de escrita em /dev/uinput (ver README)
"""
import base64
import ctypes
import ctypes.util
import fcntl
import os
import re
import struct
import subprocess
import sys
import time
import unicodedata


class XTest:
    name = 'xtest'

    def __init__(self):
        x11 = ctypes.CDLL(ctypes.util.find_library('X11') or 'libX11.so.6')
        xt = ctypes.CDLL(ctypes.util.find_library('Xtst') or 'libXtst.so.6')
        x11.XOpenDisplay.restype = ctypes.c_void_p
        x11.XOpenDisplay.argtypes = [ctypes.c_char_p]
        x11.XFlush.argtypes = [ctypes.c_void_p]
        x11.XkbGetState.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_void_p]
        xt.XTestFakeMotionEvent.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_ulong]
        xt.XTestFakeButtonEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]
        xt.XTestFakeKeyEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]
        self.d = x11.XOpenDisplay(None)
        if not self.d:
            raise RuntimeError('não abriu o display X')
        self.x11, self.xt = x11, xt
        self.acc = {False: 0, True: 0}

    def flush(self):
        self.x11.XFlush(self.d)

    def layout(self, *a):
        pass

    def group(self):
        state = (ctypes.c_ubyte * 32)()  # XkbStateRec: o primeiro byte é o grupo (layout) ativo
        self.x11.XkbGetState(self.d, 0x0100, state)
        return state[0]

    def move(self, x, y):
        self.xt.XTestFakeMotionEvent(self.d, -1, x, y, 0)
        self.flush()

    def button(self, b, down):
        xb = {0: 1, 1: 2, 2: 3, 3: 8, 4: 9}.get(b)
        if xb:
            self.xt.XTestFakeButtonEvent(self.d, xb, 1 if down else 0, 0)
            self.flush()

    def wheel(self, delta, horizontal):
        self.acc[horizontal] += delta
        n = int(self.acc[horizontal] / 120)
        if not n:
            return
        self.acc[horizontal] -= n * 120
        if horizontal:
            btn = 7 if n > 0 else 6
        else:
            btn = 4 if n > 0 else 5
        for _ in range(abs(n)):
            self.xt.XTestFakeButtonEvent(self.d, btn, 1, 0)
            self.xt.XTestFakeButtonEvent(self.d, btn, 0, 0)
        self.flush()

    def key(self, code, down):
        self.xt.XTestFakeKeyEvent(self.d, code + 8, 1 if down else 0, 0)
        self.flush()


# ---- uinput (Wayland)
UI_SET_EVBIT = 0x40045564
UI_SET_KEYBIT = 0x40045565
UI_SET_RELBIT = 0x40045566
UI_SET_ABSBIT = 0x40045567
UI_DEV_CREATE = 0x5501
EV_SYN, EV_KEY, EV_REL, EV_ABS = 0, 1, 2, 3
REL_HWHEEL, REL_WHEEL = 6, 8
REL_HWHEEL_HI_RES, REL_WHEEL_HI_RES = 12, 11
ABS_X, ABS_Y = 0, 1
BTNS = {0: 0x110, 1: 0x112, 2: 0x111, 3: 0x113, 4: 0x114}
ABS_MAX = 65535


class UInput:
    name = 'uinput'

    def __init__(self):
        self.kbd = self._create(b'Hyperdesk teclado', keys=range(1, 249))
        self.ptr = self._create(
            b'Hyperdesk mouse', keys=BTNS.values(),
            rels=(REL_WHEEL, REL_HWHEEL, REL_WHEEL_HI_RES, REL_HWHEEL_HI_RES), absolute=True,
        )
        self.area = (0, 0, 1920, 1080)
        self.acc = {False: 0, True: 0}
        time.sleep(0.4)  # o compositor precisa de um instante para adotar os dispositivos

    @staticmethod
    def _create(name, keys=(), rels=(), absolute=False):
        fd = os.open('/dev/uinput', os.O_WRONLY | os.O_NONBLOCK)
        fcntl.ioctl(fd, UI_SET_EVBIT, EV_KEY)
        for k in keys:
            fcntl.ioctl(fd, UI_SET_KEYBIT, k)
        if rels:
            fcntl.ioctl(fd, UI_SET_EVBIT, EV_REL)
            for r in rels:
                fcntl.ioctl(fd, UI_SET_RELBIT, r)
        absmax = [0] * 64
        if absolute:
            fcntl.ioctl(fd, UI_SET_EVBIT, EV_ABS)
            fcntl.ioctl(fd, UI_SET_ABSBIT, ABS_X)
            fcntl.ioctl(fd, UI_SET_ABSBIT, ABS_Y)
            absmax[ABS_X] = absmax[ABS_Y] = ABS_MAX
        dev = struct.pack('80sHHHHi' + '64i' * 4, name, 0x06, 0x1d6b, 0x0104, 1, 0,
                          *absmax, *([0] * 64), *([0] * 64), *([0] * 64))
        os.write(fd, dev)
        fcntl.ioctl(fd, UI_DEV_CREATE)
        return fd

    @staticmethod
    def _emit(fd, *events):
        buf = b''.join(struct.pack('llHHi', 0, 0, t, c, v) for t, c, v in events)
        os.write(fd, buf + struct.pack('llHHi', 0, 0, EV_SYN, 0, 0))

    def layout(self, x, y, w, h):
        if w > 1 and h > 1:
            self.area = (x, y, w, h)

    def move(self, x, y):
        ax, ay, aw, ah = self.area
        nx = max(0, min(ABS_MAX, round((x - ax) * ABS_MAX / (aw - 1))))
        ny = max(0, min(ABS_MAX, round((y - ay) * ABS_MAX / (ah - 1))))
        self._emit(self.ptr, (EV_ABS, ABS_X, nx), (EV_ABS, ABS_Y, ny))

    def button(self, b, down):
        if b in BTNS:
            self._emit(self.ptr, (EV_KEY, BTNS[b], 1 if down else 0))

    def wheel(self, delta, horizontal):
        hi = REL_HWHEEL_HI_RES if horizontal else REL_WHEEL_HI_RES
        lo = REL_HWHEEL if horizontal else REL_WHEEL
        self.acc[horizontal] += delta
        n = int(self.acc[horizontal] / 120)
        self.acc[horizontal] -= n * 120
        ev = [(EV_REL, hi, int(delta))]
        if n:
            ev.append((EV_REL, lo, n))
        self._emit(self.ptr, *ev)

    def key(self, code, down):
        if 0 < code < 249:
            self._emit(self.kbd, (EV_KEY, code, 1 if down else 0))


# ---- texto (teclado do celular)
# No Linux não dá para injetar um caractere direto: só teclas. Aqui cada caractere vira a combinação que o
# produz no layout em uso (ABNT2, americano ou americano internacional), com os acentos pelas teclas mortas.
# O que o layout não tem sai sem acento ou é pulado.
SHIFT, ALTGR, SPACE = 42, 100, 57
COMBINING = {'\u0301': 'agudo', '\u0300': 'grave', '\u0303': 'til', '\u0302': 'circunflexo', '\u0308': 'trema'}
PLAIN = {'“': '"', '”': '"', '‘': "'", '’': "'", '–': '-', '—': '-', '…': '...', '\u00a0': ' '}


def build_layout(name):
    """caractere -> (código, shift, altgr); acento -> idem (tecla morta)"""
    keys, dead = {}, {}

    def row(first, plain, shifted):
        for i, (a, b) in enumerate(zip(plain, shifted)):
            keys[a] = (first + i, 0, 0)
            keys[b] = (first + i, 1, 0)

    row(16, 'qwertyuiop', 'QWERTYUIOP')
    row(30, 'asdfghjkl', 'ASDFGHJKL')
    row(44, 'zxcvbnm,.', 'ZXCVBNM<>')
    keys.update({' ': (SPACE, 0, 0), '\n': (28, 0, 0), '\t': (15, 0, 0)})
    if name == 'br':
        row(2, '1234567890-=', '!@#$%\0&*()_+')
        keys.update({"'": (41, 0, 0), '"': (41, 1, 0), 'ç': (39, 0, 0), 'Ç': (39, 1, 0),
                     '[': (27, 0, 0), '{': (27, 1, 0), 'ª': (27, 0, 1), ']': (43, 0, 0), '}': (43, 1, 0), 'º': (43, 0, 1),
                     '\\': (86, 0, 0), '|': (86, 1, 0), ';': (53, 0, 0), ':': (53, 1, 0), '/': (89, 0, 0), '?': (89, 1, 0)})
        dead.update({'agudo': (26, 0, 0), 'grave': (26, 1, 0), 'til': (40, 0, 0), 'circunflexo': (40, 1, 0),
                     'trema': (7, 1, 0)})
    else:
        row(2, '1234567890-=', '!@#$%^&*()_+')
        row(26, '[]', '{}')
        row(39, ";'`", ':"~')
        row(43, '\\', '|')
        row(53, '/', '?')
        if name == 'us-intl':
            dead.update({'agudo': (40, 0, 0), 'trema': (40, 1, 0), 'grave': (41, 0, 0), 'til': (41, 1, 0),
                         'circunflexo': (7, 1, 0)})
            keys.update({'ç': (51, 0, 1), 'Ç': (51, 1, 1)})
            for c in '\'"`~^':
                del keys[c]
    keys.pop('\0', None)
    return keys, dead


def detect_layout(group=None):
    def run(*cmd):
        try:
            return subprocess.run(cmd, capture_output=True, text=True, timeout=2).stdout
        except Exception:  # noqa: BLE001
            return ''

    def read(path):
        try:
            with open(os.path.expanduser(path), encoding='utf-8') as f:
                return f.read()
        except OSError:
            return ''

    def x11():
        out = run('setxkbmap', '-query')
        m, v = re.search(r'layout:\s*(\S+)', out), re.search(r'variant:\s*(\S+)', out)
        if not m:
            return None
        names, variants = m.group(1).split(','), (v.group(1) if v else '').split(',')
        i = group() if group else 0  # com vários layouts, o que está em uso agora
        i = i if i < len(names) else 0
        return names[i], variants[i] if i < len(variants) else ''

    def gnome():
        for key in ('mru-sources', 'sources'):  # a primeira de mru-sources é a que está em uso
            m = re.search(r"\('xkb', '(\w+)(?:\+([\w-]+))?'\)", run('gsettings', 'get', 'org.gnome.desktop.input-sources', key))
            if m:
                return m.group(1), m.group(2) or ''
        return None

    def files():
        m = re.search(r'^LayoutList=(\w+)', read('~/.config/kxkbrc'), re.M)  # KDE
        if m:
            return m.group(1), ''
        text = read('/etc/default/keyboard') or read('/etc/X11/xorg.conf.d/00-keyboard.conf')
        m = re.search(r'XKBLAYOUT="?(\w+)|"XkbLayout"\s+"(\w+)', text)
        v = re.search(r'XKBVARIANT="?([\w-]+)|"XkbVariant"\s+"([\w-]+)', text)
        return (m.group(1) or m.group(2), (v.group(1) or v.group(2)) if v else '') if m else None

    wayland = os.environ.get('XDG_SESSION_TYPE') == 'wayland' or bool(os.environ.get('WAYLAND_DISPLAY'))
    for find in ((gnome, files) if wayland else (x11, gnome, files)):
        found = find()
        if found:
            break
    else:
        found = ('br' if os.environ.get('LANG', '').startswith('pt_BR') else 'us', '')
    if found[0] == 'br':
        return 'br'
    return 'us-intl' if 'intl' in found[1] else 'us'


class Typist:
    def __init__(self, inj):
        self.inj = inj
        self.at = None  # quando o layout foi conferido
        self.name = None

    def refresh(self):
        # a pessoa pode trocar de layout: confere de novo depois de um tempo sem digitar
        if self.at is None or time.monotonic() - self.at > 3:
            name = detect_layout(getattr(self.inj, 'group', None))
            if name != self.name:
                self.name = name
                self.keys, self.dead = build_layout(name)
        self.at = time.monotonic()

    def press(self, combo):
        code, shift, altgr = combo
        mods = [m for m, on in ((SHIFT, shift), (ALTGR, altgr)) if on]
        for m in mods:
            self.inj.key(m, True)
        self.inj.key(code, True)
        self.inj.key(code, False)
        for m in reversed(mods):
            self.inj.key(m, False)
        time.sleep(0.002)

    def char(self, c):
        if c in self.keys:
            return self.press(self.keys[c])
        parts = unicodedata.normalize('NFD', c)
        accent = self.dead.get(COMBINING.get(parts[1])) if len(parts) == 2 else None
        if accent and parts[0] in self.keys:
            self.press(accent)
            return self.press(self.keys[parts[0]])
        # o acento sozinho (~, ^, `) numa tecla morta sai com espaço depois
        alone = self.dead.get({'~': 'til', '^': 'circunflexo', '`': 'grave', "'": 'agudo', '"': 'trema'}.get(c))
        if alone:
            self.press(alone)
            return self.press(self.keys[' '])
        if parts[0] != c and parts[0] in self.keys:
            self.press(self.keys[parts[0]])

    def type(self, text):
        self.refresh()
        for c in unicodedata.normalize('NFC', text):
            for x in PLAIN.get(c, c):
                self.char(x)


def pick():
    wayland = bool(os.environ.get('WAYLAND_DISPLAY')) or os.environ.get('XDG_SESSION_TYPE') == 'wayland'
    uinput_ok = os.access('/dev/uinput', os.W_OK)
    order = [UInput, XTest] if wayland else [XTest, UInput]
    errors = []
    for cls in order:
        if cls is UInput and not uinput_ok:
            errors.append('uinput: sem permissão em /dev/uinput')
            continue
        try:
            return cls()
        except Exception as e:  # noqa: BLE001
            errors.append(f'{cls.name}: {e}')
    raise RuntimeError('; '.join(errors))


def main():
    try:
        inj = pick()
    except Exception as e:  # noqa: BLE001
        print('error', e, flush=True)
        # continua lendo para o app não ficar reiniciando o processo
        for _ in sys.stdin:
            pass
        return
    wayland = os.environ.get('XDG_SESSION_TYPE') == 'wayland' or bool(os.environ.get('WAYLAND_DISPLAY'))
    # no Wayland o XTest só alcança apps XWayland: conta como "parcial" para o app oferecer liberar o uinput
    extra = ' sem-uinput' if wayland and inj.name == 'xtest' else ''
    print('ready', inj.name, 'wayland' if wayland else 'x11', extra.strip(), flush=True)
    typist = Typist(inj)
    for line in sys.stdin:
        p = line.split()
        if not p:
            continue
        try:
            c = p[0]
            if c == 'M':
                inj.move(int(p[1]), int(p[2]))
            elif c == 'B':
                inj.button(int(p[1]), p[2] == '1')
            elif c == 'W':
                inj.wheel(int(p[1]), False)
            elif c == 'H':
                inj.wheel(int(p[1]), True)
            elif c == 'K':
                inj.key(int(p[1]), p[3] == '1')
            elif c == 'T':
                typist.type(base64.b64decode(p[1]).decode('utf-8'))
            elif c == 'L':
                inj.layout(int(p[1]), int(p[2]), int(p[3]), int(p[4]))
        except Exception as e:  # noqa: BLE001
            print('warn', e, file=sys.stderr, flush=True)


if __name__ == '__main__':
    main()
