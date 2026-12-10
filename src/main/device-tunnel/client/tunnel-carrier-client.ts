// Client-side HTTP/2 server running inside an outbound WebSocket to accept reverse CONNECT streams from Orca Server.

import http2, { type ServerHttp2Session, type ServerHttp2Stream } from 'node:http2'
import { connect, type Socket } from 'node:net'
import { createWebSocketStream, type WebSocket } from 'ws'
import { TUNNEL_CLOSE, TUNNEL_WINDOWS } from '../../../shared/device-tunnel/device-tunnel-hosts'

export type TunnelTargetDestination =
  | { kind: 'tcp'; host: string; port: number }
  | { kind: 'stream'; accept: (stream: ServerHttp2Stream) => void | Promise<void> }

export type TunnelCarrierHandle = {
  close: () => void
  readonly activeStreams: number
}

export function startTunnelCarrier(input: {
  connectionId: string
  secret: string
  resolveTarget: (authority: string | undefined) => TunnelTargetDestination | null
  dialWebSocket: () => Promise<WebSocket>
  onFatalError: (message: string) => void
  heartbeatMs?: number
  closingGraceMs?: number
}): TunnelCarrierHandle {
  const heartbeatMs = input.heartbeatMs ?? 15_000
  const closingGraceMs = input.closingGraceMs ?? 10_000
  let closed = false
  let current: { ws: WebSocket; session: ServerHttp2Session } | undefined
  const activeResources = new Set<Socket | ServerHttp2Stream>()

  const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      const t = setTimeout(resolve, ms)
      t.unref?.()
    })

  function handleStream(stream: ServerHttp2Stream, headers: http2.IncomingHttpHeaders): void {
    stream.on('error', () => {})
    const dest = headers[':method'] === 'CONNECT' ? input.resolveTarget(headers[':authority']) : null
    if (!dest) {
      stream.respond({ ':status': 404 }, { endStream: true })
      return
    }
    if (dest.kind === 'stream') {
      if (stream.closed || stream.destroyed) {
        return
      }
      activeResources.add(stream)
      stream.once('close', () => activeResources.delete(stream))
      stream.respond({ ':status': 200 })
      try {
        const res = dest.accept(stream)
        if (res && typeof res.then === 'function') {
          res.catch((err: unknown) => {
            if (!stream.destroyed) {
              stream.destroy(err instanceof Error ? err : undefined)
            }
          })
        }
      } catch (err) {
        if (!stream.destroyed) {
          stream.destroy(err instanceof Error ? err : undefined)
        }
      }
      return
    }

    const local = connect({ host: dest.host, port: dest.port, allowHalfOpen: true })
    activeResources.add(local)
    local.once('connect', () => {
      stream.respond({ ':status': 200 })
      local.pipe(stream)
      stream.pipe(local)
    })
    local.on('error', (err) => stream.destroy(err))
    stream.on('close', () => {
      if (stream.rstCode !== http2.constants.NGHTTP2_NO_ERROR || !stream.readableEnded) {
        if (!local.destroyed) {
          local.resetAndDestroy()
        }
      }
    })
    local.once('close', () => {
      activeResources.delete(local)
      if (stream.closed) {
        return
      }
      if (closed) {
        stream.destroy()
        return
      }
      const timer = setTimeout(() => stream.destroy(), closingGraceMs)
      timer.unref?.()
      stream.once('close', () => clearTimeout(timer))
    })
  }

  function runSingleCarrier(ws: WebSocket): Promise<number> {
    return new Promise((resolve) => {
      const duplex = createWebSocketStream(ws)
      duplex.on('error', () => ws.terminate())
      ws.send(
        JSON.stringify({
          type: 'tunnel.carrier',
          connectionId: input.connectionId,
          secret: input.secret
        })
      )
      const session = http2.performServerHandshake(duplex, {
        settings: { initialWindowSize: TUNNEL_WINDOWS.stream }
      })
      session.on('error', () => ws.terminate())
      session.once('connect', () => session.setLocalWindowSize(TUNNEL_WINDOWS.connection))
      session.on('stream', handleStream)
      current = { ws, session }

      let missed = 0
      ws.on('pong', () => {
        missed = 0
      })
      const timer = setInterval(() => {
        if (missed >= 2) {
          ws.terminate()
          return
        }
        missed += 1
        ws.ping()
      }, heartbeatMs)
      timer.unref?.()

      ws.once('close', (code) => {
        clearInterval(timer)
        if (current?.ws === ws) {
          current = undefined
        }
        session.destroy()
        resolve(code)
      })
    })
  }

  async function maintainCarrierLoop(): Promise<void> {
    for (let attempt = 0; !closed; ) {
      let ws: WebSocket
      try {
        ws = await input.dialWebSocket()
      } catch (error) {
        if (error instanceof Error && 'fatal' in error && error.fatal === true) {
          closed = true
          input.onFatalError(error.message)
          return
        }
        const delayMs = Math.min(200 * 2 ** attempt++, 5_000) * (0.5 + Math.random())
        await sleep(delayMs)
        continue
      }
      if (closed) {
        ws.terminate()
        return
      }
      attempt = 0
      const closeCode = await runSingleCarrier(ws)
      if (closeCode === TUNNEL_CLOSE.refused) {
        closed = true
        input.onFatalError('Reverse tunnel carrier was refused by the server.')
        return
      }
      if (!closed) {
        await sleep(200)
      }
    }
  }

  void maintainCarrierLoop()

  return {
    close() {
      closed = true
      for (const res of activeResources) {
        res.destroy()
      }
      activeResources.clear()
      current?.ws.terminate()
      current?.session.destroy()
    },
    get activeStreams() {
      return activeResources.size
    }
  }
}
