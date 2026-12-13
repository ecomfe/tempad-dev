import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { CallToolResultSchema, ResultSchema } from '@modelcontextprotocol/sdk/types.js'
import {
  TEMPAD_MCP_BRIDGE_PROTOCOL_VERSION,
  TEMPAD_MCP_BRIDGE_SUBPROTOCOL,
  type DesignTask,
  type ToolCallMessage
} from '@tempad-dev/shared'
import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { connect, createServer, type Server, type Socket } from 'node:net'
import lockfile from 'proper-lockfile'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'

const fixture = await vi.hoisted(async () => {
  const { mkdtempSync, realpathSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { basename, join } = await import('node:path')
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'tempad-hub-test-')))
  return {
    directory,
    socketPath:
      process.platform === 'win32'
        ? `\\\\.\\pipe\\${basename(directory)}`
        : join(directory, 'mcp.sock')
  }
})

// Keep real locks, private filesystem state and consumer sockets; substitute only
// public listeners so this test cannot reach an installed Hub or Codex session.
vi.mock('node:net', async (load) => {
  const actual = await load<typeof import('node:net')>()
  return { ...actual, createServer: vi.fn(actual.createServer) }
})
vi.mock('../src/shared', async () => {
  const fs = await import('node:fs')
  return {
    ASSET_DIR: `${fixture.directory}/assets`,
    RUNTIME_DIR: fixture.directory,
    RUNTIME_PROFILE: { kind: 'release' },
    SOCK_PATH: fixture.socketPath,
    HUB_LOCK_PATH: `${fixture.directory}/hub.lock`,
    HUB_LOCK_STALE_MS: 10000,
    HUB_LOCK_UPDATE_MS: 5000,
    HUB_BUSY_EXIT_CODE: 17,
    HUB_RUNTIME_IDENTITY_PATH: `${fixture.directory}/hub-runtime.json`,
    PACKAGE_VERSION: '1.0.0',
    resolveStateDir: vi.fn(() => `${fixture.directory}/state`),
    ensureDir: (path: string) => fs.mkdirSync(path, { recursive: true }),
    assertTrustedSocket: vi.fn(),
    ensureFile: (path: string) => fs.closeSync(fs.openSync(path, 'a')),
    getRecordProperty: (value: unknown, key: string) =>
      value && typeof value === 'object' ? Reflect.get(value, key) : undefined,
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
  }
})
vi.mock('../src/asset-http-server', () => ({ createAssetHttpServer: vi.fn() }))
vi.mock('../src/websocket-server', () => ({ startExtensionWebSocketServer: vi.fn() }))
vi.mock('../src/runtime-identity', async (load) => {
  const actual = await load<typeof import('../src/runtime-identity')>()
  return {
    ...actual,
    writeHubRuntimeIdentity: vi.fn(actual.writeHubRuntimeIdentity),
    removeHubRuntimeIdentityIfOwned: vi.fn(actual.removeHubRuntimeIdentityIfOwned)
  }
})
vi.mock('../src/asset-store', async (load) => {
  const actual = await load<typeof import('../src/asset-store')>()
  return { ...actual, createAssetStore: vi.fn(actual.createAssetStore) }
})

import { CodexAppFeedback } from '../src/agent-clients/codex-feedback'
import { CodexAppLifecycle } from '../src/agent-clients/codex-lifecycle'
import { captureHostContext, type HostContext } from '../src/agent-clients/host-context'
import { AgentClients } from '../src/agent-clients/registry'
import { createAssetHttpServer } from '../src/asset-http-server'
import { createAssetStore } from '../src/asset-store'
import { DesignTaskStore } from '../src/design-task-store'
import { DesignTasks } from '../src/design-tasks'
import { writeDurableJson } from '../src/durable-json'
import { removeHubRuntimeIdentityIfOwned, writeHubRuntimeIdentity } from '../src/runtime-identity'
import { HubControl, LeaseSchema } from '../src/runtime-prototype/hub-control'
import {
  ControlPeer,
  RuntimeDataTransport,
  SocketTransport
} from '../src/runtime-prototype/protocol'
import { readEndpoints } from '../src/runtime-prototype/state'
import { runRuntimeRecovery } from '../src/runtime-recovery'
import { log, resolveStateDir } from '../src/shared'
import { startExtensionWebSocketServer } from '../src/websocket-server'

let netServer: Server | undefined
let previousSignals: Map<
  'SIGINT' | 'SIGTERM',
  (((signal: 'SIGINT') => void) | ((signal: 'SIGTERM') => void))[]
>
let previousBeforeExit: NodeJS.BeforeExitListener[]
const assetStart = vi.fn<() => Promise<void>>()
const assetStop = vi.fn()
const importImage = vi.fn<ReturnType<typeof createAssetHttpServer>['importImage']>()
let websocket: WebSocketServer
const consumerSockets: Socket[] = []
const structure = {
  roots: [{ id: '1:1', name: 'Root', type: 'FRAME', x: 0, y: 0, width: 100, height: 100 }]
}

async function connectConsumer(
  clientEventFirst = false,
  clientName = 'isolated-test',
  context?: HostContext,
  version = '1'
) {
  const socket = connect(fixture.socketPath)
  consumerSockets.push(socket)
  await once(socket, 'connect')
  const replies = new Map<
    number,
    {
      result?: { isError?: boolean; content?: unknown[]; tools?: { name: string }[] }
      error?: unknown
    }
  >()
  let buffer = ''
  const bindingUpdates: unknown[] = []
  socket.on('data', (chunk) => {
    buffer += String(chunk)
    let newline: number
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const message = JSON.parse(buffer.slice(0, newline))
      buffer = buffer.slice(newline + 1)
      if (typeof message.id === 'number') replies.set(message.id, message)
      if (message.method === 'notifications/tempad/client-binding')
        bindingUpdates.push(message.params)
    }
  })
  const send = (message: object) =>
    socket.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
  const reply = async (id: number) => {
    await vi.waitFor(() => expect(replies.has(id)).toBe(true), { interval: 1 })
    return replies.get(id)!
  }
  if (context) send({ method: 'notifications/tempad/host-context', params: context })
  if (clientEventFirst)
    send({
      method: 'notifications/tempad/client-event',
      params: { event: 'connect', kind: 'other' }
    })
  send({
    id: 0,
    method: 'initialize',
    params: {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: clientName, version }
    }
  })
  await reply(0)
  send({ method: 'notifications/initialized' })
  return { socket, send, reply, replies, bindingUpdates }
}

function connectExtension(
  terminalReceipts = false,
  protocolVersion: number = TEMPAD_MCP_BRIDGE_PROTOCOL_VERSION
) {
  const calls: ToolCallMessage[] = []
  const peer = Object.assign(new EventEmitter(), {
    protocol: TEMPAD_MCP_BRIDGE_SUBPROTOCOL,
    readyState: WebSocket.OPEN as number,
    send: vi.fn((data: string) => {
      const message = JSON.parse(data)
      if (message.type === 'toolCall') calls.push(message)
    }),
    close: vi.fn(() => {
      peer.readyState = WebSocket.CLOSING
    })
  })
  peer.once('close', () => {
    peer.readyState = WebSocket.CLOSED
  })
  const send = (message: object) =>
    peer.emit('message', Buffer.from(JSON.stringify(message)), false)
  websocket.emit('connection', peer, { headers: { origin: 'chrome-extension://isolated-test' } })
  send({
    type: 'runtimeHello',
    protocolVersion,
    extensionVersion: '0.23.4',
    extensionRuntimeFingerprint: 'a'.repeat(64),
    ...(terminalReceipts ? { terminalReceipts: true } : {})
  })
  const publishSession = (
    sessionId = 'session',
    documentId = 'document',
    activeSessionId = sessionId
  ) =>
    send({
      type: 'sessions',
      browserId: 'browser',
      activeSessionId,
      sessions: [
        {
          sessionId,
          documentId,
          tabId: 1,
          fileKey: 'file',
          fileName: 'Fixture',
          pageId: 'page',
          busy: false
        },
        {
          sessionId: 'other-session',
          fileKey: 'other-file',
          fileName: 'Other fixture',
          pageId: 'other-page',
          busy: false
        }
      ]
    })
  publishSession()
  send({ type: 'activate' })
  const call = async (index: number) => {
    await vi.waitFor(() => expect(calls.length).toBeGreaterThan(index), { interval: 1 })
    return calls[index]!
  }
  return { calls, call, send, publishSession, peer }
}

async function loadRuntime() {
  const runtime = await import('../src/hub-runtime')
  // Dependencies may install their own exit handlers during import. Only the
  // handlers registered by startHub belong to this test's shutdown lifecycle.
  previousSignals = new Map(
    (['SIGINT', 'SIGTERM'] as const).map((signal) => [signal, process.listeners(signal)])
  )
  previousBeforeExit = process.listeners('beforeExit')
  return runtime
}

it.each(['1.1.51', '1.17.12'])(
  'delivers structure through the OpenCode %s model adapter',
  async (version) => {
    const { startHub } = await loadRuntime()
    await startHub()
    const extension = connectExtension()
    const client = await connectConsumer(false, 'opencode', undefined, version)
    client.send({ id: 1, method: 'tools/call', params: { name: 'get_structure', arguments: {} } })
    const call = await extension.call(0)
    extension.send({ type: 'toolResult', id: call.id, payload: structure })
    const { result } = await client.reply(1)
    expect(result).toMatchObject({ structuredContent: structure })
    if (version === '1.17.12') expect(result?.content).toEqual([])
    else
      expect(result?.content).toContainEqual({
        type: 'text',
        text: JSON.stringify({ ...structure, sessionId: 'session' })
      })
  }
)

it('keeps a hot handoff pinned when an unrelated listener occupies its HTTP port', async () => {
  const other = createHttpServer()
  other.listen(0, '127.0.0.1')
  await once(other, 'listening')
  const endpoints = {
    wsPort: 6220,
    httpPort: (other.address() as { port: number }).port,
    accessToken: 'a'.repeat(32),
    legacyAccessToken: 'b'.repeat(32)
  }
  const path = `${fixture.directory}/endpoints.json`
  writeDurableJson(path, endpoints)
  const actual = await vi.importActual<typeof import('../src/asset-http-server')>(
    '../src/asset-http-server'
  )
  vi.mocked(createAssetHttpServer).mockImplementation(actual.createAssetHttpServer)
  vi.spyOn(process, 'exit').mockImplementation(() => {
    throw new Error('Startup stopped')
  })
  try {
    const { startHub } = await loadRuntime()
    await expect(
      startHub({ prototype: { root: fixture.directory, secret: 'isolated', paused: true } })
    ).rejects.toThrow('Startup stopped')
    expect(createAssetHttpServer).toHaveBeenCalledOnce()
    expect(readEndpoints(fixture.directory)).toEqual(endpoints)
    expect(startExtensionWebSocketServer).not.toHaveBeenCalled()
  } finally {
    await stopRuntime()
    await new Promise<void>((resolve) => other.close(() => resolve()))
    rmSync(path, { force: true })
  }
})

it('includes pending native actions and transfers in the runtime drain boundary', async () => {
  const native = vi.spyOn(AgentClients.prototype, 'hasPendingActions', 'get').mockReturnValue(false)
  const { startHub } = await loadRuntime()
  await startHub({ prototype: { secret: 'isolated' } })
  const socket = connect(fixture.socketPath)
  consumerSockets.push(socket)
  await once(socket, 'connect')
  const peer = new ControlPeer()
  await peer.connect(new SocketTransport(socket))
  try {
    await peer.request(
      { method: 'tempad/runtime-acquire', params: { secret: 'isolated', versions: [2] } },
      LeaseSchema
    )
    const inspect = () => peer.request({ method: 'tempad/runtime-inspect' }, ResultSchema)
    expect(await inspect()).toMatchObject({
      drained: true,
      blockers: [],
      shutdown: {
        storesOwned: true,
        shuttingDown: false,
        consumers: 0,
        recoveryConnections: 0,
        retained: false,
        pendingConnections: 0,
        waitingForFirstConsumer: true,
        pendingOperations: 0,
        pendingReceipts: 0,
        nativeActions: false,
        designBindings: 0,
        assetTransfers: 0
      }
    })
    native.mockReturnValue(true)
    const pending = await inspect()
    expect(pending).toMatchObject({
      drained: false,
      blockers: ['native feedback or queue removal'],
      shutdown: { nativeActions: true }
    })
    expect(Number(pending.deadline)).toBeGreaterThan(Date.now() + 300000)
    await peer.request({ method: 'tempad/runtime-gate', params: { closed: true } }, ResultSchema)
    await expect(
      peer.request({ method: 'tempad/runtime-stop', params: { pausedSessions: [] } }, ResultSchema)
    ).rejects.toThrow('not drained')
    native.mockReturnValue(false)
    const assets = vi.mocked(createAssetHttpServer).mock.results.at(-1)!.value
    Object.assign(assets, { pendingTransfers: 1 })
    expect(await inspect()).toMatchObject({
      drained: false,
      blockers: ['asset transfers'],
      shutdown: { assetTransfers: 1 }
    })
    Object.assign(assets, { pendingTransfers: 0 })
    expect(await inspect()).toMatchObject({ drained: true })
    await peer.request(
      { method: 'tempad/runtime-retain', params: { retained: true } },
      ResultSchema
    )
    expect(await inspect()).toMatchObject({ shutdown: { retained: true } })
    await peer.request(
      { method: 'tempad/runtime-retain', params: { retained: false } },
      ResultSchema
    )
  } finally {
    await peer.close()
  }
})

