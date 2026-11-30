# Ajudante do Hyperdesk no Windows, num processo à parte para nunca travar o processo principal.
#
# Área de transferência: ler pode demorar muito (o Windows espera o programa que copiou por último
# entregar o conteúdo; se ele estiver ocupado, a leitura fica parada). Aqui isso só atrasa este processo.
#   R            -> "=" (nada mudou desde a última leitura) ou "T <base64 utf-8>"
#   W <base64>   -> "K 1" (gravou) ou "K 0"
#
# Janela de administrador: o Windows descarta em silêncio o SendInput de um programa comum para uma
# janela que roda como administrador (UIPI). Uma thread olha a janela em primeiro plano a cada 700 ms
# e avisa quando muda:  "F 1 <base64 do nome do programa>"  ou  "F 0"
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Threading;
using System.Diagnostics;
using System.Runtime.InteropServices;

public static class HmdWin {
  [DllImport("user32.dll")] static extern uint GetClipboardSequenceNumber();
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

  static string Read() {
    uint seq = GetClipboardSequenceNumber();
    if (seq == lastSeq) return "=";
    string t = null;
    for (int i = 0; i < 5 && t == null; i++) {
      try { t = System.Windows.Forms.Clipboard.ContainsText() ? System.Windows.Forms.Clipboard.GetText() : ""; }
      catch { Thread.Sleep(50); }
    }
    if (t == null) return "="; // não abriu (outro programa segurando): tenta na próxima
    lastSeq = seq;
    return "T " + B64(t);
  }

  static string Write(string b64) {
    string t = Encoding.UTF8.GetString(Convert.FromBase64String(b64));
    try {
      // copy=true: o texto fica na área de transferência mesmo se este processo fechar
      System.Windows.Forms.Clipboard.SetDataObject(t, true, 10, 50);
      return "K 1";
    } catch { return "K 0"; }
  }

  public static void Run() {
    var th = new Thread(Watch); th.IsBackground = true; th.Start();
    Say("ready");
    string l;
    while ((l = Console.In.ReadLine()) != null) {
      string r;
      try {
        if (l == "R") r = Read();
        else if (l.StartsWith("W ")) r = Write(l.Substring(2));
        else continue;
      } catch { r = l == "R" ? "=" : "K 0"; }
      Say(r);
    }
  }
}
'@ -ReferencedAssemblies System.Windows.Forms
[HmdWin]::Run()
