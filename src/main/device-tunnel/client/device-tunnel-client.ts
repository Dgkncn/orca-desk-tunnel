// Self-healing reverse tunnel client dialing Orca Server over WS or WSS (with optional SHA-256 cert pinning).

import { hostname } from 'node:os'
import { WebSocket } from 'ws'
import {
  parseForwardTargetId,
  systemDefaultShell,
  TUNNEL_CLOSE,
  TUNNEL_TARGETS,
  type DevicePlatform
} from '../../../shared/device-tunnel/device-tunnel-hosts'
import {
  deviceTunnelServerMessageSchema,
  type TunnelForwardEntry
} from '../../../shared/device-tunnel/device-tunnel-protocol'
import { LocalMcpHttpBridge, type LocalBridgedMcpEntry } from './local-mcp-http-bridge'
import {
  startLocalSshService,
  type CachedSshKeys,
  type StartedLocalSsh
} from './local-ssh-service'
import { startTunnelCarrier, type TunnelCarrierHandle } from './tunnel-carrier-client'
import { buildDeviceTunnelWsUrl, openTunnelWebSocket } from './tunnel-ws-dialer'

export { buildDeviceTunnelWsUrl } from './tunnel-ws-dialer'

import type {
  DeviceTunnelClientStatus,
  LocalForwardRule
} from '../../../shared/device-tunnel/device-tunnel-client-types'
export type {
  DeviceTunnelClientStatus,
  LocalForwardRule
} from '../../../shared/device-tunnel/device-tunnel-client-types'

export type DeviceTunnelClientOptions = {
  /** Base server URL (`ws://...`, `wss://...`, `http://...`, or `https://...`). */
  serverUrl: string
  /** Paired Orca device token or `ORCA_DEVICE_TUNNEL_TOKEN`. */
  token: string
  /** Optional SHA-256 TLS certificate fingerprint (`AA:BB:...` or 64-hex) for self-signed public WSS. */
  certFingerprint?: string | null
  deviceId?: string
  deviceName?: string
  forwards?: readonly LocalForwardRule[]
  mcpEntries?: readonly LocalBridgedMcpEntry[]
  onStatus?: (status: DeviceTunnelClientStatus) => void
  /** Test seam replacing OS sshd startup. */
  sshStarter?: typeof startLocalSshService
}

export class DeviceTunnelClient {
  private readonly wsUrl: URL
  private readonly options: DeviceTunnelClientOptions
  private readonly mcpBridge: LocalMcpHttpBridge
  private forwards: LocalForwardRule[]
  private cachedKeys?: CachedSshKeys
  private stopped = false
  private activeWs?: WebSocket
  private activeSsh?: StartedLocalSsh
  private activeCarrier?: TunnelCarrierHandle

  constructor(options: DeviceTunnelClientOptions) {
    this.wsUrl = buildDeviceTunnelWsUrl(options.serverUrl)
    this.options = options
    this.forwards = [...(options.forwards ?? [])]
    this.mcpBridge = new LocalMcpHttpBridge(options.mcpEntries)
  }

  start(): void {
    this.stopped = false
    void this.runLoop()
  }

  updateForwards(next: readonly LocalForwardRule[]): void {
    this.forwards = [...next]
    this.pushOffers()
  }

  updateMcpEntries(next: readonly LocalBridgedMcpEntry[]): void {
    this.mcpBridge.setEntries(next)
    this.pushOffers()
  }

