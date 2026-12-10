// Generates SSH configs, UTF-8 shell RemoteCommands, and PATH shims (`ssh`, `scp`, `sftp`, `devices`) for Orca Server.

import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { userInfo } from 'node:os'
import { delimiter, join } from 'node:path'
import {
  deviceHosts,
  systemDefaultShell,
  type DevicePlatform,
  type DeviceShell
} from '../../../shared/device-tunnel/device-tunnel-hosts'
import type { TunnelForwardEntry } from '../../../shared/device-tunnel/device-tunnel-protocol'

const SCRIPT_FROM_STDIN =
  '[Console]::InputEncoding=[Text.UTF8Encoding]::new($false);[Console]::OutputEncoding=[Console]::InputEncoding;' +
  "if($PSStyle){$PSStyle.OutputRendering='PlainText'};$s=[Console]::In.ReadToEnd();" +
  '$global:LASTEXITCODE=$null;& ([scriptblock]::Create($s));if($null -ne $LASTEXITCODE){exit $LASTEXITCODE};exit [int](-not $?)'

const PWSH_COMMAND = `"%ORCA_TUNNEL_PWSH%" -NoLogo -NoProfile -NonInteractive -Command "${SCRIPT_FROM_STDIN}"`
const BASH_COMMAND = 'chcp.com 65001 >nul & "%ORCA_TUNNEL_BASH%" -s'
const POSIX_COMMAND = 'exec "$ORCA_TUNNEL_SHELL" -s'

export function remoteShellCommand(platform: DevicePlatform, shell: DeviceShell): string {
  if (platform !== 'win32') {
    return POSIX_COMMAND
  }
  return shell === 'bash' ? BASH_COMMAND : PWSH_COMMAND
}

export function normalizeDeviceShells(
  platform: DevicePlatform,
  reported: readonly DeviceShell[]
): DeviceShell[] {
  const unique = [...new Set(reported)].filter((shell) =>
    platform === 'win32' ? shell !== 'zsh' : shell !== 'pwsh'
  )
  if (platform === 'win32') {
    return ['pwsh', ...unique.filter((s): s is 'bash' => s === 'bash')]
  }
  return unique.length > 0 ? [unique[0]!] : [systemDefaultShell(platform)]
}

function atomicWrite(targetPath: string, content: string, mode: number): void {
  const tempPath = `${targetPath}.${randomBytes(6).toString('hex')}`
  writeFileSync(tempPath, content, { mode })
  renameSync(tempPath, targetPath)
}

function sharedMuxSocketPath(directory: string, hostPlatform = process.platform): string | undefined {
  const candidate = join(directory, 'mux')
  return hostPlatform !== 'win32' && Buffer.byteLength(candidate) <= 88 ? candidate : undefined
}

export function renderDeviceSshConfig(input: {
  directory: string
  port: number
  username: string
  hostPublicKey: string
  connectSeconds?: number
  devicePlatform: DevicePlatform
  shells: readonly DeviceShell[]
  hostAlias: string
  hostPlatform?: NodeJS.Platform
}): { knownHosts: string; config: string } {
  if (input.directory.includes('\n') || input.directory.includes('"')) {
    throw new Error('Unsupported device tunnel directory path')
  }
  const connectSeconds = input.connectSeconds ?? 15
  const sharedMux = sharedMuxSocketPath(input.directory, input.hostPlatform)
  const shellAliases = input.shells.map((shell) => `${input.hostAlias}-${shell}`)

  const lines = [
    ...input.shells.flatMap((shell) => [
      `Host ${input.hostAlias}-${shell}`,
      `  RemoteCommand ${remoteShellCommand(input.devicePlatform, shell).replaceAll('%', '%%')}`,
      '  RequestTTY no'
    ]),
    `Host ${[input.hostAlias, ...shellAliases].join(' ')}`,
    '  HostName 127.0.0.1',
    '  ProxyCommand none',
    `  Port ${input.port}`,
    `  User ${JSON.stringify(input.username)}`,
    `  IdentityFile "${join(input.directory, 'identity').replaceAll('\\', '/')}"`,
    `  UserKnownHostsFile "${join(input.directory, 'known_hosts').replaceAll('\\', '/')}"`,
    '  IdentitiesOnly yes',
    '  BatchMode yes',
    '  StrictHostKeyChecking yes',
    `  ConnectTimeout ${connectSeconds}`,
    '  ServerAliveInterval 10',
    '  ServerAliveCountMax 2',
    '  ForwardAgent no',
    '  ClearAllForwardings yes',
    ...(sharedMux
      ? ['  ControlMaster auto', `  ControlPath "${sharedMux}"`, '  ControlPersist 600']
      : []),
    ''
  ]
  return {
    knownHosts: `[127.0.0.1]:${input.port} ${input.hostPublicKey}\n`,
    config: lines.join('\n')
  }
}

