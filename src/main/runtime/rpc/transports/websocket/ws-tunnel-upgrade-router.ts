// Routes `/_device-tunnel` HTTP upgrades to DeviceTunnelHub while forwarding standard RPC sockets to `wss`.

import type { Server as HttpServer } from 'node:http'
import { WebSocketServer, type WebSocket } from 'ws'
import { DEVICE_TUNNEL_WS_PATH } from '../../../../../shared/device-tunnel/device-tunnel-hosts'

export function attachMultiplexedWebSocketServer(
  httpServer: HttpServer,
  maxPayload: number,
  onDeviceTunnelUpgrade?: (ws: WebSocket) => void
): WebSocketServer {
  if (!onDeviceTunnelUpgrade) {
    return new WebSocketServer({ server: httpServer, maxPayload })
  }
  const wss = new WebSocketServer({ noServer: true, maxPayload })
  const tunnelWss = new WebSocketServer({ noServer: true, maxPayload })
  wss.once('close', () => tunnelWss.close())
  httpServer.on('upgrade', (request, socket, head) => {
    const pathname = (request.url ?? '/').split('?')[0] ?? '/'
    if (pathname.endsWith(DEVICE_TUNNEL_WS_PATH)) {
      tunnelWss.handleUpgrade(request, socket, head, (ws) => onDeviceTunnelUpgrade(ws))
      return
    }
    wss.handleUpgrade(request, socket, head, (ws) => wss.emit('connection', ws, request))
  })
  return wss
}
