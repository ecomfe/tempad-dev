import type { FigmaSessionsMessage } from '@tempad-dev/shared'
import type { WebSocket } from 'ws'

export interface ExtensionConnection {
  id: string
  protocolVersion?: number
  ws: WebSocket
  origin: string
  connectedAt: string
  sessions?: FigmaSessionsMessage
  runtime?: {
    version: string
    fingerprint: string
    terminalReceipts?: true
    durableTerminalReceipts?: true
  }
}

export interface PendingToolCall {
  resolve: (value: unknown) => void
  reject: (reason?: Error) => void
  timer: NodeJS.Timeout
  extensionId: string
}

export interface AssetRecord {
  hash: string
  filePath: string
  mimeType: string
  readonly size: number
  uploadedAt: number
  lastAccess: number
  metadata?: {
    width?: number
    height?: number
    themeable?: boolean
  }
}
