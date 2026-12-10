// Instantiates and wires DeviceTunnelHub for OrcaRuntimeRpcServer without bloating lifecycle files.

import type { WebSocket } from 'ws'
import type { DeviceRegistry } from '../../runtime/rpc/server/pairing/device-registry'
import {
  DeviceTunnelHub,
  getInstalledDeviceTunnelHub,
  setInstalledDeviceTunnelHub
} from './device-tunnel-hub'
import { installServerTunnelPathShim } from './install-server-tunnel-path-shim'

export function bindRpcDeviceTunnelUpgrade(
  userDataPath: string,
  deviceRegistry: DeviceRegistry
): (ws: WebSocket) => void {
  installServerTunnelPathShim(userDataPath)
  let hub = getInstalledDeviceTunnelHub()
  if (!hub) {
    hub = new DeviceTunnelHub({
      userDataPath,
      validateToken: (token) => {
        const entry = deviceRegistry.validateToken(token)
        return entry ? { deviceId: entry.deviceId, name: entry.name } : null
      }
    })
    setInstalledDeviceTunnelHub(hub)
  }
  return (ws) => hub.handleWebSocket(ws)
}

export async function stopRpcDeviceTunnelHub(): Promise<void> {
  const hub = getInstalledDeviceTunnelHub()
  setInstalledDeviceTunnelHub(null)
  await hub?.stop().catch(() => {})
}
