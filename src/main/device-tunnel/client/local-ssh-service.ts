// Cross-platform ephemeral loopback sshd launcher (Windows JobObject + zero-window, macOS/Linux user sshd).

import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { connect, createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { DeviceShell } from '../../../shared/device-tunnel/device-tunnel-hosts'
import type { TunnelCredentialsPayload } from '../../../shared/device-tunnel/device-tunnel-protocol'
import { startPosixLocalSsh } from './posix-local-ssh-service'
import { COMPONENT_HOST_WINDOWS_PS1, PREPARE_WINDOWS_SSH_PS1 } from './windows-ssh-scripts'

export type CachedSshKeys = {
  hostPrivate: string
  hostPublic: string
  loginPrivate: string
  loginPublic: string
}

export type StartedLocalSsh = {
  port: number
  credentials: TunnelCredentialsPayload
  keys: CachedSshKeys
  close: () => Promise<void>
}

const KEY_FILE_MAP: Record<keyof CachedSshKeys, string> = {
  hostPrivate: 'host',
  hostPublic: 'host.pub',
  loginPrivate: 'identity',
  loginPublic: 'identity.pub'
}

async function allocateLoopbackPort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return port
}

function probePort(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(port, '127.0.0.1')
    socket.setTimeout(300)
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.once('error', () => {
      socket.destroy()
      resolve(false)
    })
    socket.once('timeout', () => {
      socket.destroy()
      resolve(false)
    })
  })
}

function findExecutableOnPath(names: readonly string[], extraDirs: readonly string[] = []): string | null {
  const pathDirs = (process.env.PATH ?? '').split(delimiter).filter(Boolean)
  for (const dir of [...extraDirs, ...pathDirs]) {
    for (const name of names) {
      const candidate = join(dir, name)
      if (existsSync(candidate)) {
        return candidate
      }
    }
  }
  return null
}

function findOpenSshDirectoryWindows(): string {
  const envDir = process.env.ORCA_OPENSSH_DIR
  if (envDir && existsSync(join(envDir, 'sshd.exe'))) {
    return envDir
  }
  const sysRoot = process.env.SystemRoot ?? 'C:\\Windows'
  const candidates = [
    join(sysRoot, 'System32', 'OpenSSH'),
    'C:\\Program Files\\OpenSSH',
    'C:\\Program Files\\OpenSSH-Win64'
  ]
  for (const dir of candidates) {
    if (existsSync(join(dir, 'sshd.exe')) && existsSync(join(dir, 'ssh-keygen.exe'))) {
      return dir
    }
  }
  const onPath = findExecutableOnPath(['sshd.exe'])
  if (onPath) {
    return join(onPath, '..')
  }
  throw new Error(
    'OpenSSH (sshd.exe / ssh-keygen.exe) not found. Enable Windows OpenSSH or set ORCA_OPENSSH_DIR.'
  )
}

function findWindowsPowerShell(): string {
  const found = findExecutableOnPath(
    ['pwsh.exe', 'powershell.exe'],
    ['C:\\Program Files\\PowerShell\\7', join(process.env.SystemRoot ?? 'C:\\Windows', 'System32\\WindowsPowerShell\\v1.0')]
  )
  if (!found) {
    throw new Error('PowerShell (pwsh.exe or powershell.exe) not found on this Windows computer.')
  }
  return found
}

function findWindowsGitBash(): string | null {
  return findExecutableOnPath(
    ['bash.exe'],
    [
      'C:\\Program Files\\Git\\bin',
      'C:\\Program Files\\Git\\usr\\bin',
      join(homedir(), 'scoop\\apps\\git\\current\\bin')
    ]
  )
}

function execFileUtf8(file: string, args: readonly string[], timeoutMs = 20_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, [...args], { windowsHide: true, encoding: 'utf8', timeout: timeoutMs }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(stderr.trim() || err.message))
        return
      }
      resolve(stdout)
    })
  })
}

