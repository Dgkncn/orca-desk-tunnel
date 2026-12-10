// Electron IPC handlers for managing reverse device tunnels to paired Remote Orca Servers.

import { BrowserWindow, ipcMain } from 'electron'
import {
  DesktopDeviceTunnelManager,
  type EnvironmentReverseTunnelConfig,
  type ManagedEnvironmentTunnelSnapshot
} from '../../device-tunnel/client/desktop-device-tunnel-manager'

export const DEVICE_TUNNEL_STATUS_CHANGED_CHANNEL = 'deviceTunnel:statusChanged'

const IPC_CHANNELS = [
  'deviceTunnel:getSnapshot',
  'deviceTunnel:listSnapshots',
  'deviceTunnel:updateConfig'
] as const

let activeManager: DesktopDeviceTunnelManager | null = null
let unsubscribeBroadcast: (() => void) | null = null

export function getDesktopDeviceTunnelManager(): DesktopDeviceTunnelManager | null {
  return activeManager
}

export function registerDeviceTunnelIpcHandlers(getUserDataPath: () => string): void {
  unsubscribeBroadcast?.()
  unsubscribeBroadcast = null
  if (activeManager) {
    void activeManager.stopAll()
    activeManager = null
  }
  for (const ch of IPC_CHANNELS) {
    ipcMain.removeHandler(ch)
  }

  const manager = new DesktopDeviceTunnelManager(getUserDataPath())
  activeManager = manager
  unsubscribeBroadcast = manager.subscribe(() => {
    const snapshots = manager.listSnapshots()
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.webContents.send(DEVICE_TUNNEL_STATUS_CHANGED_CHANNEL, snapshots)
      }
    }
  })

  ipcMain.handle(
    'deviceTunnel:getSnapshot',
    (_event, environmentId: string): ManagedEnvironmentTunnelSnapshot =>
      manager.getSnapshot(environmentId)
  )
  ipcMain.handle(
    'deviceTunnel:listSnapshots',
    (): Record<string, ManagedEnvironmentTunnelSnapshot> => manager.listSnapshots()
  )
  ipcMain.handle(
    'deviceTunnel:updateConfig',
    (
      _event,
      args: { environmentId: string; patch: Partial<EnvironmentReverseTunnelConfig> }
    ): ManagedEnvironmentTunnelSnapshot =>
      manager.setEnvironmentTunnel(args.environmentId, args.patch)
  )

  manager.reconcile()
}

export function reconcileDesktopDeviceTunnels(): void {
  activeManager?.reconcile()
}