it('requires initialized clients for automatic switches and records activity between inspections', async () => {
  let now = 0
  vi.spyOn(performance, 'now').mockImplementation(() => now)
  const { startHub } = await loadRuntime()
  await startHub({ prototype: { secret: 'isolated' } })
  const socket = connect(fixture.socketPath)
  consumerSockets.push(socket)
  await once(socket, 'connect')
  const peer = new ControlPeer()
  await peer.connect(new SocketTransport(socket))
  const clients: Client[] = []
  try {
    const grant = await peer.request(
      { method: 'tempad/runtime-acquire', params: { secret: 'isolated', versions: [2] } },
      LeaseSchema
    )
    const inspect = () => peer.request({ method: 'tempad/runtime-inspect' }, ResultSchema)
    const attach = async (name: string) => {
      const sessionId = randomUUID()
      const token = randomUUID()
      await peer.request(
        {
          method: 'tempad/runtime-register',
          params: { sessionId, token, context: captureHostContext({}), versions: [2] }
        },
        ResultSchema
      )
      expect(await inspect()).toMatchObject({ shutdown: { pendingConnections: 1 } })
      const data = connect(fixture.socketPath)
      consumerSockets.push(data)
      await once(data, 'connect')
      const attached = once(data, 'data')
      data.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tempad/runtime-attach',
          params: { sessionId, token }
        }) + '\n'
      )
      await attached
      expect(await inspect()).toMatchObject({
        shutdown: {
          pendingConnections: 0,
          consumers: clients.filter((client) => client.transport).length + 1,
          waitingForFirstConsumer: false
        }
      })
      expect((await inspect()).autoBlockers).not.toEqual([])
      const client = new Client({ name, version: '1' })
      clients.push(client)
      await client.connect(
        new RuntimeDataTransport(new SocketTransport(data), {
          generation: () => grant.generation,
          admit: () => true,
          role: 'edge'
        })
      )
      return client
    }
    expect((await inspect()).autoBlockers).not.toEqual([])
    const codex = await attach('codex-mcp-client')
    now = 6000
    expect(await inspect()).toMatchObject({ drained: true, autoBlockers: [], idleForMs: 6000 })
    // A complete call between two inspections still restarts the quiet interval.
    await codex.callTool({ name: 'list_design_sessions', arguments: {} })
    expect(await inspect()).toMatchObject({ drained: true, autoBlockers: [], idleForMs: 0 })
    now = 7000
    const assetOptions = vi.mocked(createAssetHttpServer).mock.calls.at(-1)![1]!
    assetOptions.onActivity?.()
    now = 7500
    expect((await inspect()).idleForMs).toBe(500)
    // Reading status and changing the gate do not themselves count as activity.
    await peer.request({ method: 'tempad/runtime-gate', params: { closed: true } }, ResultSchema)
    expect((await inspect()).idleForMs).toBe(500)
    await peer.request({ method: 'tempad/runtime-gate', params: { closed: false } }, ResultSchema)

    const unknown = await attach('unknown-host')
    expect((await inspect()).autoBlockers).toEqual([])
    await unknown.close()
    await vi.waitFor(async () => expect((await inspect()).autoBlockers).toEqual([]))
    const claude = await attach('claude-code')
    expect(await inspect()).toMatchObject({ drained: true })
    expect((await inspect()).autoBlockers).not.toEqual([])
    await claude.notification({
      method: 'notifications/tempad/client-event',
      params: { event: 'connect', kind: 'claude', sessionId: 'verified-session' }
    })
    const hook = {
      version: 1,
      kind: 'claude',
      sessionId: 'verified-session',
      event: 'PreToolUse',
      invocationId: randomUUID()
    }
    await peer.request(
      {
        method: 'tempad/runtime-hook',
        params: { input: hook, admittedHubId: grant.hubId }
      },
      ResultSchema
    )
    await claude.callTool({ name: 'list_design_sessions', arguments: {} })
    expect((await inspect()).blockers).toContain('Claude binding without receipt/retry hooks')
    expect((await inspect()).autoBlockers).not.toEqual([])
    await peer.request(
      {
        method: 'tempad/runtime-hook',
        params: {
          input: {
            ...hook,
            version: 2,
            invocationId: randomUUID(),
            issuedAt: Date.now(),
            profile: { kind: 'release' }
          },
          admittedHubId: grant.hubId
        }
      },
      ResultSchema
    )
    expect(await inspect()).toMatchObject({ drained: true, autoBlockers: [] })
    await claude.close()
    await vi.waitFor(async () => expect((await inspect()).autoBlockers).toEqual([]))
    // Expire the control lease between transport admission and SDK dispatch.
    // A frame already accepted by the Hub is allowed to finish once.
    const extension = connectExtension()
    for (const call of [
      { name: 'list_design_sessions', arguments: {} },
      { name: 'get_structure', arguments: {} },
      { name: 'apply_canvas', arguments: { mode: 'create', markup: '<div></div>' } }
    ]) {
      const admits = HubControl.prototype.admits
      const admission = vi.spyOn(HubControl.prototype, 'admits').mockImplementationOnce(function (
        this: HubControl,
        ...args
      ) {
        const accepted = admits.apply(this, args)
        now = 600_000
        return accepted
      })
      try {
        const before = extension.calls.length
        const proxied = call.name !== 'list_design_sessions'
        const result = codex.callTool(call)
        if (proxied) {
          const dispatched = await extension.call(before)
          expect(dispatched.payload.name).toBe(call.name)
          extension.send({
            type: 'toolResult',
            id: dispatched.id,
            error: { message: 'Fixture completed' }
          })
          expect(JSON.stringify(await result)).toContain('Fixture completed')
        } else {
          expect((await result).isError).not.toBe(true)
        }
        await expect(codex.callTool(call)).rejects.toMatchObject({
          code: -32001,
          data: { dispatched: false }
        })
        expect(extension.calls).toHaveLength(before + (proxied ? 1 : 0))
      } finally {
        admission.mockRestore()
        now = 7500
      }
    }
    // An inherited Codex environment cannot overrule a pending Claude identity.
    await codex.notification({
      method: 'notifications/tempad/client-event',
      params: { event: 'connect', kind: 'claude', sessionId: 'unverified-session' }
    })
    await codex.ping()
    expect((await inspect()).autoBlockers).toContain(
      'Claude connection requires verified receipt/retry hooks'
    )
  } finally {
    await Promise.all(clients.map((client) => client.close()))
    await peer.close()
  }
})

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(resolveStateDir).mockReturnValue(`${fixture.directory}/state`)
  vi.useFakeTimers()
  vi.stubEnv('TEMPAD_MCP_ASSET_TTL_MS', '0')
  previousSignals = new Map(
    (['SIGINT', 'SIGTERM'] as const).map((signal) => [signal, process.listeners(signal)])
  )
  previousBeforeExit = process.listeners('beforeExit')
  mkdirSync(`${fixture.directory}/assets`, { recursive: true })
  rmSync(`${fixture.directory}/state`, { recursive: true, force: true })
  writeFileSync(`${fixture.directory}/hub.lock`, '')
  assetStart.mockResolvedValue()
  vi.mocked(createAssetHttpServer).mockReturnValue({
    start: assetStart,
    stop: assetStop,
    importImage,
    pendingTransfers: 0,
    getBaseUrl: () => 'http://127.0.0.1:0'
  } as ReturnType<typeof createAssetHttpServer>)
  websocket = new WebSocketServer({ noServer: true })
  vi.spyOn(websocket, 'close')
  vi.mocked(startExtensionWebSocketServer).mockResolvedValue({
    server: websocket,
    port: 6220
  })
})

async function stopRuntime() {
  for (const socket of consumerSockets.splice(0)) socket.destroy()
  // Also stop a successfully started Hub when an assertion fails before the test's
  // explicit shutdown, so lock ownership and listeners cannot leak into the next test.
  const shutdown = process
    .listeners('SIGTERM')
    .find((listener) => !previousSignals.get('SIGTERM')!.includes(listener))
  if (shutdown) {
    shutdown('SIGTERM')
    await vi.waitFor(() => expect(existsSync(`${fixture.directory}/hub.lock.lock`)).toBe(false))
  }
  for (const listener of process.listeners('beforeExit')) {
    if (!previousBeforeExit.includes(listener)) process.removeListener('beforeExit', listener)
  }
  // The in-process fixture does not exit; release locks normally owned until
  // process exit only after its clients and shutdown callbacks are stopped.
  for (const directory of ['assets', 'state'])
    await lockfile
      .unlock(`${fixture.directory}/${directory}`, {
        lockfilePath: `${fixture.directory}/${directory}/.tempad-hub-writer.lock`
      })
      .catch(() => {})
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    for (const listener of process.listeners(signal)) {
      if (!previousSignals.get(signal)?.includes(listener)) process.removeListener(signal, listener)
    }
  }
  netServer ??= vi.mocked(createServer).mock.results.at(-1)?.value as Server | undefined
  if (netServer?.listening) await new Promise<void>((resolve) => netServer!.close(() => resolve()))
  netServer = undefined
  if (!vi.mocked(websocket.close).mock.calls.length) websocket.close()
  vi.clearAllTimers()
}

