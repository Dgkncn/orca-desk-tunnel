// Manages reverse tunnels from this computer to paired Remote Orca Servers (Desktop & headless CLI).

import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { dirname, join } from 'node:path'
import { readEnvironmentStore } from '../../../shared/remote-runtime/host-store/runtime-environment-store-file'
import {
  DeviceTunnelClient,
  type DeviceTunnelClientStatus,
  type LocalForwardRule
} from './device-tunnel-client'
import type {
  EnvironmentReverseTunnelConfig,
  ManagedEnvironmentTunnelSnapshot
} from '../../../shared/device-tunnel/device-tunnel-client-types'
export type {
  EnvironmentReverseTunnelConfig,
  ManagedEnvironmentTunnelSnapshot
} from '../../../shared/device-tunnel/device-tunnel-client-types'
import type { LocalBridgedMcpEntry } from './local-mcp-http-bridge'

export type PersistedDeviceTunnelClientConfig = {
  deviceId: string
  environments: Record<string, EnvironmentReverseTunnelConfig>
  mcpEntries?: LocalBridgedMcpEntry[]
}

const SETTINGS_FILE_NAME = 'device-tunnel-client.json'

export function readDeviceTunnelClientConfig(userDataPath: string): PersistedDeviceTunnelClientConfig {
  const filePath = join(userDataPath, SETTINGS_FILE_NAME)
  if (existsSync(filePath)) {
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<PersistedDeviceTunnelClientConfig>
      if (parsed && typeof parsed === 'object' && typeof parsed.deviceId === 'string') {
        return {
          deviceId: parsed.deviceId,
          environments: parsed.environments ?? {},
          ...(parsed.mcpEntries ? { mcpEntries: parsed.mcpEntries } : {})
        }
      }
    } catch {
      // Fall through to fresh config.
    }
  }
  const initial: PersistedDeviceTunnelClientConfig = {
    deviceId: randomBytes(8).toString('hex'),
    environments: {}
  }
  writeDeviceTunnelClientConfig(userDataPath, initial)
  return initial
}

export function writeDeviceTunnelClientConfig(
  userDataPath: string,
  config: PersistedDeviceTunnelClientConfig
): void {
  const filePath = join(userDataPath, SETTINGS_FILE_NAME)
  mkdirSync(dirname(filePath), { recursive: true })
  const tempPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  writeFileSync(tempPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 })
  renameSync(tempPath, filePath)
}

export class DesktopDeviceTunnelManager {
  private readonly userDataPath: string
  private readonly clients = new Map<
    string,
    { signature: string; client: DeviceTunnelClient; status: DeviceTunnelClientStatus }
  >()
  private readonly listeners = new Set<() => void>()
  private stopped = false

  constructor(userDataPath: string) {
    this.userDataPath = userDataPath
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private notify(): void {
    for (const listener of this.listeners) {
      listener()
    }
  }

  reconcile(): void {
    if (this.stopped) {
      return
    }
    const config = readDeviceTunnelClientConfig(this.userDataPath)
    let pairedEnvs: ReturnType<typeof readEnvironmentStore>['environments'] = []
    try {
      pairedEnvs = readEnvironmentStore(this.userDataPath).environments
    } catch {
      pairedEnvs = []
    }

    const desiredIds = new Set<string>()
    for (const env of pairedEnvs) {
      const envCfg = config.environments[env.id]
      if (!envCfg?.enabled) {
        continue
      }
      const preferred =
        env.endpoints.find((e) => e.id === env.preferredEndpointId) ?? env.endpoints[0]
      if (!preferred?.endpoint || !preferred.deviceToken) {
        continue
      }
      if (!/^wss?:\/\/|^https?:\/\//i.test(preferred.endpoint)) {
        continue
      }
      desiredIds.add(env.id)
      const signature = JSON.stringify({
        endpoint: preferred.endpoint,
        token: preferred.deviceToken,
        pin: envCfg.certFingerprint ?? null,
        name: envCfg.deviceName ?? hostname()
      })
      const existing = this.clients.get(env.id)
      if (existing && existing.signature === signature) {
        existing.client.updateForwards(envCfg.forwards ?? [])
        existing.client.updateMcpEntries(config.mcpEntries ?? [])
        continue
      }
      if (existing) {
        this.clients.delete(env.id)
        void existing.client.stop()
      }
      const entry: {
        signature: string
        client: DeviceTunnelClient
        status: DeviceTunnelClientStatus
      } = {
        signature,
        status: { state: 'connecting', endpoint: preferred.endpoint },
        client: null as unknown as DeviceTunnelClient
      }
      const client = new DeviceTunnelClient({
        serverUrl: preferred.endpoint,
        token: preferred.deviceToken,
        certFingerprint: envCfg.certFingerprint ?? null,
        deviceId: config.deviceId,
        deviceName: envCfg.deviceName ?? hostname(),
        forwards: envCfg.forwards ?? [],
        mcpEntries: config.mcpEntries ?? [],
        onStatus: (status) => {
          entry.status = status
          this.notify()
        }
      })
      entry.client = client
      this.clients.set(env.id, entry)
      client.start()
    }

    for (const [envId, existing] of this.clients) {
      if (!desiredIds.has(envId)) {
        this.clients.delete(envId)
        void existing.client.stop()
      }
    }
    this.notify()
  }

  setEnvironmentTunnel(
    environmentId: string,
    patch: Partial<EnvironmentReverseTunnelConfig>
  ): ManagedEnvironmentTunnelSnapshot {
    const config = readDeviceTunnelClientConfig(this.userDataPath)
    const prev = config.environments[environmentId] ?? { enabled: false }
    config.environments[environmentId] = { ...prev, ...patch }
    writeDeviceTunnelClientConfig(this.userDataPath, config)
    this.reconcile()
    return this.getSnapshot(environmentId)
  }

  getSnapshot(environmentId: string): ManagedEnvironmentTunnelSnapshot {
    const config = readDeviceTunnelClientConfig(this.userDataPath)
    const envCfg = config.environments[environmentId]
    const live = this.clients.get(environmentId)
    return {
      environmentId,
      enabled: envCfg?.enabled === true,
      certFingerprint: envCfg?.certFingerprint ?? null,
      forwards: envCfg?.forwards ?? [],
      status: live?.status ?? { state: 'stopped' }
    }
  }

  listSnapshots(): Record<string, ManagedEnvironmentTunnelSnapshot> {
    const config = readDeviceTunnelClientConfig(this.userDataPath)
    const ids = new Set<string>([
      ...Object.keys(config.environments),
      ...this.clients.keys()
    ])
    const result: Record<string, ManagedEnvironmentTunnelSnapshot> = {}
    for (const id of ids) {
      result[id] = this.getSnapshot(id)
    }
    return result
  }

  async stopAll(): Promise<void> {
    this.stopped = true
    const running = [...this.clients.values()]
    this.clients.clear()
    await Promise.all(running.map((item) => item.client.stop().catch(() => {})))
  }
}