  private pushOffers(): void {
    const ws = this.activeWs
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return
    }
    const forwardEntries: TunnelForwardEntry[] = this.forwards.map((f) => ({
      id: f.id,
      port: f.remoteLoopbackPort,
      ...(f.label ? { label: f.label } : {})
    }))
    ws.send(JSON.stringify({ type: 'forward.offer', forwards: forwardEntries }))
    ws.send(JSON.stringify({ type: 'mcp.offer', servers: this.mcpBridge.getOffer() }))
  }

  private async runLoop(): Promise<void> {
    const platform: DevicePlatform =
      process.platform === 'win32' || process.platform === 'darwin' ? process.platform : 'linux'
    const sshStarter = this.options.sshStarter ?? startLocalSshService

    for (let attempt = 0; !this.stopped; ) {
      if (attempt === 0) {
        this.options.onStatus?.({ state: 'connecting', endpoint: this.wsUrl.href })
      }
      try {
        const fatalResult = await this.runSingleSession(platform, sshStarter, () => {
          attempt = 0
        })
        if (fatalResult) {
          this.stopped = true
          this.options.onStatus?.({ state: 'error', endpoint: this.wsUrl.href, message: fatalResult })
          return
        }
      } catch (error) {
        if (this.stopped) {
          break
        }
        const message = error instanceof Error ? error.message : String(error)
        if (error instanceof Error && 'fatal' in error && error.fatal === true) {
          this.stopped = true
          this.options.onStatus?.({ state: 'error', endpoint: this.wsUrl.href, message })
          return
        }
        this.options.onStatus?.({
          state: 'reconnecting',
          endpoint: this.wsUrl.href,
          lastError: message
        })
      }
      if (this.stopped) {
        break
      }
      const backoff = Math.min(500 * 2 ** attempt++, 15_000) * (0.5 + Math.random())
      await new Promise<void>((r) => {
        const t = setTimeout(r, backoff)
        t.unref?.()
      })
    }
    this.options.onStatus?.({ state: 'stopped' })
  }

  private async runSingleSession(
    platform: DevicePlatform,
    sshStarter: typeof startLocalSshService,
    onConnectedReady: () => void
  ): Promise<string | null> {
    const ws = await openTunnelWebSocket(this.wsUrl, this.options.certFingerprint)
    if (this.stopped) {
      ws.close()
      return null
    }
    this.activeWs = ws
    const abort = new AbortController()
    let fatalError: string | null = null

    const cleanupSession = async (): Promise<void> => {
      abort.abort()
      this.activeCarrier?.close()
      this.activeCarrier = undefined
      const ssh = this.activeSsh
      this.activeSsh = undefined
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close()
      }
      await ssh?.close().catch(() => {})
      if (this.activeWs === ws) {
        this.activeWs = undefined
      }
    }

    try {
      ws.send(
        JSON.stringify({
          type: 'tunnel.hello',
          token: this.options.token,
          ...(this.options.deviceId ? { deviceId: this.options.deviceId } : {}),
          deviceName: this.options.deviceName ?? hostname(),
          platform,
          shells: [systemDefaultShell(platform)]
        })
      )

      await new Promise<void>((resolve, reject) => {
        ws.on('message', (raw, isBinary) => {
          if (isBinary) {
            return
          }
          let json: unknown
          try {
            json = JSON.parse(String(raw))
          } catch {
            return
          }
          const parsed = deviceTunnelServerMessageSchema.safeParse(json)
          if (!parsed.success) {
            return
          }
          const msg = parsed.data
          if (msg.type === 'tunnel.error') {
            if (msg.code === 'unauthorized') {
              fatalError = msg.message
              ws.close()
            } else {
              ws.close()
              reject(new Error(msg.message))
            }
            return
          }
          if (msg.type === 'tunnel.offer') {
            void (async () => {
              try {
                const ssh = await sshStarter(
                  msg.connectionId,
                  abort.signal,
                  () => ws.close(),
                  this.cachedKeys
                )
                this.cachedKeys = ssh.keys
                this.activeSsh = ssh
                this.activeCarrier = startTunnelCarrier({
                  connectionId: msg.connectionId,
                  secret: msg.secret,
                  dialWebSocket: () => openTunnelWebSocket(this.wsUrl, this.options.certFingerprint),
                  onFatalError: (errText) => {
                    fatalError = errText
                    ws.close()
                  },
                  resolveTarget: (authority) => {
                    if (authority === TUNNEL_TARGETS.ssh) {
                      return { kind: 'tcp', host: '127.0.0.1', port: ssh.port }
                    }
                    if (authority === TUNNEL_TARGETS.mcp) {
                      return { kind: 'stream', accept: (stream) => this.mcpBridge.acceptStream(stream) }
                    }
                    const fwId = parseForwardTargetId(authority)
                    const rule = fwId ? this.forwards.find((f) => f.id === fwId) : undefined
                    return rule
                      ? { kind: 'tcp', host: rule.localHost, port: rule.localPort }
                      : null
                  }
                })
                ws.send(JSON.stringify(ssh.credentials))
              } catch (err) {
                reject(err instanceof Error ? err : new Error(String(err)))
              }
            })()
            return
          }
          if (msg.type === 'tunnel.ready') {
            onConnectedReady()
            this.pushOffers()
            this.options.onStatus?.({
              state: 'ready',
              endpoint: this.wsUrl.href,
              deviceId: msg.deviceId,
              hostAlias: msg.hostAlias
            })
          }
        })
        ws.once('close', (code, reason) => {
          if (code === TUNNEL_CLOSE.refused && !fatalError) {
            reject(new Error(reason.toString() || 'Tunnel connection refused'))
            return
          }
          resolve()
        })
        ws.once('error', reject)
      })
      return fatalError
    } finally {
      await cleanupSession()
    }
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.activeCarrier?.close()
    this.activeCarrier = undefined
    const ssh = this.activeSsh
    this.activeSsh = undefined
    this.activeWs?.close()
    this.activeWs = undefined
    this.mcpBridge.close()
    await ssh?.close().catch(() => {})
  }
}
