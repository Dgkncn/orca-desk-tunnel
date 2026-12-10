// Server-side coordinator managing reverse-tunneled user computers, PATH shims, and multi-agent instructions.

import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { WebSocket } from 'ws'
import {
  deviceHosts,
  MAX_TUNNEL_FRAME_BYTES,
  TUNNEL_CLOSE,
  type DevicePlatform
} from '../../../shared/device-tunnel/device-tunnel-hosts'
import {
  deviceTunnelClientMessageSchema,
  deviceTunnelInboundFrameSchema,
  type DeviceTunnelServerMessage
} from '../../../shared/device-tunnel/device-tunnel-protocol'
import { DeviceTunnelChannel, type DeviceTunnelChannelOptions } from './device-tunnel-channel'
import { DeviceTunnelDoor, type DeviceTunnelDoorOptions } from './device-tunnel-door'
import {
  authenticateTunnelToken,
  collectBridgedMcpEndpoints,
  prependDirToEnvironmentPath
} from './device-tunnel-hub-singleton'
import { ensureServerTunnelShims, writeOnlineDeviceCatalog } from './device-tunnel-ssh-config'

const FIRST_FRAME_TIMEOUT_MS = 10_000
const RECONNECT_RETAIN_MS = 60_000

export type AuthenticatedTunnelPrincipal = {
  deviceId: string
  name: string
}

export type DeviceTunnelHubOptions = {
  userDataPath: string
  validateToken: (token: string) => AuthenticatedTunnelPrincipal | null
  channelOptions?: DeviceTunnelChannelOptions
  doorOptions?: DeviceTunnelDoorOptions
}

type ManagedDeviceRecord = {
  deviceId: string
  name: string
  platform: DevicePlatform
  door: DeviceTunnelDoor
  controlWs?: WebSocket
  channel?: DeviceTunnelChannel
  offlineTimer?: ReturnType<typeof setTimeout>
}

export class DeviceTunnelHub {
  readonly tunnelRoot: string
  readonly binDirectory: string
  readonly sshConfigPath: string

  private readonly validateTokenFn: (token: string) => AuthenticatedTunnelPrincipal | null
  private readonly channelOptions: DeviceTunnelChannelOptions | undefined
  private readonly doorOptions: DeviceTunnelDoorOptions | undefined
  private readonly devices = new Map<string, ManagedDeviceRecord>()
  private readonly channelsById = new Map<string, DeviceTunnelChannel>()
  private stopped = false

  constructor(options: DeviceTunnelHubOptions) {
    this.tunnelRoot = join(options.userDataPath, 'device-tunnel')
    this.validateTokenFn = options.validateToken
    this.channelOptions = options.channelOptions
    this.doorOptions = options.doorOptions
    const shims = ensureServerTunnelShims(this.tunnelRoot)
    this.binDirectory = shims.binDir
    this.sshConfigPath = shims.configPath
  }

  handleWebSocket(ws: WebSocket): void {
    if (this.stopped) {
      ws.close(1012, 'Server stopping')
      return
    }
    const timer = setTimeout(() => ws.close(TUNNEL_CLOSE.refused, 'Handshake timeout'), FIRST_FRAME_TIMEOUT_MS)
    timer.unref?.()

    ws.once('message', (raw, isBinary) => {
      clearTimeout(timer)
      if (isBinary || Buffer.byteLength(String(raw)) > MAX_TUNNEL_FRAME_BYTES) {
        ws.close(TUNNEL_CLOSE.protocolError, 'Invalid handshake frame')
        return
      }
      let parsedJson: unknown
      try {
        parsedJson = JSON.parse(String(raw))
      } catch {
        ws.close(TUNNEL_CLOSE.protocolError, 'Malformed JSON')
        return
      }
      const parsed = deviceTunnelInboundFrameSchema.safeParse(parsedJson)
      if (!parsed.success) {
        ws.close(TUNNEL_CLOSE.protocolError, 'Unsupported tunnel message')
        return
      }
      const frame = parsed.data
      if (frame.type === 'tunnel.carrier') {
        const channel = this.channelsById.get(frame.connectionId)
        if (!channel || !channel.matchesSecret(frame.secret)) {
          ws.close(TUNNEL_CLOSE.refused, 'Invalid carrier credentials')
          return
        }
        channel.attachCarrier(ws)
        return
      }
      if (frame.type !== 'tunnel.hello') {
        ws.close(TUNNEL_CLOSE.protocolError, 'Expected tunnel.hello')
        return
      }
      void this.startControlSession(ws, frame)
    })
  }

