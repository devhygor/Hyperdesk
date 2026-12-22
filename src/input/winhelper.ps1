# Ajudante do Hyperdesk no Windows, num processo à parte para nunca travar o processo principal.
#
# Área de transferência: ler pode demorar muito (o Windows espera o programa que copiou por último
# entregar o conteúdo; se ele estiver ocupado, a leitura fica parada). Aqui isso só atrasa este processo.
#   R             -> "=" (nada mudou desde a última leitura), "T <texto>", "I <caminho de um PNG>"
#                    (imagem, salva num arquivo temporário) ou "H <caminhos, um por linha>" (arquivos copiados)
#   W <texto>     -> "K 1" (gravou) ou "K 0"
#   WI <caminho>  -> grava a imagem desse PNG (como PNG e como bitmap)
#   WH <caminhos> -> grava esses arquivos, como se tivessem sido copiados no Explorer
#   M <x> <y>     -> "N <número>": o monitor (HMONITOR) nesse ponto, para o motor de imagem
# Tudo o que vai entre <> é base64 de utf-8.
#
# Janela de administrador: o Windows descarta em silêncio o SendInput de um programa comum para uma
# janela que roda como administrador (UIPI). Uma thread olha a janela em primeiro plano a cada 700 ms
# e avisa quando muda:  "F 1 <base64 do nome do programa>"  ou  "F 0"
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Text;
using System.Drawing;
using System.Drawing.Imaging;
using System.Threading;
using System.Diagnostics;
using System.Runtime.InteropServices;