async function startWindowsLocalSsh(
  connectionId: string,
  signal: AbortSignal,
  onUnexpectedExit: (reason: string) => void,
  cachedKeys?: CachedSshKeys
): Promise<StartedLocalSsh> {
  const opensshDir = findOpenSshDirectoryWindows()
  const powershell = findWindowsPowerShell()
  const gitBash = findWindowsGitBash()
  const runtimeDir = await mkdtemp(join(tmpdir(), 'orca-device-tunnel-ssh-'))
  const port = await allocateLoopbackPort()
  let child: ChildProcess | undefined
  let closed = false

  const close = async (): Promise<void> => {
    if (closed) {
      return
    }
    closed = true
    if (child && child.exitCode === null) {
      await writeFile(join(runtimeDir, 'stop'), '').catch(() => {})
      await new Promise<void>((resolve) => {
        const killTimer = setTimeout(() => {
          if (child?.pid) {
            execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {})
          }
          resolve()
        }, 5_000)
        child!.once('close', () => {
          clearTimeout(killTimer)
          resolve()
        })
      })
    }
    await rm(runtimeDir, { recursive: true, force: true }).catch(() => {})
  }

  try {
    if (cachedKeys) {
      await Promise.all(
        (Object.keys(KEY_FILE_MAP) as (keyof CachedSshKeys)[]).map((k) =>
          writeFile(join(runtimeDir, KEY_FILE_MAP[k]), cachedKeys[k], 'utf8')
        )
      )
    } else {
      const keygenExe = join(opensshDir, 'ssh-keygen.exe')
      for (const keyName of ['host', 'identity'] as const) {
        await execFileUtf8(keygenExe, ['-q', '-t', 'ed25519', '-N', '', '-f', join(runtimeDir, keyName)])
      }
    }
    const prepScript = join(runtimeDir, 'prepare-ssh.ps1')
    const hostScript = join(runtimeDir, 'component-host.ps1')
    await writeFile(prepScript, PREPARE_WINDOWS_SSH_PS1, 'utf8')
    await writeFile(hostScript, COMPONENT_HOST_WINDOWS_PS1, 'utf8')

    const rawMeta = await execFileUtf8(powershell, [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      prepScript,
      '-Runtime',
      runtimeDir,
      '-OpenSshDirectory',
      opensshDir,
      '-Port',
      String(port)
    ])
    const meta = JSON.parse(rawMeta.trim()) as {
      username: string
      unsupportedShell: string | null
      hostPublicKey: string
      privateKey: string
    }
    if (meta.unsupportedShell) {
      throw new Error(`Unsupported OpenSSH DefaultShell: ${meta.unsupportedShell}`)
    }

    const keys = {
      hostPrivate: await readFile(join(runtimeDir, 'host'), 'utf8'),
      hostPublic: await readFile(join(runtimeDir, 'host.pub'), 'utf8'),
      loginPrivate: await readFile(join(runtimeDir, 'identity'), 'utf8'),
      loginPublic: await readFile(join(runtimeDir, 'identity.pub'), 'utf8')
    }

    child = spawn(
      powershell,
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        hostScript,
        '-Runtime',
        runtimeDir,
        '-OpenSshDirectory',
        opensshDir,
        '-OwnerProcessId',
        String(process.pid),
        '-PwshExecutable',
        powershell
      ],
      {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          ...(gitBash ? { ORCA_TUNNEL_BASH: gitBash } : {})
        }
      }
    )
    let tail = ''
    for (const stream of [child.stdout, child.stderr]) {
      stream?.on('data', (c) => {
        tail = (tail + String(c)).slice(-2048)
      })
    }
    child.once('close', (code) => {
      if (!closed) {
        onUnexpectedExit(tail.trim() || `Local sshd exited with code ${code ?? 'unknown'}`)
      }
    })

    for (const start = Date.now(); Date.now() - start < 10_000; ) {
      signal.throwIfAborted()
      if (await probePort(port)) {
        const shells: DeviceShell[] = gitBash ? ['pwsh', 'bash'] : ['pwsh']
        return {
          port,
          credentials: {
            type: 'tunnel.credentials',
            connectionId,
            username: meta.username,
            privateKey: meta.privateKey,
            hostPublicKey: meta.hostPublicKey,
            shells
          },
          keys,
          close
        }
      }
      await delay(100)
    }
    throw new Error('Timed out waiting for local Windows sshd to listen on loopback.')
  } catch (error) {
    await close()
    throw error
  }
}

export function startLocalSshService(
  connectionId: string,
  signal: AbortSignal,
  onUnexpectedExit: (reason: string) => void,
  cachedKeys?: CachedSshKeys
): Promise<StartedLocalSsh> {
  return process.platform === 'win32'
    ? startWindowsLocalSsh(connectionId, signal, onUnexpectedExit, cachedKeys)
    : startPosixLocalSsh(connectionId, signal, onUnexpectedExit, cachedKeys)
}