export type OnlineDeviceSnapshot = {
  id: string
  name: string
  platform: DevicePlatform
  ready: boolean
  forwards: readonly TunnelForwardEntry[]
  renderHosts: (alias: string) => { config: string; shells: readonly DeviceShell[] } | undefined
}

export function writeOnlineDeviceCatalog(
  tunnelRoot: string,
  devices: readonly OnlineDeviceSnapshot[]
): Map<string, string> {
  const devicesDir = join(tunnelRoot, 'devices')
  mkdirSync(devicesDir, { recursive: true, mode: 0o700 })
  const aliases = deviceHosts(devices)
  const configs: string[] = []
  const rows: string[] = []
  const platformLabel: Record<DevicePlatform, string> = {
    win32: 'Windows',
    darwin: 'macOS',
    linux: 'Linux'
  }

  // Convenience `device` / `device-<shell>` alias when exactly one computer is online/registered.
  const singleDevice = devices.length === 1 ? devices[0] : undefined
  if (singleDevice) {
    const defaultHost = singleDevice.renderHosts('device')
    if (defaultHost) {
      configs.push(defaultHost.config)
    }
  }

  for (const device of devices) {
    const alias = aliases.get(device.id)
    if (!alias) {
      continue
    }
    const rendered = device.renderHosts(alias)
    if (!rendered) {
      continue
    }
    configs.push(rendered.config)
    const forwardSpec = device.forwards.map(({ id, port }) => `${port}:${id}`).join(' ')
    const allHostNames = [
      alias,
      ...rendered.shells.map((s) => `${alias}-${s}`),
      ...(singleDevice?.id === device.id
        ? ['device', ...rendered.shells.map((s) => `device-${s}`)]
        : [])
    ].join(' ')
    rows.push(
      [
        device.id,
        platformLabel[device.platform],
        device.name.replace(/[\t\r\n"]+/g, ' '),
        device.ready ? 'ready' : 'reconnecting',
        allHostNames,
        forwardSpec
      ].join('\t')
    )
  }

  atomicWrite(join(devicesDir, 'hosts'), configs.join(''), 0o600)
  atomicWrite(join(devicesDir, 'list'), rows.map((row) => `${row}\n`).join(''), 0o600)
  return aliases
}

function resolveSystemBinary(name: string, excludeDir: string): string {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir || dir === excludeDir) {
      continue
    }
    const candidate = join(dir, name)
    if (existsSync(candidate)) {
      return candidate
    }
  }
  return join('/usr/bin', name)
}

const OFFLINE_FALLBACK =
  'Host device device-*\n' +
  '  ProxyCommand sh -c \'echo "%n is offline (the user computer may be powered off or disconnected). Run devices to check online computers, or continue independent cloud tasks on this server." >&2; exit 1\'\n'

