// Self-contained PowerShell scripts for user-scoped DACL setup and JobObject-supervised zero-window Win32-OpenSSH.

export const PREPARE_WINDOWS_SSH_PS1 = `param(
  [Parameter(Mandatory)][string]$Runtime,
  [Parameter(Mandatory)][string]$OpenSshDirectory,
  [Parameter(Mandatory)][int]$Port
)
$ErrorActionPreference = 'Stop'
$utf8NoBom = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = $utf8NoBom
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$security = [Security.AccessControl.DirectorySecurity]::new()
$security.SetAccessRuleProtection($true, $false)
$security.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
$dirInfo = [IO.DirectoryInfo]::new($Runtime)
if ($PSVersionTable.PSVersion.Major -ge 7) { [IO.FileSystemAclExtensions]::SetAccessControl($dirInfo, $security) } else { $dirInfo.SetAccessControl($security) }
foreach ($file in Get-ChildItem -LiteralPath $Runtime -File) {
  $fileSecurity = [Security.AccessControl.FileSecurity]::new()
  $fileSecurity.SetAccessRuleProtection($true, $false)
  $fileSecurity.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'Allow'))
  $fileInfo = [IO.FileInfo]::new($file.FullName)
  if ($PSVersionTable.PSVersion.Major -ge 7) { [IO.FileSystemAclExtensions]::SetAccessControl($fileInfo, $fileSecurity) } else { $fileInfo.SetAccessControl($fileSecurity) }
}
$publicKey = [IO.File]::ReadAllText((Join-Path $Runtime 'identity.pub'), $utf8NoBom).Trim()
[IO.File]::WriteAllText((Join-Path $Runtime 'authorized_keys'), $publicKey + "\`n", $utf8NoBom)
$account = [Security.Principal.WindowsIdentity]::GetCurrent().Name.ToLowerInvariant()
$username = $account -replace '^.*\\\\', ''
$names = if ($account.StartsWith($env:COMPUTERNAME.ToLowerInvariant() + '\\')) { @($username) } else { @($account, $username) }
$allowed = ($names | ForEach-Object { '"' + $_.Replace('\\', '\\\\').Replace('"', '\\"') + '"' }) -join ' '
$setting = Get-ItemProperty -LiteralPath 'HKLM:\\SOFTWARE\\OpenSSH' -ErrorAction SilentlyContinue
$shellPath = "$($setting.DefaultShell)"
$shellOption = "$($setting.DefaultShellCommandOption)".ToLowerInvariant()
$shell = 'cmd'
if ($shellPath) {
  $lower = $shellPath.Replace('/', '\\').ToLowerInvariant()
  $shell = if ($lower.Contains('system32\\cmd')) { 'cmd' }
    elseif ($lower.Contains('powershell')) { 'powershell' }
    elseif ($lower.Contains('\\bash') -and -not $lower.Contains('\\system32\\')) { 'bash' }
    else { 'other' }
  $options = if ($shell -eq 'cmd') { @('', '/c') } else { @('', '-c', '-command') }
  if ($options -notcontains $shellOption) { $shell = 'other' }
}
$runCmd = "\`$i=[Diagnostics.ProcessStartInfo]::new([IO.Path]::Combine([Environment]::SystemDirectory,'cmd.exe'),'/d /s /c '+[char]34+\`$env:SSH_ORIGINAL_COMMAND+[char]34);\`$i.UseShellExecute=\`$false;\`$p=[Diagnostics.Process]::Start(\`$i);\`$p.WaitForExit();exit \`$p.ExitCode"
$forced = switch ($shell) {
  'powershell' { "ForceCommand $runCmd" }
  'bash' { "ForceCommand exec \`"\`$ORCA_TUNNEL_PWSH\`" -NoLogo -NoProfile -NonInteractive -EncodedCommand $([Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($runCmd)))" }
  default { '' }
}
$path = $Runtime.Replace('\\', '/')
$bin = $OpenSshDirectory.Replace('\\', '/')
$sftpExe = Join-Path $OpenSshDirectory 'sftp-server.exe'
$sftpLine = if (Test-Path -LiteralPath $sftpExe) { "Subsystem sftp \`"$bin/sftp-server.exe\`"" } else { "Subsystem sftp internal-sftp" }
$sshdConfigText = @"
Port $Port
ListenAddress 127.0.0.1
HostKey "$path/host"
AuthorizedKeysFile "$path/authorized_keys"
PubkeyAuthentication yes
PasswordAuthentication no
KbdInteractiveAuthentication no
AllowUsers $allowed
MaxStartups 64
MaxSessions 128
AllowTcpForwarding no
PermitTunnel no
X11Forwarding no
$sftpLine
LogLevel ERROR
$forced
"@
[IO.File]::WriteAllText((Join-Path $Runtime 'sshd_config'), $sshdConfigText + "\`n", $utf8NoBom)
@{
  username = $username
  unsupportedShell = if ($shell -eq 'other') { $shellPath } else { $null }
  hostPublicKey = ([IO.File]::ReadAllText((Join-Path $Runtime 'host.pub'), $utf8NoBom).Trim() -split ' ')[0..1] -join ' '
  privateKey = [IO.File]::ReadAllText((Join-Path $Runtime 'identity'), $utf8NoBom)
} | ConvertTo-Json -Compress
`