afterEach(async () => {
  await stopRuntime()
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

afterAll(() => rmSync(fixture.directory, { recursive: true, force: true }))

describe('Hub runtime module', () => {
  it('rejects raw hooks on the managed Hub endpoint before lifecycle effects', async () => {
    const { startHub } = await loadRuntime()
    await startHub({ prototype: { secret: 'isolated' } })
    const hook = vi.spyOn(AgentClients.prototype, 'clientHook')
    const socket = connect(fixture.socketPath)
    consumerSockets.push(socket)
    await once(socket, 'connect')
    const closed = once(socket, 'close')
    socket.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tempad/client-hook',
        params: {
          version: 1,
          kind: 'claude',
          sessionId: 'session',
          event: 'UserPromptSubmit',
          invocationId: '00000000-0000-4000-8000-000000000001'
        }
      }) + '\n'
    )
    await closed
    expect(hook).not.toHaveBeenCalled()
    expect(assetStop).not.toHaveBeenCalled()
  })

  it('receives private CLI contexts before initialize and persists only the task owner context', async () => {
    const context = captureHostContext({
      HOME: `${fixture.directory}/host-a`,
      TMPDIR: fixture.directory
    })
    const other = captureHostContext({
      HOME: `${fixture.directory}/host-b`,
      TMPDIR: fixture.directory
    })
    const available = vi.spyOn(CodexAppFeedback.prototype, 'available').mockResolvedValue(true)
    vi.spyOn(CodexAppLifecycle.prototype, 'watch').mockImplementation(() => {})
    const attach = vi.spyOn(DesignTasks.prototype, 'attachClient')
    const { startHub } = await loadRuntime()
    await startHub()
    const extension = connectExtension()
    const first = await connectConsumer(true, 'codex', context)
    const second = await connectConsumer(true, 'codex', other)
    const _meta = { 'x-codex-turn-metadata': { thread_id: 'same-thread', turn_id: 'turn' } }
    first.send({
      id: 1,
      method: 'tools/call',
      params: {
        name: 'manage_design_task',
        arguments: {
          action: 'begin',
          title: 'Context',
          requestId: '00000000-0000-4000-8000-000000000004'
        },
        _meta
      }
    })
    const binding = await extension.call(0)
    extension.send({ type: 'toolResult', id: binding.id, payload: binding.payload.args })
    const result = await first.reply(1)
    expect(result.result?.isError).not.toBe(true)
    expect(available).toHaveBeenCalledWith(expect.objectContaining({ hostContext: context }))
    // Host filesystem paths never cross the public MCP or extension contract.
    expect(JSON.stringify(result)).not.toContain(context.home)
    expect(JSON.stringify(binding)).not.toContain(context.home)
    first.socket.destroy()
    await once(first.socket, 'close')
    second.send({
      id: 1,
      method: 'tools/call',
      params: { name: 'list_design_sessions', arguments: {}, _meta }
    })
    expect((await second.reply(1)).result?.isError).not.toBe(true)
    expect(attach).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({ sessionId: 'same-thread' }),
      undefined,
      other
    )
    expect(
      new DesignTaskStore(`${fixture.directory}/state/design-tasks.json`).load()?.records[0]
        ?.hostContext
    ).toEqual(context)
  })

  it('deduplicates a shared state and asset directory', async () => {
    vi.mocked(resolveStateDir).mockReturnValue(`${fixture.directory}/assets`)
    const { startHub } = await loadRuntime()
    await startHub()
    expect(createAssetStore).toHaveBeenCalledOnce()
    expect(existsSync(`${fixture.directory}/assets/.tempad-hub-writer.lock`)).toBe(true)
  })

  it.each(['assets', 'state'])(
    'rejects an existing %s writer before touching stores and releases partial locks',
    async (directory) => {
      const path = `${fixture.directory}/${directory}`
      mkdirSync(path, { recursive: true, mode: 0o755 })
      const release = await lockfile.lock(path, { lockfilePath: `${path}/.tempad-hub-writer.lock` })
      const restore = vi.spyOn(DesignTasks.prototype, 'restore')
      const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
        throw new Error('test exit')
      })
      try {
        const { startHub } = await loadRuntime()
        await expect(startHub()).rejects.toThrow('test exit')
        expect(exit).toHaveBeenCalledWith(1)
        expect(createAssetStore).not.toHaveBeenCalled()
        expect(restore).not.toHaveBeenCalled()
        expect(existsSync(`${fixture.directory}/hub.lock.lock`)).toBe(false)
        if (directory === 'state')
          expect(existsSync(`${fixture.directory}/assets/.tempad-hub-writer.lock`)).toBe(false)
      } finally {
        await release()
      }
    }
  )

  it('advertises only the supported tools and rejects retired asset/token tool calls', async () => {
    const { startHub } = await loadRuntime()
    await startHub()
    const consumer = await connectConsumer()
    consumer.send({ id: 1, method: 'tools/list' })
    expect((await consumer.reply(1)).result?.tools?.map(({ name }) => name)).toEqual([
      'get_design_task',
      'list_design_sessions',
      'manage_design_task',
      'set_design_anchor',
      'get_code',
      'get_design_system',
      'apply_canvas',
      'get_screenshot',
      'get_structure',
      'upload_asset'
    ])
    for (const [index, name] of ['get_assets', 'get_token_defs'].entries()) {
      const id = index + 2
      consumer.send({ id, method: 'tools/call', params: { name, arguments: {} } })
      expect(await consumer.reply(id)).toMatchObject({ result: { isError: true } })
    }
  })

  it('handles a standalone lifecycle hook without registering tools or shutting down the Hub', async () => {
    const { startHub } = await loadRuntime()
    await startHub()
    const socket = connect(fixture.socketPath)
    consumerSockets.push(socket)
    await once(socket, 'connect')
    const response = once(socket, 'data')
    socket.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tempad/client-hook',
        params: {
          version: 1,
          kind: 'claude',
          sessionId: 'fixture-session',
          event: 'PreToolUse',
          invocationId: 'd50ec516-a8d9-4ddc-abd9-b24d5857fcfe'
        }
      }) + '\n'
    )
    expect(JSON.parse(String((await response)[0]))).toEqual({ jsonrpc: '2.0', id: 1, result: {} })
    socket.destroy()
    await once(socket, 'close')
    expect(log.debug).not.toHaveBeenCalledWith(expect.anything(), 'Registered tools.')
    expect(log.info).not.toHaveBeenCalledWith('Consumer connected. Total: 1')
    expect(assetStop).not.toHaveBeenCalled()
    const consumer = await connectConsumer(true)
    consumer.send({
      id: 1,
      method: 'tools/call',
      params: { name: 'list_design_sessions', arguments: {} }
    })
    expect((await consumer.reply(1)).result?.isError).not.toBe(true)
    expect(log.info).toHaveBeenCalledWith('Consumer connected. Total: 1')
  })

  it.each(['idle', 'malformed', 'oversized'] as const)(
    'closes a %s first frame without creating a consumer',
    async (kind) => {
      const { startHub } = await loadRuntime()
      await startHub()
      const socket = connect(fixture.socketPath)
      consumerSockets.push(socket)
      await once(socket, 'connect')
      const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()))
      socket.on('error', () => {})
      if (kind === 'malformed') socket.write('not-json\n')
      else if (kind === 'oversized') socket.write(Buffer.alloc(10 * 1024 * 1024 + 1, 32))
      else await vi.advanceTimersByTimeAsync(5000)
      await closed
      expect(log.debug).not.toHaveBeenCalledWith(expect.anything(), 'Registered tools.')
      expect(assetStop).not.toHaveBeenCalled()
    }
  )

  it('buffers a fragmented first frame once and preserves split UTF-8 and following frames', async () => {
    const { startHub } = await loadRuntime()
    await startHub()
    const server = vi.mocked(createServer).mock.results.at(-1)!.value as Server
    const accepted = once(server, 'connection')
    const socket = connect(fixture.socketPath)
    consumerSockets.push(socket)
    const [incoming] = (await accepted) as [Socket]
    const replies: { id: number; result?: unknown }[] = []
    let received = ''
    socket.on('data', (chunk) => {
      received += String(chunk)
      let newline: number
      while ((newline = received.indexOf('\n')) !== -1) {
        replies.push(JSON.parse(received.slice(0, newline)))
        received = received.slice(newline + 1)
      }
    })
    const frames = Buffer.from(
      [
        {
          jsonrpc: '2.0',
          id: 0,
          method: 'initialize',
          params: {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: { name: '审阅', version: '1' }
          }
        },
        { jsonrpc: '2.0', id: 1, method: 'ping' }
      ]
        .map((frame) => JSON.stringify(frame) + '\n')
        .join('')
    )
    const split = frames.indexOf('审') + 1
    const fragments = [
      ...Array.from({ length: 64 }, () => Buffer.alloc(1024, 32)),
      frames.subarray(0, split),
      frames.subarray(split)
    ]
    const concat = vi.spyOn(Buffer, 'concat')
    // Deliver deterministic fragments at the real socket boundary; TCP/pipe
    // coalescing must not decide whether repeated-copy regressions are covered.
    for (const fragment of fragments) incoming.emit('data', fragment)
    const copied = concat.mock.calls.reduce(
      (sum, [buffers]) => sum + buffers.reduce((bytes, buffer) => bytes + buffer.length, 0),
      0
    )
    concat.mockRestore()
    expect(copied).toBeLessThanOrEqual(
      fragments.reduce((bytes, buffer) => bytes + buffer.length, 0)
    )
    await vi.waitFor(() => expect(replies.map(({ id }) => id)).toEqual([0, 1]))
    expect(replies.every((reply) => reply.result !== undefined)).toBe(true)
    expect(log.info).toHaveBeenCalledWith('Consumer connected. Total: 1')
  })

  it('rejects invalid hook parameters before lifecycle effects and does not allow hook transport promotion', async () => {
    const { startHub } = await loadRuntime()
    await startHub()
    const hook = vi.spyOn(AgentClients.prototype, 'clientHook')
    const socket = connect(fixture.socketPath)
    consumerSockets.push(socket)
    await once(socket, 'connect')
    const response = once(socket, 'data')
    socket.write(
      [
        { jsonrpc: '2.0', id: 0, method: 'tempad/client-hook', params: {} },
        { jsonrpc: '2.0', id: 1, method: 'tools/list' }
      ]
        .map((message) => JSON.stringify(message))
        .join('\n') + '\n'
    )
    expect(JSON.parse(String((await response)[0]))).toEqual({
      jsonrpc: '2.0',
      id: 0,
      error: { code: -32602, message: 'Invalid lifecycle hook parameters.' }
    })
    await once(socket, 'close')
    expect(hook).not.toHaveBeenCalled()
    expect(log.debug).not.toHaveBeenCalledWith(expect.anything(), 'Registered tools.')
    expect(assetStop).not.toHaveBeenCalled()
  })

  it('keeps extension registration, hello and state broadcasts working after diagnostic identity IO failures', async () => {
    const { startHub } = await loadRuntime()
    await startHub()
    const failure = Object.assign(new Error('Identity write failed'), { code: 'EIO' })
    vi.mocked(writeHubRuntimeIdentity).mockImplementation(() => {
      throw failure
    })
    try {
      const extension = connectExtension()
      const consumer = await connectConsumer()
      consumer.send({
        id: 1,
        method: 'tools/call',
        params: { name: 'get_structure', arguments: {} }
      })
      const call = await extension.call(0)
      extension.send({ type: 'toolResult', id: call.id, payload: { roots: [] } })
      expect(await consumer.reply(1)).toMatchObject({
        result: { structuredContent: { roots: [] } }
      })
      expect(log.warn).toHaveBeenCalledWith(
        { error: failure },
        'Could not update Hub runtime identity.'
      )
    } finally {
      const actual =
        await vi.importActual<typeof import('../src/runtime-identity')>('../src/runtime-identity')
      vi.mocked(writeHubRuntimeIdentity).mockImplementation(actual.writeHubRuntimeIdentity)
    }
  })

  it('continues shutdown through failed asset flush and identity cleanup', async () => {
    const { startHub } = await loadRuntime()
    await startHub()
    netServer = vi.mocked(createServer).mock.results[0]!.value as Server
    const failure = Object.assign(new Error('Storage IO failed'), { code: 'EIO' })
    const store = vi.mocked(createAssetStore).mock.results[0]!.value as ReturnType<
      typeof createAssetStore
    >
    vi.spyOn(store, 'flush').mockImplementation(() => {
      throw failure
    })
    vi.mocked(removeHubRuntimeIdentityIfOwned).mockImplementationOnce(() => {
      throw failure
    })
    const shutdown = process
      .listeners('SIGTERM')
      .find((listener) => !previousSignals.get('SIGTERM')!.includes(listener))!
    try {
      expect(() => shutdown('SIGTERM')).not.toThrow()
      await vi.waitFor(() => expect(existsSync(`${fixture.directory}/hub.lock.lock`)).toBe(false))
      expect(netServer.listening).toBe(false)
      expect(assetStop).toHaveBeenCalledOnce()
      expect(websocket.close).toHaveBeenCalledOnce()
      expect(log.warn).toHaveBeenCalledWith(
        { error: failure },
        'Could not flush assets during shutdown.'
      )
      expect(log.warn).toHaveBeenCalledWith(
        { error: failure },
        'Could not remove Hub runtime identity.'
      )
    } finally {
      // Also clean the isolated lock when exercising the old, throwing shutdown.
      rmSync(`${fixture.directory}/hub.lock.lock`, { recursive: true, force: true })
      vi.mocked(removeHubRuntimeIdentityIfOwned)
        .mockReset()
        .mockImplementation(
          (
            await vi.importActual<typeof import('../src/runtime-identity')>(
              '../src/runtime-identity'
            )
          ).removeHubRuntimeIdentityIfOwned
        )
    }
  })

  it('still fails closed and releases ownership when initial identity publication fails', async () => {
    const failure = Object.assign(new Error('Initial identity denied'), { code: 'EACCES' })
    vi.mocked(writeHubRuntimeIdentity).mockImplementationOnce(() => {
      throw failure
    })
    vi.mocked(removeHubRuntimeIdentityIfOwned).mockImplementationOnce(() => {
      throw failure
    })
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('test exit')
    })
    const { startHub } = await loadRuntime()
    await expect(startHub()).rejects.toThrow('test exit')
    expect(exit).toHaveBeenCalledWith(1)
    expect(assetStart).not.toHaveBeenCalled()
    expect(startExtensionWebSocketServer).not.toHaveBeenCalled()
    expect(existsSync(`${fixture.directory}/hub.lock.lock`)).toBe(false)
  })

  it.each([false, true])(
    'pushes Claude binding and clear only to an opted-in CLI (subscribe=%s)',
    async (subscribe) => {
      const { startHub } = await loadRuntime()
      await startHub()
      const extension = connectExtension()
      const consumer = await connectConsumer(true, 'claude-code')
      if (subscribe) consumer.send({ method: 'notifications/tempad/subscribe-client-binding' })
      consumer.send({
        id: 1,
        method: 'tools/call',
        params: {
          name: 'manage_design_task',
          arguments: {
            action: 'begin',
            title: 'Reconnect fixture',
            requestId: '00000000-0000-4000-8000-000000000008'
          }
        }
      })
      const bind = await extension.call(0)
      const task = bind.payload.args as DesignTask
      extension.send({ type: 'toolResult', id: bind.id, payload: task })
      expect((await consumer.reply(1)).result?.isError).not.toBe(true)
      consumer.send({
        id: 2,
        method: 'tempad/client-hook',
        params: {
          version: 1,
          kind: 'claude',
          event: 'PostToolUse',
          sessionId: 'claude-session',
          taskId: task.taskId,
          invocationId: '00000000-0000-4000-8000-000000000009'
        }
      })
      await consumer.reply(2)
      expect(consumer.bindingUpdates).toEqual(
        subscribe ? [{ kind: 'claude', sessionId: 'claude-session' }] : []
      )
      consumer.send({
        id: 3,
        method: 'tempad/client-hook',
        params: {
          version: 1,
          kind: 'claude',
          event: 'SessionEnd',
          sessionId: 'claude-session',
          invocationId: '00000000-0000-4000-8000-000000000010'
        }
      })
      await consumer.reply(3)
      expect(consumer.bindingUpdates).toEqual(
        subscribe ? [{ kind: 'claude', sessionId: 'claude-session' }, { kind: 'claude' }] : []
      )
    }
  )

  it('requires a recovered generation acknowledgment through the public begin tool', async () => {
    const generation = '00000000-0000-4000-8000-000000000001'
    mkdirSync(`${fixture.directory}/state`, { recursive: true })
    writeFileSync(
      `${fixture.directory}/state/design-tasks.json`,
      JSON.stringify({
        revision: 0,
        current: {},
        records: [{ recoveryGeneration: generation }]
      })
    )
    const { startHub } = await loadRuntime()
    await startHub()
    const extension = connectExtension()
    const consumer = await connectConsumer()
    const args = {
      action: 'begin',
      title: 'Fresh after recovery',
      requestId: '00000000-0000-4000-8000-000000000002'
    }
    const send = (id: number, arguments_: object) =>
      consumer.send({
        id,
        method: 'tools/call',
        params: { name: 'manage_design_task', arguments: arguments_ }
      })
    send(1, args)
    expect(await consumer.reply(1)).toMatchObject({
      result: {
        isError: true,
        content: [{ text: expect.stringContaining(generation) }],
        _meta: { code: 'DESIGN_TASK_INACTIVE', recoveryGeneration: generation }
      }
    })
    expect(extension.calls).toHaveLength(0)
    const fresh = {
      ...args,
      requestId: '00000000-0000-4000-8000-000000000003',
      recoveryGeneration: generation
    }
    send(2, fresh)
    await vi.waitFor(() => expect(extension.calls.length || consumer.replies.has(2)).toBeTruthy(), {
      interval: 1
    })
    expect(extension.calls).toHaveLength(1)
    const binding = extension.calls[0]!
    expect(binding.payload.args).toMatchObject({ status: 'active', needsRead: true })
    extension.send({ type: 'toolResult', id: binding.id, payload: binding.payload.args })
    expect((await consumer.reply(2)).result?.isError).not.toBe(true)
    for (const [id, recoveryGeneration] of [
      [3, undefined],
      [4, '00000000-0000-4000-8000-000000000004']
    ] as const) {
      send(id, { ...fresh, recoveryGeneration })
      expect(await consumer.reply(id)).toMatchObject({
        result: {
          isError: true,
          content: [{ text: expect.stringContaining(generation) }],
          _meta: { recoveryGeneration: generation }
        }
      })
    }
    send(5, fresh)
    expect((await consumer.reply(5)).result).toEqual((await consumer.reply(2)).result)
    expect(extension.calls).toHaveLength(1)
  })

  it.each([15, 16])(
    'negotiates same-tab reviews for two independent clients on protocol %i',
    async (protocol) => {
      const { startHub } = await loadRuntime()
      await startHub()
      const extension = connectExtension(false, protocol)
      const clients = [await connectConsumer(), await connectConsumer()]
      const ids: string[] = []
      for (const [index, client] of clients.entries()) {
        client.send({
          id: 1,
          method: 'tools/call',
          params: {
            name: 'manage_design_task',
            arguments: {
              action: 'begin',
              title: 'Design ' + index,
              requestId: `00000000-0000-4000-8000-00000000001${index}`
            }
          }
        })
        if (index === 1 && protocol === 15) {
          expect(JSON.stringify(await client.reply(1))).toContain('DESIGN_TASK_BUSY')
          expect(extension.calls).toHaveLength(1)
          return
        }
        const binding = await extension.call(index)
        const task = binding.payload.args as DesignTask
        ids.push(task.taskId)
        extension.send({ type: 'toolResult', id: binding.id, payload: task })
        expect(await client.reply(1)).toMatchObject({
          result: { structuredContent: { taskId: task.taskId } }
        })
      }
      const updates = extension.peer.send.mock.calls.map(([data]) => JSON.parse(data))
      expect(updates).toContainEqual(
        expect.objectContaining({
          type: 'designTaskState',
          task: expect.objectContaining({ taskId: ids[1] }),
          peerIds: [ids[0]]
        })
      )
      for (const [index, client] of clients.entries()) {
        client.send({
          id: 2,
          method: 'tools/call',
          params: {
            name: 'manage_design_task',
            arguments: {
              action: index ? 'complete' : 'cancel',
              taskId: ids[index],
              epoch: 0
            }
          }
        })
        expect(await client.reply(2)).toMatchObject({
          result: { structuredContent: { status: index ? 'completed' : 'cancelled' } }
        })
      }
    }
  )

  it('distinguishes begin content conflicts without changing the original task or its Stop fence', async () => {
    const { startHub } = await loadRuntime()
    await startHub()
    const extension = connectExtension()
    const consumer = await connectConsumer()
    const args = {
      action: 'begin',
      title: 'Original task',
      requestId: '00000000-0000-4000-8000-000000000011'
    }
    const send = (id: number, arguments_: object) =>
      consumer.send({
        id,
        method: 'tools/call',
        params: { name: 'manage_design_task', arguments: arguments_ }
      })
    send(1, args)
    const binding = await extension.call(0)
    const task = binding.payload.args as DesignTask
    extension.send({ type: 'toolResult', id: binding.id, payload: task })
    const original = (await consumer.reply(1)).result
    for (const [index, change] of [
      { title: 'Different title' },
      { sessionId: 'another-session' }
    ].entries()) {
      const id = index + 2
      send(id, { ...args, ...change })
      expect(await consumer.reply(id)).toMatchObject({
        result: {
          isError: true,
          content: [{ text: expect.stringContaining('[REQUEST_ID_CONFLICT]') }]
        }
      })
    }
    send(4, { ...args, sessionId: task.target.sessionId })
    expect((await consumer.reply(4)).result).toEqual(original)
    expect(extension.calls).toHaveLength(1)
    send(5, { action: 'cancel', taskId: task.taskId, epoch: task.epoch ?? 0 })
    const cancelled = (await consumer.reply(5)).result
    expect(cancelled).toMatchObject({ structuredContent: { status: 'cancelled' } })
    send(6, args)
    expect((await consumer.reply(6)).result).toEqual(cancelled)
    send(7, { action: 'resume', taskId: task.taskId, epoch: task.epoch ?? 0 })
    expect(await consumer.reply(7)).toMatchObject({
      result: {
        isError: true,
        content: [{ text: expect.stringContaining('[DESIGN_TASK_INACTIVE]') }]
      }
    })
    expect(extension.calls).toHaveLength(1)
  })

  it('captures a new completion after resume, required reread and a zero-mutation write', async () => {
    const { startHub } = await loadRuntime()
    await startHub()
    const extension = connectExtension()
    const consumer = await connectConsumer()
    const send = (id: number, name: string, args: object) =>
      consumer.send({ id, method: 'tools/call', params: { name, arguments: args } })
    send(1, 'manage_design_task', {
      action: 'begin',
      title: 'Repeated review',
      requestId: '00000000-0000-4000-8000-000000000004'
    })
    const binding = await extension.call(0)
    const task = binding.payload.args as DesignTask
    extension.send({ type: 'toolResult', id: binding.id, payload: task })
    expect((await consumer.reply(1)).result?.isError).not.toBe(true)
    send(2, 'manage_design_task', {
      action: 'complete',
      taskId: task.taskId,
      epoch: 0,
      summary: 'First summary'
    })
    const first = ((await consumer.reply(2)).result as { structuredContent: DesignTask })
      .structuredContent
    expect(first.result?.summary).toBe('First summary')
    send(3, 'manage_design_task', { action: 'resume', taskId: task.taskId, epoch: 0 })
    const resumed = await extension.call(1)
    extension.send({ type: 'toolResult', id: resumed.id, payload: resumed.payload.args })
    expect(await consumer.reply(3)).toMatchObject({
      result: { structuredContent: { epoch: 1, needsRead: true } }
    })
    const write = {
      mode: 'update',
      targetNodeId: 'root-a',
      markup: '<div class="w-10 h-10"></div>',
      taskId: task.taskId,
      taskEpoch: 1
    }
    send(4, 'apply_canvas', write)
    const blocked = await consumer.reply(4)
    expect(blocked.result?.isError).toBe(true)
    expect(JSON.stringify(blocked)).toContain('The resumed task has not confirmed')
    expect(JSON.stringify(blocked).match(/get_structure/g)).toHaveLength(2)
    expect(JSON.stringify(blocked).match(/Canvas writes still require readback/g)).toHaveLength(1)
    expect(extension.calls).toHaveLength(2)
    for (const [index, outcome] of [
      { payload: { roots: [] } },
      { error: { code: 'NODE_NOT_VISIBLE', message: 'Node was removed.' } }
    ].entries()) {
      send(50 + index, 'get_structure', { taskId: task.taskId, taskEpoch: 1 })
      const emptyRead = await extension.call(2 + index)
      extension.send({ type: 'toolResult', id: emptyRead.id, ...outcome })
      expect(JSON.stringify(await consumer.reply(50 + index))).toContain(
        'Canvas writes still require readback'
      )
    }
    send(5, 'get_structure', { taskId: task.taskId, taskEpoch: 1 })
    const read = await extension.call(4)
    extension.send({ type: 'toolResult', id: read.id, payload: structure })
    expect((await consumer.reply(5)).result?.isError).not.toBe(true)
    send(6, 'apply_canvas', write)
    const update = await extension.call(5)
    extension.send({
      type: 'toolResult',
      id: update.id,
      payload: {
        rootNodeId: 'root-a',
        nodeIdsByKey: {},
        createdNodeIds: [],
        updatedNodeIds: [],
        removedNodeIds: [],
        mutationCount: 0,
        verification: { status: 'passed', nodesChecked: 1, referencesChecked: 0, warnings: [] }
      }
    })
    expect((await consumer.reply(6)).result?.isError).not.toBe(true)
    vi.setSystemTime(first.result!.capturedAt + 1000)
    send(7, 'manage_design_task', {
      action: 'complete',
      taskId: task.taskId,
      epoch: 1,
      summary: 'Corrected summary'
    })
    const final = ((await consumer.reply(7)).result as { structuredContent: DesignTask })
      .structuredContent
    expect(final.result).toEqual({
      nodeIds: ['root-a'],
      summary: 'Corrected summary',
      capturedAt: expect.any(Number)
    })
    expect(final.result!.capturedAt).toBeGreaterThan(first.result!.capturedAt)
    send(8, 'manage_design_task', {
      action: 'complete',
      taskId: task.taskId,
      epoch: 1,
      summary: 'Retry summary'
    })
    expect(await consumer.reply(8)).toMatchObject({
      result: { structuredContent: { result: final.result } }
    })
  })

  it.each([1, 0, ''])(
    'does not dispatch an upload cancelled before its local handler starts (ID %j)',
    async (requestId) => {
      const { startHub } = await loadRuntime()
      await startHub()
      const consumer = await connectConsumer()
      consumer.socket.write(
        [
          {
            jsonrpc: '2.0',
            id: requestId,
            method: 'tools/call',
            params: {
              name: 'upload_asset',
              arguments: { dataUrl: 'data:image/png;base64,aGVsbG8=' }
            }
          },
          { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId } }
        ]
          .map((message) => JSON.stringify(message))
          .join('\n') + '\n'
      )
      consumer.send({
        id: 2,
        method: 'tools/call',
        params: { name: 'list_design_sessions', arguments: {} }
      })
      await consumer.reply(2)
      expect(importImage).not.toHaveBeenCalled()
      expect(consumer.replies.has(1)).toBe(false)
    }
  )

  it.each(['notification', 'disconnect'] as const)(
    'aborts an admitted local upload on consumer %s',
    async (cancellation) => {
      const cancelled = vi.fn()
      importImage
        .mockImplementationOnce(
          (_url, signal) =>
            new Promise((_resolve, reject) => {
              signal.addEventListener(
                'abort',
                () => {
                  cancelled()
                  reject(signal.reason)
                },
                { once: true }
              )
            })
        )
        .mockResolvedValueOnce({ assetHash: 'a'.repeat(64), mimeType: 'image/png', size: 5 })
      const { startHub } = await loadRuntime()
      await startHub()
      const consumer = await connectConsumer()
      const survivor = cancellation === 'disconnect' ? await connectConsumer() : consumer
      const params = {
        name: 'upload_asset',
        arguments: { dataUrl: 'data:image/png;base64,aGVsbG8=' }
      }
      consumer.send({ id: 1, method: 'tools/call', params })
      await vi.waitFor(() => expect(importImage).toHaveBeenCalledOnce(), { interval: 1 })
      if (cancellation === 'notification')
        consumer.send({ method: 'notifications/cancelled', params: { requestId: 1 } })
      else consumer.socket.destroy()
      await vi.waitFor(() => expect(cancelled).toHaveBeenCalledOnce(), { interval: 1 })
      expect(consumer.replies.has(1)).toBe(false)
      survivor.send({ id: 2, method: 'tools/call', params })
      expect((await survivor.reply(2)).result?.isError).not.toBe(true)
    }
  )

  it.each(['begin', 'resume'] as const)(
    'does not mutate task state when %s is cancelled during client discovery',
    async (action) => {
      const { startHub } = await loadRuntime()
      await startHub()
      const extension = connectExtension()
      const consumer = await connectConsumer()
      const beginArgs = {
        action: 'begin',
        title: 'Cancellation fixture',
        requestId: '00000000-0000-4000-8000-000000000001'
      }
      let args: object = beginArgs
      if (action === 'resume') {
        consumer.send({
          id: 10,
          method: 'tools/call',
          params: { name: 'manage_design_task', arguments: beginArgs }
        })
        const binding = await extension.call(0)
        const task = binding.payload.args as DesignTask
        extension.send({ type: 'toolResult', id: binding.id, payload: task })
        await consumer.reply(10)
        args = { action: 'resume', taskId: task.taskId, epoch: task.epoch ?? 0 }
      }
      const gate = Promise.withResolvers<void>()
      const describe = AgentClients.prototype.describe
      const discovery = vi
        .spyOn(AgentClients.prototype, 'describe')
        .mockImplementationOnce(async function (this: AgentClients, ownerId) {
          const result = await describe.call(this, ownerId)
          await gate.promise
          return result
        })
      const begin = vi.spyOn(DesignTasks.prototype, 'begin')
      const resume = vi.spyOn(DesignTasks.prototype, 'resume')
      consumer.send({
        id: 1,
        method: 'tools/call',
        params: { name: 'manage_design_task', arguments: args }
      })
      await vi.waitFor(() => expect(discovery).toHaveBeenCalled(), { interval: 1 })
      consumer.send({ method: 'notifications/cancelled', params: { requestId: 1 } })
      await vi.waitFor(
        () =>
          expect(log.error).toHaveBeenCalledWith(
            expect.objectContaining({ tool: 'manage_design_task' }),
            'Local tool invocation failed.'
          ),
        { interval: 1 }
      )
      gate.resolve()
      consumer.send({
        id: 2,
        method: 'tools/call',
        params: { name: 'list_design_sessions', arguments: {} }
      })
      await consumer.reply(2)
      expect(begin).not.toHaveBeenCalled()
      expect(resume).not.toHaveBeenCalled()
      expect(extension.calls).toHaveLength(action === 'begin' ? 0 : 1)
    }
  )

  it('finishes an already-dispatched task binding after cancellation and reuses its requestId', async () => {
    const { startHub } = await loadRuntime()
    await startHub()
    const extension = connectExtension()
    const consumer = await connectConsumer()
    const params = {
      name: 'manage_design_task',
      arguments: {
        action: 'begin',
        title: 'Binding fixture',
        requestId: '00000000-0000-4000-8000-000000000002'
      }
    }
    consumer.send({ id: 1, method: 'tools/call', params })
    const binding = await extension.call(0)
    expect(binding.payload.name).toBe('__begin_design')
    consumer.send({ method: 'notifications/cancelled', params: { requestId: 1 } })
    await vi.waitFor(
      () =>
        expect(log.error).toHaveBeenCalledWith(
          expect.objectContaining({ tool: 'manage_design_task' }),
          'Local tool invocation failed.'
        ),
      { interval: 1 }
    )
    extension.send({ type: 'toolResult', id: binding.id, payload: binding.payload.args })
    consumer.send({ id: 2, method: 'tools/call', params })
    const result = await consumer.reply(2)
    expect(result.result?.isError).not.toBe(true)
    expect(JSON.stringify(result)).toContain((binding.payload.args as DesignTask).taskId)
    expect(extension.calls).toHaveLength(1)
    expect(consumer.replies.has(1)).toBe(false)
  })

  it('observes a late binding rejection after consumer cancellation and records its actual interrupted state', async () => {
    const { startHub } = await loadRuntime()
    await startHub()
    const extension = connectExtension()
    const consumer = await connectConsumer()
    const stop = vi.spyOn(DesignTasks.prototype, 'stop')
    consumer.send({
      id: 1,
      method: 'tools/call',
      params: {
        name: 'manage_design_task',
        arguments: {
          action: 'begin',
          title: 'Failed binding',
          requestId: '00000000-0000-4000-8000-000000000003'
        }
      }
    })
    const binding = await extension.call(0)
    const taskId = (binding.payload.args as DesignTask).taskId
    consumer.send({ method: 'notifications/cancelled', params: { requestId: 1 } })
    await vi.waitFor(
      () =>
        expect(log.error).toHaveBeenCalledWith(
          expect.objectContaining({ tool: 'manage_design_task' }),
          'Local tool invocation failed.'
        ),
      { interval: 1 }
    )
    expect(stop).not.toHaveBeenCalled()
    extension.send({
      type: 'toolResult',
      id: binding.id,
      error: { message: 'Page refused binding' }
    })
    await vi.waitFor(() => expect(stop).toHaveBeenCalledWith(taskId, 'interrupted'), {
      interval: 1
    })
    consumer.send({
      id: 2,
      method: 'tools/call',
      params: { name: 'get_design_task', arguments: { taskId } }
    })
    expect(JSON.stringify(await consumer.reply(2))).toContain('interrupted')
  })

  it('can be imported without opening listeners or starting lifecycle timers', async () => {
    const interval = vi.spyOn(globalThis, 'setInterval')
    try {
      const runtime = await loadRuntime()
      expect(typeof runtime.startHub).toBe('function')
      expect(createServer).not.toHaveBeenCalled()
      expect(interval).not.toHaveBeenCalled()
    } finally {
      interval.mockRestore()
    }
  })

  it('starts in isolation and releases its identity, listeners and lock once on shutdown', async () => {
    const { startHub } = await loadRuntime()
    await startHub()
    netServer = vi.mocked(createServer).mock.results[0]!.value as Server
    expect(netServer.listening).toBe(true)
    expect(existsSync(`${fixture.directory}/hub.lock.lock`)).toBe(true)
    expect(existsSync(`${fixture.directory}/hub-runtime.json`)).toBe(true)
    const shutdown = process
      .listeners('SIGTERM')
      .find((listener) => !previousSignals.get('SIGTERM')!.includes(listener))!
    shutdown('SIGTERM')
    shutdown('SIGTERM')
    await vi.waitFor(() => expect(existsSync(`${fixture.directory}/hub.lock.lock`)).toBe(false))
    expect(netServer.listening).toBe(false)
    expect(existsSync(`${fixture.directory}/hub-runtime.json`)).toBe(false)
    expect(assetStop).toHaveBeenCalledTimes(1)
    expect(websocket.close).toHaveBeenCalledTimes(1)
  })

  it('flushes each beforeExit while retaining store ownership and tolerates flush failure', async () => {
    const { startHub } = await loadRuntime()
    await startHub()
    const store = vi.mocked(createAssetStore).mock.results[0]!.value as ReturnType<
      typeof createAssetStore
    >
    const flush = vi.spyOn(store, 'flush')
    const shutdown = process
      .listeners('SIGTERM')
      .find((listener) => !previousSignals.get('SIGTERM')!.includes(listener))!
    shutdown('SIGTERM')
    shutdown('SIGTERM')
    const listeners = process
      .listeners('beforeExit')
      .filter((listener) => !previousBeforeExit.includes(listener))
    expect(listeners).toHaveLength(1)
    const listener = listeners[0]!
    const invoke = process
      .rawListeners('beforeExit')
      .find((callback) => callback === listener || Reflect.get(callback, 'listener') === listener)!
    const failure = new Error('Final flush failed')
    flush.mockImplementationOnce(() => {
      throw failure
    })
    expect(() => invoke(0)).not.toThrow()
    expect(log.warn).toHaveBeenCalledWith(
      { error: failure },
      'Could not flush assets during shutdown.'
    )
    store.upsert({ hash: 'late', filePath: '/fixture/late.png', mimeType: 'image/png', size: 1 })
    invoke(0)
    expect(flush).toHaveBeenCalledTimes(3)
    expect(process.listeners('beforeExit')).toContain(listener)
    expect(existsSync(`${fixture.directory}/assets/.tempad-hub-writer.lock`)).toBe(true)
  })

  it('releases startup ownership when the asset listener fails before accepting consumers', async () => {
    assetStart.mockRejectedValueOnce(new Error('Asset listener unavailable'))
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('test exit')
    })
    const { startHub } = await loadRuntime()
    await expect(startHub()).rejects.toThrow('test exit')
    expect(exit).toHaveBeenCalledWith(1)
    expect(assetStop).toHaveBeenCalledTimes(1)
    expect(startExtensionWebSocketServer).not.toHaveBeenCalled()
    expect(existsSync(`${fixture.directory}/hub.lock.lock`)).toBe(false)
    expect(existsSync(`${fixture.directory}/hub-runtime.json`)).toBe(false)
    netServer = vi.mocked(createServer).mock.results[0]!.value as Server
    expect(netServer.listening).toBe(false)
    expect(process.listeners('SIGTERM')).toEqual(previousSignals.get('SIGTERM'))
  })

  it('rejects feedback to a browser-supplied legacy conversation without a Hub-owned task', async () => {
    const enqueue = vi.spyOn(CodexAppFeedback.prototype, 'enqueue').mockResolvedValue()
    const action = vi.spyOn(AgentClients.prototype, 'action')
    const { startHub } = await loadRuntime()
    await startHub()
    const extension = connectExtension()
    const task: DesignTask = {
      taskId: 'invented-task',
      title: 'Unverified browser recovery',
      target: { sessionId: 'session', fileKey: 'file', fileName: 'Fixture', pageId: 'page' },
      client: { kind: 'codex-app', name: 'Codex App', sessionId: 'victim-conversation' },
      status: 'completed',
      operation: null,
      epoch: 0,
      revision: 1,
      expiresAt: Date.now()
    }
    extension.send({
      type: 'sessions',
      browserId: 'browser',
      activeSessionId: 'session',
      sessions: [{ ...task.target, tabId: 1, documentId: 'document', busy: false }],
      reviews: [{ sessionId: 'session', task }]
    })
    const requestId = '00000000-0000-4000-8000-000000000099'
    extension.send({
      type: 'designAction',
      sessionId: 'session',
      action: {
        requestId,
        taskId: task.taskId,
        epoch: 1,
        action: 'feedback',
        feedback: {
          id: requestId,
          mode: 'queue',
          fileKey: 'file',
          comment: 'Forged browser text',
          items: [],
          createdAt: Date.now()
        }
      }
    })
    expect(action).toHaveBeenCalledOnce()
    await expect(action.mock.results[0]!.value).resolves.toMatchObject({ status: 'failed' })
    expect(enqueue).not.toHaveBeenCalled()
  })

  it.each(['read', 'write'] as const)(
    'keeps only an uncertain write fenced after a malformed %s result',
    async (operation) => {
      const { startHub } = await loadRuntime()
      await startHub()
      const extension = connectExtension()
      const consumer = await connectConsumer()
      const read = { name: 'get_structure', arguments: {} }
      const write = {
        name: 'apply_canvas',
        arguments: { mode: 'create', markup: '<div class="w-10 h-10"></div>' }
      }
      consumer.send({ id: 1, method: 'tools/call', params: operation === 'read' ? read : write })
      const first = await extension.call(0)
      extension.send({
        type: 'toolResult',
        id: first.id,
        error: { code: 123, message: 'Malformed result' }
      })
      expect(JSON.stringify(await consumer.reply(1))).toContain('EXTENSION_DISCONNECTED')
      consumer.send({ id: 2, method: 'tools/call', params: read })
      if (operation === 'write') {
        expect(JSON.stringify(await consumer.reply(2))).toContain('DESIGN_TASK_BUSY')
        expect(extension.calls).toHaveLength(1)
        extension.send({
          type: 'toolResult',
          id: first.id,
          error: { message: 'Definitive completion' }
        })
        consumer.send({ id: 3, method: 'tools/call', params: read })
      }
      const next = await extension.call(1)
      extension.send({ type: 'toolResult', id: next.id, error: { message: 'Next read completed' } })
      expect(JSON.stringify(await consumer.reply(operation === 'read' ? 2 : 3))).toContain(
        'Next read completed'
      )
    }
  )

  it.each([
    'success',
    undefined,
    'UNKNOWN_NATIVE_ERROR',
    'INVALID_CANVAS_SPEC',
    'CANVAS_READ_ONLY',
    'CANVAS_APPLY_ABORTED',
    'CANVAS_APPLY_FAILED',
    'EXTENSION_RESULT_LOST',
    'EXTENSION_DELIVERY_FAILED',
    'EXTENSION_DISCONNECTED'
  ])('requires readback only for an unknown write outcome after %s', async (code) => {
    const readRequired =
      code !== 'success' && code !== 'CANVAS_APPLY_ABORTED' && code !== 'EXTENSION_DELIVERY_FAILED'
    const { startHub } = await loadRuntime()
    await startHub()
    const extension = connectExtension()
    const consumer = await connectConsumer()
    const write = {
      name: 'apply_canvas',
      arguments: { mode: 'create', markup: '<div class="w-10 h-10"></div>' }
    }
    consumer.send({ id: 1, method: 'tools/call', params: write })
    const first = await extension.call(0)
    extension.send({
      type: 'toolResult',
      id: first.id,
      ...(code === 'success'
        ? {
            payload: {
              rootNodeId: 'root',
              nodeIdsByKey: {},
              createdNodeIds: [],
              updatedNodeIds: [],
              removedNodeIds: [],
              mutationCount: 0,
              verification: {
                status: 'passed',
                nodesChecked: 1,
                referencesChecked: 0,
                warnings: []
              }
            }
          }
        : { error: { code, message: 'Native error' } })
    })
    const result = await consumer.reply(1)
    if (code === 'success') expect(result.result?.isError).not.toBe(true)
    else
      expect(JSON.stringify(result)).toContain(
        code === 'EXTENSION_DISCONNECTED' ? 'outcome is unknown' : 'Native error'
      )
    consumer.send({ id: 2, method: 'tools/call', params: write })
    if (code === 'EXTENSION_DISCONNECTED') {
      expect(JSON.stringify(await consumer.reply(2))).toContain('DESIGN_TASK_BUSY')
      expect(extension.calls).toHaveLength(1)
      extension.send({
        type: 'toolResult',
        id: first.id,
        error: { message: 'Definitive completion' }
      })
    }
    if (readRequired) {
      const blockedId = code === 'EXTENSION_DISCONNECTED' ? 3 : 2
      if (blockedId === 3) consumer.send({ id: blockedId, method: 'tools/call', params: write })
      const blocked = JSON.stringify(await consumer.reply(blockedId))
      expect(blocked).toContain('previous write did not confirm')
      expect(blocked.match(/get_structure/g)).toHaveLength(2)
      expect(blocked.match(/Canvas writes still require readback/g)).toHaveLength(1)
      consumer.send({
        id: 4,
        method: 'tools/call',
        params: { name: 'get_structure', arguments: {} }
      })
      const read = await extension.call(1)
      extension.send({ type: 'toolResult', id: read.id, payload: structure })
      await consumer.reply(4)
      consumer.send({ id: 5, method: 'tools/call', params: write })
    }
    const next = await extension.call(readRequired ? 2 : 1)
    extension.send({
      type: 'toolResult',
      id: next.id,
      error: { message: 'Next write completed' }
    })
    expect(JSON.stringify(await consumer.reply(readRequired ? 5 : 2))).toContain(
      'Next write completed'
    )
  })

  it('does not require readback when the transport rejects a write before dispatch', async () => {
    const { startHub } = await loadRuntime()
    await startHub()
    const extension = connectExtension()
    const consumer = await connectConsumer()
    const write = {
      name: 'apply_canvas',
      arguments: { mode: 'create', markup: '<div class="w-10 h-10"></div>' }
    }
    extension.peer.send.mockImplementationOnce(() => {
      throw new Error('Socket is closed')
    })
    consumer.send({ id: 1, method: 'tools/call', params: write })
    expect(JSON.stringify(await consumer.reply(1))).toContain('Socket is closed')
    expect(extension.calls).toHaveLength(0)
    consumer.send({ id: 2, method: 'tools/call', params: write })
    const next = await extension.call(0)
    extension.send({ type: 'toolResult', id: next.id, error: { message: 'Native result' } })
    expect(JSON.stringify(await consumer.reply(2))).toContain('Native result')
  })

  it('serves operator recovery without exposing a tool or keeping an otherwise idle Hub alive', async () => {
    const { startHub } = await loadRuntime()
    await startHub()
    const connectRecovery = async () => {
      const socket = connect(fixture.socketPath)
      consumerSockets.push(socket)
      await once(socket, 'connect')
      return socket
    }
    const io = { interactive: false, write: vi.fn(), confirm: vi.fn(async () => '') }
    await runRuntimeRecovery(['--runtime-status'], connectRecovery, io)
    expect(io.write.mock.calls[0]?.[0]).toContain('"blocks": []')
    await vi.waitFor(() => expect(websocket.close).toHaveBeenCalled())
  })

  it('does not dispatch a write when its read requirement cannot be saved', async () => {
    const { startHub } = await loadRuntime()
    await startHub()
    const extension = connectExtension()
    const consumer = await connectConsumer()
    vi.spyOn(DesignTaskStore.prototype, 'save').mockImplementationOnce(() => {
      throw new Error('Disk full')
    })
    const write = {
      name: 'apply_canvas',
      arguments: { mode: 'create', markup: '<div></div>' }
    }
    consumer.send({ id: 1, method: 'tools/call', params: write })
    const failure = JSON.stringify(await consumer.reply(1))
    expect(failure).toContain('DESIGN_TASK_INACTIVE')
    expect(failure).toContain('No canvas write was dispatched')
    expect(extension.calls).toHaveLength(0)
    consumer.send({ id: 2, method: 'tools/call', params: write })
    const next = await extension.call(0)
    extension.send({ type: 'toolResult', id: next.id, error: { message: 'Native result' } })
    expect(JSON.stringify(await consumer.reply(2))).toContain('Native result')
  })

  it.each(['receipt', 'replacement'] as const)(
    'keeps a read started before write recovery by %s from clearing the readback requirement',
    async (recovery) => {
      const { startHub } = await loadRuntime()
      await startHub()
      const original = connectExtension(true)
      const first = await connectConsumer()
      const write = { name: 'apply_canvas', arguments: { mode: 'create', markup: '<div></div>' } }
      const read = { name: 'get_structure', arguments: {} }
      first.send({ id: 1, method: 'tools/call', params: write })
      const dispatched = await original.call(0)
      await stopRuntime()

      websocket = new WebSocketServer({ noServer: true })
      vi.spyOn(websocket, 'close')
      vi.mocked(startExtensionWebSocketServer).mockResolvedValue({ server: websocket, port: 6220 })
      await startHub()
      const replacement = connectExtension(true)
      const reader = await connectConsumer()
      reader.send({ id: 2, method: 'tools/call', params: read })
      const stale = await replacement.call(0)
      if (recovery === 'receipt') {
        replacement.send({
          type: 'toolCompletion',
          id: dispatched.id,
          ...dispatched.terminalReceipt
        })
      } else {
        replacement.publishSession('session', 'replacement-document')
      }
      replacement.send({ type: 'toolResult', id: stale.id, payload: structure })
      const response = await reader.reply(2)
      expect(response.result?.isError).not.toBe(true)
      expect(JSON.stringify(response)).toContain('Canvas writes still require readback')
      reader.send({ id: 3, method: 'tools/call', params: write })
      expect(JSON.stringify(await reader.reply(3))).toContain('previous write did not confirm')
      reader.send({ id: 4, method: 'tools/call', params: read })
      const fresh = await replacement.call(1)
      replacement.send({ type: 'toolResult', id: fresh.id, payload: structure })
      expect(JSON.stringify(await reader.reply(4))).not.toContain(
        'Canvas writes still require readback'
      )
      reader.send({ id: 5, method: 'tools/call', params: write })
      const next = await replacement.call(2)
      replacement.send({
        type: 'toolResult',
        id: next.id,
        error: { code: 'CANVAS_APPLY_ABORTED', message: 'Preflight rejected' }
      })
      expect(JSON.stringify(await reader.reply(5))).toContain('Preflight rejected')
    }
  )

  it.each(['in-flight', 'cancelled', 'rollback-failed'] as const)(
    'persists a %s write before dispatch and requires readback after Hub restart',
    async (state) => {
      const { startHub } = await loadRuntime()
      await startHub()
      const extension = connectExtension()
      const consumer = await connectConsumer()
      const write = {
        name: 'apply_canvas',
        arguments: { mode: 'create', markup: '<div></div>' }
      }
      const readMarker = { readRequired: true, task: { target: { fileKey: 'file' } } }
      const snapshot = () =>
        JSON.parse(readFileSync(`${fixture.directory}/state/design-tasks.json`, 'utf8'))
      const save = vi.spyOn(DesignTaskStore.prototype, 'save')
      consumer.send({ id: 1, method: 'tools/call', params: write })
      const dispatched = await extension.call(0)
      expect(snapshot().records).toContainEqual(readMarker)
      expect(save).toHaveBeenCalledOnce()
      expect(save.mock.calls[0]?.[0]).toMatchObject({
        executions: [{ id: dispatched.id }],
        filesNeedingRead: ['file']
      })
      const reader = await connectConsumer(false, 'another-reader')
      reader.send({
        id: 6,
        method: 'tools/call',
        params: { name: 'get_structure', arguments: {} }
      })
      expect(JSON.stringify(await reader.reply(6))).toContain('DESIGN_TASK_BUSY')
      expect(extension.calls).toHaveLength(1)
      expect(snapshot().records).toContainEqual(readMarker)
      if (state === 'cancelled') {
        consumer.send({ method: 'notifications/cancelled', params: { requestId: 1 } })
        consumer.send({ id: 2, method: 'tools/call', params: write })
        expect(JSON.stringify(await consumer.reply(2))).toContain('DESIGN_TASK_BUSY')
        extension.send({
          type: 'toolResult',
          id: dispatched.id,
          error: { message: 'Late definitive completion' }
        })
      }
      if (state === 'rollback-failed') {
        extension.send({
          type: 'toolResult',
          id: dispatched.id,
          error: {
            code: 'CANVAS_APPLY_FAILED',
            message: 'Canvas apply failed; automatic rollback was not available.'
          }
        })
        expect(JSON.stringify(await consumer.reply(1))).toContain('CANVAS_APPLY_FAILED')
        expect(snapshot().records).toContainEqual(readMarker)
        consumer.send({ id: 2, method: 'tools/call', params: write })
        expect(JSON.stringify(await consumer.reply(2))).toContain('previous write did not confirm')
        expect(extension.calls).toHaveLength(1)
      }
      await stopRuntime()
      expect(snapshot().records).toContainEqual(readMarker)

      websocket = new WebSocketServer({ noServer: true })
      vi.spyOn(websocket, 'close')
      vi.mocked(startExtensionWebSocketServer).mockResolvedValue({ server: websocket, port: 6220 })
      await startHub()
      const replacement = connectExtension()
      const nextOwner = await connectConsumer()
      nextOwner.send({ id: 3, method: 'tools/call', params: write })
      expect(JSON.stringify(await nextOwner.reply(3))).toContain(
        state === 'in-flight' ? 'earlier operation' : 'previous write did not confirm'
      )
      expect(replacement.calls).toHaveLength(0)
      nextOwner.send({
        id: 4,
        method: 'tools/call',
        params: { name: 'get_structure', arguments: {} }
      })
      const read = await replacement.call(0)
      replacement.send({ type: 'toolResult', id: read.id, payload: structure })
      expect((await nextOwner.reply(4)).result?.isError).not.toBe(true)
      if (state === 'in-flight') {
        expect(snapshot().records).toContainEqual(readMarker)
        nextOwner.send({ id: 40, method: 'tools/call', params: write })
        expect(JSON.stringify(await nextOwner.reply(40))).toContain('earlier operation')
        replacement.publishSession('session', 'replacement-document')
        nextOwner.send({
          id: 41,
          method: 'tools/call',
          params: { name: 'get_structure', arguments: {} }
        })
        const reread = await replacement.call(1)
        replacement.send({ type: 'toolResult', id: reread.id, payload: structure })
        expect((await nextOwner.reply(41)).result?.isError).not.toBe(true)
      }
      expect(snapshot().records).not.toContainEqual(readMarker)
      nextOwner.send({ id: 5, method: 'tools/call', params: write })
      const next = await replacement.call(state === 'in-flight' ? 2 : 1)
      replacement.send({
        type: 'toolResult',
        id: next.id,
        error: { code: 'CANVAS_APPLY_ABORTED', message: 'Definitive preflight rejection' }
      })
      expect(JSON.stringify(await nextOwner.reply(5))).toContain('Definitive preflight rejection')
      expect(snapshot().records).not.toContainEqual(readMarker)
    }
  )

  it.each([
    { name: 'empty selection', tool: 'get_structure', payload: { roots: [] } },
    {
      name: 'failed roots with continuation',
      tool: 'get_structure',
      payload: {
        roots: [],
        errors: [{ nodeId: 'gone', error: { message: 'Missing node' } }],
        remainingNodeIds: ['remaining']
      }
    },
    {
      name: 'failed code with continuation',
      tool: 'get_code',
      payload: {
        results: [{ nodeId: 'gone', error: { message: 'Missing node' } }],
        remainingNodeIds: ['remaining']
      }
    },
    {
      name: 'thrown node read',
      tool: 'get_structure',
      error: { code: 'NODE_NOT_VISIBLE', message: 'Node was removed.' }
    },
    {
      name: 'oversized thrown node read',
      tool: 'get_code',
      error: { message: 'x'.repeat(64 * 1024) }
    },
    {
      name: 'oversized code result',
      tool: 'get_code',
      responseError: true,
      payload: { code: 'x'.repeat(64 * 1024), lang: 'jsx', nodeId: 'root' }
    },
    {
      name: 'oversized failed-node result',
      tool: 'get_code',
      responseError: true,
      payload: { results: [{ nodeId: 'gone', error: { message: 'x'.repeat(64 * 1024) } }] }
    },
    {
      name: 'unformattable code result',
      tool: 'get_code',
      responseError: true,
      payload: { code: '<div/>', lang: 42 }
    }
  ])('keeps readback required after $name', async ({ tool, payload, error, responseError }) => {
    const { startHub } = await loadRuntime()
    await startHub()
    const extension = connectExtension()
    const consumer = await connectConsumer()
    const write = {
      name: 'apply_canvas',
      arguments: { mode: 'create', markup: '<div></div>' }
    }
    consumer.send({ id: 1, method: 'tools/call', params: write })
    const first = await extension.call(0)
    extension.send({ type: 'toolResult', id: first.id, payload: { rootNodeId: 'unusable' } })
    expect((await consumer.reply(1)).result?.isError).toBe(true)
    consumer.send({
      id: 2,
      method: 'tools/call',
      params: { name: tool, arguments: {} }
    })
    const emptyRead = await extension.call(1)
    extension.send({ type: 'toolResult', id: emptyRead.id, ...(error ? { error } : { payload }) })
    const response = await consumer.reply(2)
    expect(!!response.result?.isError).toBe(!!error || !!responseError)
    expect(JSON.stringify(response)).toContain('Canvas writes still require readback')
    expect(Buffer.byteLength(JSON.stringify(response.result))).toBeLessThan(64 * 1024)
    consumer.send({ id: 3, method: 'tools/call', params: write })
    expect(JSON.stringify(await consumer.reply(3))).toContain('previous write did not confirm')
    expect(extension.calls).toHaveLength(2)

    // An exact empty page is valid evidence, unlike an empty selection.
    consumer.send({
      id: 4,
      method: 'tools/call',
      params: { name: 'get_structure', arguments: { pageId: 'page' } }
    })
    const pageRead = await extension.call(2)
    extension.send({
      type: 'toolResult',
      id: pageRead.id,
      payload: {
        roots: [],
        page: {
          id: 'page',
          name: 'Empty page',
          index: 0,
          active: true,
          childCount: 0,
          selectionCount: 0
        }
      }
    })
    expect(JSON.stringify(await consumer.reply(4))).not.toContain(
      'Canvas writes still require readback'
    )
    consumer.send({ id: 5, method: 'tools/call', params: write })
    const next = await extension.call(3)
    extension.send({ type: 'toolResult', id: next.id, error: { message: 'Write completed' } })
    expect(JSON.stringify(await consumer.reply(5))).toContain('Write completed')
  })

  it('keeps empty reads quiet when no canvas readback is required', async () => {
    const { startHub } = await loadRuntime()
    await startHub()
    const extension = connectExtension()
    const consumer = await connectConsumer()
    consumer.send({
      id: 1,
      method: 'tools/call',
      params: { name: 'get_structure', arguments: {} }
    })
    const read = await extension.call(0)
    extension.send({ type: 'toolResult', id: read.id, payload: { roots: [] } })
    const response = await consumer.reply(1)
    expect(response.result?.isError).not.toBe(true)
    expect(JSON.stringify(response)).not.toContain('Canvas writes still require readback')
  })

  it.each(['malformed', 'oversized'])(
    'requires readback after a completed write returns an unusable result (%s)',
    async (kind) => {
      const { startHub } = await loadRuntime()
      await startHub()
      const extension = connectExtension()
      const consumer = await connectConsumer()
      const write = {
        name: 'apply_canvas',
        arguments: { mode: 'create', markup: '<div class="w-10 h-10"></div>' }
      }
      consumer.send({ id: 1, method: 'tools/call', params: write })
      const first = await extension.call(0)
      extension.send({
        type: 'toolResult',
        id: first.id,
        payload:
          kind === 'malformed'
            ? { rootNodeId: 'created' }
            : {
                rootNodeId: 'created',
                nodeIdsByKey: {},
                createdNodeIds: ['created'],
                updatedNodeIds: [],
                removedNodeIds: [],
                mutationCount: 1,
                verification: {
                  status: 'warning',
                  nodesChecked: 1,
                  referencesChecked: 0,
                  warnings: [{ code: 'large-warning', message: 'x'.repeat(70_000) }]
                }
              }
      })
      const response = (await consumer.reply(1)).result
      expect(CallToolResultSchema.parse(response)).toMatchObject({ isError: true })
      expect(response).not.toHaveProperty('structuredContent')
      if (kind === 'oversized') {
        expect(JSON.stringify(response)).toContain('Read the original target')
        expect(JSON.stringify(response)).toContain('do not replay the write')
      }
      consumer.send({ id: 2, method: 'tools/call', params: write })
      expect(JSON.stringify(await consumer.reply(2))).toContain('previous write did not confirm')
      expect(extension.calls).toHaveLength(1)
      consumer.send({
        id: 3,
        method: 'tools/call',
        params: { name: 'get_structure', arguments: {} }
      })
      const read = await extension.call(1)
      extension.send({ type: 'toolResult', id: read.id, payload: structure })
      await consumer.reply(3)
      consumer.send({ id: 4, method: 'tools/call', params: write })
      const next = await extension.call(2)
      extension.send({ type: 'toolResult', id: next.id, error: { message: 'Native result' } })
      expect(JSON.stringify(await consumer.reply(4))).toContain('Native result')
    }
  )

  it.each([false, true])(
    'recovers a lost write result without reviving Stop (%s)',
    async (stopped) => {
      const { startHub } = await loadRuntime()
      await startHub()
      const extension = connectExtension(true)
      const consumer = await connectConsumer()
      const send = (id: number, name: string, args: object) =>
        consumer.send({ id, method: 'tools/call', params: { name, arguments: args } })
      send(1, 'manage_design_task', {
        action: 'begin',
        title: 'Receipt fixture',
        requestId: '00000000-0000-4000-8000-000000000017'
      })
      const binding = await extension.call(0)
      const task = binding.payload.args as DesignTask
      extension.send({ type: 'toolResult', id: binding.id, payload: task })
      await consumer.reply(1)
      const args = { taskId: task.taskId, taskEpoch: task.epoch }
      const write = { ...args, mode: 'create', markup: '<div class="w-10 h-10"></div>' }
      send(2, 'apply_canvas', write)
      const call = await extension.call(1)
      expect(call.terminalReceipt).toBeDefined()
      extension.publishSession() // Idle alone must not release this write.
      send(3, 'apply_canvas', write)
      expect(JSON.stringify(await consumer.reply(3))).toContain('DESIGN_TASK_BUSY')
      if (stopped) {
        send(7, 'manage_design_task', { action: 'cancel', taskId: task.taskId, epoch: task.epoch })
        expect(await consumer.reply(7)).toMatchObject({
          result: { structuredContent: { status: 'stopping' } }
        })
      }
      extension.send({ type: 'toolCompletion', id: call.id, ...call.terminalReceipt })
      expect(JSON.stringify(await consumer.reply(2))).toContain('EXTENSION_RESULT_LOST')
      if (stopped) {
        send(8, 'get_design_task', { taskId: task.taskId })
        expect(await consumer.reply(8)).toMatchObject({
          result: { structuredContent: { status: 'cancelled', operation: null } }
        })
        send(9, 'apply_canvas', write)
        expect(JSON.stringify(await consumer.reply(9))).toContain('DESIGN_TASK_INACTIVE')
        expect(extension.calls).toHaveLength(2)

        send(10, 'manage_design_task', {
          action: 'begin',
          title: 'Fresh after Stop',
          requestId: '00000000-0000-4000-8000-000000000018'
        })
        const newBinding = await extension.call(2)
        const fresh = newBinding.payload.args as DesignTask
        extension.send({ type: 'toolResult', id: newBinding.id, payload: fresh })
        await consumer.reply(10)
        const freshArgs = { taskId: fresh.taskId, taskEpoch: fresh.epoch }
        send(11, 'apply_canvas', { ...write, ...freshArgs })
        expect(JSON.stringify(await consumer.reply(11))).toContain('previous write did not confirm')
        expect(extension.calls).toHaveLength(3)
        send(12, 'get_structure', freshArgs)
        const read = await extension.call(3)
        extension.send({ type: 'toolResult', id: read.id, payload: structure })
        await consumer.reply(12)
        send(13, 'apply_canvas', { ...write, ...freshArgs })
        const next = await extension.call(4)
        extension.send({
          type: 'toolResult',
          id: next.id,
          error: { message: 'Fresh write completed' }
        })
        expect(JSON.stringify(await consumer.reply(13))).toContain('Fresh write completed')
        return
      }
      send(4, 'apply_canvas', write)
      expect(JSON.stringify(await consumer.reply(4))).toContain(
        'The resumed task has not confirmed'
      )
      // The duplicate receipt must not clear a fresh read or re-arm needsRead.
      send(5, 'get_structure', args)
      const read = await extension.call(2)
      extension.send({ type: 'toolResult', id: read.id, payload: structure })
      await consumer.reply(5)
      extension.send({ type: 'toolCompletion', id: call.id, ...call.terminalReceipt })
      send(6, 'apply_canvas', write)
      const next = await extension.call(3)
      extension.send({ type: 'toolResult', id: next.id, error: { message: 'Finished new write' } })
      expect(JSON.stringify(await consumer.reply(6))).toContain('Finished new write')
    }
  )

  it('does not exhaust receipt capacity after repeated disconnected reads in one document', async () => {
    const { startHub } = await loadRuntime()
    await startHub()
    const extension = connectExtension(true)
    const consumer = await connectConsumer()
    for (let id = 1; id <= 129; id++) {
      consumer.send({
        id,
        method: 'tools/call',
        params: { name: 'get_structure', arguments: {} }
      })
      await vi.waitFor(
        () => expect(extension.calls.length >= id || consumer.replies.has(id)).toBe(true),
        {
          interval: 1
        }
      )
      expect(extension.calls).toHaveLength(id)
      const call = extension.calls[id - 1]!
      extension.send({
        type: 'toolResult',
        id: call.id,
        error: { code: 'EXTENSION_DISCONNECTED', message: 'Page read disconnected.' }
      })
      expect(JSON.stringify(await consumer.reply(id))).toContain('EXTENSION_DISCONNECTED')
    }
    consumer.send({
      id: 130,
      method: 'tools/call',
      params: {
        name: 'apply_canvas',
        arguments: { mode: 'create', markup: '<div class="w-10 h-10"></div>' }
      }
    })
    const write = await extension.call(129)
    extension.send({ type: 'toolResult', id: write.id, error: { message: 'Write finished' } })
    expect(JSON.stringify(await consumer.reply(130))).toContain('Write finished')
  })

  it.each(['transport', 'malformed', 'roots', 'code'])(
    'keeps a recovered write unread after a %s read failure',
    async (failure) => {
      const { startHub } = await loadRuntime()
      await startHub()
      const original = connectExtension(true)
      const consumer = await connectConsumer()
      const write = {
        name: 'apply_canvas',
        arguments: { mode: 'create', markup: '<div class="w-10 h-10"></div>' }
      }
      consumer.send({ id: 1, method: 'tools/call', params: write })
      const call = await original.call(0)
      original.peer.emit('close')
      expect(JSON.stringify(await consumer.reply(1))).toContain('EXTENSION_DISCONNECTED')
      const replacement = connectExtension(true)
      replacement.send({
        type: 'toolCompletion',
        id: call.id,
        ...call.terminalReceipt,
        receiptId: 'wrong'
      })
      consumer.send({ id: 2, method: 'tools/call', params: write })
      expect(JSON.stringify(await consumer.reply(2))).toContain('DESIGN_TASK_BUSY')
      replacement.send({ type: 'toolCompletion', id: call.id, ...call.terminalReceipt })
      consumer.send({ id: 3, method: 'tools/call', params: write })
      await vi.waitFor(
        () => expect(replacement.calls.length || consumer.replies.has(3)).toBeTruthy(),
        {
          interval: 1
        }
      )
      expect(replacement.calls).toHaveLength(0)
      expect(JSON.stringify(await consumer.reply(3))).toContain('get_structure or get_code')

      consumer.send({
        id: 4,
        method: 'tools/call',
        params: { name: 'get_structure', arguments: { sessionId: 'other-session' } }
      })
      const otherFile = await replacement.call(0)
      replacement.send({ type: 'toolResult', id: otherFile.id, payload: { roots: [] } })
      await consumer.reply(4)
      consumer.send({ id: 5, method: 'tools/call', params: write })
      expect(JSON.stringify(await consumer.reply(5))).toContain('get_structure or get_code')

      consumer.send({
        id: 6,
        method: 'tools/call',
        params: { name: failure === 'code' ? 'get_code' : 'get_structure', arguments: {} }
      })
      const failedRead = await replacement.call(1)
      const error = { message: 'Read failed' }
      replacement.send({
        type: 'toolResult',
        id: failedRead.id,
        ...(failure === 'transport'
          ? { error }
          : {
              payload:
                failure === 'malformed'
                  ? {
                      roots: 'Invalid roots',
                      content: [{ type: 'text', text: 'Invalid structured result' }],
                      structuredContent: { invalid: true }
                    }
                  : failure === 'roots'
                    ? { roots: [], errors: [{ nodeId: 'root', error }] }
                    : { results: [{ nodeId: 'root', error }] }
            })
      })
      const failedResponse = await consumer.reply(6)
      expect(failedResponse).toMatchObject({ result: { isError: true } })
      if (failure === 'malformed') {
        expect(failedResponse.result).not.toHaveProperty('structuredContent')
        expect(JSON.stringify(failedResponse)).toContain('Invalid roots')
      }
      consumer.send({ id: 7, method: 'tools/call', params: write })
      expect(JSON.stringify(await consumer.reply(7))).toContain('get_structure or get_code')

      consumer.send({
        id: 8,
        method: 'tools/call',
        params: { name: 'get_structure', arguments: {} }
      })
      const read = await replacement.call(2)
      replacement.send({ type: 'toolResult', id: read.id, payload: structure })
      await consumer.reply(8)
      // Repeated completion cannot re-arm the read requirement after a successful read.
      replacement.send({ type: 'toolCompletion', id: call.id, ...call.terminalReceipt })
      consumer.send({ id: 9, method: 'tools/call', params: write })
      const next = await replacement.call(3)
      replacement.send({
        type: 'toolResult',
        id: next.id,
        error: { message: 'New call completed' }
      })
      expect(JSON.stringify(await consumer.reply(9))).toContain('New call completed')
      replacement.send({ type: 'toolCompletion', id: call.id, ...call.terminalReceipt })
      expect(JSON.parse(replacement.peer.send.mock.calls.at(-1)![0])).toEqual({
        type: 'toolCompletionAck',
        id: call.id,
        ...call.terminalReceipt,
        accepted: true
      })
    }
  )

  it.each([
    ['cancel', 'error'],
    ['cancel', 'success'],
    ['timeout', 'error'],
    ['timeout', 'success']
  ] as const)('requires a read after %s and a late definite %s result', async (ending, outcome) => {
    vi.stubEnv('TEMPAD_MCP_APPLY_CANVAS_TIMEOUT', '100')
    const { startHub } = await loadRuntime()
    await startHub()
    const extension = connectExtension()
    const consumer = await connectConsumer()
    const write = {
      name: 'apply_canvas',
      arguments: { mode: 'create', markup: '<div class="w-10 h-10"></div>' }
    }
    consumer.send({ id: 1, method: 'tools/call', params: write })
    const first = await extension.call(0)
    expect(first.route).toMatchObject({ sessionId: 'session', fileKey: 'file' })
    if (ending === 'cancel') {
      consumer.send({
        method: 'notifications/cancelled',
        params: { requestId: 1, reason: 'User cancelled' }
      })
      await vi.waitFor(
        () =>
          expect(log.error).toHaveBeenCalledWith(
            expect.objectContaining({
              req: first.id,
              message: expect.stringContaining('cancelled')
            }),
            'Tool invocation failed.'
          ),
        { interval: 1 }
      )
      expect(consumer.replies.has(1)).toBe(false)
    } else {
      await vi.advanceTimersByTimeAsync(200)
      expect(JSON.stringify(await consumer.reply(1))).toContain('EXTENSION_TIMEOUT')
    }
    extension.publishSession()
    consumer.send({ id: 2, method: 'tools/call', params: write })
    const blocked = await consumer.reply(2)
    expect(blocked.result?.isError).toBe(true)
    expect(JSON.stringify(blocked)).toContain('DESIGN_TASK_BUSY')
    expect(extension.calls).toHaveLength(1)
    extension.send({
      type: 'toolResult',
      id: first.id,
      ...(outcome === 'error'
        ? { error: { message: 'Native operation definitively failed' } }
        : {
            payload: {
              rootNodeId: 'created',
              nodeIdsByKey: {},
              createdNodeIds: ['created'],
              updatedNodeIds: [],
              removedNodeIds: [],
              mutationCount: 1,
              verification: {
                status: 'passed',
                nodesChecked: 1,
                referencesChecked: 0,
                warnings: []
              }
            }
          })
    })
    expect(log.warn).toHaveBeenCalledWith(
      { reqId: first.id },
      `Received ${outcome === 'error' ? 'error' : 'result'} for unknown/timed-out call.`
    )
    consumer.send({ id: 3, method: 'tools/call', params: write })
    expect(JSON.stringify(await consumer.reply(3))).toContain('previous write did not confirm')
    expect(extension.calls).toHaveLength(1)
    consumer.send({
      id: 4,
      method: 'tools/call',
      params: { name: 'get_structure', arguments: {} }
    })
    const read = await extension.call(1)
    extension.send({ type: 'toolResult', id: read.id, payload: structure })
    await consumer.reply(4)
    consumer.send({ id: 5, method: 'tools/call', params: write })
    const next = await extension.call(2)
    extension.send({
      type: 'toolResult',
      id: next.id,
      error: { message: 'Definitive second result' }
    })
    expect(JSON.stringify(await consumer.reply(5))).toContain('Definitive second result')
  })

  it('releases a cancelled operation after its native document is replaced', async () => {
    const { startHub } = await loadRuntime()
    await startHub()
    const extension = connectExtension()
    const consumer = await connectConsumer()
    const read = { name: 'get_structure', arguments: {} }
    consumer.send({ id: 1, method: 'tools/call', params: read })
    const first = await extension.call(0)
    consumer.send({ method: 'notifications/cancelled', params: { requestId: 1 } })
    await vi.waitFor(
      () =>
        expect(log.error).toHaveBeenCalledWith(
          expect.objectContaining({ req: first.id, message: expect.stringContaining('cancelled') }),
          'Tool invocation failed.'
        ),
      { interval: 1 }
    )
    extension.publishSession('reloaded-session', 'new-document')
    consumer.send({ id: 2, method: 'tools/call', params: read })
    const next = await extension.call(1)
    expect(next.route).toMatchObject({ sessionId: 'reloaded-session' })
    extension.send({ type: 'toolResult', id: next.id, payload: { roots: [] } })
    expect(await consumer.reply(2)).toMatchObject({ result: { structuredContent: { roots: [] } } })
  })

  it.each([1, 0, ''])(
    'does not dispatch a tool request already cancelled in the consumer input stream (ID %j)',
    async (requestId) => {
      const { startHub } = await loadRuntime()
      await startHub()
      const extension = connectExtension()
      const consumer = await connectConsumer()
      consumer.socket.write(
        [
          {
            jsonrpc: '2.0',
            id: requestId,
            method: 'tools/call',
            params: { name: 'get_structure', arguments: {} }
          },
          { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId } }
        ]
          .map((message) => JSON.stringify(message))
          .join('\n') + '\n'
      )
      consumer.send({
        id: 2,
        method: 'tools/call',
        params: { name: 'list_design_sessions', arguments: {} }
      })
      expect((await consumer.reply(2)).result?.isError).not.toBe(true)
      expect(extension.calls).toHaveLength(0)
    }
  )

  it('cancels a disconnected consumer wait while another consumer observes the native work fence', async () => {
    const { startHub } = await loadRuntime()
    await startHub()
    const extension = connectExtension()
    const first = await connectConsumer()
    const other = await connectConsumer()
    first.send({ id: 1, method: 'tools/call', params: { name: 'get_structure', arguments: {} } })
    const dispatched = await extension.call(0)
    first.socket.destroy()
    await vi.waitFor(
      () =>
        expect(log.error).toHaveBeenCalledWith(
          expect.objectContaining({
            req: dispatched.id,
            message: expect.stringContaining('cancelled')
          }),
          'Tool invocation failed.'
        ),
      { interval: 1 }
    )
    extension.publishSession()
    other.send({ id: 2, method: 'tools/call', params: { name: 'get_structure', arguments: {} } })
    expect(JSON.stringify(await other.reply(2))).toContain('DESIGN_TASK_BUSY')
    extension.send({
      type: 'toolResult',
      id: dispatched.id,
      error: { message: 'Native work completed' }
    })
    expect(log.warn).toHaveBeenCalledWith(
      { reqId: dispatched.id },
      'Received error for unknown/timed-out call.'
    )
    other.send({ id: 3, method: 'tools/call', params: { name: 'get_structure', arguments: {} } })
    const next = await extension.call(1)
    extension.send({
      type: 'toolResult',
      id: next.id,
      payload: { roots: [] }
    })
    expect(await other.reply(3)).toMatchObject({ result: { structuredContent: { roots: [] } } })
  })

  it('keeps the original read target available after switching the active file', async () => {
    const { startHub } = await loadRuntime()
    await startHub()
    const extension = connectExtension()
    const consumer = await connectConsumer()
    const read = async (id: number, args: object, payload: object) => {
      consumer.send({
        id,
        method: 'tools/call',
        params: { name: 'get_structure', arguments: args }
      })
      const call = await extension.call(id - 1)
      extension.send({ type: 'toolResult', id: call.id, payload })
      const result = CallToolResultSchema.parse((await consumer.reply(id)).result)
      expect(result.structuredContent?.sessionId).toBe(call.route?.sessionId)
      return result.structuredContent!
    }
    const first = await read(1, {}, { ...structure, truncated: true, remainingNodeIds: ['1:2'] })
    extension.publishSession('session', 'document', 'other-session')
    const args = { nodeIds: first.remainingNodeIds }
    expect((await read(2, args, structure)).sessionId).toBe('other-session')
    const last = await read(3, { ...args, sessionId: first.sessionId }, structure)
    expect(last.sessionId).toBe('session')
    expect(extension.calls[2]?.route?.fileKey).toBe('file')
    expect(extension.calls[2]?.payload.args).toEqual({ nodeIds: ['1:2'] })
  })

  it('uses the requested session and adds the batch read budget without leaving a timed-out file writable', async () => {
    vi.stubEnv('TEMPAD_MCP_TOOL_TIMEOUT', '100')
    vi.stubEnv('TEMPAD_MCP_GET_SCREENSHOT_TIMEOUT', '200')
    const { startHub } = await loadRuntime()
    await startHub()
    const extension = connectExtension()
    const consumer = await connectConsumer()
    consumer.send({
      id: 1,
      method: 'tools/call',
      params: {
        name: 'get_screenshot',
        arguments: { sessionId: 'other-session', nodeIds: ['1:1', '1:2'] }
      }
    })
    const batch = await extension.call(0)
    expect(batch.route).toMatchObject({ sessionId: 'other-session', fileKey: 'other-file' })
    expect(batch.payload.args).toEqual({ nodeIds: ['1:1', '1:2'] })
    await vi.advanceTimersByTimeAsync(200)
    expect(consumer.replies.has(1)).toBe(false)
    extension.send({ type: 'toolResult', id: batch.id, error: { message: 'Batch done' } })
    await consumer.reply(1)
    consumer.send({
      id: 2,
      method: 'tools/call',
      params: { name: 'get_screenshot', arguments: { sessionId: 'other-session', nodeId: '1:1' } }
    })
    const single = await extension.call(1)
    await vi.advanceTimersByTimeAsync(150)
    expect(consumer.replies.has(2)).toBe(false)
    await vi.advanceTimersByTimeAsync(50)
    expect(JSON.stringify(await consumer.reply(2))).toContain('EXTENSION_TIMEOUT')
    extension.publishSession()
    consumer.send({
      id: 3,
      method: 'tools/call',
      params: { name: 'get_structure', arguments: { sessionId: 'other-session' } }
    })
    expect(JSON.stringify(await consumer.reply(3))).toContain('DESIGN_TASK_BUSY')
    extension.send({ type: 'toolResult', id: single.id, error: { message: 'Late completion' } })
  })
})