public static class HmdWin {
  [DllImport("user32.dll")] static extern uint GetClipboardSequenceNumber();
  [DllImport("user32.dll", SetLastError = true)] static extern bool OpenClipboard(IntPtr owner);
  [DllImport("user32.dll", SetLastError = true)] static extern bool CloseClipboard();
  [DllImport("user32.dll", SetLastError = true)] static extern bool EmptyClipboard();
  [DllImport("user32.dll")] static extern bool IsClipboardFormatAvailable(uint fmt);
  [DllImport("user32.dll", SetLastError = true)] static extern IntPtr GetClipboardData(uint fmt);
  [DllImport("user32.dll", SetLastError = true)] static extern IntPtr SetClipboardData(uint fmt, IntPtr mem);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr GlobalAlloc(uint flags, UIntPtr bytes);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr GlobalFree(IntPtr mem);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr GlobalLock(IntPtr mem);
  [DllImport("kernel32.dll")] static extern bool GlobalUnlock(IntPtr mem);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern uint RegisterClipboardFormat(string name);
  [DllImport("kernel32.dll")] static extern UIntPtr GlobalSize(IntPtr mem);
  [DllImport("shell32.dll", CharSet = CharSet.Unicode)] static extern uint DragQueryFile(IntPtr drop, uint i, StringBuilder name, uint len);
  [StructLayout(LayoutKind.Sequential)] struct POINT { public int X, Y; }
  [DllImport("user32.dll")] static extern IntPtr MonitorFromPoint(POINT p, uint flags);
  [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool OpenProcessToken(IntPtr p, uint access, out IntPtr tok);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool GetTokenInformation(IntPtr tok, int cls, IntPtr buf, int len, out int ret);
  [DllImport("advapi32.dll")] static extern IntPtr GetSidSubAuthority(IntPtr sid, uint i);
  [DllImport("advapi32.dll")] static extern IntPtr GetSidSubAuthorityCount(IntPtr sid);

  static readonly object outLock = new object();
  static void Say(string s) { lock (outLock) { Console.Out.WriteLine(s); Console.Out.Flush(); } }
  static string B64(string s) { return Convert.ToBase64String(Encoding.UTF8.GetBytes(s)); }

  // nível de integridade do processo (0x2000 comum, 0x3000 administrador, 0x4000 sistema); -1 = não deu para ler
  static int Integrity(IntPtr proc) {
    IntPtr tok;
    if (!OpenProcessToken(proc, 0x0008 /* TOKEN_QUERY */, out tok)) return -1;
    IntPtr buf = Marshal.AllocHGlobal(256);
    try {
      int len;
      if (!GetTokenInformation(tok, 25 /* TokenIntegrityLevel */, buf, 256, out len)) return -1;
      IntPtr sid = Marshal.ReadIntPtr(buf);
      int n = Marshal.ReadByte(GetSidSubAuthorityCount(sid));
      return Marshal.ReadInt32(GetSidSubAuthority(sid, (uint)(n - 1)));
    } finally { Marshal.FreeHGlobal(buf); CloseHandle(tok); }
  }

  static void Watch() {
    int mine = Integrity(GetCurrentProcess());
    string last = null;
    while (true) {
      try {
        string now = "F 0";
        IntPtr h = GetForegroundWindow();
        uint pid;
        if (h != IntPtr.Zero && GetWindowThreadProcessId(h, out pid) != 0 && pid != 0) {
          IntPtr p = OpenProcess(0x1000 /* QUERY_LIMITED_INFORMATION */, false, pid);
          int lvl = -1;
          if (p != IntPtr.Zero) { lvl = Integrity(p); CloseHandle(p); }
          // sem acesso para consultar = processo protegido/elevado; acima do nosso nível = bloqueado
          if ((lvl < 0 || lvl > mine) && mine >= 0 && mine < 0x3000) {
            string name = "?";
            try { name = Process.GetProcessById((int)pid).ProcessName; } catch { }
            now = "F 1 " + B64(name);
          }
        }
        if (now != last) { last = now; Say(now); }
      } catch { }
      Thread.Sleep(700);
    }
  }

  static uint lastSeq = 0xFFFFFFFF;
  const uint CF_UNICODETEXT = 13;

  // Win32 direto (OpenClipboard/GetClipboardData): o Clipboard do WinForms usa OLE, que logo depois de
  // uma gravação devolvia "sem texto" e às vezes nem gravava. Aqui abre com tentativas (outro programa
  // costuma estar com a área de transferência aberta por alguns ms).
  static bool OpenWithRetry() {
    for (int i = 0; i < 40; i++) {
      if (OpenClipboard(IntPtr.Zero)) return true;
      Thread.Sleep(25);
    }
    return false;
  }

  const uint CF_BITMAP = 2, CF_DIB = 8, CF_HDROP = 15;
  static readonly uint CF_PNG = RegisterClipboardFormat("PNG"); // o que navegadores e editores põem (com transparência)
  static readonly string clipDir = Path.Combine(Path.GetTempPath(), "hyperdesk-clip");

  static byte[] Bytes(IntPtr h) {
    long n = (long)GlobalSize(h);
    if (n <= 0 || n > 200000000) return null;
    IntPtr p = GlobalLock(h);
    if (p == IntPtr.Zero) return null;
    try { var b = new byte[n]; Marshal.Copy(p, b, 0, (int)n); return b; } finally { GlobalUnlock(h); }
  }

  // Ordem: arquivos, texto, imagem. Planilhas e editores copiam texto E uma figura dele: vale o texto.
  static string Read() {
    uint seq = GetClipboardSequenceNumber();
    if (seq == lastSeq) return "=";
    if (!OpenWithRetry()) return "="; // outro programa segurando: tenta na próxima
    string t = "";
    string files = null;
    byte[] png = null;
    Bitmap bmp = null;
    try {
      if (IsClipboardFormatAvailable(CF_HDROP)) {
        IntPtr h = GetClipboardData(CF_HDROP);
        if (h != IntPtr.Zero) {
          uint count = DragQueryFile(h, 0xFFFFFFFF, null, 0);
          var list = new StringBuilder();
          for (uint i = 0; i < count; i++) {
            var name = new StringBuilder((int)DragQueryFile(h, i, null, 0) + 1);
            DragQueryFile(h, i, name, (uint)name.Capacity);
            if (i > 0) list.Append('\n');
            list.Append(name.ToString());
          }
          if (count > 0) files = list.ToString();
        }
      } else if (IsClipboardFormatAvailable(CF_UNICODETEXT)) {
        IntPtr h = GetClipboardData(CF_UNICODETEXT);
        if (h != IntPtr.Zero) {
          IntPtr p = GlobalLock(h);
          if (p != IntPtr.Zero) {
            try { t = Marshal.PtrToStringUni(p) ?? ""; } finally { GlobalUnlock(h); }
          }
        }
      } else if (IsClipboardFormatAvailable(CF_PNG)) {
        IntPtr h = GetClipboardData(CF_PNG);
        if (h != IntPtr.Zero) png = Bytes(h);
      } else if (IsClipboardFormatAvailable(CF_BITMAP)) {
        IntPtr h = GetClipboardData(CF_BITMAP);
        if (h != IntPtr.Zero) bmp = Image.FromHbitmap(h); // cópia: vale depois de fechar
      }
    } finally { CloseClipboard(); }
    lastSeq = seq;
    if (files != null) return "H " + B64(files);
    if (png != null || bmp != null) {
      Directory.CreateDirectory(clipDir);
      string file = Path.Combine(clipDir, "copia-" + DateTime.UtcNow.Ticks + ".png");
      if (png != null) File.WriteAllBytes(file, png);
      else using (bmp) bmp.Save(file, ImageFormat.Png);
      return "I " + B64(file);
    }
    return "T " + B64(t);
  }

  static IntPtr ToGlobal(byte[] bytes) {
    IntPtr mem = GlobalAlloc(0x0002 /* GMEM_MOVEABLE */, (UIntPtr)bytes.Length);
    if (mem == IntPtr.Zero) return IntPtr.Zero;
    IntPtr p = GlobalLock(mem);
    if (p == IntPtr.Zero) { GlobalFree(mem); return IntPtr.Zero; }
    Marshal.Copy(bytes, 0, p, bytes.Length);
    GlobalUnlock(mem);
    return mem;
  }

  // troca o conteúdo da área de transferência por estes formatos (formato, bytes)
  static string Put(uint[] formats, byte[][] data) {
    if (!OpenWithRetry()) return "K 0";
    try {
      EmptyClipboard();
      for (int i = 0; i < formats.Length; i++) {
        IntPtr mem = ToGlobal(data[i]);
        if (mem == IntPtr.Zero) return "K 0";
        // gravou: o Windows é dono da memória; o conteúdo fica mesmo se este processo fechar
        if (SetClipboardData(formats[i], mem) == IntPtr.Zero) { GlobalFree(mem); return "K 0"; }
      }
      return "K 1";
    } finally { CloseClipboard(); }
  }

  static string From64(string b64) { return Encoding.UTF8.GetString(Convert.FromBase64String(b64)); }

  static string Write(string b64) {
    return Put(new uint[] { CF_UNICODETEXT }, new byte[][] { Encoding.Unicode.GetBytes(From64(b64) + "\0") });
  }

  static string WriteImage(string b64) {
    byte[] png = File.ReadAllBytes(From64(b64));
    byte[] dib;
    using (var img = Image.FromStream(new MemoryStream(png)))
    using (var flat = new Bitmap(img.Width, img.Height, PixelFormat.Format24bppRgb)) {
      // o bitmap clássico não tem transparência: vai sobre branco (quem entende PNG pega o outro)
      using (var g = Graphics.FromImage(flat)) { g.Clear(Color.White); g.DrawImage(img, 0, 0, img.Width, img.Height); }
      using (var ms = new MemoryStream()) {
        flat.Save(ms, ImageFormat.Bmp);
        byte[] all = ms.ToArray();
        dib = new byte[all.Length - 14]; // DIB = BMP sem o cabeçalho de arquivo
        Array.Copy(all, 14, dib, 0, dib.Length);
      }
    }
    return Put(new uint[] { CF_DIB, CF_PNG }, new byte[][] { dib, png });
  }

  static string WriteFiles(string b64) {
    byte[] names = Encoding.Unicode.GetBytes(From64(b64).Replace('\n', '\0') + "\0\0");
    byte[] drop = new byte[20 + names.Length]; // DROPFILES: deslocamento, ponto, fNC, fWide
    drop[0] = 20;
    drop[16] = 1;
    Array.Copy(names, 0, drop, 20, names.Length);
    return Put(new uint[] { CF_HDROP }, new byte[][] { drop });
  }

  static string Monitor(string args) {
    var a = args.Split(' ');
    // em pixels físicos: sem isto, com escala de tela o ponto cai no monitor errado
    SetThreadDpiAwarenessContext(new IntPtr(-4));
    var p = new POINT { X = int.Parse(a[0]), Y = int.Parse(a[1]) };
    return "N " + MonitorFromPoint(p, 2 /* o mais próximo */).ToInt64();
  }

  public static void Run() {
    try { // sobras de sessões antigas
      foreach (var f in Directory.GetFiles(clipDir))
        if (File.GetLastWriteTimeUtc(f) < DateTime.UtcNow.AddDays(-1)) File.Delete(f);
    } catch { }
    var th = new Thread(Watch); th.IsBackground = true; th.Start();
    Say("ready");
    string l;
    while ((l = Console.In.ReadLine()) != null) {
      string r;
      try {
        if (l == "R") r = Read();
        else if (l.StartsWith("W ")) r = Write(l.Substring(2));
        else if (l.StartsWith("WI ")) r = WriteImage(l.Substring(3));
        else if (l.StartsWith("WH ")) r = WriteFiles(l.Substring(3));
        else if (l.StartsWith("M ")) r = Monitor(l.Substring(2));
        else continue;
      } catch { r = l == "R" ? "=" : "K 0"; }
      Say(r);
    }
  }
}
'@ -ReferencedAssemblies System.Windows.Forms, System.Drawing
[HmdWin]::Run()
