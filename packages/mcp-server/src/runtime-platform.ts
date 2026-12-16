import { execFile, execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

const PIPE_PREFIX = '\\\\.\\pipe\\'
const checkedPermissions = new Map<string, ReturnType<typeof inspectPath>>()

/** Runtime overrides must isolate pipes as well as files, including on one Windows account. */
export function runtimeEndpoint(
  directory: string,
  name: string,
  platform: NodeJS.Platform = process.platform,
  user = userInfo().username
) {
  if (platform !== 'win32') return join(directory, name)
  const identity = createHash('sha256')
    .update(user)
    .update('\0')
    .update(directory.replaceAll('/', '\\').toLowerCase())
    .update('\0')
    .update(name)
    .digest('hex')
    .slice(0, 32)
  return `${PIPE_PREFIX}tempad-runtime-${identity}`
}

export function isPipe(path: string) {
  return path.startsWith(PIPE_PREFIX)
}

function canonical(path: string) {
  const actual = realpathSync(path)
  return process.platform === 'win32'
    ? actual.toLowerCase() === resolve(path).toLowerCase()
    : actual === path
}

// Windows launchers can disagree on the 8.3 spelling of TEMP. Reject links
// with the storage check before expanding short names with the native API.
export function sameRuntimeDirectory(saved: string, current: string) {
  if (saved === current) return true
  if (process.platform !== 'win32' || !isAbsolute(saved) || !isAbsolute(current)) return false
  try {
    return (
      canonical(saved) &&
      canonical(current) &&
      realpathSync.native(saved) === realpathSync.native(current)
    )
  } catch {
    return false
  }
}

/** Check real Windows ACLs; chmod and stat.mode do not establish Windows privacy. */
function inspectPath(path: string, kind: 'file' | 'directory') {
  if (!isAbsolute(path)) throw new Error('Runtime path must be absolute.')
  const stat = lstatSync(path, { bigint: true })
  if (
    stat.isSymbolicLink() ||
    !(kind === 'file' ? stat.isFile() : stat.isDirectory()) ||
    !canonical(path) ||
    (process.platform !== 'win32' && (stat.uid !== BigInt(process.getuid!()) || stat.mode & 0o077n))
  )
    throw new Error(`Refusing untrusted runtime ${kind}: ${path}`)
  return {
    identity: `${stat.dev}:${stat.ino}:${stat.birthtimeNs}:${kind}`,
    revision: stat.ctimeNs
  }
}

function rememberPermissions(path: string, state: ReturnType<typeof inspectPath>) {
  if (checkedPermissions.size >= 1024) checkedPermissions.clear()
  checkedPermissions.set(path, state)
}

function uncheckedPath(path: string, kind: 'file' | 'directory') {
  const state = inspectPath(path, kind)
  if (process.platform !== 'win32') return
  const cached = checkedPermissions.get(path)
  if (cached?.identity === state.identity && cached.revision === state.revision) return
  checkedPermissions.delete(path)
  return state
}

function checkedPath(
  path: string,
  kind: 'file' | 'directory',
  state: ReturnType<typeof inspectPath>
) {
  const next = inspectPath(path, kind)
  if (next.identity !== state.identity)
    throw Object.assign(new Error(`Runtime ${kind} changed during its permission check: ${path}`), {
      code: 'ERUNTIMEPATHCHANGED'
    })
  if (next.revision === state.revision) {
    rememberPermissions(path, next)
    return
  }
  return next
}

export function assertPrivatePath(path: string, kind: 'file' | 'directory') {
  let state = uncheckedPath(path, kind)
  if (!state) return
  for (let attempt = 0; attempt < 2; attempt++) {
    windowsSecurity('inspect', path, kind)
    // ChangeTime covers ACL edits and ordinary child creation. Recheck once when it
    // changes, rejecting replacement but leaving an actively changing object uncached.
    state = checkedPath(path, kind, state)
    if (!state) return
  }
}

/** Serving processes must let control leases renew while Windows checks permissions. */
export async function assertPrivatePathAsync(path: string, kind: 'file' | 'directory') {
  let state = uncheckedPath(path, kind)
  if (!state) return
  for (let attempt = 0; attempt < 2; attempt++) {
    await windowsSecurityAsync('inspect', path, kind)
    state = checkedPath(path, kind, state)
    if (!state) return
  }
}

export function ensurePrivateDirectory(path: string, { recoverLegacyRoot = false } = {}) {
  if (!isAbsolute(path)) throw new Error('Runtime directory must be absolute.')
  if (process.platform !== 'win32') {
    mkdirSync(path, { recursive: true, mode: 0o700 })
    assertPrivatePath(path, 'directory')
    return
  }
  try {
    assertPrivatePath(path, 'directory')
    return
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (recoverLegacyRoot && code === 'EINHERITEDACL') retireLegacyDirectory(path)
    else if (code !== 'ENOENT') throw error
  }
  windowsSecurity('ensure', path, 'directory')
  if (recoverLegacyRoot) assertPrivatePath(path, 'directory')
  else rememberPermissions(path, inspectPath(path, 'directory'))
}

function retireLegacyDirectory(path: string) {
  try {
    windowsSecurity('retire', path, 'directory')
  } catch (cause) {
    // Another launcher may already be replacing the root. Its successor still
    // has to pass ensurePrivateDirectory's independent ACL and identity checks.
    const code = (cause as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'EBUSY') return
    throw new Error(
      `Cannot recover ${path}. Stop all TemPad MCP clients, rename the old directory, and restart. ${String(cause)}`,
      { cause }
    )
  }
}

export async function ensurePrivateDirectoryAsync(path: string) {
  if (process.platform !== 'win32') return ensurePrivateDirectory(path)
  try {
    await assertPrivatePathAsync(path, 'directory')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    await windowsSecurityAsync('ensure', path, 'directory')
    rememberPermissions(path, inspectPath(path, 'directory'))
  }
}

export function createPrivateTempDirectory(prefix: string) {
  // macOS's per-user temp path leaves too little room for Unix socket names.
  const directory = process.platform === 'win32' ? tmpdir() : '/tmp'
  const path = join(realpathSync(directory), `${prefix}${randomUUID()}`)
  ensurePrivateDirectory(path)
  return path
}

export function cleanupEndpoint(path: string) {
  if (!isPipe(path)) rmSync(path, { force: true })
}

export function assertPrivateEndpoint(path: string) {
  if (!isPipe(path)) throw new Error('Expected a Windows runtime pipe.')
  windowsSecurity('inspect', path, 'pipe')
}

export function protectPipe(path: string) {
  if (!isPipe(path)) throw new Error('Expected a Windows runtime pipe.')
  windowsSecurity('protect', path, 'pipe')
}

export async function assertPrivateEndpointAsync(path: string, signal?: AbortSignal) {
  if (!isPipe(path)) throw new Error('Expected a Windows runtime pipe.')
  await windowsSecurityAsync('inspect', path, 'pipe', signal)
}

export async function protectPipeAsync(path: string, signal?: AbortSignal) {
  if (!isPipe(path)) throw new Error('Expected a Windows runtime pipe.')
  await windowsSecurityAsync('protect', path, 'pipe', signal)
}

export function windowsPowerShellEnvironment(env: NodeJS.ProcessEnv = process.env) {
  // PowerShell 7's module paths can load incompatible modules in Windows PowerShell 5.
  return Object.fromEntries(
    Object.entries(env).filter(([key]) => key.toLowerCase() !== 'psmodulepath')
  )
}

// Built-in Windows PowerShell supplies the platform ACL API without an npm/native dependency.
// JSON stays in a child-only environment value, never executable source or shell arguments.
// Helper input is independent of host stdio and the Windows console's input code page.
type SecurityAction = 'ensure' | 'inspect' | 'protect' | 'retire'

function securityCommand(action: SecurityAction, path: string, kind: string) {
  const systemRoot = process.env.SystemRoot
  if (!systemRoot || !isAbsolute(systemRoot))
    throw new Error('Windows SystemRoot is required to verify private runtime storage.')
  return {
    file: join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    args: [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      Buffer.from(securityScript(action), 'utf16le').toString('base64')
    ],
    options: {
      encoding: 'utf8' as const,
      timeout: 15_000,
      maxBuffer: 64 * 1024,
      windowsHide: true,
      env: {
        ...windowsPowerShellEnvironment(),
        TEMPAD_RUNTIME_ACL_REQUEST: JSON.stringify({ action, path, kind })
      }
    }
  }
}

function windowsSecurity(action: SecurityAction, path: string, kind: string) {
  const { file, args, options } = securityCommand(action, path, kind)
  try {
    execFileSync(file, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (cause) {
    throw securityFailure(cause, path, kind, action)
  }
}

async function windowsSecurityAsync(
  action: 'ensure' | 'inspect' | 'protect',
  path: string,
  kind: string,
  signal?: AbortSignal
) {
  const { file, args, options } = securityCommand(action, path, kind)
  await new Promise<void>((resolve, reject) => {
    const child = execFile(file, args, { ...options, signal }, (error, stdout, stderr) => {
      if (error)
        reject(securityFailure(Object.assign(error, { stdout, stderr }), path, kind, action))
      else resolve()
    })
    child.stdin?.end()
  })
}

function securityFailure(cause: unknown, path: string, kind: string, action: SecurityAction) {
  const error = cause as { stdout?: string; stderr?: string }
  const detail = [error.stdout, error.stderr].filter(Boolean).join('\n').trim()
  let code: number | string | undefined
  let reportedFailure = false
  try {
    const report = JSON.parse(error.stderr ?? '{}')
    code = report.code
    reportedFailure = typeof report.message === 'string'
  } catch {
    // Startup and policy failures need not be JSON; they still fail closed.
  }
  const failure = new Error(
    `Refusing untrusted Windows runtime ${kind}: ${path}${detail ? ` (${detail})` : ''}`,
    {
      cause
    }
  ) as NodeJS.ErrnoException
  if (code === 2 || code === 3) failure.code = 'ENOENT'
  if (code === 231 || (action === 'retire' && code === 32)) failure.code = 'EBUSY'
  if (code === 'EPIPEUNPROTECTED') failure.code = code
  if (kind === 'directory' && code === 'EINHERITEDACL') failure.code = code
  if (!failure.code && kind === 'pipe' && reportedFailure) failure.code = 'EPIPEUNTRUSTED'
  return failure
}

const DIRECTORY_RECOVERY_METHODS = String.raw`
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool SetFileInformationByHandle(SafeFileHandle handle, int kind, byte[] info, uint size);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern uint GetFinalPathNameByHandle(SafeFileHandle handle, System.Text.StringBuilder path, uint size, uint flags);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern uint GetLongPathName(string path, System.Text.StringBuilder expanded, uint size);
  public static SafeFileHandle OpenLegacyDirectory(string path, bool retire) {
    // FILE_READ_ATTRIBUTES, no share-delete, BACKUP_SEMANTICS | OPEN_REPARSE_POINT.
    var handle = CreateFile(path, retire ? 0x10080u : 0x80u, 1, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero);
    if (handle.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
    try {
      var final = new System.Text.StringBuilder(32768);
      // Windows may supply an 8.3 profile name in TEMP. Expand only short names
      // for the comparison; a junction still differs from the handle's final path.
      var expanded = new System.Text.StringBuilder(32768);
      uint length = GetLongPathName(path, expanded, (uint)expanded.Capacity);
      uint count = GetFinalPathNameByHandle(handle, final, (uint)final.Capacity, 0);
      if (length == 0 || length >= expanded.Capacity || count == 0 || count >= final.Capacity ||
          !String.Equals(final.ToString(), @"\\?\" + expanded, StringComparison.OrdinalIgnoreCase) ||
          (System.IO.File.GetAttributes(path) & (System.IO.FileAttributes.Directory | System.IO.FileAttributes.ReparsePoint)) != System.IO.FileAttributes.Directory)
        throw new InvalidOperationException("Expected a canonical local runtime directory.");
      return handle;
    } catch { handle.Dispose(); throw; }
  }
  public static void Retire(SafeFileHandle handle, string path) {
    foreach (string run in System.IO.Directory.GetFileSystemEntries(path, "run")) {
      using (OpenLegacyDirectory(run, false)) {
        foreach (string name in new[] { "hub.lock.lock", "mcp.lock.lock" }) {
          if (System.IO.Directory.GetFileSystemEntries(run, name).Length != 0)
            throw new InvalidOperationException("A runtime lock exists.");
        }
      }
    }
    // FILE_RENAME_INFO with ReplaceIfExists=false and RootDirectory=NULL.
    byte[] nameBytes = System.Text.Encoding.Unicode.GetBytes(path + ".legacy");
    int lengthOffset = 2 * IntPtr.Size;
    byte[] info = new byte[lengthOffset + 4 + nameBytes.Length + 2];
    BitConverter.GetBytes(nameBytes.Length).CopyTo(info, lengthOffset);
    nameBytes.CopyTo(info, lengthOffset + 4);
    if (!SetFileInformationByHandle(handle, 3, info, (uint)info.Length))
      throw new Win32Exception(Marshal.GetLastWin32Error());
  }
`

const PIPE_SECURITY_METHODS = String.raw`
  [DllImport("advapi32.dll", SetLastError=true)]
  static extern uint GetSecurityInfo(SafeFileHandle handle, uint type, uint info, out IntPtr owner, out IntPtr group, out IntPtr dacl, out IntPtr sacl, out IntPtr descriptor);
  [DllImport("advapi32.dll", SetLastError=true)]
  static extern uint SetSecurityInfo(SafeFileHandle handle, uint type, uint info, IntPtr owner, IntPtr group, IntPtr dacl, IntPtr sacl);
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern bool ConvertStringSecurityDescriptorToSecurityDescriptor(string value, uint revision, out IntPtr descriptor, out uint length);
  [DllImport("advapi32.dll", SetLastError=true)]
  static extern bool GetSecurityDescriptorDacl(IntPtr descriptor, out bool present, out IntPtr dacl, out bool defaulted);
  [DllImport("advapi32.dll")]
  static extern uint GetSecurityDescriptorLength(IntPtr descriptor);
  [DllImport("kernel32.dll")]
  static extern IntPtr LocalFree(IntPtr memory);
  public static byte[] Inspect(string path, string sddl) {
    // PowerShell converts a null string argument to an empty string.
    bool protect = !String.IsNullOrEmpty(sddl);
    SafeFileHandle opened = CreateFile(path, 0x20000u | (protect ? 0x40000u : 0u), 7, IntPtr.Zero, 3, 0x40000000, IntPtr.Zero);
    int openError = Marshal.GetLastWin32Error();
    using (SafeFileHandle handle = opened) {
      if (handle.IsInvalid) throw new Win32Exception(openError, "CreateFile failed for the runtime pipe.");
      if (protect) {
        IntPtr replacement; uint length;
        if (!ConvertStringSecurityDescriptorToSecurityDescriptor(sddl, 1, out replacement, out length)) throw new Win32Exception(Marshal.GetLastWin32Error(), "ConvertStringSecurityDescriptorToSecurityDescriptor failed.");
        try {
          bool present, defaulted; IntPtr acl;
          if (!GetSecurityDescriptorDacl(replacement, out present, out acl, out defaulted)) throw new Win32Exception(Marshal.GetLastWin32Error(), "GetSecurityDescriptorDacl failed.");
          if (!present || acl == IntPtr.Zero) throw new InvalidOperationException("The replacement pipe descriptor has no discretionary ACL.");
          uint changed = SetSecurityInfo(handle, 6, 4u | 0x80000000u, IntPtr.Zero, IntPtr.Zero, acl, IntPtr.Zero);
          if (changed != 0) throw new Win32Exception((int)changed, "SetSecurityInfo failed for the runtime pipe.");
        } finally { LocalFree(replacement); }
      }
      IntPtr owner, group, dacl, sacl, descriptor;
      uint result = GetSecurityInfo(handle, 6, 5, out owner, out group, out dacl, out sacl, out descriptor);
      if (result != 0) throw new Win32Exception((int)result, "GetSecurityInfo failed for the runtime pipe.");
      try {
        byte[] bytes = new byte[GetSecurityDescriptorLength(descriptor)];
        Marshal.Copy(descriptor, bytes, 0, bytes.Length);
        return bytes;
      } finally { LocalFree(descriptor); }
    }
  }
`

function securityScript(action: SecurityAction) {
  return String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
# Module autoload can stall with a filtered host environment. Use the trusted
# built-in modules directly, without scanning host/user module locations.
Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Utility\Microsoft.PowerShell.Utility.psd1" -ErrorAction Stop
Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Security\Microsoft.PowerShell.Security.psd1" -ErrorAction Stop
$PSModuleAutoloadingPreference = 'None'
$failureCode = $null
$legacy = $null
$compilerTemp = $null
function New-PrivateDirectory($path) {
  $security = New-Object System.Security.AccessControl.DirectorySecurity
  $security.SetOwner($user)
  $security.SetAccessRuleProtection($true, $false)
  foreach ($sid in $allowed) {
    $principal = New-Object System.Security.Principal.SecurityIdentifier($sid)
    $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($principal, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
    $security.AddAccessRule($rule)
  }
  [void][IO.Directory]::CreateDirectory($path, $security)
}
try {
  $request = $env:TEMPAD_RUNTIME_ACL_REQUEST | ConvertFrom-Json
  $user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
  $allowed = @($user.Value, 'S-1-5-18', 'S-1-5-32-544')
  if ($request.action -eq 'retire') {
    # Windows PowerShell's Add-Type compiles via temporary files. Temp itself
    # may be sandbox-writable in precisely the migration we are handling.
    $local = [Environment]::GetFolderPath('LocalApplicationData')
    if (![IO.Path]::IsPathRooted($local)) { throw 'Missing local application data directory.' }
    $scratch = [IO.Path]::Combine($local, 'tempad-acl-' + [Guid]::NewGuid().ToString('N'))
    New-PrivateDirectory $scratch
    $compilerTemp = $scratch
    $env:TMP = $env:TEMP = $scratch
  }
  if ($request.kind -eq 'pipe' -or $request.action -eq 'retire') {
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class TempadSecurity {
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern SafeFileHandle CreateFile(string name, uint access, uint share, IntPtr security, uint creation, uint flags, IntPtr template);
${action === 'retire' ? DIRECTORY_RECOVERY_METHODS : PIPE_SECURITY_METHODS}
}
'@
  }
  if ($request.kind -eq 'pipe') {
    $sddl = $null
    if ($request.action -eq 'protect') {
      $sddl = 'D:P(D;;GA;;;NU)(A;;GA;;;' + $user.Value + ')(A;;GA;;;SY)(A;;GA;;;BA)'
    }
    $bytes = [TempadSecurity]::Inspect($request.path, $sddl)
    $descriptor = New-Object System.Security.AccessControl.RawSecurityDescriptor($bytes, 0)
  } else {
    if ($request.action -eq 'retire') {
      $legacy = [TempadSecurity]::OpenLegacyDirectory($request.path, $true)
    }
    if ($request.action -eq 'ensure' -and ![IO.Directory]::Exists($request.path)) {
      New-PrivateDirectory $request.path
    }
    try {
      $acl = Get-Acl -LiteralPath $request.path
    } catch [System.Management.Automation.ItemNotFoundException], [IO.FileNotFoundException], [IO.DirectoryNotFoundException] {
      $failureCode = 2
      throw
    }
    $descriptor = New-Object System.Security.AccessControl.RawSecurityDescriptor($acl.Sddl)
  }
  if ($allowed -notcontains $descriptor.Owner.Value -or $null -eq $descriptor.DiscretionaryAcl) {
    throw 'Unexpected owner or absent discretionary ACL.'
  }
  $ownAccess = $false
  $foreignAccess = $false
  $inheritedOnly = $request.kind -eq 'directory' -and $descriptor.Owner.Value -eq $user.Value -and !$acl.AreAccessRulesProtected
  $pendingProtection = $request.kind -eq 'pipe' -and $request.action -eq 'inspect'
  foreach ($ace in $descriptor.DiscretionaryAcl) {
    if ($ace.AceType -eq 'AccessAllowed') {
      if ($allowed -notcontains $ace.SecurityIdentifier.Value) {
        $foreignAccess = $true
        if (!$ace.AceFlags.HasFlag([Security.AccessControl.AceFlags]::Inherited)) { $inheritedOnly = $false }
        # Windows' initial pipe descriptor can be owned by Administrators and omit
        # the user's ACE. Only its default reader grants are retryable, never trusted.
        $defaultReader = @('S-1-1-0', 'S-1-5-7') -contains $ace.SecurityIdentifier.Value
        $readOnly = ($ace.AccessMask -band 0x7fedff76) -eq 0
        $pendingProtection = $pendingProtection -and $defaultReader -and $readOnly
      }
      if ($ace.SecurityIdentifier.Value -eq $user.Value) { $ownAccess = $true }
    } elseif ($ace.AceType -eq 'AccessDenied') {
      $inheritedOnly = $false
    } else {
      throw 'Unsupported ACL entry.'
    }
  }
  if ($foreignAccess -and $pendingProtection) { $failureCode = 'EPIPEUNPROTECTED' }
  if (!$ownAccess) { throw 'ACL does not explicitly grant the current user access.' }
  if ($foreignAccess) {
    if ($inheritedOnly -and $request.action -eq 'retire') {
      # Tightening the old DACL cannot revoke open handles or authenticate existing files.
      # Leave the entire tree untouched and recreate the private root at the enrolled path.
      [TempadSecurity]::Retire($legacy, $request.path)
      return
    }
    if ($inheritedOnly) { $failureCode = 'EINHERITEDACL' }
    throw 'ACL grants another account access.'
  }
} catch {
  $failure = $_.Exception
  while ($failure.InnerException) { $failure = $failure.InnerException }
  if (!$failureCode) { $failureCode = $failure.NativeErrorCode }
  [Console]::Error.WriteLine((@{ message = $failure.Message; code = $failureCode } | ConvertTo-Json -Compress))
  exit 1
} finally {
  if ($null -ne $legacy) { $legacy.Dispose() }
  if ($null -ne $compilerTemp) {
    # A scanner can still hold compiler output. Never let scratch cleanup undo a completed rename.
    try { [IO.Directory]::Delete($compilerTemp, $true) } catch [IO.IOException] {}
  }
}
`
}
