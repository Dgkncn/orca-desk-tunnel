// Headless CLI entrypoint (`orca tunnel online|status|enable|disable`) keeping this PC reachable by cloud Agents.

import { homedir, hostname } from 'node:os'
import { join } from 'node:path'
import {
  DesktopDeviceTunnelManager,
  readDeviceTunnelClientConfig
} from '../../main/device-tunnel/client/desktop-device-tunnel-manager'
import {
  DeviceTunnelClient,
  type LocalForwardRule
} from '../../main/device-tunnel/client/device-tunnel-client'
import { readEnvironmentStore } from '../../shared/remote-runtime/host-store/runtime-environment-store-file'

function defaultDesktopUserDataPath(): string {
  if (process.env.ORCA_USER_DATA_PATH) {
    return process.env.ORCA_USER_DATA_PATH
  }
  if (process.platform === 'win32') {
    return join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'orca')
  }
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'orca')
  }
  return join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'orca')
}

function parseForwardArg(spec: string): LocalForwardRule {
  // Format: [id=]remotePort:[localHost:]localPort
  const [left, rest] = spec.includes('=') ? spec.split('=', 2) : [undefined, spec]
  const parts = (rest ?? '').split(':')
  if (parts.length === 2) {
    const rPort = Number(parts[0])
    const lPort = Number(parts[1])
    if (!Number.isInteger(rPort) || !Number.isInteger(lPort)) {
      throw new Error(`Invalid --forward spec: ${spec}`)
    }
    return {
      id: left || `p${rPort}`,
      remoteLoopbackPort: rPort,
      localHost: '127.0.0.1',
      localPort: lPort
    }
  }
  if (parts.length === 3) {
    const rPort = Number(parts[0])
    const lPort = Number(parts[2])
    if (!Number.isInteger(rPort) || !Number.isInteger(lPort)) {
      throw new Error(`Invalid --forward spec: ${spec}`)
    }
    return {
      id: left || `p${rPort}`,
      remoteLoopbackPort: rPort,
      localHost: parts[1] || '127.0.0.1',
      localPort: lPort
    }
  }
  throw new Error(`Invalid --forward spec "${spec}". Expected [id=]remotePort:[localHost:]localPort`)
}

function printTunnelHelp(): void {
  process.stdout.write(
    [
      'Usage:',
      '  orca tunnel online [--url <ws(s)://host:port>] [--token <token>] [--cert-fingerprint <sha256>] [--name <pc-name>] [--forward <id=rport:lport>]',
      '  orca tunnel status',
      '  orca tunnel enable <server-id-or-name> [--cert-fingerprint <sha256>]',
      '  orca tunnel disable <server-id-or-name>',
      '',
      'When --url is omitted, `orca tunnel online` connects reverse tunnels for all paired Remote Orca Servers enabled on this computer.',
      ''
    ].join('\n')
  )
}

export async function runTunnelCli(argv: string[]): Promise<void> {
  const sub = argv[0]
  if (!sub || sub === '--help' || sub === '-h' || sub === 'help') {
    printTunnelHelp()
    return
  }

  const userDataPath = defaultDesktopUserDataPath()

  if (sub === 'status') {
    const cfg = readDeviceTunnelClientConfig(userDataPath)
    const store = (() => {
      try {
        return readEnvironmentStore(userDataPath).environments
      } catch {
        return []
      }
    })()
    if (store.length === 0) {
      process.stdout.write('No paired Remote Orca Servers found in local profile.\n')
      return
    }
    for (const env of store) {
      const envCfg = cfg.environments[env.id]
      const state = envCfg?.enabled ? 'enabled' : 'disabled'
      process.stdout.write(`${env.name} (${env.id}): reverse-tunnel ${state}\n`)
    }
    return
  }

  if (sub === 'enable' || sub === 'disable') {
    const selector = argv[1]
    if (!selector) {
      throw new Error(`Usage: orca tunnel ${sub} <server-id-or-name>`)
    }
    let certPin: string | undefined
    for (let i = 2; i < argv.length; i++) {
      if (argv[i] === '--cert-fingerprint' && argv[i + 1]) {
        certPin = argv[++i]
      }
    }
    const store = readEnvironmentStore(userDataPath).environments
    const match = store.find(
      (e) => e.id === selector || e.name.toLowerCase() === selector.toLowerCase()
    )
    if (!match) {
      throw new Error(`Paired server "${selector}" not found.`)
    }
    const manager = new DesktopDeviceTunnelManager(userDataPath)
    manager.setEnvironmentTunnel(match.id, {
      enabled: sub === 'enable',
      ...(certPin !== undefined ? { certFingerprint: certPin } : {})
    })
    await manager.stopAll()
    process.stdout.write(
      `Reverse tunnel ${sub === 'enable' ? 'enabled' : 'disabled'} for "${match.name}" (${match.id}).\n`
    )
    return
  }

  if (sub === 'online') {
    let url: string | undefined
    let token: string | undefined = process.env.ORCA_DEVICE_TUNNEL_TOKEN
    let certFingerprint: string | undefined
    let deviceName = hostname()
    const forwards: LocalForwardRule[] = []

    for (let i = 1; i < argv.length; i++) {
      const arg = argv[i]
      if (arg === '--url' && argv[i + 1]) {
        url = argv[++i]
      } else if (arg === '--token' && argv[i + 1]) {
        token = argv[++i]
      } else if (arg === '--cert-fingerprint' && argv[i + 1]) {
        certFingerprint = argv[++i]
      } else if (arg === '--name' && argv[i + 1]) {
        deviceName = argv[++i]!
      } else if (arg === '--forward' && argv[i + 1]) {
        forwards.push(parseForwardArg(argv[++i]!))
      }
    }

    if (url) {
      if (!token) {
        throw new Error('Pass --token <token> or set ORCA_DEVICE_TUNNEL_TOKEN when using --url.')
      }
      const client = new DeviceTunnelClient({
        serverUrl: url,
        token,
        certFingerprint,
        deviceName,
        forwards,
        onStatus: (st) => {
          if (st.state === 'ready') {
            process.stdout.write(
              `[orca-tunnel] Online as "${st.hostAlias}" -> ${st.endpoint}\n`
            )
          } else if (st.state === 'reconnecting') {
            process.stderr.write(`[orca-tunnel] Reconnecting (${st.lastError})...\n`)
          } else if (st.state === 'error') {
            process.stderr.write(`[orca-tunnel] Fatal error: ${st.message}\n`)
            process.exitCode = 1
          }
        }
      })
      client.start()
      await new Promise<void>((resolve) => {
        const stop = (): void => {
          void client.stop().finally(() => resolve())
        }
        process.once('SIGINT', stop)
        process.once('SIGTERM', stop)
      })
      return
    }

    const manager = new DesktopDeviceTunnelManager(userDataPath)
    manager.subscribe(() => {
      for (const snap of Object.values(manager.listSnapshots())) {
        if (snap.status.state === 'ready') {
          process.stdout.write(
            `[orca-tunnel] Environment ${snap.environmentId} ready as ${snap.status.hostAlias}\n`
          )
        }
      }
    })
    manager.reconcile()
    process.stdout.write('[orca-tunnel] Standing by for enabled Remote Orca Servers (Ctrl+C to stop)...\n')
    await new Promise<void>((resolve) => {
      const stop = (): void => {
        void manager.stopAll().finally(() => resolve())
      }
      process.once('SIGINT', stop)
      process.once('SIGTERM', stop)
    })
    return
  }

  throw new Error(`Unknown tunnel subcommand "${sub}". Run "orca tunnel --help".`)
}
