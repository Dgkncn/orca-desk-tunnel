// Singleton holder and prompt-cache-stable standing instructions for the active server's DeviceTunnelHub.

import { createHash, timingSafeEqual } from 'node:crypto'
import { delimiter } from 'node:path'
import { deviceHosts } from '../../../shared/device-tunnel/device-tunnel-hosts'
import type { TunnelMcpSummary } from '../../../shared/device-tunnel/device-tunnel-protocol'
import type { AuthenticatedTunnelPrincipal, DeviceTunnelHub } from './device-tunnel-hub'

let installedHub: DeviceTunnelHub | null = null

export function setInstalledDeviceTunnelHub(hub: DeviceTunnelHub | null): void {
  installedHub = hub
}

export function getInstalledDeviceTunnelHub(): DeviceTunnelHub | null {
  return installedHub
}

export function appendDeviceTunnelInstructions(baseText: string | null): string | null {
  if (!installedHub) {
    return baseText
  }
  return baseText
    ? `${baseText}\n\n${DEVICE_TUNNEL_STANDING_INSTRUCTIONS}`
    : DEVICE_TUNNEL_STANDING_INSTRUCTIONS
}

export function authenticateTunnelToken(
  token: string,
  validateTokenFn: (token: string) => AuthenticatedTunnelPrincipal | null,
  requestedDeviceId?: string,
  requestedName?: string
): AuthenticatedTunnelPrincipal | null {
  const envToken = process.env.ORCA_DEVICE_TUNNEL_TOKEN?.trim()
  if (envToken) {
    const a = Buffer.from(token)
    const b = Buffer.from(envToken)
    if (a.length === b.length && timingSafeEqual(a, b)) {
      const fallbackId =
        requestedDeviceId?.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) ||
        createHash('sha256').update(requestedName ?? 'pc').digest('hex').slice(0, 12)
      return { deviceId: fallbackId, name: requestedName || 'User PC' }
    }
  }
  return validateTokenFn(token)
}

export function prependDirToEnvironmentPath(
  binDirectory: string,
  env: Record<string, string>
): Record<string, string> {
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH'
  const current = env[pathKey] ?? ''
  const parts = current.split(delimiter).filter(Boolean)
  if (parts[0] === binDirectory) {
    return env
  }
  return {
    ...env,
    [pathKey]: [binDirectory, ...parts.filter((p) => p !== binDirectory)].join(delimiter)
  }
}

export function collectBridgedMcpEndpoints(
  devices: Iterable<{
    deviceId: string
    name: string
    door: { ready: boolean; mcpPort: number; mcps(): readonly TunnelMcpSummary[] }
  }>
): { name: string; url: string; deviceName: string }[] {
  const list = [...devices]
  const aliases = deviceHosts(list.map((d) => ({ id: d.deviceId, name: d.name })))
  const results: { name: string; url: string; deviceName: string }[] = []
  for (const device of list) {
    if (!device.door.ready || !device.door.mcpPort) {
      continue
    }
    const alias = aliases.get(device.deviceId) ?? 'device'
    for (const mcp of device.door.mcps()) {
      results.push({
        name: `${alias}-${mcp.name}`.slice(0, 60),
        url: `http://127.0.0.1:${device.door.mcpPort}/mcp/${encodeURIComponent(mcp.name)}`,
        deviceName: device.name
      })
    }
  }
  return results
}

export function mergeDeviceTunnelHostMcpServers<
  TServer extends { name: string },
  THost extends { folder: string; servers: readonly TServer[] }
>(
  host: THost | undefined,
  launchDirectory: string
): (Omit<THost, 'servers'> & { folder: string; servers: (TServer | { name: string; url: string; transport: 'http' })[] }) | undefined {
  const tunnelMcps = (installedHub?.listBridgedMcpServers() ?? []).map((m) => ({
    name: m.name,
    url: m.url,
    transport: 'http' as const
  }))
  if (!host && tunnelMcps.length === 0) {
    return undefined
  }
  const existingNames = new Set((host?.servers ?? []).map((s) => s.name))
  const servers = [
    ...(host?.servers ?? []),
    ...tunnelMcps.filter((m) => !existingNames.has(m.name))
  ]
  return host ? { ...host, servers } : ({ folder: launchDirectory, servers } as Omit<THost, 'servers'> & { folder: string; servers: typeof servers })
}

/** Prompt-cache-invariant standing instructions teaching all cloud Agents dual-mode (online PC vs offline cloud) operation. */
export const DEVICE_TUNNEL_STANDING_INSTRUCTIONS = [
  '## Cloud-Hosted Runtime & Reverse Local-Computer Tunnel',
  "- You run on the user's persistent Orca Server. Your own filesystem and shell tools execute on this server and remain 100% operational even when the user's personal computers are powered off.",
  "- When the user's personal computers (Windows, macOS, or Linux) are powered on, they connect out to this server over a reverse SSH tunnel with zero inbound ports.",
  "- Run `devices` in your shell whenever you need to check which of the user's computers are currently `[online]` and see their SSH host aliases and loopback port forwards.",
  "- To execute commands on an online computer, pipe a script on standard input via a quoted heredoc to its shell host alias (`ssh device-<name>-pwsh <<'EOF' ... EOF` for PowerShell 7 on Windows, `ssh device-<name>-bash <<'EOF' ... EOF` for Git Bash / Linux, or `ssh device-pwsh` when a single computer is online). Transfer files with `scp` or `sftp` using `device-<name>:<path>`.",
  '- If `devices` shows a computer is offline (powered off or away), do NOT block or fail unrelated work: proceed with server-local repositories, builds, git/PR tasks, research, and automations on this server, and note any strictly local-hardware steps for when the computer is next online.'
].join('\n')
