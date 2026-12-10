// Server-side HTTP/2 CONNECT multiplexer over WebSocket carrying SSH, MCP, and port-forward streams to one device.

import { randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import http2, { type ClientHttp2Session, type ClientHttp2Stream } from 'node:http2'
import { createServer, type Server, type Socket } from 'node:net'
import { join } from 'node:path'
import { createWebSocketStream, type WebSocket } from 'ws'
import {
  forwardTarget,
  TUNNEL_CLOSE,
  TUNNEL_TARGETS,
  TUNNEL_WINDOWS,
  type DevicePlatform,
  type DeviceShell
} from '../../../shared/device-tunnel/device-tunnel-hosts'
import type {
  TunnelCredentialsPayload,
  TunnelForwardEntry,
  TunnelMcpSummary
} from '../../../shared/device-tunnel/device-tunnel-protocol'
import { normalizeDeviceShells, renderDeviceSshConfig } from './device-tunnel-ssh-config'
import { defaultSshProbe, pipeSocketToConnectStream } from './device-tunnel-stream-pipe'

const MAX_WAITING_SOCKETS = 32
const MAX_OPEN_STREAMS = 128

export type DeviceTunnelChannelOptions = {
  pairTimeoutMs?: number
  probe?: (configPath: string, hostAlias: string) => Promise<void>
}

export class DeviceTunnelChannel {
  readonly id: string
  readonly directory: string
  readonly deviceId: string
  readonly hostAlias: string
  port = 0
  sshConfigPath?: string
  credentials?: TunnelCredentialsPayload
  platform: DevicePlatform
  shells: DeviceShell[]
  mcps: TunnelMcpSummary[] = []

  private readonly secret = randomBytes(32).toString('base64url')
  private readonly pairTimeoutMs: number
  private readonly probe: (configPath: string, hostAlias: string) => Promise<void>
  private readonly onUnexpectedClose: () => void
  private listener?: Server
  private carrier?: { ws: WebSocket; session: ClientHttp2Session }
  private readonly waiting = new Map<Socket, { timer: ReturnType<typeof setTimeout>; target: string }>()
  private readonly activeSsh = new Set<Socket>()
  private readonly activeMcp = new Set<Socket>()
  private readonly activeForwarded = new Set<Socket>()
  private readonly forwards = new Map<string, { port: number; label?: string; listener: Server }>()
  private closePromise?: Promise<void>

  constructor(input: {
    tunnelRoot: string
    connectionId: string
    deviceId: string
    hostAlias: string
    platform: DevicePlatform
    shells: readonly DeviceShell[]
    options?: DeviceTunnelChannelOptions
    onUnexpectedClose: () => void
  }) {
    this.id = input.connectionId
    this.deviceId = input.deviceId
    this.hostAlias = input.hostAlias
    this.platform = input.platform
    this.shells = normalizeDeviceShells(input.platform, input.shells)
    this.directory = join(input.tunnelRoot, 'connections', input.connectionId)
    this.pairTimeoutMs = input.options?.pairTimeoutMs ?? 10_000
    this.probe = input.options?.probe ?? defaultSshProbe
    this.onUnexpectedClose = input.onUnexpectedClose
  }

  async start(): Promise<{ connectionId: string; secret: string }> {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 })
    const listener = createServer({ pauseOnConnect: true, allowHalfOpen: true }, (socket) =>
      this.carry(socket, TUNNEL_TARGETS.ssh)
    )
    this.listener = listener
    await new Promise<void>((resolve, reject) => {
      listener.once('error', reject)
      listener.listen(0, '127.0.0.1', () => {
        listener.off('error', reject)
        listener.on('error', () => {})
        resolve()
      })
    })
    const addr = listener.address()
    this.port = typeof addr === 'object' && addr ? addr.port : 0
    return { connectionId: this.id, secret: this.secret }
  }

  matchesSecret(candidate: string): boolean {
    const a = Buffer.from(candidate)
    const b = Buffer.from(this.secret)
    return a.length === b.length && timingSafeEqual(a, b)
  }

  attachCarrier(ws: WebSocket): void {
    const previous = this.carrier
    const duplex = createWebSocketStream(ws)
    duplex.on('error', () => ws.terminate())
    const session = http2.connect('http://device.internal', {
      createConnection: () => duplex,
      settings: { initialWindowSize: TUNNEL_WINDOWS.stream }
    })
    session.on('error', () => ws.terminate())
    session.once('connect', () => session.setLocalWindowSize(TUNNEL_WINDOWS.connection))
    this.carrier = { ws, session }
    previous?.ws.close(TUNNEL_CLOSE.replaced)
    previous?.session.destroy()

    let missedPongs = 0
    ws.on('pong', () => {
      missedPongs = 0
    })
    const heartbeat = setInterval(() => {
      if (missedPongs >= 2) {
        ws.terminate()
        return
      }
      missedPongs += 1
      ws.ping()
    }, 15_000)
    heartbeat.unref?.()

    ws.once('close', () => {
      clearInterval(heartbeat)
      session.destroy()
      if (this.carrier?.ws === ws) {
        this.carrier = undefined
      }
    })

    for (const [socket, entry] of this.waiting) {
      clearTimeout(entry.timer)
      this.waiting.delete(socket)
      this.openStream(socket, session, entry.target)
    }
  }

  carry(socket: Socket, target: string = TUNNEL_TARGETS.ssh): void {
    const bucket =
      target === TUNNEL_TARGETS.ssh
        ? this.activeSsh
        : target === TUNNEL_TARGETS.mcp
          ? this.activeMcp
          : this.activeForwarded
    if (this.closePromise || bucket.size >= MAX_OPEN_STREAMS) {
      socket.destroy()
      return
    }
    if (this.carrier && !this.carrier.session.closed && !this.carrier.session.destroyed) {
      this.openStream(socket, this.carrier.session, target)
      return
    }
    if (this.waiting.size >= MAX_WAITING_SOCKETS) {
      socket.destroy()
      return
    }
    socket.on('error', () => socket.destroy())
    const timer = setTimeout(() => socket.destroy(), this.pairTimeoutMs)
    timer.unref?.()
    this.waiting.set(socket, { timer, target })
    socket.once('close', () => {
      clearTimeout(this.waiting.get(socket)?.timer)
      this.waiting.delete(socket)
    })
  }

  private openStream(socket: Socket, session: ClientHttp2Session, target: string): void {
    const bucket =
      target === TUNNEL_TARGETS.ssh
        ? this.activeSsh
        : target === TUNNEL_TARGETS.mcp
          ? this.activeMcp
          : this.activeForwarded
    let stream: ClientHttp2Stream
    try {
      stream = session.request(
        { ':method': 'CONNECT', ':authority': target },
        { endStream: false }
      )
    } catch {
      socket.destroy()
      return
    }
    bucket.add(socket)
    socket.once('close', () => bucket.delete(socket))
    pipeSocketToConnectStream(socket, stream, target === TUNNEL_TARGETS.mcp)
  }

  async acceptCredentials(payload: TunnelCredentialsPayload): Promise<void> {
    this.shells = normalizeDeviceShells(this.platform, payload.shells)
    const rendered = renderDeviceSshConfig({
      directory: this.directory,
      port: this.port,
      username: payload.username,
      hostPublicKey: payload.hostPublicKey,
      devicePlatform: this.platform,
      shells: this.shells,
      hostAlias: 'probe'
    })
    for (const [file, content] of [
      ['identity', payload.privateKey],
      ['known_hosts', rendered.knownHosts],
      ['ssh_config', rendered.config]
    ] as const) {
      const staged = join(this.directory, `${file}.${randomBytes(6).toString('hex')}`)
      writeFileSync(staged, content, { mode: 0o600 })
      renameSync(staged, join(this.directory, file))
    }
    const configPath = join(this.directory, 'ssh_config')
    await this.probe(configPath, `probe-${this.shells[0]!}`)
    this.credentials = payload
    this.sshConfigPath = configPath
  }

  async applyForwards(entries: readonly TunnelForwardEntry[]): Promise<void> {
    const desiredIds = new Set(entries.map((e) => e.id))
    for (const [id, existing] of this.forwards) {
      if (!desiredIds.has(id)) {
        this.forwards.delete(id)
        existing.listener.close()
      }
    }
    for (const entry of entries) {
      const current = this.forwards.get(entry.id)
      if (current && current.port === entry.port) {
        current.label = entry.label
        continue
      }
      if (current) {
        this.forwards.delete(entry.id)
        await new Promise<void>((r) => current.listener.close(() => r()))
      }
      const server = createServer({ pauseOnConnect: true, allowHalfOpen: true }, (socket) =>
        this.carry(socket, forwardTarget(entry.id))
      )
      const boundPort = await new Promise<number | null>((resolve) => {
        server.once('error', () => resolve(null))
        server.listen(entry.port, '127.0.0.1', () => {
          server.on('error', () => {})
          const addr = server.address()
          resolve(typeof addr === 'object' && addr ? addr.port : null)
        })
      })
      if (boundPort !== null) {
        this.forwards.set(entry.id, { port: boundPort, label: entry.label, listener: server })
      }
    }
  }

  listeningForwards(): TunnelForwardEntry[] {
    return [...this.forwards.entries()].map(([id, item]) => ({
      id,
      port: item.port,
      ...(item.label ? { label: item.label } : {})
    }))
  }

  async close(): Promise<void> {
    if (this.closePromise) {
      return this.closePromise
    }
    this.closePromise = (async () => {
      for (const item of this.waiting.values()) {
        clearTimeout(item.timer)
      }
      for (const socket of [
        ...this.waiting.keys(),
        ...this.activeSsh,
        ...this.activeMcp,
        ...this.activeForwarded
      ]) {
        socket.destroy()
      }
      this.waiting.clear()
      this.carrier?.ws.close()
      this.carrier?.session.destroy()
      this.carrier = undefined
      const listeners = [
        this.listener,
        ...[...this.forwards.values()].map((f) => f.listener)
      ].filter((s): s is Server => Boolean(s?.listening))
      this.forwards.clear()
      await Promise.all(listeners.map((s) => new Promise<void>((r) => s.close(() => r()))))
      rmSync(this.directory, { recursive: true, force: true })
      this.onUnexpectedClose()
    })()
    return this.closePromise
  }
}
