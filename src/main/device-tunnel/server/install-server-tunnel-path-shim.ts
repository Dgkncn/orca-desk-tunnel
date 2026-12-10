// Prepends the reverse-tunnel SSH/devices shim folder onto the server process PATH at startup.

import { delimiter, join } from 'node:path'
import { ensureServerTunnelShims } from './device-tunnel-ssh-config'

export function installServerTunnelPathShim(userDataPath: string): void {
  const { binDir } = ensureServerTunnelShims(join(userDataPath, 'device-tunnel'))
  const existingPath = process.env.PATH ?? ''
  if (!existingPath.split(delimiter).includes(binDir)) {
    process.env.PATH = existingPath ? `${binDir}${delimiter}${existingPath}` : binDir
  }
}
