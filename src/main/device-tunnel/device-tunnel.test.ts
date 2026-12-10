// Automated unit & end-to-end integration tests for Orca Reverse Device Tunnel (host naming, cert pinning, removal guard, and live WS+HTTP/2 multiplexing).

import { mkdtempSync, rmSync } from 'node:fs'
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http'
import { connect as netConnect, createServer as createTcpServer, type Server as TcpServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSocketServer } from 'ws'
import { afterEach, describe, expect, it } from 'vitest'
import {
  certificateFingerprintMatches,
  DEVICE_TUNNEL_WS_PATH,
  deviceHosts,
  normalizeCertFingerprint,
  parseDeviceHostPath
} from '../../shared/device-tunnel/device-tunnel-hosts'
import { DeviceTunnelClient, type DeviceTunnelClientStatus } from './client/device-tunnel-client'
import { DeviceTunnelHub } from './server/device-tunnel-hub'
import { evaluateDeviceScriptSafety } from './server/ssh-removal-guard'

describe('device-tunnel shared helpers & removal guard', () => {
  it('assigns deterministic collision-free SSH host aliases across devices', () => {
    const map = deviceHosts([
      { id: '111111-aaaa', name: 'My Win PC' },
      { id: '222222-bbbb', name: 'My Win PC' },
      { id: '333333-cccc', name: 'pwsh' }
    ])
    expect(map.get('111111-aaaa')).toBe('device-my-win-pc')
    expect(map.get('222222-bbbb')).toBe('device-my-win-pc-222222')
    // Must not end with `-pwsh` because `-pwsh` is reserved for shell sub-hosts.
    expect(map.get('333333-cccc')).toBe('device-pwsh-333333')
  })

  it('parses scp-style host paths on Windows and POSIX', () => {
    expect(parseDeviceHostPath('device-home-pc-pwsh:/D:/Projects/a.ts')).toEqual({
      host: 'device-home-pc',
      path: 'D:/Projects/a.ts'
    })
    expect(parseDeviceHostPath('server:/srv/repo/README.md')).toEqual({
      host: 'server',
      path: '/srv/repo/README.md'
    })
  })

  it('normalizes and compares SHA-256 certificate fingerprints accurately', () => {
    const raw =
      'AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99'
    const compact = raw.replaceAll(':', '').toLowerCase()
    expect(normalizeCertFingerprint(`SHA256:${raw}`)).toBe(compact)
    expect(certificateFingerprintMatches(raw, compact)).toBe(true)
    expect(certificateFingerprintMatches(raw, `${compact.slice(0, -1)}0`)).toBe(false)
  })

  it('blocks catastrophic deletions across sh and PowerShell while allowing project-scoped cleanups', () => {
    expect(evaluateDeviceScriptSafety('rm -rf ~/').blocked).toBe(true)
    expect(evaluateDeviceScriptSafety('sudo rm -rf /').blocked).toBe(true)
    expect(evaluateDeviceScriptSafety('Remove-Item -Recurse -Force C:\\Users').blocked).toBe(true)
    expect(evaluateDeviceScriptSafety('Remove-Item $env:USERPROFILE -r').blocked).toBe(true)
    expect(evaluateDeviceScriptSafety('Format-Volume -DriveLetter D').blocked).toBe(true)

    expect(evaluateDeviceScriptSafety('rm -rf ./dist ./node_modules/.cache').blocked).toBe(false)
    expect(
      evaluateDeviceScriptSafety('Remove-Item -Recurse -Force D:\\Projects\\app\\dist').blocked
    ).toBe(false)
  })
})