  private sendServerMessage(ws: WebSocket, msg: DeviceTunnelServerMessage): void {
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify(msg))
    }
  }

  private async startControlSession(
    ws: WebSocket,
    hello: Extract<ReturnType<typeof deviceTunnelClientMessageSchema.parse>, { type: 'tunnel.hello' }>
  ): Promise<void> {
    const principal = authenticateTunnelToken(
      hello.token,
      this.validateTokenFn,
      hello.deviceId,
      hello.deviceName
    )
    if (!principal) {
      this.sendServerMessage(ws, {
        type: 'tunnel.error',
        code: 'unauthorized',
        message: 'Invalid pairing or device tunnel token.'
      })
      ws.close(TUNNEL_CLOSE.refused, 'Unauthorized')
      return
    }

    const deviceId = hello.deviceId
      ? `${principal.deviceId}-${hello.deviceId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24)}`
      : principal.deviceId
    const displayName = hello.deviceName.trim() || principal.name

    let record = this.devices.get(deviceId)
    if (!record) {
      const door = new DeviceTunnelDoor(this.tunnelRoot, deviceId, this.doorOptions)
      await door.start()
      record = { deviceId, name: displayName, platform: hello.platform, door }
      this.devices.set(deviceId, record)
    } else {
      record.name = displayName
      record.platform = hello.platform
      if (record.offlineTimer) {
        clearTimeout(record.offlineTimer)
        record.offlineTimer = undefined
      }
    }

    const previousWs = record.controlWs
    const previousChannel = record.channel
    record.controlWs = ws

    const aliasMap = deviceHosts(
      [...this.devices.values()].map((d) => ({ id: d.deviceId, name: d.name }))
    )
    const hostAlias = aliasMap.get(deviceId) ?? `device-${deviceId.slice(0, 6)}`
    const connectionId = randomUUID()
    const channel = new DeviceTunnelChannel({
      tunnelRoot: this.tunnelRoot,
      connectionId,
      deviceId,
      hostAlias,
      platform: hello.platform,
      shells: hello.shells,
      options: this.channelOptions,
      onUnexpectedClose: () => {
        this.channelsById.delete(connectionId)
      }
    })
    this.channelsById.set(connectionId, channel)
    record.channel = channel
    if (previousChannel && previousChannel !== channel) {
      void previousChannel.close()
    }
    if (previousWs && previousWs !== ws) {
      previousWs.close(TUNNEL_CLOSE.replaced, 'Replaced by newer connection')
    }

    const offer = await channel.start()
    this.sendServerMessage(ws, {
      type: 'tunnel.offer',
      connectionId: offer.connectionId,
      secret: offer.secret,
      deviceId,
      hostAlias
    })

    ws.on('message', (raw, isBinary) => {
      if (isBinary) {
        return
      }
      void this.handleControlMessage(ws, record, channel, String(raw))
    })

    ws.once('close', () => {
      if (record.channel === channel) {
        record.door.use(undefined)
        record.channel = undefined
        this.syncCatalog()
        const offlineTimer = setTimeout(() => {
          if (!record.channel && this.devices.get(deviceId) === record) {
            this.devices.delete(deviceId)
            void record.door.close()
            this.syncCatalog()
          }
        }, RECONNECT_RETAIN_MS)
        offlineTimer.unref?.()
        record.offlineTimer = offlineTimer
      }
      if (record.controlWs === ws) {
        record.controlWs = undefined
      }
      void channel.close()
    })
  }

  private async handleControlMessage(
    ws: WebSocket,
    record: ManagedDeviceRecord,
    channel: DeviceTunnelChannel,
    rawText: string
  ): Promise<void> {
    let json: unknown
    try {
      json = JSON.parse(rawText)
    } catch {
      return
    }
    const parsed = deviceTunnelClientMessageSchema.safeParse(json)
    if (!parsed.success) {
      return
    }
    const msg = parsed.data
    if (msg.type === 'tunnel.credentials' && msg.connectionId === channel.id) {
      try {
        await channel.acceptCredentials(msg)
        record.door.use(channel)
        const aliases = this.syncCatalog()
        const resolvedAlias = aliases.get(record.deviceId) ?? channel.hostAlias
        this.sendServerMessage(ws, {
          type: 'tunnel.ready',
          connectionId: channel.id,
          deviceId: record.deviceId,
          hostAlias: resolvedAlias,
          shells: channel.shells
        })
      } catch (error) {
        this.sendServerMessage(ws, {
          type: 'tunnel.error',
          code: 'probe_failed',
          message: error instanceof Error ? error.message : 'SSH tunnel probe failed'
        })
        ws.close(TUNNEL_CLOSE.refused, 'SSH probe failed')
      }
      return
    }
    if (msg.type === 'forward.offer') {
      await channel.applyForwards(msg.forwards)
      this.syncCatalog()
      return
    }
    if (msg.type === 'mcp.offer') {
      channel.mcps = [...msg.servers]
    }
  }

  private syncCatalog(): Map<string, string> {
    const snapshots = [...this.devices.values()]
      .filter((d) => d.door.ready || d.offlineTimer !== undefined)
      .map((d) => ({
        id: d.deviceId,
        name: d.name,
        platform: d.platform,
        ready: d.door.ready,
        forwards: d.door.forwards(),
        renderHosts: (alias: string) => d.door.renderHosts(alias)
      }))
    return writeOnlineDeviceCatalog(this.tunnelRoot, snapshots)
  }

  /** Prepends the tunnel `bin` directory (`ssh`, `scp`, `sftp`, `devices`) to an environment's `PATH`. */
  prependBinToEnvironment(env: Record<string, string>): Record<string, string> {
    return prependDirToEnvironmentPath(this.binDirectory, env)
  }

  /** Lists Streamable HTTP MCP endpoints bridged from currently connected user computers. */
  listBridgedMcpServers(): { name: string; url: string; deviceName: string }[] {
    return collectBridgedMcpEndpoints(this.devices.values())
  }

  async stop(): Promise<void> {
    this.stopped = true
    const channels = [...this.channelsById.values()]
    this.channelsById.clear()
    const records = [...this.devices.values()]
    this.devices.clear()
    for (const r of records) {
      if (r.offlineTimer) {
        clearTimeout(r.offlineTimer)
      }
      r.controlWs?.close(1012, 'Server stopping')
    }
    await Promise.all([
      ...channels.map((c) => c.close().catch(() => {})),
      ...records.map((r) => r.door.close().catch(() => {}))
    ])
  }
}

export { DEVICE_TUNNEL_STANDING_INSTRUCTIONS, getInstalledDeviceTunnelHub, setInstalledDeviceTunnelHub } from './device-tunnel-hub-singleton'
