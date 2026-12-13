import {
  TEMPAD_MCP_BRIDGE_PROTOCOL_VERSION,
  TEMPAD_MCP_BRIDGE_SUBPROTOCOL,
  TEMPAD_MCP_BRIDGE_SUPPORTED_PROTOCOL_VERSIONS
} from '@tempad-dev/shared'
import { EventEmitter, once } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'

import { ExtensionRegistry } from '../src/extension-registry'
import { attachExtensionSocket } from '../src/extension-socket'
import { createExtensionOriginPolicy } from '../src/security'
import { startExtensionWebSocketServer } from '../src/websocket-server'

const STORE_ORIGIN = 'chrome-extension://lgoeakbaikpkihoiphamaeopmliaimpc'
const servers: WebSocketServer[] = []
const ASSET_SERVER_URL = 'http://127.0.0.1:1234/capability'
const HELLO = {
  type: 'runtimeHello',
  protocolVersion: 15,
  extensionVersion: '1.0.0',
  extensionRuntimeFingerprint: 'a'.repeat(64)
}
const registries: ExtensionRegistry[] = []

afterEach(async () => {
  vi.useRealTimers()
  registries.splice(0).forEach((registry) => registry.dispose())
  await Promise.all(servers.splice(0).map(closeServer))
})

describe('extension socket lifecycle', () => {
  it.each(['checkout', 'release'] as const)(
    'bounds silent handshakes and releases connection capacity (%s)',
    async (kind) => {
      const profile = kind === 'checkout' ? { kind, id: 'a'.repeat(16) } : { kind }
      const registry = new ExtensionRegistry(10000)
      registries.push(registry)
      const started = await startExtensionWebSocketServer({
        maxConnections: 1,
        maxPayloadBytes: 4096,
        originPolicy: createExtensionOriginPolicy(STORE_ORIGIN),
        portCandidates: [0]
      })
      servers.push(started.server)
      started.server.on('connection', (socket) =>
        attachExtensionSocket(socket, {
          assetServerUrl: ASSET_SERVER_URL,
          createId: () => 'peer',
          origin: STORE_ORIGIN,
          registry,
          runtimeProfile: profile,
          onStateChange: () => {},
          onToolResult: () => {},
          onToolError: () => {}
        })
      )
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const connect = async () => {
        const connected = once(started.server, 'connection')
        const client = new WebSocket(
          `ws://127.0.0.1:${started.port}`,
          TEMPAD_MCP_BRIDGE_SUBPROTOCOL,
          {
            origin: STORE_ORIGIN
          }
        )
        await once(client, 'message')
        const [serverSocket] = await connected
        return { client, serverSocket: serverSocket as WebSocket }
      }
      const first = await connect()
      expect(started.server.clients.size).toBe(1)
      const clientClosed = once(first.client, 'close')
      const serverClosed = once(first.serverSocket, 'close')
      await vi.advanceTimersByTimeAsync(5000)
      expect((await clientClosed)[0]).toBe(1008)
      await serverClosed
      expect(started.server.clients.size).toBe(0)
      expect(registry.size).toBe(0)

      const second = await connect()
      const received = once(second.serverSocket, 'message')
      second.client.send(
        JSON.stringify({
          type: 'runtimeHello',
          protocolVersion: 15,
          extensionVersion: '1',
          extensionRuntimeFingerprint: 'a'.repeat(64),
          runtimeProfile: profile
        })
      )
      await received
      await vi.advanceTimersByTimeAsync(5000)
      expect(second.client.readyState).toBe(WebSocket.OPEN)
      expect(registry.size).toBe(1)
    }
  )

  it.each(['matching', 'foreign', 'missing', 'premature'] as const)(
    'gates checkout routes and assets until the %s peer is verified',
    async (kind) => {
      const profile = { kind: 'checkout' as const, id: 'a'.repeat(16) }
      const registry = new ExtensionRegistry(1)
      registries.push(registry)
      const started = await startExtensionWebSocketServer({
        maxConnections: 1,
        maxPayloadBytes: 4096,
        originPolicy: createExtensionOriginPolicy(STORE_ORIGIN),
        portCandidates: [0]
      })
      servers.push(started.server)
      const onConnected = vi.fn()
      started.server.on('connection', (socket) =>
        attachExtensionSocket(socket, {
          assetServerUrl: ASSET_SERVER_URL,
          createId: () => 'checkout',
          origin: STORE_ORIGIN,
          registry,
          runtimeProfile: profile,
          onConnected,
          onStateChange: () =>
            registry.list().forEach(({ ws }) =>
              ws.send(
                JSON.stringify({
                  type: 'state',
                  activeId: registry.getActiveId(),
                  assetServerUrl: 'http://127.0.0.1:1234/private'
                })
              )
            ),
          onToolResult: () => {},
          onToolError: () => {}
        })
      )
      const client = new WebSocket(
        `ws://127.0.0.1:${started.port}`,
        TEMPAD_MCP_BRIDGE_SUBPROTOCOL,
        { origin: STORE_ORIGIN }
      )
      const closed = waitForClose(client)
      const frames: Record<string, unknown>[] = []
      client.on('message', (raw) => frames.push(JSON.parse(raw.toString())))
      await waitForOpen(client)
      await waitUntil(() => frames.length > 0)
      expect(onConnected).not.toHaveBeenCalled()
      expect(registry.getActive()).toBeUndefined()
      expect(frames.some((frame) => frame.type === 'state')).toBe(false)
      if (kind === 'premature') client.send(JSON.stringify({ type: 'activate' }))
      else
        client.send(
          JSON.stringify({
            type: 'runtimeHello',
            protocolVersion: 15,
            extensionVersion: '1',
            extensionRuntimeFingerprint: 'a'.repeat(64),
            ...(kind === 'missing'
              ? {}
              : {
                  runtimeProfile: { ...profile, id: (kind === 'matching' ? 'a' : 'b').repeat(16) }
                })
          })
        )
      if (kind === 'matching') {
        await waitUntil(() => frames.some((frame) => frame.type === 'state'))
        expect(onConnected).toHaveBeenCalledOnce()
        expect(registry.size).toBe(1)
        client.close()
      }
      await closed
      await waitUntil(() => registry.size === 0)
    }
  )

  it('ignores queued messages after rejecting the runtime handshake', async () => {
    const registry = new ExtensionRegistry(10_000)
    registries.push(registry)
    const onActivated = vi.fn()
    const onRuntimeHello = vi.fn()
    const started = await startExtensionWebSocketServer({
      maxConnections: 1,
      maxPayloadBytes: 4096,
      originPolicy: createExtensionOriginPolicy(STORE_ORIGIN),
      portCandidates: [0]
    })
    servers.push(started.server)
    started.server.on('connection', (socket) =>
      attachExtensionSocket(socket, {
        assetServerUrl: ASSET_SERVER_URL,
        createId: () => 'rejected',
        origin: STORE_ORIGIN,
        registry,
        onActivated,
        onRuntimeHello,
        onStateChange: () => {},
        onToolResult: () => {},
        onToolError: () => {}
      })
    )
    const client = new WebSocket(`ws://127.0.0.1:${started.port}/`, TEMPAD_MCP_BRIDGE_SUBPROTOCOL, {
      origin: STORE_ORIGIN
    })
    await waitForOpen(client)
    const closed = waitForClose(client)
    client.send(
      JSON.stringify({
        ...HELLO,
        protocolVersion: Math.max(...TEMPAD_MCP_BRIDGE_SUPPORTED_PROTOCOL_VERSIONS) + 1
      })
    )
    client.send(JSON.stringify(HELLO))
    client.send(JSON.stringify({ type: 'activate' }))

    await closed
    expect(onRuntimeHello).not.toHaveBeenCalled()
    expect(onActivated).not.toHaveBeenCalled()
  })

  it('requires negotiated receipts and allows a failed acknowledgment to be retried', () => {
    const registry = new ExtensionRegistry(10000)
    registries.push(registry)
    const socket = Object.assign(new EventEmitter(), {
      protocol: TEMPAD_MCP_BRIDGE_SUBPROTOCOL,
      readyState: WebSocket.OPEN,
      send: vi.fn<(data: string) => void>(),
      close: vi.fn()
    })
    const onToolCompletion = vi.fn().mockReturnValue(true)
    const onSocketError = vi.fn()
    attachExtensionSocket(socket as unknown as WebSocket, {
      assetServerUrl: ASSET_SERVER_URL,
      createId: () => 'extension',
      origin: STORE_ORIGIN,
      registry,
      terminalReceiptGeneration: 'hub',
      onToolCompletion,
      onSocketError,
      onStateChange: () => {},
      onToolResult: () => {},
      onToolError: () => {}
    })
    const send = (message: unknown) => socket.emit('message', JSON.stringify(message), false)
    const hello = {
      type: 'runtimeHello',
      protocolVersion: 15,
      extensionVersion: '1',
      extensionRuntimeFingerprint: 'a'.repeat(64)
    }
    send(hello)
    const completion = {
      type: 'toolCompletion',
      id: 'call',
      generation: 'hub',
      receiptId: 'receipt'
    }
    send(completion)
    expect(onToolCompletion).not.toHaveBeenCalled()
    expect(socket.close).toHaveBeenCalledWith(1008, 'Terminal receipts were not negotiated.')
    // A separate negotiated connection must survive losing the acknowledgment.
    const negotiated = Object.assign(new EventEmitter(), {
      protocol: TEMPAD_MCP_BRIDGE_SUBPROTOCOL,
      readyState: WebSocket.OPEN,
      send: vi.fn<(data: string) => void>(),
      close: vi.fn()
    })
    attachExtensionSocket(negotiated as unknown as WebSocket, {
      assetServerUrl: ASSET_SERVER_URL,
      createId: () => 'negotiated',
      origin: STORE_ORIGIN,
      registry,
      terminalReceiptGeneration: 'hub',
      onToolCompletion,
      onSocketError,
      onStateChange: () => {},
      onToolResult: () => {},
      onToolError: () => {}
    })
    negotiated.emit('message', JSON.stringify({ ...hello, terminalReceipts: true }), false)
    negotiated.send.mockImplementationOnce(() => {
      throw new Error('ack lost')
    })
    expect(() => negotiated.emit('message', JSON.stringify(completion), false)).not.toThrow()
    expect(onSocketError).toHaveBeenCalledWith(
      'negotiated',
      expect.objectContaining({ message: 'ack lost' })
    )
    negotiated.emit('message', JSON.stringify(completion), false)
    expect(JSON.parse(negotiated.send.mock.calls.at(-1)![0])).toEqual({
      ...completion,
      type: 'toolCompletionAck',
      accepted: true
    })
  })
  it('requires runtime identity and rejects session IDs already held by another connection', () => {
    const registry = new ExtensionRegistry(10000)
    registries.push(registry)
    const onSessions = vi.fn()
    const peer = (id: string) => {
      const socket = Object.assign(new EventEmitter(), {
        protocol: TEMPAD_MCP_BRIDGE_SUBPROTOCOL,
        readyState: WebSocket.OPEN,
        send: vi.fn(),
        close: vi.fn()
      })
      attachExtensionSocket(socket as unknown as WebSocket, {
        assetServerUrl: ASSET_SERVER_URL,
        createId: () => id,
        origin: STORE_ORIGIN,
        registry,
        onSessions,
        onStateChange: () => {},
        onToolResult: () => {},
        onToolError: () => {}
      })
      return {
        socket,
        send: (value: unknown) => socket.emit('message', JSON.stringify(value), false)
      }
    }
    const sessions = {
      type: 'sessions',
      browserId: 'browser',
      activeSessionId: 'session',
      sessions: [
        { sessionId: 'session', fileKey: 'file', fileName: 'File', pageId: 'page', busy: false }
      ]
    }
    const missing = peer('missing')
    missing.send(sessions)
    expect(missing.socket.close).toHaveBeenCalledWith(1008, 'Runtime handshake required.')
    expect(onSessions).not.toHaveBeenCalled()
    const owner = peer('owner')
    owner.send(HELLO)
    owner.send(sessions)
    const attacker = peer('attacker')
    attacker.send(HELLO)
    attacker.send(sessions)
    expect(attacker.socket.close).toHaveBeenCalledWith(1008, 'Figma session is already registered.')
    expect(onSessions).toHaveBeenCalledOnce()
    expect(registry.list().find(({ id }) => id === 'attacker')?.sessions).toBeUndefined()
  })
  it.each([undefined, 13, 15, 14, 16, 17])(
    'binds supported runtime protocol %s and closes unsupported peers',
    async (protocolVersion) => {
      const registry = new ExtensionRegistry(10_000)
      registries.push(registry)
      const onRuntimeHello = vi.fn()
      const started = await startExtensionWebSocketServer({
        maxConnections: 2,
        maxPayloadBytes: 4096,
        originPolicy: createExtensionOriginPolicy(STORE_ORIGIN),
        portCandidates: [0]
      })
      servers.push(started.server)
      started.server.on('connection', (socket) =>
        attachExtensionSocket(socket, {
          assetServerUrl: ASSET_SERVER_URL,
          createId: () => 'versioned',
          origin: STORE_ORIGIN,
          registry,
          onRuntimeHello,
          onStateChange: () => {},
          onToolResult: () => {},
          onToolError: () => {}
        })
      )
      const client = new WebSocket(
        `ws://127.0.0.1:${started.port}/`,
        TEMPAD_MCP_BRIDGE_SUBPROTOCOL,
        { origin: STORE_ORIGIN }
      )
      await waitForOpen(client)
      const hello = {
        type: 'runtimeHello',
        protocolVersion,
        extensionVersion: '0.23.0',
        extensionRuntimeFingerprint: 'a'.repeat(64)
      }
      client.send(JSON.stringify(hello))
      if (protocolVersion !== 15 && protocolVersion !== TEMPAD_MCP_BRIDGE_PROTOCOL_VERSION) {
        await waitUntil(() => client.readyState === WebSocket.CLOSED)
        expect(onRuntimeHello).not.toHaveBeenCalled()
        return
      }
      await waitUntil(() => onRuntimeHello.mock.calls.length === 1)
      expect(registry.list()[0]?.runtime?.version).toBe(hello.extensionVersion)
      expect(registry.list()[0]?.protocolVersion).toBe(protocolVersion)
      client.send(JSON.stringify({ ...hello, extensionRuntimeFingerprint: 'b'.repeat(64) }))
      await waitUntil(() => client.readyState === WebSocket.CLOSED)
      expect(onRuntimeHello).toHaveBeenCalledTimes(1)
    }
  )
  it('registers, activates, routes results, rejects invalid messages, and disconnects', async () => {
    const registry = new ExtensionRegistry(10_000)
    registries.push(registry)
    const onActivated = vi.fn()
    const onConnected = vi.fn()
    const onDisconnected = vi.fn()
    const onProtocolWarning = vi.fn()
    const onRuntimeHello = vi.fn()
    const onSessions = vi.fn()
    const onDesignAction = vi.fn()
    const onToolError = vi.fn()
    const onToolResult = vi.fn()
    const started = await startExtensionWebSocketServer({
      maxConnections: 2,
      maxPayloadBytes: 1024,
      originPolicy: createExtensionOriginPolicy(STORE_ORIGIN),
      portCandidates: [0]
    })
    servers.push(started.server)

    const broadcastState = () => {
      const message = JSON.stringify({
        type: 'state',
        activeId: registry.getActiveId(),
        assetServerUrl: ASSET_SERVER_URL
      })
      registry.list().forEach(({ ws }) => ws.send(message))
    }
    started.server.on('connection', (socket, request) => {
      attachExtensionSocket(socket, {
        assetServerUrl: ASSET_SERVER_URL,
        createId: () => 'ext-1',
        origin: request.headers.origin ?? '',
        registry,
        onActivated,
        onConnected,
        onDisconnected,
        onProtocolWarning,
        onRuntimeHello,
        onSessions,
        onDesignAction,
        onStateChange: broadcastState,
        onToolError,
        onToolResult
      })
    })

    const received: unknown[] = []
    const client = new WebSocket(`ws://127.0.0.1:${started.port}/`, TEMPAD_MCP_BRIDGE_SUBPROTOCOL, {
      origin: STORE_ORIGIN
    })
    client.on('message', (raw) => received.push(JSON.parse(raw.toString('utf-8'))))
    await waitForOpen(client)
    await waitUntil(() => received.length >= 2)

    expect(onConnected).not.toHaveBeenCalled()
    expect(received).toEqual([
      {
        id: 'ext-1',
        protocolVersion: TEMPAD_MCP_BRIDGE_PROTOCOL_VERSION,
        // Announced so an extension that predates this Hub can still recognize itself as served.
        supportedProtocolVersions: [...TEMPAD_MCP_BRIDGE_SUPPORTED_PROTOCOL_VERSIONS],
        type: 'registered'
      },
      {
        activeId: null,
        assetServerUrl: ASSET_SERVER_URL,
        type: 'state'
      }
    ])

    client.send(JSON.stringify(HELLO))
    await waitUntil(() => onRuntimeHello.mock.calls.length === 1)
    expect(onConnected).toHaveBeenCalledWith('ext-1')
    await waitUntil(() => received.length >= 3)
    expect(received[2]).toMatchObject({ type: 'state', assetServerUrl: ASSET_SERVER_URL })
    expect(registry.list()[0]).toMatchObject({
      runtime: { version: '1.0.0', fingerprint: 'a'.repeat(64) }
    })

    const sessions = {
      type: 'sessions',
      browserId: 'browser-a',
      activeSessionId: 'tab-a',
      sessions: [
        { sessionId: 'tab-a', fileKey: 'file-a', fileName: 'Design', pageId: 'page-a', busy: false }
      ]
    }
    client.send(JSON.stringify(sessions))
    await waitUntil(() => onSessions.mock.calls.length === 1)
    expect(registry.list()[0]?.sessions).toEqual(sessions)
    const action = {
      requestId: '00000000-0000-4000-8000-000000000001',
      taskId: 'task-a',
      epoch: 0,
      action: 'stop'
    }
    client.send(JSON.stringify({ type: 'designAction', sessionId: 'tab-a', action }))
    await waitUntil(() => onDesignAction.mock.calls.length === 1)
    expect(onDesignAction).toHaveBeenCalledWith(registry.list()[0], 'tab-a', action)

    const activationState = once(client, 'message')
    client.send(JSON.stringify({ type: 'activate' }))
    await activationState
    expect(onActivated).toHaveBeenCalledExactlyOnceWith('ext-1')
    expect(registry.getActiveId()).toBe('ext-1')
    expect(received.at(-1)).toMatchObject({ activeId: 'ext-1', type: 'state' })

    client.send(JSON.stringify({ id: 'req-result', payload: { ok: true }, type: 'toolResult' }))
    await waitUntil(() => onToolResult.mock.calls.length === 1)
    expect(onToolResult).toHaveBeenCalledWith('req-result', 'ext-1', { ok: true })

    client.send(
      JSON.stringify({
        id: 'req-error',
        error: { code: 'EXTENSION_TIMEOUT', message: 'timed out' },
        type: 'toolResult'
      })
    )
    await waitUntil(() => onToolError.mock.calls.length === 1)
    expect(onToolError).toHaveBeenCalledWith('req-error', 'ext-1', {
      code: 'EXTENSION_TIMEOUT',
      message: 'timed out'
    })

    client.send(
      JSON.stringify({
        type: 'toolResult',
        id: 'future',
        error: { code: 'FUTURE_ERROR', message: 'Future error' }
      })
    )
    await waitUntil(() => onToolError.mock.calls.length === 2)
    expect(onToolError).toHaveBeenLastCalledWith('future', 'ext-1', {
      code: 'FUTURE_ERROR',
      message: 'Future error'
    })

    client.send(JSON.stringify({ type: 'ping' }))
    client.send('{')
    client.send(JSON.stringify({ type: 'unknown' }))
    client.send(Buffer.from('binary'))
    await waitUntil(() => onProtocolWarning.mock.calls.length === 3)
    expect(onProtocolWarning.mock.calls.map(([warning]) => warning.kind)).toEqual([
      'json',
      'schema',
      'binary'
    ])

    client.send(JSON.stringify({ type: 'toolResult', id: 'malformed', error: {} }))
    await waitUntil(() => onToolError.mock.calls.length === 3)
    expect(onToolError).toHaveBeenLastCalledWith(
      'malformed',
      'ext-1',
      expect.objectContaining({
        code: 'EXTENSION_DISCONNECTED',
        message: expect.stringContaining('inspect the canvas before retrying')
      })
    )

    client.close()
    await waitForClose(client)
    await waitUntil(() => onDisconnected.mock.calls.length === 1)
    expect(onDisconnected).toHaveBeenCalledWith('ext-1', true)
    expect(registry.size).toBe(0)
  })

  it('contains oversized-message socket errors and cleans up the connection', async () => {
    const registry = new ExtensionRegistry(10_000)
    registries.push(registry)
    const onDisconnected = vi.fn()
    const onSocketError = vi.fn()
    const started = await startExtensionWebSocketServer({
      maxConnections: 1,
      maxPayloadBytes: 256,
      originPolicy: createExtensionOriginPolicy(STORE_ORIGIN),
      portCandidates: [0]
    })
    servers.push(started.server)
    started.server.on('connection', (socket, request) => {
      attachExtensionSocket(socket, {
        assetServerUrl: ASSET_SERVER_URL,
        createId: () => 'ext-oversized',
        origin: request.headers.origin ?? '',
        registry,
        onDisconnected,
        onSocketError,
        onStateChange: () => undefined,
        onToolError: () => undefined,
        onToolResult: () => undefined
      })
    })

    const client = new WebSocket(`ws://127.0.0.1:${started.port}/`, TEMPAD_MCP_BRIDGE_SUBPROTOCOL, {
      origin: STORE_ORIGIN
    })
    await waitForOpen(client)
    const closed = waitForClose(client)
    client.send(JSON.stringify(HELLO))
    await waitUntil(() => registry.size === 1)
    client.send('x'.repeat(257))

    await closed
    await waitUntil(
      () => onSocketError.mock.calls.length === 1 && onDisconnected.mock.calls.length === 1
    )
    expect(onSocketError.mock.calls[0]?.[0]).toBe('ext-oversized')
    expect(onSocketError.mock.calls[0]?.[1]).toBeInstanceOf(Error)
    expect(onDisconnected).toHaveBeenCalledWith('ext-oversized', false)
    expect(registry.size).toBe(0)
  })

  it('rejects cross-Origin takeover while allowing same-Origin reconnect activation', async () => {
    const registry = new ExtensionRegistry(10_000)
    registries.push(registry)
    const onActivationRejected = vi.fn()
    const started = await startExtensionWebSocketServer({
      maxConnections: 3,
      maxPayloadBytes: 1024,
      originPolicy: createExtensionOriginPolicy(undefined),
      portCandidates: [0]
    })
    servers.push(started.server)
    let connectionIndex = 0
    started.server.on('connection', (socket, request) => {
      connectionIndex += 1
      attachExtensionSocket(socket, {
        assetServerUrl: ASSET_SERVER_URL,
        createId: () => `ext-${connectionIndex}`,
        origin: request.headers.origin ?? '',
        registry,
        onActivationRejected,
        onStateChange: () => undefined,
        onToolError: () => undefined,
        onToolResult: () => undefined
      })
    })

    const otherOrigin = 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    const first = new WebSocket(`ws://127.0.0.1:${started.port}/`, TEMPAD_MCP_BRIDGE_SUBPROTOCOL, {
      origin: STORE_ORIGIN
    })
    await waitForOpen(first)
    const other = new WebSocket(`ws://127.0.0.1:${started.port}/`, TEMPAD_MCP_BRIDGE_SUBPROTOCOL, {
      origin: otherOrigin
    })
    await waitForOpen(other)
    const reconnected = new WebSocket(
      `ws://127.0.0.1:${started.port}/`,
      TEMPAD_MCP_BRIDGE_SUBPROTOCOL,
      {
        origin: STORE_ORIGIN
      }
    )
    await waitForOpen(reconnected)
    for (const peer of [first, other, reconnected]) peer.send(JSON.stringify(HELLO))
    await waitUntil(() => registry.size === 3)

    first.send(JSON.stringify({ type: 'activate' }))
    await waitUntil(() => registry.getActiveId() === 'ext-1')
    other.send(JSON.stringify({ type: 'activate' }))
    await waitUntil(() => onActivationRejected.mock.calls.length === 1)
    expect(onActivationRejected).toHaveBeenCalledWith('ext-2', 'ext-1')
    expect(registry.getActiveId()).toBe('ext-1')

    reconnected.send(JSON.stringify({ type: 'activate' }))
    await waitUntil(() => registry.getActiveId() === 'ext-3')

    const closed = [waitForClose(first), waitForClose(other), waitForClose(reconnected)]
    first.close()
    other.close()
    reconnected.close()
    await Promise.all(closed)
  })
})

function waitForOpen(socket: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    socket.once('open', resolve)
    socket.once('error', reject)
  })
}

function waitForClose(socket: WebSocket): Promise<void> {
  return new Promise((resolve) => socket.once('close', () => resolve()))
}

async function waitUntil(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 1000
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for WebSocket lifecycle event.')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function closeServer(server: WebSocketServer): Promise<void> {
  return new Promise((resolve) => {
    server.clients.forEach((client) => client.terminate())
    server.close(() => resolve())
  })
}
