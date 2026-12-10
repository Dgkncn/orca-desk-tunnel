// Deterministic SSH host aliases, stream targets, and TLS fingerprint checks for reverse-tunneled user computers.

export const DEVICE_TUNNEL_WS_PATH = '/_device-tunnel'

export const DEVICE_SHELL_NAMES = ['pwsh', 'bash', 'zsh'] as const
export type DeviceShell = (typeof DEVICE_SHELL_NAMES)[number]

export const DEVICE_PLATFORMS = ['win32', 'darwin', 'linux'] as const
export type DevicePlatform = (typeof DEVICE_PLATFORMS)[number]

export const TUNNEL_TARGETS = {
  ssh: 'ssh.device.internal:22',
  mcp: 'mcp.device.internal:80'
} as const

export const TUNNEL_WINDOWS = {
  stream: 1024 * 1024,
  connection: 16 * 1024 * 1024
} as const

export const TUNNEL_CLOSE = {
  refused: 4401,
  protocolError: 4402,
  replaced: 4409
} as const

export const MAX_TUNNEL_FRAME_BYTES = 256 * 1024

export function systemDefaultShell(platform: DevicePlatform): DeviceShell {
  if (platform === 'win32') {
    return 'pwsh'
  }
  return platform === 'darwin' ? 'zsh' : 'bash'
}

export function forwardTarget(id: string): string {
  return `forward-${id}.device.internal:80`
}

export function parseForwardTargetId(authority: string | undefined): string | null {
  if (!authority) {
    return null
  }
  const match = /^forward-([a-z0-9][a-z0-9_-]{0,47})\.device\.internal:80$/i.exec(authority)
  return match?.[1] ?? null
}

export type NamedTunnelDevice = {
  id: string
  name: string
}

/**
 * Assigns collision-free SSH host aliases (`device-<slug>`) across all online user computers.
 * Shell-specific script hosts append `-pwsh`, `-bash`, or `-zsh` to each computer's base alias.
 */
export function deviceHosts(devices: readonly NamedTunnelDevice[]): Map<string, string> {
  const taken = new Set<string>([
    'device',
    ...DEVICE_SHELL_NAMES.map((shell) => `device-${shell}`)
  ])
  const allVariants = (baseName: string): string[] => [
    baseName,
    ...DEVICE_SHELL_NAMES.map((shell) => `${baseName}-${shell}`)
  ]
  const hosts = new Map<string, string>()
  const sorted = [...devices].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))

  for (const device of sorted) {
    const slug = device.name
      .normalize('NFKD')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .slice(0, 24)
      .replace(/^-+|-+$/g, '')
    const tail = device.id.replace(/[^a-z0-9]/gi, '').toLowerCase().slice(0, 6) || 'host'
    let candidate = `device-${slug || tail}`
    if (
      allVariants(candidate).some((variant) => taken.has(variant)) ||
      DEVICE_SHELL_NAMES.some((shell) => candidate.endsWith(`-${shell}`))
    ) {
      candidate = `device-${slug ? `${slug}-` : ''}${tail}`
    }
    while (allVariants(candidate).some((variant) => taken.has(variant))) {
      candidate = `${candidate}-x`
    }
    for (const variant of allVariants(candidate)) {
      taken.add(variant)
    }
    hosts.set(device.id, candidate)
  }
  return hosts
}

/** Parses `device-laptop:/D:/work/file.ts` or `server:/srv/app/a.ts` into host + normalized path. */
export function parseDeviceHostPath(text: string): { host: string; path: string } | null {
  const found = /^(device(?:-[a-z0-9]+(?:-[a-z0-9]+)*)?|server):(?![\\/]{2})(.+)$/.exec(text)
  if (!found?.[1] || !found[2]) {
    return null
  }
  const suffixPattern = new RegExp(`-(?:${DEVICE_SHELL_NAMES.join('|')})$`)
  const host = found[1].replace(suffixPattern, '')
  const normalizedPath = found[2].replace(/^\/(?=[a-z]:[\\/])/i, '')
  return { host, path: normalizedPath }
}

/** Normalizes SHA-256 hex fingerprints (`AA:BB:...` or `sha256:...` hex) to 64 lowercase hex chars. */
export function normalizeCertFingerprint(value: string | undefined | null): string | null {
  if (typeof value !== 'string') {
    return null
  }
  const trimmed = value.trim().replace(/^sha-?256:/i, '').replaceAll(':', '').toLowerCase()
  return /^[a-f0-9]{64}$/.test(trimmed) ? trimmed : null
}

/** Constant-length comparison of observed TLS certificate SHA-256 hex fingerprint against pinned value. */
export function certificateFingerprintMatches(
  observed: string | undefined | null,
  pinned: string | undefined | null
): boolean {
  const normObserved = normalizeCertFingerprint(observed)
  const normPinned = normalizeCertFingerprint(pinned)
  if (!normObserved || !normPinned || normObserved.length !== normPinned.length) {
    return false
  }
  let diff = 0
  for (let i = 0; i < normObserved.length; i++) {
    diff |= normObserved.charCodeAt(i) ^ normPinned.charCodeAt(i)
  }
  return diff === 0
}
