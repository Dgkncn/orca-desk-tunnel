// Stream piping and SSH readiness probe helpers for DeviceTunnelChannel.

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import http2, { type ClientHttp2Stream } from 'node:http2'
import type { Socket } from 'node:net'

const STREAM_CLOSING_GRACE_MS = 10_000
const PROBE_TOKEN = 'orca-device-tunnel-ready'

function resolveProbeSshExecutable(): string {
  if (process.platform === 'win32') {
    const winOpenSsh = 'C:\\Windows\\System32\\OpenSSH\\ssh.exe'
    if (existsSync(winOpenSsh)) {
      return winOpenSsh
    }
  }
  return 'ssh'
}

export function defaultSshProbe(configPath: string, hostAlias: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      resolveProbeSshExecutable(),
      ['-F', configPath, hostAlias],
      { timeout: 15_000, encoding: 'utf8', windowsHide: true },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(stderr.trim() || stdout.trim() || error.message))
          return
        }
        if (!stdout.includes(PROBE_TOKEN)) {
          reject(new Error(`Unexpected SSH probe output from ${hostAlias}: ${stdout.trim()}`))
          return
        }
        resolve()
      }
    )
    child.stdin?.on('error', () => {})
    child.stdin?.end(`echo ${PROBE_TOKEN}\n`)
  })
}

export function pipeSocketToConnectStream(
  socket: Socket,
  stream: ClientHttp2Stream,
  immediateClose = false
): void {
  let joined = false
  const resetSocket = (): void => {
    if (!socket.destroyed) {
      socket.resetAndDestroy()
    }
  }
  stream.on('response', (headers) => {
    if (headers[':status'] !== 200) {
      stream.close()
      return
    }
    joined = true
    socket.pipe(stream)
    stream.pipe(socket)
    socket.resume()
  })
  stream.on('error', () => {})
  stream.on('close', () => {
    if (!joined || stream.rstCode !== http2.constants.NGHTTP2_NO_ERROR || !stream.readableEnded) {
      resetSocket()
    }
  })
  socket.on('error', (err) => stream.destroy(err))
  socket.once('close', () => {
    if (stream.closed) {
      return
    }
    if (immediateClose) {
      stream.destroy()
      return
    }
    const timer = setTimeout(() => stream.destroy(), STREAM_CLOSING_GRACE_MS)
    timer.unref?.()
    stream.once('close', () => clearTimeout(timer))
  })
}