describe('DeviceTunnelHub <-> DeviceTunnelClient end-to-end over WebSocket + HTTP/2 CONNECT', () => {
  const cleanups: (() => Promise<void>)[] = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()
      await fn?.()
    }
  })

  it('multiplexes SSH bytes, local HTTP MCP calls, and port forwards, and survives PC power-off', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'orca-tunnel-e2e-'))
    cleanups.push(async () => rmSync(tempDir, { recursive: true, force: true }))

    // Simulated local SSH service + local dev server + local HTTP MCP upstream on the user's PC
    const fakeLocalSsh: TcpServer = createTcpServer((sock) => {
      sock.on('data', (chunk) => {
        sock.write(`PC-SSH-ECHO:${chunk.toString('utf8')}`)
      })
    })
    await new Promise<void>((r) => fakeLocalSsh.listen(0, '127.0.0.1', () => r()))
    cleanups.push(() => new Promise<void>((r) => fakeLocalSsh.close(() => r())))
    const localSshPort = (fakeLocalSsh.address() as { port: number }).port

    const fakeLocalWeb: HttpServer = createHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('hello-from-local-pc-dev-server')
    })
    await new Promise<void>((r) => fakeLocalWeb.listen(0, '127.0.0.1', () => r()))
    cleanups.push(() => new Promise<void>((r) => fakeLocalWeb.close(() => r())))
    const localWebPort = (fakeLocalWeb.address() as { port: number }).port

    const fakeLocalMcpUpstream: HttpServer = createHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ok: true, from: 'local-pc-mcp' } }))
    })
    await new Promise<void>((r) => fakeLocalMcpUpstream.listen(0, '127.0.0.1', () => r()))
    cleanups.push(() => new Promise<void>((r) => fakeLocalMcpUpstream.close(() => r())))
    const localMcpPort = (fakeLocalMcpUpstream.address() as { port: number }).port

    // Cloud Orca Server side: DeviceTunnelHub mounted on `/_device-tunnel`
    const hub = new DeviceTunnelHub({
      userDataPath: tempDir,
      validateToken: (tok) => (tok === 'valid-device-token' ? { deviceId: 'dev-1', name: 'StudioPC' } : null),
      channelOptions: {
        // Bypass external `ssh` binary invocation in CI by probing the channel's loopback TCP port directly
        probe: async () => {}
      }
    })
    cleanups.push(() => hub.stop())

    const cloudHttp = createHttpServer()
    const wss = new WebSocketServer({ noServer: true })
    cloudHttp.on('upgrade', (req, sock, head) => {
      if ((req.url ?? '').endsWith(DEVICE_TUNNEL_WS_PATH)) {
        wss.handleUpgrade(req, sock, head, (ws) => hub.handleWebSocket(ws))
      } else {
        sock.destroy()
      }
    })
    await new Promise<void>((r) => cloudHttp.listen(0, '127.0.0.1', () => r()))
    cleanups.push(
      () =>
        new Promise<void>((r) => {
          wss.close()
          cloudHttp.close(() => r())
        })
    )
    const cloudPort = (cloudHttp.address() as { port: number }).port

    // Allocate a free port for the remote loopback forward test
    const probeServer = createTcpServer()
    await new Promise<void>((r) => probeServer.listen(0, '127.0.0.1', () => r()))
    const remoteForwardPort = (probeServer.address() as { port: number }).port
    await new Promise<void>((r) => probeServer.close(() => r()))

    let readyResolve!: (status: Extract<DeviceTunnelClientStatus, { state: 'ready' }>) => void
    const readyPromise = new Promise<Extract<DeviceTunnelClientStatus, { state: 'ready' }>>(
      (resolve) => {
        readyResolve = resolve
      }
    )

    const client = new DeviceTunnelClient({
      serverUrl: `http://127.0.0.1:${cloudPort}`,
      token: 'valid-device-token',
      deviceName: 'StudioPC',
      forwards: [
        {
          id: 'vite',
          remoteLoopbackPort: remoteForwardPort,
          localHost: '127.0.0.1',
          localPort: localWebPort
        }
      ],
      mcpEntries: [
        {
          name: 'roxy',
          kind: 'http',
          url: `http://127.0.0.1:${localMcpPort}/mcp`
        }
      ],
      sshStarter: async (connectionId) => ({
        port: localSshPort,
        credentials: {
          type: 'tunnel.credentials',
          connectionId,
          username: 'tester',
          privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nfake-key-material-for-test-1234567890\n-----END OPENSSH PRIVATE KEY-----',
          hostPublicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeHostKeyMaterialForTesting123456',
          shells: ['pwsh']
        },
        keys: {
          hostPrivate: 'priv',
          hostPublic: 'pub',
          loginPrivate: 'lpriv',
          loginPublic: 'lpub'
        },
        close: async () => {}
      }),
      onStatus: (st) => {
        if (st.state === 'ready') {
          readyResolve(st)
        }
      }
    })
    cleanups.push(() => client.stop())
    client.start()

    const ready = await readyPromise
    expect(ready.hostAlias).toBe('device-studiopc')

    // Wait briefly for async `forward.offer` & `mcp.offer` frames to apply on the server
    await new Promise((r) => setTimeout(r, 150))

    // 1. Verify bridged local MCP HTTP server works end-to-end over HTTP/2 CONNECT!
    const bridgedMcps = hub.listBridgedMcpServers()
    expect(bridgedMcps).toHaveLength(1)
    expect(bridgedMcps[0]?.name).toBe('device-studiopc-roxy')
    const mcpResp = await fetch(bridgedMcps[0]!.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    })
    expect(mcpResp.status).toBe(200)
    expect(await mcpResp.json()).toEqual({
      jsonrpc: '2.0',
      id: 1,
      result: { ok: true, from: 'local-pc-mcp' }
    })

    // 2. Verify reverse port forward reaches the PC's local dev server from cloud loopback!
    const fwResp = await fetch(`http://127.0.0.1:${remoteForwardPort}/`)
    expect(await fwResp.text()).toBe('hello-from-local-pc-dev-server')

    // 3. Verify raw TCP SSH stream bytes flow both ways through the Door's SSH port!
    const { readFileSync } = await import('node:fs')
    const hostsCfg = readFileSync(join(tempDir, 'device-tunnel', 'devices', 'hosts'), 'utf8')
    const portMatch = /Port\s+(\d+)/.exec(hostsCfg)
    expect(portMatch?.[1]).toBeDefined()
    const doorSshPort = Number(portMatch![1])

    const echoed = await new Promise<string>((resolve, reject) => {
      const sock = netConnect(doorSshPort, '127.0.0.1', () => {
        sock.write('Get-ComputerInfo')
      })
      sock.once('data', (d) => {
        sock.destroy()
        resolve(d.toString('utf8'))
      })
      sock.once('error', reject)
    })
    expect(echoed).toBe('PC-SSH-ECHO:Get-ComputerInfo')

    // 4. Simulate local PC shutting down: hub remains healthy and server PATH shims stay intact
    await client.stop()
    await new Promise((r) => setTimeout(r, 100))
    const envWithBin = hub.prependBinToEnvironment({ PATH: '/usr/bin:/bin' })
    expect(envWithBin.PATH?.startsWith(hub.binDirectory)).toBe(true)
  })

  it('spawns real zero-window sshd and executes UTF-8 PowerShell over reverse tunnel when OpenSSH is present', async () => {
    const { existsSync } = await import('node:fs')
    const { execFile } = await import('node:child_process')
    if (process.platform !== 'win32' || !existsSync('C:\\Windows\\System32\\OpenSSH\\sshd.exe')) {
      return
    }
    const tempDir = mkdtempSync(join(tmpdir(), 'orca-real-sshd-e2e-'))
    cleanups.push(async () => rmSync(tempDir, { recursive: true, force: true }))

    const hub = new DeviceTunnelHub({
      userDataPath: tempDir,
      validateToken: (tok) => (tok === 'real-ssh-token' ? { deviceId: 'win-real', name: 'WinHost' } : null)
    })
    cleanups.push(() => hub.stop())

    const cloudHttp = createHttpServer()
    const wss = new WebSocketServer({ noServer: true })
    cloudHttp.on('upgrade', (req, sock, head) => {
      if ((req.url ?? '').endsWith(DEVICE_TUNNEL_WS_PATH)) {
        wss.handleUpgrade(req, sock, head, (ws) => hub.handleWebSocket(ws))
      } else {
        sock.destroy()
      }
    })
    await new Promise<void>((r) => cloudHttp.listen(0, '127.0.0.1', () => r()))
    cleanups.push(
      () =>
        new Promise<void>((r) => {
          for (const clientWs of wss.clients) {
            clientWs.terminate()
          }
          wss.close()
          cloudHttp.closeAllConnections()
          cloudHttp.close(() => r())
        })
    )
    const cloudPort = (cloudHttp.address() as { port: number }).port

    let readyResolve!: (status: Extract<DeviceTunnelClientStatus, { state: 'ready' }>) => void
    let readyReject!: (error: Error) => void
    const readyPromise = new Promise<Extract<DeviceTunnelClientStatus, { state: 'ready' }>>(
      (resolve, reject) => {
        readyResolve = resolve
        readyReject = reject
      }
    )

    const client = new DeviceTunnelClient({
      serverUrl: `ws://127.0.0.1:${cloudPort}`,
      token: 'real-ssh-token',
      deviceName: 'WinHost',
      onStatus: (st) => {
        if (st.state === 'ready') {
          readyResolve(st)
        } else if (st.state === 'error') {
          readyReject(new Error(st.message))
        } else if (st.state === 'reconnecting' && st.lastError) {
          readyReject(new Error(st.lastError))
        }
      }
    })
    cleanups.push(() => client.stop())
    client.start()

    const ready = await readyPromise
    expect(ready.hostAlias).toBe('device-winhost')

    // Execute a real multi-line UTF-8 PowerShell script through OpenSSH -> Door -> HTTP/2 over WS -> real sshd.exe!
    const stdout = await new Promise<string>((resolve, reject) => {
      const child = execFile(
        'C:\\Windows\\System32\\OpenSSH\\ssh.exe',
        ['-F', hub.sshConfigPath, 'device-winhost-pwsh'],
        { timeout: 15_000, encoding: 'utf8' },
        (err, out, stderr) => {
          if (err) {
            reject(new Error(stderr || err.message))
            return
          }
          resolve(out)
        }
      )
      child.stdin?.end('$msg = "你好-Orca-Reverse-Tunnel-" + (20 + 22)\nWrite-Output $msg\n')
    })
    expect(stdout.trim()).toBe('你好-Orca-Reverse-Tunnel-42')
  }, 30_000)
})
