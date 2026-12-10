// POSIX (macOS / Linux) user-scoped ephemeral loopback sshd launcher for reverse device tunnels.

import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { connect, createServer } from 'node:net'
import { tmpdir, userInfo } from 'node:os'
import { delimiter, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { DeviceShell } from '../../../shared/device-tunnel/device-tunnel-hosts'
import type { CachedSshKeys, StartedLocalSsh } from './local-ssh-service'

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

function findExecutable(names: readonly string[], extraDirs: readonly string[]): string | null {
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

function execFileUtf8(file: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, [...args], { encoding: 'utf8', timeout: 20_000 }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(stderr.trim() || err.message))
        return
      }
      resolve(stdout)
    })
  })
}

export async function startPosixLocalSsh(
  connectionId: string,
  signal: AbortSignal,
  onUnexpectedExit: (reason: string) => void,
  cachedKeys?: CachedSshKeys
): Promise<StartedLocalSsh> {
  const sshdBin = findExecutable(['sshd'], ['/usr/sbin', '/sbin', '/opt/homebrew/sbin'])
  const keygenBin = findExecutable(['ssh-keygen'], ['/usr/bin', '/bin'])
  if (!sshdBin || !keygenBin) {
    throw new Error('OpenSSH server (sshd / ssh-keygen) is required for reverse tunnel on POSIX.')
  }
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
      child.kill('SIGTERM')
      await new Promise<void>((r) => child!.once('close', () => r()))
    }
    await rm(runtimeDir, { recursive: true, force: true }).catch(() => {})
  }

  try {
    if (cachedKeys) {
      await Promise.all(
        (Object.keys(KEY_FILE_MAP) as (keyof CachedSshKeys)[]).map((k) =>
          writeFile(join(runtimeDir, KEY_FILE_MAP[k]), cachedKeys[k], { mode: 0o600 })
        )
      )
    } else {
      await execFileUtf8(keygenBin, ['-q', '-t', 'ed25519', '-N', '', '-f', join(runtimeDir, 'host')])
      await execFileUtf8(keygenBin, ['-q', '-t', 'ed25519', '-N', '', '-f', join(runtimeDir, 'identity')])
    }
    const pub = (await readFile(join(runtimeDir, 'identity.pub'), 'utf8')).trim()
    await writeFile(join(runtimeDir, 'authorized_keys'), `${pub}\n`, { mode: 0o600 })
    const username = userInfo().username
    const userShell = process.env.SHELL || (process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash')
    const shellKind: DeviceShell = userShell.endsWith('zsh') ? 'zsh' : 'bash'

    const cfgPath = join(runtimeDir, 'sshd_config')
    await writeFile(
      cfgPath,
      [
        `Port ${port}`,
        'ListenAddress 127.0.0.1',
        `HostKey "${join(runtimeDir, 'host')}"`,
        `AuthorizedKeysFile "${join(runtimeDir, 'authorized_keys')}"`,
        `PidFile "${join(runtimeDir, 'sshd.pid')}"`,
        'PubkeyAuthentication yes',
        'PasswordAuthentication no',
        'KbdInteractiveAuthentication no',
        'UsePAM no',
        'StrictModes no',
        `AllowUsers "${username}"`,
        'AllowTcpForwarding no',
        'PermitTunnel no',
        'X11Forwarding no',
        'Subsystem sftp internal-sftp',
        'LogLevel ERROR',
        ''
      ].join('\n'),
      { mode: 0o600 }
    )

    const keys: CachedSshKeys = {
      hostPrivate: await readFile(join(runtimeDir, 'host'), 'utf8'),
      hostPublic: await readFile(join(runtimeDir, 'host.pub'), 'utf8'),
      loginPrivate: await readFile(join(runtimeDir, 'identity'), 'utf8'),
      loginPublic: pub
    }
    const hostPub = keys.hostPublic.trim().split(/\s+/).slice(0, 2).join(' ')

    child = spawn(sshdBin, ['-D', '-e', '-f', cfgPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ORCA_TUNNEL_SHELL: userShell }
    })
    child.once('close', (code) => {
      if (!closed) {
        onUnexpectedExit(`Local sshd exited (${code ?? 'signal'})`)
      }
    })

    for (const start = Date.now(); Date.now() - start < 10_000; ) {
      signal.throwIfAborted()
      if (await probePort(port)) {
        return {
          port,
          credentials: {
            type: 'tunnel.credentials',
            connectionId,
            username,
            privateKey: keys.loginPrivate,
            hostPublicKey: hostPub,
            shells: [shellKind]
          },
          keys,
          close
        }
      }
      await delay(100)
    }
    throw new Error('Timed out waiting for local POSIX sshd.')
  } catch (error) {
    await close()
    throw error
  }
}
