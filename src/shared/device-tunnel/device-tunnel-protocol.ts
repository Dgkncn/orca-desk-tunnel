// Wire message schemas for the reverse execution tunnel between user computers and Orca Server.

import { z } from 'zod'
import { lazyZodSchema } from '../schema/lazy-zod-schema'
import { DEVICE_PLATFORMS, DEVICE_SHELL_NAMES } from './device-tunnel-hosts'

export const mcpServerNameSchema = lazyZodSchema(() =>
  z
    .string()
    .min(1)
    .max(48)
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/)
    .refine((name) => !name.includes('__'), 'MCP server name cannot contain "__"')
)

export const tunnelForwardEntrySchema = lazyZodSchema(() =>
  z.object({
    id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,47}$/i),
    port: z.number().int().min(1).max(65535),
    label: z.string().max(120).optional()
  })
)

export type TunnelForwardEntry = z.infer<typeof tunnelForwardEntrySchema>

export const tunnelMcpSummarySchema = lazyZodSchema(() =>
  z.object({
    name: mcpServerNameSchema,
    transport: z.enum(['stdio', 'http']).optional()
  })
)

export type TunnelMcpSummary = z.infer<typeof tunnelMcpSummarySchema>

export const tunnelCredentialsPayloadSchema = lazyZodSchema(() =>
  z.object({
    type: z.literal('tunnel.credentials'),
    connectionId: z.string().min(8).max(128),
    username: z.string().min(1).max(128),
    privateKey: z.string().min(32).max(16384),
    hostPublicKey: z.string().min(32).max(4096),
    shells: z.array(z.enum(DEVICE_SHELL_NAMES)).min(1).max(4)
  })
)

export type TunnelCredentialsPayload = z.infer<typeof tunnelCredentialsPayloadSchema>

export const deviceTunnelClientMessageSchema = lazyZodSchema(() =>
  z.discriminatedUnion('type', [
    z.object({
      type: z.literal('tunnel.hello'),
      token: z.string().min(1).max(1024),
      deviceId: z.string().min(1).max(128).optional(),
      deviceName: z.string().min(1).max(120),
      platform: z.enum(DEVICE_PLATFORMS),
      shells: z.array(z.enum(DEVICE_SHELL_NAMES)).min(1).max(4)
    }),
    tunnelCredentialsPayloadSchema,
    z.object({
      type: z.literal('forward.offer'),
      forwards: z.array(tunnelForwardEntrySchema).max(64)
    }),
    z.object({
      type: z.literal('mcp.offer'),
      servers: z.array(tunnelMcpSummarySchema).max(64)
    })
  ])
)

export type DeviceTunnelClientMessage = z.infer<typeof deviceTunnelClientMessageSchema>

export const deviceTunnelCarrierHelloSchema = lazyZodSchema(() =>
  z.object({
    type: z.literal('tunnel.carrier'),
    connectionId: z.string().min(8).max(128),
    secret: z.string().min(16).max(256)
  })
)

export type DeviceTunnelCarrierHello = z.infer<typeof deviceTunnelCarrierHelloSchema>

export const deviceTunnelInboundFrameSchema = lazyZodSchema(() =>
  z.union([deviceTunnelClientMessageSchema, deviceTunnelCarrierHelloSchema])
)

export type DeviceTunnelInboundFrame = z.infer<typeof deviceTunnelInboundFrameSchema>

export const deviceTunnelServerMessageSchema = lazyZodSchema(() =>
  z.discriminatedUnion('type', [
    z.object({
      type: z.literal('tunnel.offer'),
      connectionId: z.string().min(8).max(128),
      secret: z.string().min(16).max(256),
      deviceId: z.string().min(1).max(128),
      hostAlias: z.string().min(1).max(64)
    }),
    z.object({
      type: z.literal('tunnel.ready'),
      connectionId: z.string().min(8).max(128),
      deviceId: z.string().min(1).max(128),
      hostAlias: z.string().min(1).max(64),
      shells: z.array(z.enum(DEVICE_SHELL_NAMES)).min(1).max(4)
    }),
    z.object({
      type: z.literal('tunnel.error'),
      code: z.string().min(1).max(64),
      message: z.string().max(1000)
    })
  ])
)

export type DeviceTunnelServerMessage = z.infer<typeof deviceTunnelServerMessageSchema>
