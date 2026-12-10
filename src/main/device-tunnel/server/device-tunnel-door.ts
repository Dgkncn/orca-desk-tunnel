// Persistent loopback SSH & MCP doorway per paired computer; buffers brief network drops and cleans up on shutdown.

import { randomBytes } from 'node:crypto'
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { join } from 'node:path'
import {
  TUNNEL_TARGETS,
  type DevicePlatform,
  type DeviceShell
} from '../../../shared/device-tunnel/device-tunnel-hosts'
import type {
  TunnelForwardEntry,
  TunnelMcpSummary
} from '../../../shared/device-tunnel/device-tunnel-protocol'
import type { DeviceTunnelChannel } from './device-tunnel-channel'
import { renderDeviceSshConfig } from './device-tunnel-ssh-config'

const MAX_HELD_CONNECTIONS = 32

export type DeviceTunnelDoorOptions = {
  holdMs?: number
  mcpHoldMs?: number
}

export class DeviceTunnelDoor {
  readonly deviceId: string
  readonly directory: string
  sshPort = 0
  mcpPort = 0

  private readonly holdMs: number
  private readonly mcpHoldMs: number
  private sshListener?: Server
  private mcpListener?: Server
  private channel?: DeviceTunnelChannel
  private reach?: {
    username: string
    hostPublicKey: string
    platform: DevicePlatform
    shells: readonly DeviceShell[]
  }
  private readonly heldSsh = new Map<Socket, ReturnType<typeof setTimeout>>()
  private readonly heldMcp = new Map<Socket, ReturnType<typeof setTimeout>>()
  private readonly taken = new Set<Socket>()
  private closed = false

  constructor(tunnelRoot: string, deviceId: string, options: DeviceTunnelDoorOptions = {}) {
    this.deviceId = deviceId
    this.directory = join(tunnelRoot, 'doors', deviceId)
    this.holdMs = options.holdMs ?? 60_000
    this.mcpHoldMs = options.mcpHoldMs ?? 5_000
  }

