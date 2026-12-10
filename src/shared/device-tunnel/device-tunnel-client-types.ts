// Shared client configuration and live status types for reverse device tunnels (used across main, preload, and renderer).

export type LocalForwardRule = {
  id: string
  remoteLoopbackPort: number
  localHost: string
  localPort: number
  label?: string
}

export type DeviceTunnelClientStatus =
  | { state: 'connecting'; endpoint: string }
  | { state: 'ready'; endpoint: string; deviceId: string; hostAlias: string }
  | { state: 'reconnecting'; endpoint: string; lastError: string }
  | { state: 'error'; endpoint: string; message: string }
  | { state: 'stopped' }

export type EnvironmentReverseTunnelConfig = {
  enabled: boolean
  certFingerprint?: string | null
  deviceName?: string
  forwards?: LocalForwardRule[]
}

export type ManagedEnvironmentTunnelSnapshot = {
  environmentId: string
  enabled: boolean
  certFingerprint: string | null
  forwards: LocalForwardRule[]
  status: DeviceTunnelClientStatus
}
