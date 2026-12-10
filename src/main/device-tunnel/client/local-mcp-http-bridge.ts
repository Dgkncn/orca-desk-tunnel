// Local MCP HTTP bridge serving Streamable HTTP requests arriving over HTTP/2 CONNECT streams.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { ServerHttp2Stream } from 'node:http2'
import { spawn } from 'node:child_process'
import type { TunnelMcpSummary } from '../../../shared/device-tunnel/device-tunnel-protocol'

export type LocalBridgedMcpEntry =
  | { name: string; kind: 'http'; url: string; headers?: Record<string, string> }
  | { name: string; kind: 'stdio'; command: string; args?: string[]; env?: Record<string, string> }

export class LocalMcpHttpBridge {
  private readonly entries = new Map<string, LocalBridgedMcpEntry>()
  private readonly httpServer: Server

  constructor(initialEntries: readonly LocalBridgedMcpEntry[] = []) {
    for (const entry of initialEntries) {
      this.entries.set(entry.name, entry)
    }
    this.httpServer = createServer((req, res) => {
      void this.handleRequest(req, res)
    })
  }

  setEntries(next: readonly LocalBridgedMcpEntry[]): void {
    this.entries.clear()
    for (const entry of next) {
      this.entries.set(entry.name, entry)
    }
  }

  getOffer(): TunnelMcpSummary[] {
    return [...this.entries.values()].map((e) => ({
      name: e.name,
      transport: e.kind
    }))
  }

  acceptStream(stream: ServerHttp2Stream): void {
    this.httpServer.emit('connection', stream)
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const match = /^\/mcp\/([^/?#]+)(.*)$/.exec(req.url ?? '')
    const name = match?.[1] ? decodeURIComponent(match[1]) : null
    const entry = name ? this.entries.get(name) : undefined
    if (!entry) {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32004, message: 'Local MCP server not found' } }))
      return
    }

    const chunks: Buffer[] = []
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
    }
    const body = Buffer.concat(chunks)

    if (entry.kind === 'http') {
      try {
        const upstream = await fetch(entry.url, {
          method: req.method ?? 'POST',
          headers: {
            'content-type': req.headers['content-type'] ?? 'application/json',
            accept: req.headers.accept ?? 'application/json, text/event-stream',
            ...entry.headers
          },
          body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body
        })
        const respBuf = Buffer.from(await upstream.arrayBuffer())
        res.writeHead(upstream.status, {
          'content-type': upstream.headers.get('content-type') ?? 'application/json'
        })
        res.end(respBuf)
      } catch (error) {
        res.writeHead(502, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32000, message: error instanceof Error ? error.message : 'Upstream failed' }
          })
        )
      }
      return
    }

    // One-shot newline-delimited JSON-RPC call over stdio MCP server on this computer.
    if (req.method !== 'POST') {
      res.writeHead(405, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Method not allowed for stdio MCP' }))
      return
    }
    await new Promise<void>((resolve) => {
      const child = spawn(entry.command, entry.args ?? [], {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, ...entry.env }
      })
      let settled = false
      const done = (status: number, payload: string): void => {
        if (settled) {
          return
        }
        settled = true
        child.kill()
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(payload)
        resolve()
      }
      const timer = setTimeout(
        () => done(504, JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Local stdio MCP timeout' } })),
        30_000
      )
      let buffer = ''
      child.stdout.on('data', (chunk) => {
        buffer += chunk.toString('utf8')
        const nl = buffer.indexOf('\n')
        if (nl >= 0) {
          clearTimeout(timer)
          done(200, buffer.slice(0, nl).trim())
        }
      })
      child.once('error', (err) => {
        clearTimeout(timer)
        done(500, JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message: err.message } }))
      })
      child.stdin.end(`${body.toString('utf8').trim()}\n`)
    })
  }

  close(): void {
    this.httpServer.close()
  }
}
