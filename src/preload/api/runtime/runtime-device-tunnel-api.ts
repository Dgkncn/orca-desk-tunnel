// Preload bridge exposing reverse device-tunnel controls to Settings -> Remote Orca Servers.

import { ipcRenderer } from 'electron'
import type {
  EnvironmentReverseTunnelConfig,
  ManagedEnvironmentTunnelSnapshot
} from '../../../shared/device-tunnel/device-tunnel-client-types'

const STATUS_CHANGED_CHANNEL = 'deviceTunnel:statusChanged'

export type RuntimeDeviceTunnelPreloadApi = {
  getSnapshot: (environmentId: string) => Promise<ManagedEnvironmentTunnelSnapshot>
  listSnapshots: () => Promise<Record<string, ManagedEnvironmentTunnelSnapshot>>
  updateConfig: (args: {
    environmentId: string
    patch: Partial<EnvironmentReverseTunnelConfig>
  }) => Promise<ManagedEnvironmentTunnelSnapshot>
  onSnapshotsChanged: (
    callback: (snapshots: Record<string, ManagedEnvironmentTunnelSnapshot>) => void
  ) => () => void
}

export const runtimeDeviceTunnelApi: RuntimeDeviceTunnelPreloadApi = {
  getSnapshot: (environmentId) => ipcRenderer.invoke('deviceTunnel:getSnapshot', environmentId),
  listSnapshots: () => ipcRenderer.invoke('deviceTunnel:listSnapshots'),
  updateConfig: (args) => ipcRenderer.invoke('deviceTunnel:updateConfig', args),
  onSnapshotsChanged: (callback) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      snapshots: Record<string, ManagedEnvironmentTunnelSnapshot>
    ): void => callback(snapshots)
    ipcRenderer.on(STATUS_CHANGED_CHANNEL, listener)
    return () => ipcRenderer.removeListener(STATUS_CHANGED_CHANNEL, listener)
  }
}