  async start(): Promise<void> {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 })
    const bindLoopback = (
      allowHalfOpen: boolean,
      onSocket: (socket: Socket) => void
    ): Promise<{ server: Server; port: number }> =>
      new Promise((resolve, reject) => {
        const server = createServer({ pauseOnConnect: true, allowHalfOpen }, onSocket)
        server.once('error', reject)
        server.listen(0, '127.0.0.1', () => {
          server.off('error', reject)
          server.on('error', () => {})
          const addr = server.address()
          resolve({ server, port: typeof addr === 'object' && addr ? addr.port : 0 })
        })
      })

    const sshBound = await bindLoopback(true, (socket) => this.handleIncomingSsh(socket))
    this.sshListener = sshBound.server
    this.sshPort = sshBound.port
    try {
      const mcpBound = await bindLoopback(false, (socket) => this.handleIncomingMcp(socket))
      this.mcpListener = mcpBound.server
      this.mcpPort = mcpBound.port
    } catch (error) {
      await new Promise<void>((r) => sshBound.server.close(() => r()))
      this.sshListener = undefined
      this.sshPort = 0
      throw error
    }
  }

  private handleIncomingSsh(socket: Socket): void {
    this.taken.add(socket)
    socket.once('close', () => this.taken.delete(socket))
    if (this.closed) {
      socket.destroy()
      return
    }
    if (this.channel) {
      this.channel.carry(socket, TUNNEL_TARGETS.ssh)
      return
    }
    if (this.heldSsh.size >= MAX_HELD_CONNECTIONS) {
      socket.destroy()
      return
    }
    socket.on('error', () => socket.destroy())
    const timer = setTimeout(() => socket.destroy(), this.holdMs)
    timer.unref?.()
    this.heldSsh.set(socket, timer)
    socket.once('close', () => {
      clearTimeout(this.heldSsh.get(socket))
      this.heldSsh.delete(socket)
    })
  }

  private handleIncomingMcp(socket: Socket): void {
    this.taken.add(socket)
    socket.once('close', () => this.taken.delete(socket))
    if (this.closed) {
      socket.destroy()
      return
    }
    if (this.channel) {
      this.channel.carry(socket, TUNNEL_TARGETS.mcp)
      return
    }
    if (this.heldMcp.size >= MAX_HELD_CONNECTIONS) {
      socket.destroy()
      return
    }
    socket.on('error', () => socket.destroy())
    const timer = setTimeout(() => socket.destroy(), this.mcpHoldMs)
    timer.unref?.()
    this.heldMcp.set(socket, timer)
    socket.once('close', () => {
      clearTimeout(this.heldMcp.get(socket))
      this.heldMcp.delete(socket)
    })
  }

  use(channel: DeviceTunnelChannel | undefined): void {
    if (this.closed || channel === this.channel) {
      return
    }
    this.channel = channel
    if (!channel?.credentials) {
      return
    }
    const { username, hostPublicKey } = channel.credentials
    this.reach = {
      username,
      hostPublicKey,
      platform: channel.platform,
      shells: channel.shells
    }
    const rendered = renderDeviceSshConfig({
      directory: this.directory,
      port: this.sshPort,
      username,
      hostPublicKey,
      connectSeconds: Math.ceil(this.holdMs / 1000) + 15,
      devicePlatform: channel.platform,
      shells: channel.shells,
      hostAlias: 'device'
    })
    for (const [file, content] of [
      ['identity', channel.credentials.privateKey],
      ['known_hosts', rendered.knownHosts],
      ['ssh_config', rendered.config]
    ] as const) {
      const staged = join(this.directory, `${file}.${randomBytes(6).toString('hex')}`)
      writeFileSync(staged, content, { mode: 0o600 })
      renameSync(staged, join(this.directory, file))
    }

    for (const [socket, timer] of this.heldSsh) {
      clearTimeout(timer)
      this.heldSsh.delete(socket)
      channel.carry(socket, TUNNEL_TARGETS.ssh)
    }
    for (const [socket, timer] of this.heldMcp) {
      clearTimeout(timer)
      this.heldMcp.delete(socket)
      channel.carry(socket, TUNNEL_TARGETS.mcp)
    }
  }

  uses(channel: DeviceTunnelChannel | undefined): boolean {
    return this.channel === channel
  }

  get ready(): boolean {
    return Boolean(this.channel?.sshConfigPath)
  }

  forwards(): TunnelForwardEntry[] {
    return this.channel?.listeningForwards() ?? []
  }

  mcps(): TunnelMcpSummary[] {
    return this.channel?.mcps ?? []
  }

  renderHosts(alias: string): { config: string; shells: readonly DeviceShell[] } | undefined {
    if (!this.reach || this.closed) {
      return undefined
    }
    const rendered = renderDeviceSshConfig({
      directory: this.directory,
      port: this.sshPort,
      username: this.reach.username,
      hostPublicKey: this.reach.hostPublicKey,
      connectSeconds: Math.ceil(this.holdMs / 1000) + 15,
      devicePlatform: this.reach.platform,
      shells: this.reach.shells,
      hostAlias: alias
    })
    return { config: rendered.config, shells: this.reach.shells }
  }

  async close(): Promise<void> {
    if (this.closed) {
      return
    }
    this.closed = true
    this.channel = undefined
    for (const timer of this.heldSsh.values()) {
      clearTimeout(timer)
    }
    for (const timer of this.heldMcp.values()) {
      clearTimeout(timer)
    }
    this.heldSsh.clear()
    this.heldMcp.clear()
    for (const socket of this.taken) {
      socket.destroy()
    }
    const closeServer = (s?: Server): Promise<void> =>
      s?.listening ? new Promise((r) => s.close(() => r())) : Promise.resolve()
    await Promise.all([closeServer(this.sshListener), closeServer(this.mcpListener)])
    rmSync(this.directory, { recursive: true, force: true })
  }
}