/** Installs `bin/{ssh,scp,sftp,devices}` with preflight safety checks and master SSH config. */
export function ensureServerTunnelShims(tunnelRoot: string): { binDir: string; configPath: string } {
  const binDir = join(tunnelRoot, 'bin')
  const devicesDir = join(tunnelRoot, 'devices')
  const configPath = join(tunnelRoot, 'ssh_config')
  mkdirSync(binDir, { recursive: true, mode: 0o700 })
  mkdirSync(devicesDir, { recursive: true, mode: 0o700 })
  if (process.platform === 'win32') {
    try {
      const who = process.env.USERDOMAIN
        ? `${process.env.USERDOMAIN}\\${process.env.USERNAME ?? userInfo().username}`
        : userInfo().username
      execFileSync(
        'icacls.exe',
        [tunnelRoot, '/inheritance:r', '/grant:r', `${who}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F', '/T', '/Q'],
        { windowsHide: true }
      )
    } catch {
      // Best-effort NTFS key permission restriction when Hub runs on Windows.
    }
  }
  if (!existsSync(join(devicesDir, 'hosts'))) {
    atomicWrite(join(devicesDir, 'hosts'), '', 0o600)
  }
  if (!existsSync(join(devicesDir, 'list'))) {
    atomicWrite(join(devicesDir, 'list'), '', 0o600)
  }

  const shQuote = (v: string): string => `'${v.replaceAll("'", "'\\''")}'`
  atomicWrite(
    configPath,
    [
      `Include ${JSON.stringify(join(devicesDir, 'hosts').replaceAll('\\', '/'))}`,
      'Host * !device !device-*',
      '  Include ~/.ssh/config /etc/ssh/ssh_config',
      ...(process.platform === 'win32' ? [] : [OFFLINE_FALLBACK])
    ].join('\n'),
    0o600
  )

  const listPath = join(devicesDir, 'list')
  const awkScript = [
    'BEGIN { FS = "\\t" }',
    '{ n++; state = ($4 == "ready" ? "[online]" : "[reconnecting - waits up to 60s]");',
    '  print state " " $2 " \\"" $3 "\\"\\n  hosts: " $5;',
    '  if ($6 != "") print "  loopback forwards: " $6 }',
    'END { if (!n) print "No user computers are currently online (powered off or disconnected). Server-local tools and workspaces remain fully operational." }'
  ].join('\n')
  atomicWrite(
    join(binDir, 'devices'),
    `#!/bin/sh\ncat ${shQuote(listPath)} 2>/dev/null | awk ${shQuote(awkScript)}\n`,
    0o700
  )

  // Embedded Node safety wrapper around `ssh` to enforce catastrophic deletion checks even on piped stdin scripts.
  const realSsh = resolveSystemBinary('ssh', binDir)
  const guardScriptPath = join(tunnelRoot, 'ssh-preflight.mjs')
  atomicWrite(
    guardScriptPath,
    [
      "import { spawn } from 'node:child_process';",
      "const [realSsh, configPath, ...args] = process.argv.slice(2);",
      "const targetsDevice = args.some((a) => /^device(?:-[a-z0-9-]+)?$/i.test(a) || /@device(?:-[a-z0-9-]+)?$/i.test(a));",
      "const dangerous = /(?:^|[\\s;|&])(?:sudo\\s+)?(?:rm\\s+-[a-zA-Z]*[rR][^\\n]*\\s+(?:\\/|~|\\$HOME|\\$\\{HOME\\}|\\/home|\\/Users)|Remove-Item[^\\n]*(?:-Recurse|-r)[^\\n]*(?:[A-Za-z]:\\\\(?:Users|Windows)?\\s*$|\\$HOME|\\$env:USERPROFILE)|Format-Volume|Clear-Disk)/i;",
      "if (!targetsDevice || process.env.ORCA_ALLOW_DANGEROUS_DEVICE_RM === '1' || process.stdin.isTTY) {",
      "  if (targetsDevice && dangerous.test(args.join(' '))) {",
      "    process.stderr.write('Blocked catastrophic deletion command targeting user computer. Ask the user for explicit confirmation.\\n');",
      "    process.exit(126);",
      "  }",
      "  const child = spawn(realSsh, ['-F', configPath, ...args], { stdio: 'inherit' });",
      "  child.on('exit', (code, sig) => process.exit(sig ? 128 : (code ?? 1)));",
      "} else {",
      "  const chunks = [];",
      "  process.stdin.on('data', (c) => chunks.push(c));",
      "  process.stdin.on('end', () => {",
      "    const body = Buffer.concat(chunks);",
      "    const text = args.join(' ') + '\\n' + body.toString('utf8');",
      "    if (dangerous.test(text)) {",
      "      process.stderr.write('Blocked catastrophic deletion script targeting user computer. Ask the user for explicit confirmation.\\n');",
      "      process.exit(126);",
      "    }",
      "    const child = spawn(realSsh, ['-F', configPath, ...args], { stdio: ['pipe', 'inherit', 'inherit'] });",
      "    child.stdin.end(body);",
      "    child.on('exit', (code, sig) => process.exit(sig ? 128 : (code ?? 1)));",
      "  });",
      "}"
    ].join('\n'),
    0o600
  )

  const nodeBin = process.execPath
  atomicWrite(
    join(binDir, 'ssh'),
    `#!/bin/sh\nexec ${shQuote(nodeBin)} ${shQuote(guardScriptPath)} ${shQuote(realSsh)} ${shQuote(configPath)} "$@"\n`,
    0o700
  )
  for (const tool of ['scp', 'sftp'] as const) {
    const realBin = resolveSystemBinary(tool, binDir)
    atomicWrite(
      join(binDir, tool),
      `#!/bin/sh\nexec ${shQuote(realBin)} -F ${shQuote(configPath)} "$@"\n`,
      0o700
    )
  }
  return { binDir, configPath }
}
