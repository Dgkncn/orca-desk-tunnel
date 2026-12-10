// WebSocket & pinned self-signed WSS TLS dialer for outbound reverse device tunnel connections.

import type { IncomingMessage } from 'node:http'
import type { TLSSocket } from 'node:tls'
import { WebSocket, type ClientOptions } from 'ws'
import {
  certificateFingerprintMatches,
  DEVICE_TUNNEL_WS_PATH,
  normalizeCertFingerprint
} from '../../../shared/device-tunnel/device-tunnel-hosts'

export function buildDeviceTunnelWsUrl(rawServerUrl: string): URL {
  const parsed = new URL(rawServerUrl)
  if (parsed.protocol === 'http:') {
    parsed.protocol = 'ws:'
  } else if (parsed.protocol === 'https:') {
    parsed.protocol = 'wss:'
  }
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    throw new Error(`Unsupported tunnel URL protocol: ${parsed.protocol}`)
  }
  const basePath = parsed.pathname.replace(/\/+$/, '')
  parsed.pathname = basePath.endsWith(DEVICE_TUNNEL_WS_PATH)
    ? basePath
    : `${basePath}${DEVICE_TUNNEL_WS_PATH}`
  parsed.search = ''
  parsed.hash = ''
  return parsed
}

export function openTunnelWebSocket(url: URL, certFingerprint?: string | null): Promise<WebSocket> {
  const pinned = certFingerprint ? normalizeCertFingerprint(certFingerprint) : null
  if (certFingerprint && !pinned) {
    return Promise.reject(
      Object.assign(new Error('Invalid SHA-256 certificate fingerprint'), { fatal: true })
    )
  }
  return new Promise((resolve, reject) => {
    let settled = false
    const failOnce = (err: Error): void => {
      if (!settled) {
        settled = true
        reject(err)
      }
    }
    const pinnedOptions: ClientOptions | undefined =
      url.protocol === 'wss:' && pinned ? { rejectUnauthorized: false } : undefined
    const ws = pinnedOptions ? new WebSocket(url, pinnedOptions) : new WebSocket(url)

    if (url.protocol === 'wss:' && pinned) {
      ws.once('upgrade', (res: IncomingMessage) => {
        const tlsSocket = res.socket as TLSSocket
        const peer = typeof tlsSocket.getPeerCertificate === 'function' ? tlsSocket.getPeerCertificate() : null
        if (!certificateFingerprintMatches(peer?.fingerprint256, pinned)) {
          ws.terminate()
          tlsSocket.destroy()
          failOnce(
            Object.assign(new Error('Server TLS certificate fingerprint mismatch'), {
              fatal: true
            })
          )
        }
      })
    }

    const onOpen = (): void => {
      ws.off('error', onError)
      if (!settled) {
        settled = true
        resolve(ws)
      }
    }
    const onError = (err: Error): void => {
      ws.off('open', onOpen)
      failOnce(err)
    }
    ws.once('open', onOpen)
    ws.once('error', onError)
  })
}