export const COMPONENT_HOST_WINDOWS_PS1 = `param(
  [Parameter(Mandatory)][string]$Runtime,
  [Parameter(Mandatory)][string]$OpenSshDirectory,
  [Parameter(Mandatory)][int]$OwnerProcessId,
  [Parameter(Mandatory)][string]$PwshExecutable
)
$ErrorActionPreference = 'Stop'
$Runtime = [IO.Path]::GetFullPath($Runtime)
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

public static class OrcaTunnelJobHost {
  const uint JobKillOnClose = 0x2000;
  const uint CreateSuspended = 0x4;
  const uint CreateNoWindow = 0x08000000;
  const uint Synchronize = 0x100000;
  const uint Infinite = uint.MaxValue;
  const uint WaitTimeout = 258;
  const int StartUseStdHandles = 0x100;
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  struct StartupInfo {
    public int cb;
    public string reserved, desktop, title;
    public int x,y,xsize,ysize,xcount,ycount,fill,flags;
    public short show,reservedSize;
    public IntPtr reservedBytes,input,output,error;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct ProcessInfo { public IntPtr process, thread; public int pid, tid; }
  [StructLayout(LayoutKind.Sequential)]
  struct BasicLimit {
    public long processTime,jobTime;
    public uint flags;
    public UIntPtr minimumWorkingSet,maximumWorkingSet;
    public uint activeProcesses;
    public UIntPtr affinity;
    public uint priority,scheduling;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct IoCounters { public ulong readOps,writeOps,otherOps,readBytes,writeBytes,otherBytes; }
  [StructLayout(LayoutKind.Sequential)]
  struct ExtendedLimit {
    public BasicLimit basic;
    public IoCounters io;
    public UIntPtr processMemory,jobMemory,peakProcessMemory,peakJobMemory;
  }
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr s, string n);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr j, int c, IntPtr i, int sz);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr j, IntPtr p);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern bool CreateProcess(string app, StringBuilder cmd, IntPtr ps, IntPtr ts, bool inh, uint fl, IntPtr env, string cwd, ref StartupInfo si, out ProcessInfo pi);
  [DllImport("kernel32.dll", SetLastError=true)] static extern uint ResumeThread(IntPtr t);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool TerminateProcess(IntPtr p, uint c);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr p, out uint c);
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint a, bool inh, int pid);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr h, uint ms);
  [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int k);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);

  public static int Run(string exe, string arg, int ownerPid, string stopPath) {
    var job = CreateJobObject(IntPtr.Zero, null);
    if (job == IntPtr.Zero) throw new Win32Exception();
    IntPtr proc = IntPtr.Zero;
    IntPtr owner = IntPtr.Zero;
    var cts = new CancellationTokenSource();
    Task watcher = null;
    try {
      var limits = new ExtendedLimit { basic = new BasicLimit { flags = JobKillOnClose } };
      var sz = Marshal.SizeOf(typeof(ExtendedLimit));
      var mem = Marshal.AllocHGlobal(sz);
      try {
        Marshal.StructureToPtr(limits, mem, false);
        if (!SetInformationJobObject(job, 9, mem, sz)) throw new Win32Exception();
      } finally { Marshal.FreeHGlobal(mem); }
      owner = OpenProcess(Synchronize, false, ownerPid);
      if (owner == IntPtr.Zero) throw new Win32Exception();
      var ownerHandle = owner;
      watcher = Task.Run(() => {
        while (!cts.IsCancellationRequested && !File.Exists(stopPath)) {
          var st = WaitForSingleObject(ownerHandle, 250);
          if (st == 0) return;
          if (st != WaitTimeout) throw new Win32Exception();
        }
      });
      var si = new StartupInfo {
        cb = Marshal.SizeOf(typeof(StartupInfo)), flags = StartUseStdHandles,
        input = GetStdHandle(-10), output = GetStdHandle(-11), error = GetStdHandle(-12)
      };
      ProcessInfo pi;
      var cmd = new StringBuilder("\\"" + exe + "\\" " + arg);
      if (!CreateProcess(exe, cmd, IntPtr.Zero, IntPtr.Zero, true, CreateNoWindow | CreateSuspended, IntPtr.Zero, null, ref si, out pi))
        throw new Win32Exception();
      proc = pi.process;
      try {
        if (!AssignProcessToJobObject(job, proc)) { TerminateProcess(proc, 1); throw new Win32Exception(); }
        if (ResumeThread(pi.thread) == uint.MaxValue) throw new Win32Exception();
      } finally { CloseHandle(pi.thread); }
      var procTask = Task.Run(() => { WaitForSingleObject(proc, Infinite); });
      var done = Task.WaitAny(new Task[] { procTask, watcher });
      if (done == 1) return 0;
      uint code;
      GetExitCodeProcess(proc, out code);
      return code == 0 ? 1 : (int)code;
    } finally {
      CloseHandle(job);
      cts.Cancel();
      if (watcher != null) try { watcher.GetAwaiter().GetResult(); } catch {}
      cts.Dispose();
      if (owner != IntPtr.Zero) CloseHandle(owner);
      if (proc != IntPtr.Zero) { WaitForSingleObject(proc, 3000); CloseHandle(proc); }
    }
  }
}
'@
$env:SSH_TEST_ENVIRONMENT = '1'
$env:ORCA_TUNNEL_PWSH = $PwshExecutable
Get-ChildItem Env: | Where-Object Name -Like '*_POSIX_FD_STATE' | ForEach-Object { Remove-Item -LiteralPath "Env:$($_.Name)" }
try {
  $code = [OrcaTunnelJobHost]::Run((Join-Path $OpenSshDirectory 'sshd.exe'), "-D -e -f \`"$(Join-Path $Runtime 'sshd_config')\`"", $OwnerProcessId, (Join-Path $Runtime 'stop'))
  exit $code
} finally {
  Remove-Item -LiteralPath $Runtime -Recurse -Force -ErrorAction SilentlyContinue
}
`
