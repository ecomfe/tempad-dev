import type { PageToBridgeMessage, ToolCallMessage } from '@tempad-dev/shared'

import {
  MCP_MAX_ASSET_BYTES,
  MCP_TOOL_TIMEOUT_MS,
  TEMPAD_MCP_BROWSER_PROTOCOL_VERSION,
  TEMPAD_MCP_BROWSER_SOURCE,
  TEMPAD_MCP_ERROR_CODES,
  TEMPAD_MCP_SESSION_PORT_NAME
} from '@tempad-dev/shared'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { McpBrokerHubClient } from '@/mcp/broker/service-worker'
import type { McpBrokerPort } from '@/mcp/broker/sessions'

import { McpServiceWorkerBroker } from '@/mcp/broker/service-worker'
import {
  type McpPermissionMessageType,
  createMcpPermissionMessage,
  MCP_LOCAL_HOST_PERMISSION_ERROR,
  MCP_LOCAL_HOST_ORIGIN,
  MCP_PERMISSION_CHANGE_MESSAGE
} from '@/mcp/permissions'

const ASSET_HASH = '039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81'

beforeEach(() => {
  const values: Record<string, unknown> = {}
  vi.stubGlobal('browser', {
    permissions: {
      contains: vi.fn().mockResolvedValue(true),
      request: vi.fn().mockResolvedValue(true)
    },
    storage: {
      session: {
        get: async (key: string | null) => (key === null ? { ...values } : { [key]: values[key] }),
        set: async (next: Record<string, unknown>) => {
          Object.assign(values, structuredClone(next))
        }
      },
      local: {
        get: async (key: string) => ({ [key]: values[key] }),
        set: async (next: Record<string, unknown>) => {
          Object.assign(values, structuredClone(next))
        },
        remove: async (key: string) => {
          delete values[key]
        }
      }
    }
  })
})

type Listener<T> = (payload: T) => void
type BrokerInternals = {
  handleToolCompletionAck: (message: import('@tempad-dev/shared').ToolCompletionAckMessage) => void
  flushToolCompletions: () => void
  handleDesignActionResult: (
    sessionId: string,
    result: import('@tempad-dev/shared').DesignActionResult
  ) => Promise<void>
  handleHubSnapshot: (snapshot: ReturnType<McpBrokerHubClient['getSnapshot']>) => void
  handlePermissionMessage: (type: McpPermissionMessageType) => Promise<{ granted: boolean }>
  routeToolCall: (message: ToolCallMessage) => void
  routeDesignTask: (message: import('@tempad-dev/shared').DesignTaskStateMessage) => Promise<void>
}

function createHubClient(
  snapshot: Partial<ReturnType<McpBrokerHubClient['getSnapshot']>> = {}
): McpBrokerHubClient {
  return {
    getSnapshot: () => ({
      activeId: snapshot.activeId ?? null,
      assetServerUrl: snapshot.assetServerUrl ?? null,
      errorMessage: snapshot.errorMessage ?? null,
      registeredId: snapshot.registeredId ?? null,
      status: snapshot.status ?? (snapshot.assetServerUrl ? 'connected' : 'idle'),
      ...(snapshot.durableTerminalReceipts ? { durableTerminalReceipts: true as const } : {}),
      ...(snapshot.terminalReceiptGeneration
        ? { terminalReceiptGeneration: snapshot.terminalReceiptGeneration }
        : {})
    }),
    sendActivate: vi.fn(),
    sendToolResult: vi.fn(),
    sendToolCompletion: vi.fn(),
    sendSessions: vi.fn(),
    sendDesignAction: vi.fn(),
    start: vi.fn(),
    stop: vi.fn()
  }
}

function createPort(url?: string) {
  const messageListeners: Array<Listener<unknown>> = []
  const disconnectListeners: Array<Listener<void>> = []
  const port = {
    disconnect: vi.fn(),
    name: TEMPAD_MCP_SESSION_PORT_NAME,
    onDisconnect: {
      addListener: vi.fn((listener: Listener<void>) => disconnectListeners.push(listener))
    },
    onMessage: {
      addListener: vi.fn((listener: Listener<unknown>) => messageListeners.push(listener))
    },
    postMessage: vi.fn(),
    sender: url ? { frameId: 0, tab: { id: 1, url }, url } : undefined
  } as unknown as McpBrokerPort

  return {
    disconnect: () => disconnectListeners.forEach((listener) => listener()),
    message: (payload: unknown) => messageListeners.forEach((listener) => listener(payload)),
    port,
    postMessage: port.postMessage as ReturnType<typeof vi.fn>
  }
}

function pageMessage(
  type: 'mcp.activateSession' | 'mcp.disable' | 'mcp.enable',
  sessionId = 'session-1'
) {
  return {
    sessionId,
    source: TEMPAD_MCP_BROWSER_SOURCE,
    type,
    version: TEMPAD_MCP_BROWSER_PROTOCOL_VERSION
  }
}

function designBroker() {
  const client = createHubClient({
    status: 'connected',
    registeredId: 'gateway-a',
    activeId: 'gateway-a'
  })
  const broker = new McpServiceWorkerBroker(client)
  const internals = broker as unknown as BrokerInternals
  internals.handleHubSnapshot(client.getSnapshot())
  const a = createPort('https://www.figma.com/design/file-a/Design')
  const b = createPort('https://www.figma.com/design/file-b/Design')
  b.port.sender!.tab!.id = 2
  for (const [port, sessionId, fileKey] of [
    [a, 'tab-a', 'file-a'],
    [b, 'tab-b', 'file-b']
  ] as const) {
    port.port.sender!.documentId = `document-${sessionId}`
    broker.handlePort(port.port)
    port.message({
      ...pageMessage('mcp.enable', sessionId),
      document: { fileKey, fileName: 'Design', pageId: 'page-a', busy: false }
    })
  }
  b.message(pageMessage('mcp.activateSession', 'tab-b'))
  return { broker, internals, client, a, b }
}

describe('design task broker routing', () => {
  it('publishes a replayed Stop in the first inventory and fences all tabs during and after a failed restore', async () => {
    const f = designBroker()
    let rejectRead!: (error: Error) => void
    const read = vi
      .spyOn(browser.storage.local, 'get')
      .mockRejectedValue(new Error('Storage unavailable'))
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectRead = reject
          })
      )
    const target = { sessionId: 'tab-a', fileKey: 'file-a', fileName: 'Design', pageId: 'page-a' }
    const document = {
      fileKey: target.fileKey,
      fileName: target.fileName,
      pageId: target.pageId,
      busy: false
    }
    const saved = {
      taskId: 'old',
      status: 'cancelled' as const,
      operation: null,
      target,
      title: 'Design',
      expiresAt: 1000,
      revision: 1
    }
    f.b.message({ ...pageMessage('mcp.enable', 'tab-b'), document })
    vi.mocked(f.client.sendSessions).mockClear()
    f.a.message({ ...pageMessage('mcp.enable', 'tab-a'), document, reviewTask: saved })
    const first = vi.mocked(f.client.sendSessions).mock.calls[0]?.[0]
    expect(first?.reviews).toMatchObject([
      { sessionId: 'tab-a', task: saved },
      { sessionId: 'tab-b', task: saved }
    ])
    const write = (id: string, taskId?: string) =>
      f.internals.routeToolCall({
        id,
        type: 'toolCall',
        route: { gatewayId: 'gateway-a', sessionId: 'tab-b', fileKey: target.fileKey, taskId },
        payload: { name: 'apply_canvas', args: {} }
      })
    const expectBlocked = (id: string, taskId?: string) => {
      write(id, taskId)
      expect(f.b.postMessage).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: 'mcp.toolCall', callId: id })
      )
      expect(f.client.sendToolResult).toHaveBeenCalledWith(
        expect.objectContaining({
          id,
          error: expect.objectContaining({ code: TEMPAD_MCP_ERROR_CODES.CANVAS_APPLY_ABORTED })
        })
      )
    }
    expectBlocked('pending-old', 'old')
    expectBlocked('pending-taskless')
    f.a.disconnect()
    await vi.waitFor(() => expect(read).toHaveBeenCalled())
    rejectRead(new Error('Storage unavailable'))
    const next = {
      ...saved,
      taskId: 'new',
      status: 'active' as const,
      revision: 2,
      target: { ...target, sessionId: 'tab-b' }
    }
    await f.internals.routeDesignTask({
      type: 'designTaskState',
      task: { ...saved, status: 'active' }
    })
    expectBlocked('failed-old', 'old')
    expectBlocked('failed-taskless')
    await f.internals.routeDesignTask({ type: 'designTaskState', task: next })
    read.mockRestore()
    f.b.message({ ...pageMessage('mcp.enable', 'tab-b'), document, reviewTask: saved })
    write('explicit-new', 'new')
    expect(f.b.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'mcp.toolCall', callId: 'explicit-new' })
    )
    expect(f.client.sendSessions).toHaveBeenLastCalledWith(
      expect.objectContaining({
        reviews: []
      })
    )
    const nextStop = { ...next, status: 'cancelled' as const }
    f.b.message({ ...pageMessage('mcp.enable', 'tab-b'), document, reviewTask: nextStop })
    expect(f.client.sendSessions).toHaveBeenLastCalledWith(
      expect.objectContaining({ reviews: [{ sessionId: 'tab-b', task: nextStop }] })
    )
    expectBlocked('pending-new-stop', 'new')
    await f.internals.routeDesignTask({ type: 'designTaskState', task: next })
    expectBlocked('restored-new-stop', 'new')
  })

  it('retains the live Stop fence through failed stale-state saves and allows Done to retry cleanup', async () => {
    const f = designBroker()
    const task = {
      taskId: 'task-a',
      title: 'Design',
      status: 'active' as const,
      operation: null,
      target: { sessionId: 'tab-a', fileKey: 'file-a', fileName: 'Design', pageId: 'page-a' },
      expiresAt: 1000,
      revision: 1
    }
    await f.internals.routeDesignTask({ type: 'designTaskState', task })
    const save = vi.spyOn(browser.storage.local, 'set').mockRejectedValue(new Error('Storage full'))
    f.a.message({
      ...pageMessage('mcp.enable', 'tab-a'),
      type: 'mcp.designAction',
      action: {
        requestId: '00000000-0000-4000-8000-000000000001',
        taskId: task.taskId,
        epoch: 0,
        action: 'stop'
      }
    })
    await vi.waitFor(() => expect(f.client.sendDesignAction).toHaveBeenCalledOnce())
    await f.internals.routeDesignTask({ type: 'designTaskState', task: { ...task, revision: 2 } })
    expect(f.a.postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: 'mcp.designTaskState',
        task: expect.objectContaining({ status: 'cancelled', revision: 2 })
      })
    )
    save.mockRestore()
    f.a.message({
      ...pageMessage('mcp.enable', 'tab-a'),
      type: 'mcp.designAction',
      action: {
        requestId: '00000000-0000-4000-8000-000000000002',
        taskId: task.taskId,
        epoch: 0,
        action: 'done'
      }
    })
    await vi.waitFor(() =>
      expect(f.a.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'mcp.designActionResult',
          result: expect.objectContaining({
            requestId: '00000000-0000-4000-8000-000000000002',
            status: 'delivered'
          })
        })
      )
    )
  })

  it('forwards task state and Stop even when review persistence is unavailable', async () => {
    vi.stubGlobal('browser', {
      storage: {
        local: {
          get: async () => ({}),
          set: async () => {
            throw new Error('Storage full')
          }
        }
      }
    })
    const f = designBroker()
    const task = {
      taskId: 'task-a',
      title: 'Design',
      status: 'active' as const,
      operation: null,
      target: { sessionId: 'tab-a', fileKey: 'file-a', fileName: 'Design', pageId: 'page-a' },
      expiresAt: 1000,
      revision: 1
    }
    await f.internals.routeDesignTask({ type: 'designTaskState', task })
    expect(f.a.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'mcp.designTaskState', task })
    )
    const action = {
      requestId: '00000000-0000-4000-8000-000000000001',
      taskId: task.taskId,
      epoch: 0,
      action: 'stop'
    }
    f.a.message({ ...pageMessage('mcp.enable', 'tab-a'), type: 'mcp.designAction', action })
    await vi.waitFor(() =>
      expect(f.client.sendDesignAction).toHaveBeenCalledWith({
        type: 'designAction',
        sessionId: 'tab-a',
        action
      })
    )
    const offline = { ...f.client.getSnapshot(), status: 'connecting' as const, registeredId: null }
    f.internals.handleHubSnapshot(offline)
    f.internals.handleHubSnapshot(f.client.getSnapshot())
    await f.internals.routeDesignTask({ type: 'designTaskState', task: { ...task, revision: 2 } })
    f.a.message(pageMessage('mcp.activateSession', 'tab-a'))
    expect(f.client.sendSessions).toHaveBeenLastCalledWith(
      expect.objectContaining({
        reviews: [
          expect.objectContaining({
            task: expect.objectContaining({ taskId: task.taskId, status: 'cancelled' })
          })
        ]
      })
    )
  })
  it('closes a review offline, clears its drafts, and synchronizes Done before a stale page can reopen it', async () => {
    const f = designBroker()
    const task = {
      taskId: 'task-a',
      title: 'Design',
      status: 'completed' as const,
      operation: null,
      target: { sessionId: 'tab-a', fileKey: 'file-a', fileName: 'Design', pageId: 'page-a' },
      client: { kind: 'codex-app' as const, name: 'Codex', sessionId: 'conversation-a' },
      expiresAt: 1000,
      revision: 4
    }
    await f.internals.routeDesignTask({ type: 'designTaskState', task })
    const scope = {
      taskId: task.taskId,
      fileKey: 'file-a',
      clientKind: 'codex-app',
      conversationId: 'conversation-a'
    }
    const draft = (operation: unknown, requestId: string) =>
      f.a.message({
        ...pageMessage('mcp.enable', 'tab-a'),
        type: 'mcp.feedbackDrafts',
        requestId,
        request: { scope, ...(operation as object) }
      })
    draft(
      { operation: 'comment', comment: 'Keep the spacing' },
      '00000000-0000-4000-8000-000000000001'
    )
    await vi.waitFor(() =>
      expect(f.a.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'mcp.feedbackDraftsResult',
          payload: { items: [], comment: 'Keep the spacing' }
        })
      )
    )
    const offline = { ...f.client.getSnapshot(), status: 'connecting' as const, registeredId: null }
    vi.spyOn(f.client, 'getSnapshot').mockReturnValue(offline)
    f.internals.handleHubSnapshot(offline)
    const action = {
      requestId: '00000000-0000-4000-8000-000000000002',
      taskId: task.taskId,
      epoch: 0,
      action: 'done'
    }
    f.a.message({ ...pageMessage('mcp.enable', 'tab-a'), type: 'mcp.designAction', action })
    await vi.waitFor(() =>
      expect(f.a.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'mcp.designActionResult',
          result: expect.objectContaining({ status: 'delivered', requestId: action.requestId })
        })
      )
    )
    draft({ operation: 'load' }, '00000000-0000-4000-8000-000000000003')
    await vi.waitFor(() =>
      expect(f.a.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'mcp.feedbackDraftsResult',
          requestId: '00000000-0000-4000-8000-000000000003',
          payload: { items: [] }
        })
      )
    )
    const next = designBroker()
    next.a.message({
      ...pageMessage('mcp.enable', 'tab-a'),
      reviewTask: task,
      document: { fileKey: 'file-a', fileName: 'Design', pageId: 'page-a', busy: false }
    })
    await vi.waitFor(() =>
      expect(next.client.sendSessions).toHaveBeenCalledWith(
        expect.objectContaining({
          reviews: [{ sessionId: 'tab-a', task: { ...task, reviewClosed: true } }]
        })
      )
    )
    await next.internals.routeDesignTask({
      type: 'designTaskState',
      task: { ...task, revision: 10 }
    })
    expect(next.a.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'mcp.designTaskState',
        task: expect.objectContaining({ reviewClosed: true })
      })
    )
    expect(next.client.sendDesignAction).not.toHaveBeenCalled()
  })

  it('keeps the newest Hub revision when storage finishes asynchronously', async () => {
    const f = designBroker()
    const task = {
      taskId: 'task-a',
      title: 'Design',
      status: 'completed' as const,
      operation: null,
      target: { sessionId: 'tab-a', fileKey: 'file-a', fileName: 'Design', pageId: 'page-a' },
      expiresAt: 1000,
      revision: 10
    }
    await Promise.all([
      f.internals.routeDesignTask({ type: 'designTaskState', task }),
      f.internals.routeDesignTask({ type: 'designTaskState', task: { ...task, revision: 9 } })
    ])
    expect(f.a.postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: 'mcp.designTaskState', task })
    )
  })

  it('sends Stop before synchronizing cancellation so the Hub can interrupt the active turn', async () => {
    const f = designBroker()
    const task = {
      taskId: 'task-a',
      title: 'Settings',
      status: 'active' as const,
      operation: null,
      target: { sessionId: 'tab-a', fileKey: 'file-a', fileName: 'Design', pageId: 'page-a' },
      expiresAt: 300000,
      revision: 1
    }
    await f.internals.routeDesignTask({ type: 'designTaskState', task })
    const received: string[] = []
    vi.mocked(f.client.sendDesignAction).mockImplementation(() => {
      received.push('stop')
    })
    vi.mocked(f.client.sendSessions).mockImplementation((snapshot) => {
      if (
        snapshot.reviews?.some(
          ({ task }) => task.taskId === 'task-a' && task.status === 'cancelled'
        )
      )
        received.push('cancelled')
    })
    f.a.message({
      ...pageMessage('mcp.enable', 'tab-a'),
      type: 'mcp.designAction',
      action: {
        requestId: '00000000-0000-4000-8000-000000000001',
        taskId: task.taskId,
        epoch: 0,
        action: 'stop'
      }
    })
    await vi.waitFor(() => expect(received).toHaveLength(2))
    expect(received).toEqual(['stop', 'cancelled'])
  })

  it('acknowledges local Stop when the host disconnects and routes an explicit new task', async () => {
    const f = designBroker()
    const task = {
      taskId: 'task-a',
      title: 'Settings',
      status: 'active' as const,
      operation: null,
      target: { sessionId: 'tab-a', fileKey: 'file-a', fileName: 'Design', pageId: 'page-a' },
      expiresAt: 300000,
      revision: 1
    }
    await f.internals.routeDesignTask({ type: 'designTaskState', task })
    vi.mocked(f.client.sendDesignAction).mockImplementation(() => {
      throw new Error('Host disconnected')
    })
    const action = {
      requestId: '00000000-0000-4000-8000-000000000001',
      taskId: task.taskId,
      epoch: 0,
      action: 'stop'
    }
    f.a.message({ ...pageMessage('mcp.enable', 'tab-a'), type: 'mcp.designAction', action })
    await vi.waitFor(() =>
      expect(f.a.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'mcp.designActionResult',
          result: expect.objectContaining({
            status: 'delivered',
            message: 'Design task stopped. Agent interruption is unavailable.'
          })
        })
      )
    )
    expect(f.client.sendSessions).toHaveBeenLastCalledWith(
      expect.objectContaining({
        reviews: expect.arrayContaining([
          expect.objectContaining({
            task: expect.objectContaining({ taskId: 'task-a', status: 'cancelled' })
          })
        ])
      })
    )
    const nextTask = { ...task, taskId: 'task-b', revision: 2 }
    const call: ToolCallMessage = {
      type: 'toolCall',
      id: 'new-task',
      route: { gatewayId: 'gateway-a', sessionId: 'tab-a', fileKey: 'file-a' },
      payload: { name: '__begin_design', args: nextTask }
    }
    f.a.postMessage.mockClear()
    await f.internals.routeDesignTask({ type: 'designTaskState', task: nextTask })
    f.internals.routeToolCall(call)
    expect(f.a.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'mcp.toolCall', callId: 'new-task' })
    )
    expect(f.a.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'mcp.designTaskState', task: nextTask })
    )
    f.client.sendDesignAction = vi.fn()
    // A different port cannot stop this task by claiming its session id.
    f.b.message({ ...pageMessage('mcp.enable', 'tab-a'), type: 'mcp.designAction', action })
    expect(f.client.sendDesignAction).not.toHaveBeenCalled()
  })

  it('acknowledges local Stop without dispatching to an already disconnected host', async () => {
    const f = designBroker()
    vi.spyOn(f.client, 'getSnapshot').mockReturnValue({
      ...f.client.getSnapshot(),
      status: 'connecting'
    })
    const action = {
      requestId: '00000000-0000-4000-8000-000000000001',
      taskId: 'task-a',
      epoch: 0,
      action: 'stop'
    }
    f.a.message({ ...pageMessage('mcp.enable', 'tab-a'), type: 'mcp.designAction', action })
    await vi.waitFor(() =>
      expect(f.a.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'mcp.designActionResult',
          result: expect.objectContaining({
            status: 'delivered',
            message: 'Design task stopped. Agent interruption is unavailable.'
          })
        })
      )
    )
    expect(f.client.sendDesignAction).not.toHaveBeenCalled()
  })

  it('persists per-element drafts for the bound conversation and clears a delivered batch after its tab closes', async () => {
    const data: Record<string, unknown> = {}
    const local = {
      async get(key: string) {
        return { [key]: structuredClone(data[key]) }
      },
      async set(values: Record<string, unknown>) {
        Object.assign(data, structuredClone(values))
      },
      async remove(key: string) {
        delete data[key]
      }
    }
    vi.stubGlobal('browser', { storage: { local } })
    const f = designBroker()
    const task = {
      taskId: 'task-a',
      title: 'Settings',
      status: 'active' as const,
      operation: null,
      target: { sessionId: 'tab-a', fileKey: 'file-a', fileName: 'Design', pageId: 'page-a' },
      client: { kind: 'codex-app' as const, name: 'Codex App', sessionId: 'thread-a' },
      expiresAt: 300000,
      revision: 1
    }
    await f.internals.routeDesignTask({ type: 'designTaskState', task })
    const scope = {
      taskId: 'task-a',
      fileKey: 'file-a',
      clientKind: 'codex-app',
      conversationId: 'thread-a'
    }
    const item = {
      nodeId: '1:2',
      nodeName: 'Heading',
      pageId: 'page-a',
      text: 'More space',
      createdAt: 1000
    }
    const requestId = '77bf50b5-d652-4b94-9970-a537b6a32e1f'
    const request = {
      ...pageMessage('mcp.enable', 'tab-a'),
      type: 'mcp.feedbackDrafts',
      requestId,
      request: { operation: 'save', scope, item }
    }
    f.a.message(request)
    await vi.waitFor(() =>
      expect(f.a.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'mcp.feedbackDraftsResult', payload: { items: [item] } })
      )
    )
    expect(f.client.sendDesignAction).not.toHaveBeenCalled()
    f.b.message({ ...request, sessionId: 'tab-b' })
    await vi.waitFor(() =>
      expect(f.b.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'mcp.feedbackDraftsResult',
          error: expect.objectContaining({
            message: 'Comments are unavailable in this file.'
          })
        })
      )
    )
    const feedback = {
      id: requestId,
      fileKey: 'file-a',
      mode: 'queue',
      items: [item],
      createdAt: 1001
    }
    f.a.message({
      ...request,
      request: { operation: 'load', scope: { ...scope, taskId: 'task-b' } }
    })
    await vi.waitFor(() =>
      expect(f.a.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'mcp.feedbackDraftsResult',
          payload: { items: [] }
        })
      )
    )
    f.a.message({
      ...pageMessage('mcp.enable', 'tab-a'),
      type: 'mcp.designAction',
      draftScope: scope,
      action: { requestId, taskId: 'task-b', epoch: 0, action: 'feedback', feedback }
    })
    await vi.waitFor(() =>
      expect(f.a.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'mcp.designActionResult',
          result: expect.objectContaining({
            status: 'failed',
            message: 'Comments are unavailable for this task.'
          })
        })
      )
    )
    expect(f.client.sendDesignAction).not.toHaveBeenCalled()
    f.a.message({
      ...pageMessage('mcp.enable', 'tab-a'),
      type: 'mcp.designAction',
      draftScope: scope,
      action: { requestId, taskId: 'task-a', epoch: 0, action: 'feedback', feedback }
    })
    await vi.waitFor(() => expect(f.client.sendDesignAction).toHaveBeenCalledOnce())
    expect(JSON.stringify(data)).toContain('submission')
    f.a.disconnect()
    await f.internals.handleDesignActionResult('tab-a', {
      requestId,
      taskId: 'task-a',
      status: 'delivered',
      message: 'Sent'
    })
    expect(Object.keys(data)).toEqual(['tempad.design-reviews.v1'])
  })

  it('keeps local comments available after refresh and a worker restart without reopening host delivery', async () => {
    const f = designBroker()
    const task = {
      taskId: 'task-a',
      title: 'Settings',
      status: 'completed' as const,
      operation: null,
      target: { sessionId: 'tab-a', fileKey: 'file-a', fileName: 'Design', pageId: 'page-a' },
      client: { kind: 'codex-app' as const, name: 'Codex', sessionId: 'thread-a' },
      expiresAt: 300000,
      revision: 1
    }
    await f.internals.routeDesignTask({ type: 'designTaskState', task })
    const scope = {
      taskId: 'task-a',
      fileKey: 'file-a',
      clientKind: 'codex-app',
      conversationId: 'thread-a'
    }
    const item = {
      nodeId: '1:2',
      nodeName: 'Heading',
      pageId: 'page-a',
      text: 'More space',
      createdAt: 1000
    }
    const request = {
      ...pageMessage('mcp.enable', 'tab-a'),
      type: 'mcp.feedbackDrafts',
      requestId: '77bf50b5-d652-4b94-9970-a537b6a32e1f',
      request: { operation: 'save', scope, item }
    }
    f.a.message(request)
    await vi.waitFor(() =>
      expect(f.a.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'mcp.feedbackDraftsResult', payload: { items: [item] } })
      )
    )
    f.a.disconnect()
    const client = createHubClient({ status: 'connecting' })
    const broker = new McpServiceWorkerBroker(client)
    const refreshed = createPort('https://www.figma.com/design/file-a/Design')
    broker.handlePort(refreshed.port)
    refreshed.message({
      ...pageMessage('mcp.enable', 'after-refresh'),
      document: { fileKey: 'file-a', fileName: 'Design', pageId: 'page-a', busy: false }
    })
    refreshed.message({
      ...request,
      sessionId: 'after-refresh',
      request: { operation: 'load', scope }
    })
    await vi.waitFor(() =>
      expect(refreshed.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'mcp.feedbackDraftsResult', payload: { items: [item] } })
      )
    )
    for (const otherScope of [
      { ...scope, taskId: 'other-task' },
      { ...scope, conversationId: 'other-thread' }
    ]) {
      refreshed.postMessage.mockClear()
      refreshed.message({
        ...request,
        sessionId: 'after-refresh',
        request: { operation: 'load', scope: otherScope }
      })
      await vi.waitFor(() =>
        expect(refreshed.postMessage).toHaveBeenCalledWith(
          expect.objectContaining({ type: 'mcp.feedbackDraftsResult', payload: { items: [] } })
        )
      )
    }
    refreshed.message({
      ...request,
      sessionId: 'after-refresh',
      request: { operation: 'comment', scope, comment: 'One more change' }
    })
    await vi.waitFor(() =>
      expect(refreshed.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ payload: { items: [item], comment: 'One more change' } })
      )
    )
    refreshed.message({
      ...pageMessage('mcp.enable', 'after-refresh'),
      type: 'mcp.designAction',
      draftScope: scope,
      action: {
        requestId: request.requestId,
        taskId: 'task-a',
        epoch: 0,
        action: 'feedback',
        feedback: {
          id: request.requestId,
          fileKey: 'file-a',
          mode: 'queue',
          items: [item],
          createdAt: 1001
        }
      }
    })
    await vi.waitFor(() =>
      expect(refreshed.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'mcp.designActionResult',
          result: expect.objectContaining({ status: 'failed' })
        })
      )
    )
    expect(client.sendDesignAction).not.toHaveBeenCalled()
    refreshed.postMessage.mockClear()
    refreshed.message({
      ...request,
      sessionId: 'after-refresh',
      request: { operation: 'clear', scope }
    })
    await vi.waitFor(() =>
      expect(refreshed.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'mcp.feedbackDraftsResult', payload: { items: [] } })
      )
    )
  })

  it('routes to a bound tab after a different tab is activated, and never falls back if it disappears', async () => {
    const f = designBroker()
    const call: ToolCallMessage = {
      type: 'toolCall',
      id: 'design-write',
      route: { gatewayId: 'gateway-a', sessionId: 'tab-a', fileKey: 'file-a', taskId: 'task-a' },
      payload: { name: 'apply_canvas', args: { mode: 'create', markup: '<div />' } }
    }
    f.a.postMessage.mockClear()
    f.b.postMessage.mockClear()
    f.internals.routeToolCall(call)
    await vi.waitFor(() =>
      expect(f.a.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'mcp.toolCall', route: call.route })
      )
    )
    expect(f.b.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'mcp.toolCall' })
    )
    f.a.disconnect()
    f.b.postMessage.mockClear()
    f.internals.routeToolCall({ ...call, id: 'late-write' })
    expect(f.client.sendToolResult).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'late-write',
        error: expect.objectContaining({
          code: 'CANVAS_APPLY_ABORTED',
          message: expect.stringContaining('DESIGN_TARGET_CHANGED')
        })
      })
    )
    expect(f.b.postMessage).not.toHaveBeenCalled()
  })

  it('fences previous gateway requests and publishes actual session metadata', () => {
    const f = designBroker()
    expect(f.client.sendSessions).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sessions: expect.arrayContaining([
          expect.objectContaining({ sessionId: 'tab-a', tabId: 1, documentId: 'document-tab-a' })
        ])
      })
    )
    f.a.postMessage.mockClear()
    f.internals.routeToolCall({
      type: 'toolCall',
      id: 'old-call',
      route: { gatewayId: 'old-gateway', sessionId: 'tab-a', fileKey: 'file-a' },
      payload: { name: 'get_structure', args: {} }
    })
    expect(f.a.postMessage).not.toHaveBeenCalled()
    f.a.message({
      ...pageMessage('mcp.enable', 'tab-a'),
      type: 'mcp.sessionInfo',
      document: { fileKey: 'file-a', fileName: 'Design', pageId: 'page-b', busy: true }
    })
    expect(f.client.sendSessions).toHaveBeenLastCalledWith(
      expect.objectContaining({
        activeSessionId: 'tab-b',
        sessions: expect.arrayContaining([
          expect.objectContaining({
            sessionId: 'tab-a',
            pageId: 'page-b',
            busy: true,
            tabId: 1,
            documentId: 'document-tab-a'
          })
        ])
      })
    )
  })

  it('only synchronizes task state to the matching file and validates the stop sender', async () => {
    const f = designBroker()
    const task = {
      taskId: 'task-a',
      title: 'Settings',
      status: 'active' as const,
      operation: null,
      target: { sessionId: 'tab-a', fileKey: 'file-a', fileName: 'Design', pageId: 'page-a' },
      expiresAt: 300000,
      revision: 1
    }
    f.a.postMessage.mockClear()
    f.b.postMessage.mockClear()
    await f.internals.routeDesignTask({ type: 'designTaskState', task })
    expect(f.a.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'mcp.designTaskState', task })
    )
    expect(f.b.postMessage).not.toHaveBeenCalled()
    const action = {
      requestId: '00000000-0000-4000-8000-000000000001',
      taskId: 'task-a',
      epoch: 0,
      action: 'stop'
    }
    f.b.message({ ...pageMessage('mcp.enable', 'tab-a'), type: 'mcp.designAction', action })
    expect(f.client.sendDesignAction).not.toHaveBeenCalled()
    f.a.message({ ...pageMessage('mcp.enable', 'tab-a'), type: 'mcp.designAction', action })
    await vi.waitFor(() =>
      expect(f.client.sendDesignAction).toHaveBeenCalledWith({
        type: 'designAction',
        sessionId: 'tab-a',
        action
      })
    )
  })
})

function toolResult(callId: string, sessionId = 'session-1') {
  return {
    callId,
    payload: { ok: true },
    sessionId,
    source: TEMPAD_MCP_BROWSER_SOURCE,
    type: 'mcp.toolResult',
    version: TEMPAD_MCP_BROWSER_PROTOCOL_VERSION
  }
}

function assetUpload(
  sessionId = 'session-1'
): Extract<PageToBridgeMessage, { type: 'mcp.uploadAsset' }> {
  return {
    payload: {
      base64: 'AQID',
      hash: ASSET_HASH,
      metadata: { height: 20, themeable: true, width: 10 },
      mimeType: 'image/png'
    },
    requestId: 'upload-1',
    sessionId,
    source: TEMPAD_MCP_BROWSER_SOURCE,
    type: 'mcp.uploadAsset',
    version: TEMPAD_MCP_BROWSER_PROTOCOL_VERSION
  }
}

function assetDownload(
  sessionId = 'session-1'
): Extract<PageToBridgeMessage, { type: 'mcp.downloadAsset' }> {
  return {
    payload: { hash: ASSET_HASH },
    requestId: 'download-1',
    sessionId,
    source: TEMPAD_MCP_BROWSER_SOURCE,
    type: 'mcp.downloadAsset',
    version: TEMPAD_MCP_BROWSER_PROTOCOL_VERSION
  }
}

function routeToolCall(broker: McpServiceWorkerBroker, id = 'call-1'): void {
  const internals = broker as unknown as BrokerInternals
  internals.routeToolCall({
    id,
    payload: { args: { nodeId: '1:2' }, name: 'get_code' },
    type: 'toolCall'
  })
}

function flushMicrotasks(): Promise<void> {
  return Promise.resolve().then(() => undefined)
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('mcp/broker/service-worker', () => {
  it('wires runtime ports while ignoring unrelated ports, invalid senders, and malformed traffic', () => {
    let connectListener: ((port: McpBrokerPort) => void) | undefined
    vi.stubGlobal('browser', {
      permissions: { contains: vi.fn(), request: vi.fn() },
      runtime: {
        onConnect: {
          addListener: vi.fn((listener: typeof connectListener) => {
            connectListener = listener
          })
        },
        onMessage: { addListener: vi.fn() }
      }
    })
    const hubClient = createHubClient()
    const broker = new McpServiceWorkerBroker(hubClient)
    broker.start()

    const unrelated = createPort('https://www.figma.com/design/abc/File')
    Object.assign(unrelated.port, { name: 'other-port' })
    connectListener?.(unrelated.port)
    expect(unrelated.port.onMessage.addListener).not.toHaveBeenCalled()

    const malformedSender = createPort('not a URL')
    connectListener?.(malformedSender.port)
    expect(malformedSender.port.disconnect).toHaveBeenCalledTimes(1)

    const valid = createPort('https://www.figma.com/design/abc/File')
    connectListener?.(valid.port)
    valid.message({ type: 'not-tempad' })
    expect(valid.port.onMessage.addListener).toHaveBeenCalledTimes(1)
    expect(hubClient.start).not.toHaveBeenCalled()
  })

  it('rejects session ports without a Figma sender URL', () => {
    const broker = new McpServiceWorkerBroker(createHubClient())
    const { port } = createPort()

    broker.handlePort(port)

    expect(port.disconnect).toHaveBeenCalledTimes(1)
  })

  it('does not let a replaced port disconnect unregister the current session', () => {
    const broker = new McpServiceWorkerBroker(createHubClient())
    const first = createPort('https://www.figma.com/design/abc/File')
    const second = createPort('https://www.figma.com/design/abc/File')

    broker.handlePort(first.port)
    first.message(pageMessage('mcp.enable'))
    broker.handlePort(second.port)
    second.message(pageMessage('mcp.enable'))

    const callsBeforeDisconnect = second.postMessage.mock.calls.length
    first.disconnect()
    second.message(pageMessage('mcp.activateSession'))

    expect(second.postMessage.mock.calls.length).toBeGreaterThan(callsBeforeDisconnect)
  })

  it('routes tool calls to the active session and forwards matching results', async () => {
    const hubClient = createHubClient()
    const broker = new McpServiceWorkerBroker(hubClient)
    const session = createPort('https://www.figma.com/design/abc/File')

    broker.handlePort(session.port)
    session.message(pageMessage('mcp.enable'))
    await vi.waitFor(() => expect(hubClient.start).toHaveBeenCalled())
    routeToolCall(broker)

    expect(session.postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        callId: 'call-1',
        type: 'mcp.toolCall'
      })
    )

    session.message(toolResult('call-1'))

    expect(hubClient.sendToolResult).toHaveBeenCalledWith({
      id: 'call-1',
      payload: { ok: true },
      type: 'toolResult'
    })

    routeToolCall(broker)
    const { payload: _payload, ...failedResult } = toolResult('call-1')
    session.message({ ...failedResult, error: { message: 'failed' } })
    expect(hubClient.sendToolResult).toHaveBeenLastCalledWith({
      error: { message: 'failed' },
      id: 'call-1',
      type: 'toolResult'
    })
  })

  it('rejects pending work when one port replaces and then disables its session', () => {
    const hubClient = createHubClient()
    const broker = new McpServiceWorkerBroker(hubClient)
    const session = createPort('https://www.figma.com/design/abc/File')

    broker.handlePort(session.port)
    session.message(pageMessage('mcp.enable', 'session-a'))
    session.message(pageMessage('mcp.activateSession', 'session-a'))
    routeToolCall(broker)
    session.message(pageMessage('mcp.enable', 'session-b'))

    expect(hubClient.sendToolResult).toHaveBeenCalledWith({
      error: {
        code: TEMPAD_MCP_ERROR_CODES.EXTENSION_DISCONNECTED,
        message: 'Figma session was replaced before providing a result.'
      },
      id: 'call-1',
      type: 'toolResult'
    })

    session.message(pageMessage('mcp.disable', 'session-b'))
    expect(hubClient.stop).toHaveBeenCalledTimes(1)
  })

  it('activates the hub only for an explicit session activation request', () => {
    const snapshot: Partial<ReturnType<McpBrokerHubClient['getSnapshot']>> = {
      activeId: 'other-gateway',
      registeredId: 'gateway-1',
      status: 'connected'
    }
    const hubClient = createHubClient(snapshot)
    const broker = new McpServiceWorkerBroker(hubClient)
    const session = createPort('https://www.figma.com/design/abc/File')

    broker.handlePort(session.port)
    session.message(pageMessage('mcp.enable'))

    expect(hubClient.sendActivate).not.toHaveBeenCalled()
    expect(session.postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({ activeSessionId: null }),
        type: 'mcp.state'
      })
    )

    session.message(pageMessage('mcp.activateSession'))

    expect(hubClient.sendActivate).toHaveBeenCalledTimes(1)
    snapshot.activeId = 'gateway-1'
    session.message(pageMessage('mcp.activateSession'))
    expect(hubClient.sendActivate).toHaveBeenCalledTimes(1)
  })

  it.each(['gateway-1', 'gateway-2'])(
    'preserves the explicit tab choice across WebSocket registration %s',
    (gatewayId) => {
      const snapshot: Partial<ReturnType<McpBrokerHubClient['getSnapshot']>> = {
        activeId: 'gateway-1',
        registeredId: 'gateway-1',
        status: 'connected'
      }
      const hubClient = createHubClient(snapshot)
      const broker = new McpServiceWorkerBroker(hubClient)
      const internals = broker as unknown as BrokerInternals
      internals.handleHubSnapshot(hubClient.getSnapshot())
      const first = createPort('https://www.figma.com/design/abc/File')
      const second = createPort('https://www.figma.com/design/def/File')

      broker.handlePort(first.port)
      first.message(pageMessage('mcp.enable', 'session-a'))
      broker.handlePort(second.port)
      second.message(pageMessage('mcp.enable', 'session-b'))
      second.message(pageMessage('mcp.activateSession', 'session-b'))

      snapshot.registeredId = null
      snapshot.activeId = null
      snapshot.status = 'connecting'
      internals.handleHubSnapshot(hubClient.getSnapshot())
      snapshot.activeId = gatewayId
      snapshot.registeredId = gatewayId
      snapshot.status = 'connected'
      internals.handleHubSnapshot(hubClient.getSnapshot())
      internals.routeToolCall({
        id: 'call-after-reconnect',
        payload: { args: undefined, name: 'get_code' },
        type: 'toolCall'
      })

      expect(hubClient.sendToolResult).not.toHaveBeenCalled()
      expect(second.postMessage).toHaveBeenLastCalledWith(
        expect.objectContaining({ type: 'mcp.toolCall', callId: 'call-after-reconnect' })
      )
    }
  )

  it('restores an explicit badge selection after a worker restart, independent of port arrival order', async () => {
    const first = designBroker()
    await vi.waitFor(async () => {
      const stored = await browser.storage.session.get(null)
      expect(Object.values(stored)).toContainEqual(
        expect.objectContaining({ sessionId: 'tab-b', documentId: 'document-tab-b' })
      )
    })
    first.b.disconnect()

    const client = createHubClient({
      activeId: 'gateway-new',
      registeredId: 'gateway-new',
      status: 'connected'
    })
    const broker = new McpServiceWorkerBroker(client)
    for (const id of ['b', 'a']) {
      const port = createPort(`https://www.figma.com/design/file-${id}/Design`)
      port.port.sender!.tab!.id = id === 'a' ? 1 : 2
      port.port.sender!.documentId = `document-tab-${id}`
      broker.handlePort(port.port)
      port.message({
        ...pageMessage('mcp.enable', `tab-${id}`),
        document: { fileKey: `file-${id}`, fileName: 'Design', pageId: 'page-a', busy: false }
      })
    }
    await vi.waitFor(() => {
      expect(client.sendSessions).toHaveBeenLastCalledWith(
        expect.objectContaining({ activeSessionId: 'tab-b' })
      )
    })
  })

  it('holds routing for a saved tab until it returns or a fresh tab inventory proves it closed', async () => {
    await browser.storage.session.set({
      'tempad.mcp.badge-selection': {
        sessionId: 'tab-b',
        tabId: 2,
        documentId: 'document-tab-b',
        fileKey: 'file-b'
      }
    })
    const query = vi.fn().mockResolvedValue([{ id: 1 }, { id: 2 }])
    vi.stubGlobal('browser', { ...browser, tabs: { query } })
    const client = createHubClient({
      activeId: 'gateway-a',
      registeredId: 'gateway-a',
      status: 'connected'
    })
    const broker = new McpServiceWorkerBroker(client)
    const ports = ['a', 'b'].map((id, index) => {
      const port = createPort(`https://www.figma.com/design/file-${id}/Design`)
      port.port.sender!.tab!.id = index + 1
      port.port.sender!.documentId = `document-tab-${id}`
      broker.handlePort(port.port)
      return port
    })
    const enable = (index: number) =>
      ports[index]!.message({
        ...pageMessage('mcp.enable', index === 0 ? 'tab-a' : 'tab-b'),
        document: {
          fileKey: index === 0 ? 'file-a' : 'file-b',
          fileName: 'Design',
          pageId: 'page-a',
          busy: false
        }
      })
    enable(0)
    await vi.waitFor(() => expect(client.start).toHaveBeenCalled())
    expect(client.sendSessions).toHaveBeenCalled()
    expect(
      vi
        .mocked(client.sendSessions)
        .mock.calls.every(([snapshot]) => snapshot.activeSessionId === null)
    ).toBe(true)
    ;(broker as unknown as BrokerInternals).handleHubSnapshot(client.getSnapshot())
    expect(ports[0]!.postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: 'mcp.state',
        payload: expect.objectContaining({
          sessionId: 'tab-a',
          activeSessionId: null,
          errorMessage: 'The selected Figma tab is unavailable.'
        })
      })
    )
    expect(JSON.stringify(ports[0]!.postMessage.mock.lastCall)).not.toContain('tab-b')
    enable(1)
    expect(client.sendSessions).toHaveBeenLastCalledWith(
      expect.objectContaining({ activeSessionId: 'tab-b' })
    )
    expect(ports[0]!.postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({ payload: expect.objectContaining({ errorMessage: null }) })
    )
    ports[1]!.disconnect()
    await vi.waitFor(() => expect(query).toHaveBeenCalled())
    expect(client.sendSessions).toHaveBeenLastCalledWith(
      expect.objectContaining({ activeSessionId: null })
    )
    expect(ports[0]!.postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({
          errorMessage: 'The selected Figma tab is unavailable.'
        })
      })
    )
    query.mockResolvedValue([{ id: 1 }])
    ;(broker as unknown as BrokerInternals).handleHubSnapshot({
      ...client.getSnapshot(),
      registeredId: 'replacement-hub'
    })
    await vi.waitFor(() =>
      expect(client.sendSessions).toHaveBeenLastCalledWith(
        expect.objectContaining({ activeSessionId: 'tab-a' })
      )
    )
    expect(ports[0]!.postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({ payload: expect.objectContaining({ errorMessage: null }) })
    )
  })

  it.each([null, 'Hub connection lost.'])(
    'clears unavailable-tab guidance on explicit takeover without replacing Hub errors: %s',
    async (errorMessage) => {
      const f = designBroker()
      await vi.waitFor(() => expect(f.client.start).toHaveBeenCalled())
      vi.spyOn(f.client, 'getSnapshot').mockReturnValue({
        ...f.client.getSnapshot(),
        errorMessage
      })
      f.b.disconnect()
      expect(f.a.postMessage).toHaveBeenLastCalledWith(
        expect.objectContaining({
          payload: expect.objectContaining({
            activeSessionId: null,
            errorMessage: errorMessage ?? 'The selected Figma tab is unavailable.'
          })
        })
      )
      f.a.message(pageMessage('mcp.activateSession', 'tab-a'))
      expect(f.a.postMessage).toHaveBeenLastCalledWith(
        expect.objectContaining({
          payload: expect.objectContaining({ activeSessionId: 'tab-a', errorMessage })
        })
      )
    }
  )

  it.each([
    { tabId: 3, documentId: 'document-tab-b', fileKey: 'file-b' },
    { tabId: 2, documentId: 'replacement-document', fileKey: 'file-b' },
    { tabId: 2, documentId: 'document-tab-b', fileKey: 'different-file' }
  ])('does not restore a badge choice into a different identity: %j', async (identity) => {
    designBroker()
    await vi.waitFor(async () => {
      expect(Object.values(await browser.storage.session.get(null))).toContainEqual(
        expect.objectContaining({ sessionId: 'tab-b' })
      )
    })
    const client = createHubClient({ activeId: 'new', registeredId: 'new', status: 'connected' })
    const broker = new McpServiceWorkerBroker(client)
    for (const id of ['a', 'b']) {
      const port = createPort(`https://www.figma.com/design/file-${id}/Design`)
      port.port.sender!.tab!.id = id === 'a' ? 1 : identity.tabId
      port.port.sender!.documentId = id === 'a' ? 'document-tab-a' : identity.documentId
      broker.handlePort(port.port)
      port.message({
        ...pageMessage('mcp.enable', `tab-${id}`),
        document: {
          fileKey: id === 'a' ? 'file-a' : identity.fileKey,
          fileName: 'Design',
          pageId: 'page-a',
          busy: false
        }
      })
    }
    await vi.waitFor(async () => {
      expect(Object.values(await browser.storage.session.get(null))).toContain(null)
    })
    expect(client.sendSessions).toHaveBeenLastCalledWith(
      expect.objectContaining({ activeSessionId: null })
    )
  })

  it('clears explicit selection on an in-document file change and does not expose another tab ID', async () => {
    const f = designBroker()
    expect(f.a.postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: 'mcp.state',
        payload: expect.objectContaining({ activeSessionId: null })
      })
    )
    expect(f.b.postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: 'mcp.state',
        payload: expect.objectContaining({ activeSessionId: 'tab-b' })
      })
    )
    f.b.message({
      ...pageMessage('mcp.enable', 'tab-b'),
      type: 'mcp.sessionInfo',
      document: { fileKey: 'new-file', fileName: 'New', pageId: 'page-a', busy: false }
    })
    expect(f.client.sendSessions).toHaveBeenLastCalledWith(
      expect.objectContaining({ activeSessionId: null })
    )
    await vi.waitFor(async () => {
      expect(Object.values(await browser.storage.session.get(null))).toContain(null)
    })
  })

  it('clears a manually disabled choice but keeps current routing if storage writes fail', async () => {
    const f = designBroker()
    await vi.waitFor(async () => {
      expect(Object.values(await browser.storage.session.get(null))).toContainEqual(
        expect.objectContaining({ sessionId: 'tab-b' })
      )
    })
    f.b.message(pageMessage('mcp.disable', 'tab-b'))
    await vi.waitFor(async () => {
      expect(Object.values(await browser.storage.session.get(null))).toContain(null)
    })
    vi.spyOn(browser.storage.session, 'set').mockRejectedValue(new Error('storage unavailable'))
    f.b.message({
      ...pageMessage('mcp.enable', 'tab-b'),
      document: { fileKey: 'file-b', fileName: 'Design', pageId: 'page-a', busy: false }
    })
    f.b.message(pageMessage('mcp.activateSession', 'tab-b'))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(f.client.sendSessions).toHaveBeenLastCalledWith(
      expect.objectContaining({ activeSessionId: 'tab-b' })
    )
  })

  it('does not let a delayed storage read overwrite a newer badge choice', async () => {
    designBroker()
    await vi.waitFor(async () => {
      expect(Object.values(await browser.storage.session.get(null))).toContainEqual(
        expect.objectContaining({ sessionId: 'tab-b' })
      )
    })
    const stored = await browser.storage.session.get(null)
    let finishRead!: (value: Record<string, unknown>) => void
    vi.spyOn(browser.storage.session, 'get').mockImplementationOnce(
      () =>
        new Promise<Record<string, unknown>>((resolve) => {
          finishRead = resolve
        })
    )
    const next = designBroker()
    next.a.message(pageMessage('mcp.activateSession', 'tab-a'))
    finishRead(stored)
    await vi.waitFor(async () => {
      expect(Object.values(await browser.storage.session.get(null))).toContainEqual(
        expect.objectContaining({ sessionId: 'tab-a' })
      )
    })
    expect(next.client.sendSessions).toHaveBeenLastCalledWith(
      expect.objectContaining({ activeSessionId: 'tab-a' })
    )
  })

  it('forgets the saved badge when its tab closes', async () => {
    const f = designBroker()
    let removed!: (tabId: number) => void
    vi.stubGlobal('browser', {
      ...browser,
      tabs: {
        onRemoved: {
          addListener: (listener: typeof removed) => {
            removed = listener
          }
        }
      },
      runtime: { onConnect: { addListener: vi.fn() }, onMessage: { addListener: vi.fn() } }
    })
    f.broker.start()
    removed(2)
    await vi.waitFor(async () => {
      expect(Object.values(await browser.storage.session.get(null))).toContain(null)
    })
  })

  it('waits for saved selection before permission-driven connection, then restores after page identity arrives', async () => {
    designBroker()
    await vi.waitFor(async () => {
      expect(Object.values(await browser.storage.session.get(null))).toContainEqual(
        expect.objectContaining({ sessionId: 'tab-b' })
      )
    })
    const stored = await browser.storage.session.get(null)
    let finishRead!: (value: Record<string, unknown>) => void
    vi.spyOn(browser.storage.session, 'get').mockImplementationOnce(
      () =>
        new Promise<Record<string, unknown>>((resolve) => {
          finishRead = resolve
        })
    )
    vi.stubGlobal('browser', {
      ...browser,
      permissions: { contains: vi.fn().mockResolvedValue(true) }
    })
    const client = createHubClient()
    const broker = new McpServiceWorkerBroker(client)
    const a = createPort('https://www.figma.com/design/file-a/Design')
    const b = createPort('https://www.figma.com/design/file-b/Design')
    b.port.sender!.tab!.id = 2
    b.port.sender!.documentId = 'document-tab-b'
    for (const [port, id] of [
      [a, 'a'],
      [b, 'b']
    ] as const) {
      broker.handlePort(port.port)
      port.message(pageMessage('mcp.enable', `tab-${id}`))
    }
    await (broker as unknown as BrokerInternals).handlePermissionMessage('mcp.permissions.contains')
    expect(client.start).not.toHaveBeenCalled()
    finishRead(stored)
    await vi.waitFor(() => expect(client.start).toHaveBeenCalled())
    vi.spyOn(client, 'getSnapshot').mockReturnValue({
      ...client.getSnapshot(),
      status: 'connected',
      registeredId: 'restored',
      activeId: 'restored'
    })
    ;(broker as unknown as BrokerInternals).handleHubSnapshot(client.getSnapshot())
    expect(client.sendSessions).toHaveBeenLastCalledWith(
      expect.objectContaining({ activeSessionId: null })
    )
    b.message({
      ...pageMessage('mcp.enable', 'tab-b'),
      type: 'mcp.sessionInfo',
      document: { fileKey: 'file-b', fileName: 'Design', pageId: 'page-a', busy: false }
    })
    expect(client.sendSessions).toHaveBeenLastCalledWith(
      expect.objectContaining({ activeSessionId: 'tab-b' })
    )
  })

  it('does not persist choices without a document identity', async () => {
    const f = designBroker()
    delete f.b.port.sender!.documentId
    f.b.message(pageMessage('mcp.activateSession', 'tab-b'))
    await vi.waitFor(async () => {
      expect(Object.values(await browser.storage.session.get(null))).toContain(null)
    })
    expect(f.client.sendSessions).toHaveBeenLastCalledWith(
      expect.objectContaining({ activeSessionId: 'tab-b' })
    )
  })

  it('does not reactivate a choice disabled and reenabled while saved identity is loading', async () => {
    const saved = {
      'tempad.mcp.badge-selection': {
        sessionId: 'tab-b',
        tabId: 2,
        documentId: 'document-tab-b',
        fileKey: 'file-b'
      }
    }
    let finishRead!: (value: Record<string, unknown>) => void
    vi.spyOn(browser.storage.session, 'get').mockImplementationOnce(
      () =>
        new Promise<Record<string, unknown>>((resolve) => {
          finishRead = resolve
        })
    )
    const client = createHubClient({
      registeredId: 'gateway',
      activeId: 'gateway',
      status: 'connected'
    })
    const broker = new McpServiceWorkerBroker(client)
    for (const id of ['a', 'b']) {
      const port = createPort(`https://www.figma.com/design/file-${id}/Design`)
      port.port.sender!.tab!.id = id === 'a' ? 1 : 2
      port.port.sender!.documentId = `document-tab-${id}`
      const enable = {
        ...pageMessage('mcp.enable', `tab-${id}`),
        document: { fileKey: `file-${id}`, fileName: 'Design', pageId: 'page-a', busy: false }
      }
      broker.handlePort(port.port)
      port.message(enable)
      if (id === 'b') {
        port.message(pageMessage('mcp.disable', 'tab-b'))
        port.message(enable)
      }
    }
    finishRead(saved)
    await vi.waitFor(async () => {
      expect(Object.values(await browser.storage.session.get(null))).toContain(null)
    })
    expect(client.sendSessions).toHaveBeenLastCalledWith(
      expect.objectContaining({ activeSessionId: null })
    )
  })

  it('ignores session control messages from ports that do not own the session', async () => {
    const hubClient = createHubClient()
    const broker = new McpServiceWorkerBroker(hubClient)
    const first = createPort('https://www.figma.com/design/abc/File')
    const second = createPort('https://www.figma.com/design/abc/File')

    broker.handlePort(first.port)
    first.message(pageMessage('mcp.enable', 'session-a'))
    await vi.waitFor(() => expect(hubClient.start).toHaveBeenCalled())
    broker.handlePort(second.port)
    second.message(pageMessage('mcp.disable', 'session-a'))
    second.message(pageMessage('mcp.activateSession', 'session-a'))
    routeToolCall(broker)

    expect(first.postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        callId: 'call-1',
        type: 'mcp.toolCall'
      })
    )
    expect(hubClient.sendToolResult).not.toHaveBeenCalled()
  })

  it.each([true, false])(
    'retains a terminal receipt until acknowledgment after send returned %s',
    async (sent) => {
      const snapshot = {
        status: 'connected' as const,
        registeredId: 'gateway-1',
        terminalReceiptGeneration: 'hub'
      }
      const client = createHubClient(snapshot)
      vi.mocked(client.sendToolResult).mockReturnValue(sent)
      const broker = new McpServiceWorkerBroker(client)
      const internals = broker as unknown as BrokerInternals
      internals.handleHubSnapshot(client.getSnapshot())
      const page = createPort('https://www.figma.com/design/abc/File')
      broker.handlePort(page.port)
      page.message(pageMessage('mcp.enable'))
      await vi.waitFor(() => expect(client.start).toHaveBeenCalled())
      const receipt = { generation: 'hub', receiptId: 'receipt' }
      const call = {
        type: 'toolCall' as const,
        id: 'call',
        terminalReceipt: receipt,
        payload: { name: 'apply_canvas', args: {} }
      }
      internals.routeToolCall(call)
      internals.flushToolCompletions()
      expect(client.sendToolCompletion).not.toHaveBeenCalled() // Still executing.
      page.message(toolResult('call'))
      expect(client.sendToolResult).toHaveBeenCalledOnce()
      expect(client.sendToolCompletion).toHaveBeenCalledWith({
        type: 'toolCompletion',
        id: 'call',
        ...receipt
      })
      const beforeReconnect = vi.mocked(client.sendToolCompletion).mock.calls.length
      snapshot.status = 'connected'
      snapshot.registeredId = 'gateway-2'
      internals.handleHubSnapshot(client.getSnapshot())
      expect(client.sendToolCompletion).toHaveBeenCalledTimes(beforeReconnect + 1)
      expect(vi.mocked(client.sendSessions).mock.invocationCallOrder.at(-1)).toBeLessThan(
        vi.mocked(client.sendToolCompletion).mock.invocationCallOrder.at(-1)!
      )
      internals.handleToolCompletionAck({
        type: 'toolCompletionAck',
        id: 'call',
        ...receipt,
        receiptId: 'wrong',
        accepted: true
      })
      internals.flushToolCompletions()
      expect(client.sendToolCompletion).toHaveBeenCalledTimes(beforeReconnect + 2)
      internals.handleToolCompletionAck({
        type: 'toolCompletionAck',
        id: 'call',
        ...receipt,
        accepted: true
      })
      internals.flushToolCompletions()
      expect(client.sendToolCompletion).toHaveBeenCalledTimes(beforeReconnect + 2)
      expect(client.sendToolResult).toHaveBeenCalledOnce() // No payload/write replay.
    }
  )

  it.each(['same-hub', 'new-hub', 'durable-hub', 'new-page', 'port-disconnect'] as const)(
    'handles a late page result after %s without replaying the call',
    async (kind) => {
      const snapshot: Partial<ReturnType<McpBrokerHubClient['getSnapshot']>> = {
        status: 'connected',
        registeredId: 'gateway-1',
        terminalReceiptGeneration: 'hub',
        ...(kind === 'durable-hub' ? { durableTerminalReceipts: true } : {})
      }
      const client = createHubClient(snapshot)
      const broker = new McpServiceWorkerBroker(client)
      const internals = broker as unknown as BrokerInternals
      internals.handleHubSnapshot(client.getSnapshot())
      const page = createPort('https://www.figma.com/design/abc/File')
      broker.handlePort(page.port)
      page.message(pageMessage('mcp.enable'))
      await vi.waitFor(() => expect(client.start).toHaveBeenCalled())
      internals.routeToolCall({
        type: 'toolCall',
        id: 'late',
        terminalReceipt: { generation: 'hub', receiptId: 'receipt' },
        payload: { name: 'apply_canvas', args: {} }
      })
      snapshot.status = 'connecting'
      snapshot.registeredId = null
      internals.handleHubSnapshot(client.getSnapshot())
      if (kind === 'new-page') page.message(pageMessage('mcp.disable'))
      if (kind === 'port-disconnect') page.disconnect()
      snapshot.status = 'connected'
      snapshot.registeredId = 'gateway-2'
      if (kind === 'new-hub' || kind === 'durable-hub')
        snapshot.terminalReceiptGeneration = 'new-hub'
      internals.handleHubSnapshot(client.getSnapshot())
      page.message(toolResult('late'))
      expect(client.sendToolCompletion).toHaveBeenCalledTimes(
        ['same-hub', 'durable-hub'].includes(kind) ? 1 : 0
      )
      if (kind === 'port-disconnect')
        expect(client.sendToolResult).toHaveBeenCalledWith(
          expect.objectContaining({
            error: expect.objectContaining({ code: 'EXTENSION_DISCONNECTED' })
          })
        )
      expect(
        page.postMessage.mock.calls.filter(
          ([message]) => (message as { type: string }).type === 'mcp.toolCall'
        )
      ).toHaveLength(1)
    }
  )

  it('rejects excess calls before page dispatch instead of evicting unacknowledged completions', async () => {
    const client = createHubClient({
      status: 'connected',
      registeredId: 'gateway',
      terminalReceiptGeneration: 'hub'
    })
    const broker = new McpServiceWorkerBroker(client)
    const internals = broker as unknown as BrokerInternals
    internals.handleHubSnapshot(client.getSnapshot())
    const page = createPort('https://www.figma.com/design/abc/File')
    broker.handlePort(page.port)
    page.message(pageMessage('mcp.enable'))
    await vi.waitFor(() => expect(client.start).toHaveBeenCalled())
    for (let index = 0; index < 129; index++) {
      internals.routeToolCall({
        type: 'toolCall',
        id: String(index),
        terminalReceipt: { generation: 'hub', receiptId: String(index) },
        payload: { name: 'get_structure', args: {} }
      })
    }
    expect(
      page.postMessage.mock.calls.filter(
        ([message]) => (message as { type: string }).type === 'mcp.toolCall'
      )
    ).toHaveLength(128)
    expect(client.sendToolResult).toHaveBeenLastCalledWith(
      expect.objectContaining({
        id: '128',
        error: expect.objectContaining({ code: 'EXTENSION_DELIVERY_FAILED' })
      })
    )
    page.message(toolResult('0'))
    expect(client.sendToolCompletion).toHaveBeenCalledWith(
      expect.objectContaining({ id: '0', receiptId: '0' })
    )
  })

  it('ignores tool results from ports that do not own the claimed session', () => {
    const hubClient = createHubClient()
    const broker = new McpServiceWorkerBroker(hubClient)
    const owner = createPort('https://www.figma.com/design/abc/File')
    const other = createPort('https://www.figma.com/design/def/File')

    broker.handlePort(owner.port)
    owner.message(pageMessage('mcp.enable', 'session-a'))
    broker.handlePort(other.port)
    other.message(pageMessage('mcp.enable', 'session-b'))
    owner.message(pageMessage('mcp.activateSession', 'session-a'))
    routeToolCall(broker)

    other.message(toolResult('call-1', 'session-a'))
    expect(hubClient.sendToolResult).not.toHaveBeenCalled()

    owner.message(toolResult('call-1', 'session-a'))
    expect(hubClient.sendToolResult).toHaveBeenCalledTimes(1)
  })

  it('prunes sessions that fail state delivery and rebroadcasts the current count', () => {
    const broker = new McpServiceWorkerBroker(
      createHubClient({ activeId: 'gateway-1', registeredId: 'gateway-1', status: 'connected' })
    )
    const first = createPort('https://www.figma.com/design/abc/File')
    const second = createPort('https://www.figma.com/design/abc/File')

    broker.handlePort(first.port)
    first.message(pageMessage('mcp.enable', 'session-a'))
    broker.handlePort(second.port)
    second.message(pageMessage('mcp.enable', 'session-b'))
    first.postMessage.mockClear()
    second.postMessage.mockClear()
    first.postMessage.mockImplementation(() => {
      throw new Error('port closed')
    })

    second.message(pageMessage('mcp.activateSession', 'session-b'))

    expect(second.postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({
          activeSessionId: 'session-b',
          sessionCount: 1
        }),
        type: 'mcp.state'
      })
    )
  })

  it('contains active-session delivery failure without stopping another live session', () => {
    const hubClient = createHubClient()
    const broker = new McpServiceWorkerBroker(hubClient)
    const failing = createPort('https://www.figma.com/design/abc/File')
    const survivor = createPort('https://www.figma.com/design/def/File')

    broker.handlePort(failing.port)
    failing.message(pageMessage('mcp.enable', 'session-a'))
    broker.handlePort(survivor.port)
    survivor.message(pageMessage('mcp.enable', 'session-b'))
    failing.message(pageMessage('mcp.activateSession', 'session-a'))
    failing.postMessage.mockImplementation(() => {
      throw new Error('port closed')
    })

    routeToolCall(broker)

    expect(hubClient.sendToolResult).toHaveBeenCalledWith({
      error: {
        code: TEMPAD_MCP_ERROR_CODES.EXTENSION_DELIVERY_FAILED,
        message: 'Figma session disconnected before receiving a tool call.'
      },
      id: 'call-1',
      type: 'toolResult'
    })
    expect(hubClient.stop).not.toHaveBeenCalled()
    expect(survivor.postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({ sessionCount: 1 }),
        type: 'mcp.state'
      })
    )
  })

  it('uploads assets through the hub asset server for the owning session', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 201, statusText: 'Created' })
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)
    const broker = new McpServiceWorkerBroker(
      createHubClient({ assetServerUrl: 'http://127.0.0.1:9000' })
    )
    const session = createPort('https://www.figma.com/design/abc/File')

    broker.handlePort(session.port)
    session.message(pageMessage('mcp.enable'))
    session.postMessage.mockClear()
    session.message(assetUpload())
    await flushMicrotasks()

    expect(fetchMock).toHaveBeenCalledWith(`http://127.0.0.1:9000/assets/${ASSET_HASH}`, {
      body: new Uint8Array([1, 2, 3]),
      headers: {
        'Content-Type': 'image/png',
        'X-Asset-Height': '20',
        'X-Asset-Themeable': 'true',
        'X-Asset-Width': '10'
      },
      method: 'POST',
      signal: expect.any(AbortSignal)
    })
    await vi.waitFor(() =>
      expect(session.postMessage).toHaveBeenCalledWith({
        requestId: 'upload-1',
        sessionId: 'session-1',
        source: TEMPAD_MCP_BROWSER_SOURCE,
        type: 'mcp.assetUploadResult',
        version: TEMPAD_MCP_BROWSER_PROTOCOL_VERSION
      })
    )
  })

  it.each([
    { operation: 'upload', status: 201 },
    { operation: 'upload', status: 507 },
    { operation: 'download', status: 404 },
    { operation: 'download', status: 503 }
  ])(
    'cancels the unread $operation response with status $status',
    async ({ operation, status }) => {
      const cancel = vi.fn(async () => {
        throw new Error('Cleanup failed')
      })
      const body = new ReadableStream<Uint8Array>({ cancel })
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(new Response(body, { status, statusText: 'Fixture' }))
      )
      const broker = new McpServiceWorkerBroker(
        createHubClient({ assetServerUrl: 'http://127.0.0.1:9000' })
      )
      const session = createPort('https://www.figma.com/design/abc/File')
      broker.handlePort(session.port)
      session.message(pageMessage('mcp.enable'))
      session.postMessage.mockClear()
      session.message(operation === 'upload' ? assetUpload() : assetDownload())
      await vi.waitFor(() => expect(session.postMessage).toHaveBeenCalled())
      expect(cancel).toHaveBeenCalledOnce()
      expect(body.locked).toBe(false)
      const result = session.postMessage.mock.lastCall![0]
      if (status === 201) expect(result).not.toHaveProperty('error')
      else if (operation === 'upload')
        expect(result).toMatchObject({
          error: { message: 'Upload failed with status 507 Fixture' }
        })
      else
        expect(result).toMatchObject({
          error: {
            code:
              status === 404
                ? TEMPAD_MCP_ERROR_CODES.ASSET_NOT_FOUND
                : TEMPAD_MCP_ERROR_CODES.ASSET_BRIDGE_UNAVAILABLE
          }
        })
    }
  )

  it('downloads and verifies hash-addressed assets for the owning session', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(new Uint8Array([1, 2, 3]), {
        headers: { 'Content-Type': 'image/png' },
        status: 200
      })
    )
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)
    const broker = new McpServiceWorkerBroker(
      createHubClient({ assetServerUrl: 'http://127.0.0.1:9000' })
    )
    const session = createPort('https://www.figma.com/design/abc/File')

    broker.handlePort(session.port)
    session.message(pageMessage('mcp.enable'))
    await flushMicrotasks()
    session.postMessage.mockClear()
    session.message(assetDownload())
    await flushMicrotasks()
    await flushMicrotasks()
    await vi.waitFor(() => expect(session.postMessage).toHaveBeenCalled())

    expect(fetchMock).toHaveBeenCalledWith(`http://127.0.0.1:9000/assets/${ASSET_HASH}`, {
      method: 'GET',
      signal: expect.any(AbortSignal)
    })
    expect(session.postMessage).toHaveBeenLastCalledWith({
      payload: {
        base64: 'AQID',
        mimeType: 'image/png',
        size: 3
      },
      requestId: 'download-1',
      sessionId: 'session-1',
      source: TEMPAD_MCP_BROWSER_SOURCE,
      type: 'mcp.assetDownloadResult',
      version: TEMPAD_MCP_BROWSER_PROTOCOL_VERSION
    })
  })

  it('returns a coded error when a downloaded asset is missing', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response(null, { status: 404 })) as unknown as typeof fetch
    )
    const broker = new McpServiceWorkerBroker(
      createHubClient({ assetServerUrl: 'http://127.0.0.1:9000' })
    )
    const session = createPort('https://www.figma.com/design/abc/File')

    broker.handlePort(session.port)
    session.message(pageMessage('mcp.enable'))
    session.postMessage.mockClear()
    session.message(assetDownload())
    await flushMicrotasks()
    await flushMicrotasks()

    expect(session.postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        error: {
          code: TEMPAD_MCP_ERROR_CODES.ASSET_NOT_FOUND,
          message: expect.stringContaining('was not found')
        },
        requestId: 'download-1',
        type: 'mcp.assetDownloadResult'
      })
    )
  })

  it('stops streaming assets once the bridge byte limit is exceeded', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(MCP_MAX_ASSET_BYTES))
        controller.enqueue(new Uint8Array([1]))
        controller.close()
      }
    })
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(stream, {
          headers: { 'Content-Type': 'image/png' },
          status: 200
        })
      ) as unknown as typeof fetch
    )
    const broker = new McpServiceWorkerBroker(
      createHubClient({ assetServerUrl: 'http://127.0.0.1:9000' })
    )
    const session = createPort('https://www.figma.com/design/abc/File')

    broker.handlePort(session.port)
    session.message(pageMessage('mcp.enable'))
    session.postMessage.mockClear()
    session.message(assetDownload())

    await vi.waitFor(() =>
      expect(session.postMessage).toHaveBeenLastCalledWith(
        expect.objectContaining({
          error: {
            code: TEMPAD_MCP_ERROR_CODES.ASSET_TOO_LARGE,
            message: expect.stringContaining('bridge limit')
          },
          requestId: 'download-1',
          type: 'mcp.assetDownloadResult'
        })
      )
    )
  })

  it('returns an asset upload error when the hub has no asset server URL', async () => {
    const broker = new McpServiceWorkerBroker(createHubClient())
    const session = createPort('https://www.figma.com/design/abc/File')

    broker.handlePort(session.port)
    session.message(pageMessage('mcp.enable'))
    await flushMicrotasks()
    session.postMessage.mockClear()
    session.message(assetUpload())
    await flushMicrotasks()

    expect(session.postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        error: {
          code: TEMPAD_MCP_ERROR_CODES.ASSET_SERVER_NOT_CONFIGURED,
          message: 'Asset server URL is not configured.'
        },
        requestId: 'upload-1',
        type: 'mcp.assetUploadResult'
      })
    )
  })

  it('reports non-successful asset uploads and cleans up failed result delivery', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 507, statusText: 'Quota' })
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)
    const hubClient = createHubClient({ assetServerUrl: 'http://127.0.0.1:9000' })
    const broker = new McpServiceWorkerBroker(hubClient)
    const session = createPort('https://www.figma.com/design/abc/File')

    broker.handlePort(session.port)
    session.message(pageMessage('mcp.enable'))
    session.postMessage.mockClear()
    session.message(assetUpload())
    await flushMicrotasks()
    await flushMicrotasks()

    expect(session.postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        error: { message: 'Upload failed with status 507 Quota' },
        requestId: 'upload-1',
        type: 'mcp.assetUploadResult'
      })
    )

    session.postMessage.mockImplementation(() => {
      throw new Error('port closed')
    })
    session.message({ ...assetUpload(), requestId: 'upload-2' })
    await flushMicrotasks()
    await flushMicrotasks()

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(hubClient.stop).toHaveBeenCalledTimes(1)
    expect(session.port.disconnect).toHaveBeenCalledOnce()
  })

  it('aborts stalled HTTP transfers when the page stops waiting even if the session stays open', async () => {
    vi.useFakeTimers()
    const delayed = Promise.withResolvers<Response>()
    const fetchMock = vi.fn<typeof fetch>().mockReturnValue(delayed.promise)
    vi.stubGlobal('fetch', fetchMock)
    const broker = new McpServiceWorkerBroker(
      createHubClient({ assetServerUrl: 'http://127.0.0.1:9000' })
    )
    const page = createPort('https://www.figma.com/design/abc/File')
    broker.handlePort(page.port)
    page.message(pageMessage('mcp.enable'))
    await vi.advanceTimersByTimeAsync(0)
    page.postMessage.mockClear()
    page.message(assetUpload())
    page.message(assetDownload())
    const signals = fetchMock.mock.calls.map(([, init]) => init!.signal!)
    expect(signals).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(MCP_TOOL_TIMEOUT_MS - 1)
    expect(signals.every((signal) => !signal.aborted)).toBe(true)
    await vi.advanceTimersByTimeAsync(1)
    expect(signals.every((signal) => signal.aborted)).toBe(true)
    delayed.resolve(new Response(null, { status: 201 }))
    await vi.advanceTimersByTimeAsync(0)
    expect(
      page.postMessage.mock.calls.flat().filter((event) => event.type.startsWith('mcp.asset'))
    ).toEqual([])
  })

  it('does not forward or reply to asset requests for a different or unknown session', () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const broker = new McpServiceWorkerBroker(
      createHubClient({ assetServerUrl: 'http://127.0.0.1:9000/private-fixture' })
    )
    const owner = createPort('https://www.figma.com/design/abc/File')
    const other = createPort('https://www.figma.com/design/xyz/File')
    broker.handlePort(owner.port)
    broker.handlePort(other.port)
    owner.message(pageMessage('mcp.enable', 'owner'))
    other.message(pageMessage('mcp.enable', 'other'))
    owner.postMessage.mockClear()
    other.postMessage.mockClear()
    for (const target of ['owner', 'unknown']) {
      other.message(assetUpload(target))
      other.message(assetDownload(target))
    }
    expect(fetchMock).not.toHaveBeenCalled()
    expect(owner.postMessage).not.toHaveBeenCalled()
    expect(other.postMessage).not.toHaveBeenCalled()
  })

  it.each([
    'same port',
    'replacement port',
    'failed replacement notification',
    'disconnect'
  ] as const)(
    'aborts transfers on %s without disturbing a successor or another session',
    async (change) => {
      vi.useFakeTimers()
      const oldUpload = Promise.withResolvers<Response>()
      const oldDownload = Promise.withResolvers<Response>()
      const otherUpload = Promise.withResolvers<Response>()
      const successorUpload = Promise.withResolvers<Response>()
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockReturnValueOnce(oldUpload.promise)
        .mockReturnValueOnce(oldDownload.promise)
        .mockReturnValueOnce(otherUpload.promise)
        .mockReturnValueOnce(successorUpload.promise)
      vi.stubGlobal('fetch', fetchMock)
      const client = createHubClient({ assetServerUrl: 'http://127.0.0.1:9000' })
      const broker = new McpServiceWorkerBroker(client)
      const first = createPort('https://www.figma.com/design/abc/File')
      const other = createPort('https://www.figma.com/design/other/File')
      const successor =
        change === 'same port' ? first : createPort('https://www.figma.com/design/abc/File')
      broker.handlePort(first.port)
      first.message(pageMessage('mcp.enable'))
      broker.handlePort(other.port)
      other.message(pageMessage('mcp.enable', 'other'))
      await vi.advanceTimersByTimeAsync(0)
      first.postMessage.mockClear()
      first.message(assetUpload())
      first.message(assetDownload())
      other.message(assetUpload('other'))
      if (change === 'same port') {
        first.message(pageMessage('mcp.enable', 'temporary'))
      } else {
        if (change === 'disconnect') first.disconnect()
        if (change === 'failed replacement notification') {
          first.postMessage.mockImplementation(() => {
            throw new Error('Port closed')
          })
        }
        broker.handlePort(successor.port)
      }
      successor.message(pageMessage('mcp.enable'))
      if (change !== 'disconnect') {
        expect(first.postMessage).toHaveBeenCalledWith(
          expect.objectContaining({
            type: 'mcp.state',
            payload: {
              sessionId: 'session-1',
              status: 'connecting',
              sessionCount: 0,
              activeSessionId: null,
              errorMessage: 'Agent disconnected.'
            }
          })
        )
      }
      if (change !== 'same port') {
        first.message(pageMessage('mcp.enable'))
        first.message(assetUpload())
        first.disconnect()
      }
      const requestId = 'successor-upload'
      successor.message({ ...assetUpload(), requestId })
      expect(fetchMock).toHaveBeenCalledTimes(4)
      expect(fetchMock.mock.calls.map(([, init]) => init?.signal?.aborted)).toEqual([
        true,
        true,
        false,
        false
      ])
      for (const port of new Set([first, successor, other])) port.postMessage.mockClear()

      // Both fetches ignore abort. Neither completion belongs to the current registration.
      oldUpload.reject(new Error('Late failure'))
      const bodyCancelled = vi.fn()
      oldDownload.resolve(new Response(new ReadableStream({ cancel: bodyCancelled })))
      await vi.advanceTimersByTimeAsync(0)
      expect(bodyCancelled).toHaveBeenCalledOnce()
      expect(first.postMessage).not.toHaveBeenCalled()
      expect(successor.postMessage).not.toHaveBeenCalled()
      expect(other.postMessage).not.toHaveBeenCalled()
      expect(client.stop).not.toHaveBeenCalled()

      otherUpload.resolve(new Response(null, { status: 201 }))
      successorUpload.resolve(new Response(null, { status: 201 }))
      await vi.advanceTimersByTimeAsync(0)
      expect(other.postMessage).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ type: 'mcp.assetUploadResult', sessionId: 'other' })
      )
      expect(successor.postMessage).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ type: 'mcp.assetUploadResult', requestId })
      )
      successor.message(pageMessage('mcp.activateSession'))
      routeToolCall(broker)
      expect(successor.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'mcp.toolCall', callId: 'call-1' })
      )
    }
  )

  it.each(['Hub reconnect', 'permission revoked'] as const)(
    'revokes the current HTTP transfers on %s and never delivers their late completion',
    async (change) => {
      vi.useFakeTimers()
      const previous = Promise.withResolvers<Response>()
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockReturnValueOnce(previous.promise)
        .mockImplementation(async () => new Response(null, { status: 201 }))
      vi.stubGlobal('fetch', fetchMock)
      const permissions = { ...browser.permissions, onRemoved: { addListener: vi.fn() } }
      vi.stubGlobal('browser', {
        ...browser,
        permissions,
        runtime: { onConnect: { addListener: vi.fn() }, onMessage: { addListener: vi.fn() } }
      })
      const snapshot = {
        status: 'connected' as const,
        assetServerUrl: 'http://127.0.0.1:9000/fixture',
        registeredId: 'first-gateway'
      }
      const client = createHubClient(snapshot)
      const broker = new McpServiceWorkerBroker(client)
      const getSnapshot = vi.spyOn(client, 'getSnapshot')
      broker.start()
      const session = createPort('https://www.figma.com/design/abc/File')
      broker.handlePort(session.port)
      session.message(pageMessage('mcp.enable'))
      await vi.advanceTimersByTimeAsync(0)
      session.message(assetUpload())
      expect(fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(false)
      if (change === 'permission revoked') {
        permissions.onRemoved.addListener.mock.calls[0]![0]({ origins: [MCP_LOCAL_HOST_ORIGIN] })
      } else {
        getSnapshot.mockReturnValue({
          ...client.getSnapshot(),
          status: 'connecting',
          assetServerUrl: null,
          registeredId: null
        })
        ;(broker as unknown as BrokerInternals).handleHubSnapshot(client.getSnapshot())
      }
      expect(fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
      expect(session.postMessage).toHaveBeenLastCalledWith(
        expect.objectContaining({
          type: 'mcp.state',
          payload: expect.objectContaining({ status: 'connecting', assetServerUrl: null })
        })
      )
      session.message(assetDownload())
      expect(fetchMock).toHaveBeenCalledOnce()
      const restarted = createHubClient({ ...snapshot, registeredId: 'new-gateway' }).getSnapshot()
      getSnapshot.mockReturnValue(restarted)
      if (change === 'permission revoked') {
        await (broker as unknown as BrokerInternals).handlePermissionMessage(
          'mcp.permissions.contains'
        )
      }
      ;(broker as unknown as BrokerInternals).handleHubSnapshot(restarted)
      session.postMessage.mockClear()
      previous.resolve(new Response(null, { status: 201 }))
      session.message({ ...assetUpload(), requestId: 'new-upload' })
      await vi.advanceTimersByTimeAsync(0)
      expect(fetchMock).toHaveBeenCalledTimes(2)
      expect(session.postMessage).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          type: 'mcp.assetUploadResult',
          requestId: 'new-upload'
        })
      )
    }
  )

  it('returns a coded error when no active session can receive a tool call', () => {
    const hubClient = createHubClient()
    const broker = new McpServiceWorkerBroker(hubClient)

    routeToolCall(broker)

    expect(hubClient.sendToolResult).toHaveBeenCalledWith({
      error: {
        code: TEMPAD_MCP_ERROR_CODES.NO_ACTIVE_EXTENSION,
        message: 'No active TemPad Dev Figma session available.'
      },
      id: 'call-1',
      type: 'toolResult'
    })
  })

  it.each(['registered', 'unregistered', 'revoked'] as const)(
    'rechecks external permission grants and wakes initially denied pages (%s)',
    async (state) => {
      let added!: (value: { origins: string[] }) => void
      let removed!: (value: { origins: string[] }) => void
      let resolveGrant!: (granted: boolean) => void
      const contains = vi.fn().mockResolvedValue(false)
      const query = vi.fn().mockResolvedValue([{ id: 1 }, { id: 2 }, {}])
      const sendMessage = vi
        .fn()
        .mockRejectedValueOnce(new Error('Tab closed'))
        .mockResolvedValue(undefined)
      vi.stubGlobal('browser', {
        ...browser,
        permissions: {
          contains,
          request: vi.fn(),
          onAdded: {
            addListener: (listener: typeof added) => {
              added = listener
            }
          },
          onRemoved: {
            addListener: (listener: typeof removed) => {
              removed = listener
            }
          }
        },
        tabs: { query, sendMessage },
        runtime: { onConnect: { addListener: vi.fn() }, onMessage: { addListener: vi.fn() } }
      })
      const client = createHubClient()
      const broker = new McpServiceWorkerBroker(client)
      broker.start()
      if (state !== 'unregistered') {
        const page = createPort('https://www.figma.com/design/abc/File')
        broker.handlePort(page.port)
        page.message(pageMessage('mcp.enable'))
        await vi.waitFor(() => expect(client.stop).toHaveBeenCalled())
      }
      contains.mockClear()
      added({ origins: ['https://example.com/*'] })
      expect(contains).not.toHaveBeenCalled()
      contains.mockImplementation(
        () =>
          new Promise<boolean>((resolve) => {
            resolveGrant = resolve
          })
      )
      added({ origins: [MCP_LOCAL_HOST_ORIGIN] })
      expect(contains).toHaveBeenCalledOnce()
      if (state === 'revoked') removed({ origins: [MCP_LOCAL_HOST_ORIGIN] })
      resolveGrant(true)
      await flushMicrotasks()
      await flushMicrotasks()
      expect(browser.permissions.request).not.toHaveBeenCalled()
      expect(client.start).toHaveBeenCalledTimes(state === 'registered' ? 1 : 0)
      expect(sendMessage).toHaveBeenCalledTimes(state === 'revoked' ? 0 : 2)
      if (state !== 'revoked') {
        expect(query).toHaveBeenCalledWith({ url: 'https://www.figma.com/*' })
        expect(sendMessage).toHaveBeenCalledWith(2, MCP_PERMISSION_CHANGE_MESSAGE)
      }
    }
  )

  it('checks local host permissions without prompting', async () => {
    const contains = vi
      .fn()
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error('permissions unavailable'))
    const request = vi.fn().mockResolvedValue(true)
    vi.stubGlobal('browser', {
      permissions: {
        contains,
        request
      }
    })
    const broker = new McpServiceWorkerBroker(createHubClient()) as unknown as BrokerInternals

    await expect(broker.handlePermissionMessage('mcp.permissions.contains')).resolves.toEqual({
      granted: true
    })
    await expect(broker.handlePermissionMessage('mcp.permissions.contains')).resolves.toEqual({
      granted: false
    })
    await expect(broker.handlePermissionMessage('mcp.permissions.contains')).resolves.toEqual({
      granted: false
    })

    expect(contains).toHaveBeenCalledWith({ origins: [MCP_LOCAL_HOST_ORIGIN] })
    expect(contains).toHaveBeenCalledTimes(3)
    expect(request).not.toHaveBeenCalled()
  })

  it.each(['denied', 'unavailable'] as const)(
    'checks permissions before a cached content session starts a fresh worker (%s)',
    async (result) => {
      const contains = vi.fn()
      if (result === 'denied') contains.mockResolvedValue(false)
      else contains.mockRejectedValue(new Error('Permission check unavailable'))
      vi.stubGlobal('browser', { ...browser, permissions: { contains, request: vi.fn() } })
      const client = createHubClient()
      const broker = new McpServiceWorkerBroker(client)
      const session = createPort('https://www.figma.com/design/abc/File')
      broker.handlePort(session.port)
      session.message(pageMessage('mcp.enable'))
      await vi.waitFor(() =>
        expect(contains).toHaveBeenCalledWith({ origins: [MCP_LOCAL_HOST_ORIGIN] })
      )
      expect(client.start).not.toHaveBeenCalled()
      expect(browser.permissions.request).not.toHaveBeenCalled()
      expect(session.postMessage).toHaveBeenLastCalledWith(
        expect.objectContaining({
          payload: expect.objectContaining({ errorMessage: MCP_LOCAL_HOST_PERMISSION_ERROR })
        })
      )
    }
  )

  it.each(['removed', 'granted'] as const)(
    'ignores a stale permission check after permission is %s',
    async (change) => {
      let finishCheck!: (granted: boolean) => void
      const contains = vi.fn(
        () =>
          new Promise<boolean>((resolve) => {
            finishCheck = resolve
          })
      )
      let removed!: (value: { origins: string[] }) => void
      vi.stubGlobal('browser', {
        ...browser,
        permissions: {
          contains,
          request: vi.fn().mockResolvedValue(true),
          onRemoved: {
            addListener: vi.fn((listener: typeof removed) => {
              removed = listener
            })
          }
        },
        runtime: { onConnect: { addListener: vi.fn() }, onMessage: { addListener: vi.fn() } }
      })
      const client = createHubClient()
      const broker = new McpServiceWorkerBroker(client)
      broker.start()
      const session = createPort('https://www.figma.com/design/abc/File')
      broker.handlePort(session.port)
      session.message(pageMessage('mcp.enable'))
      await vi.waitFor(() => expect(contains).toHaveBeenCalledOnce())
      if (change === 'removed') removed({ origins: [MCP_LOCAL_HOST_ORIGIN] })
      else
        await (broker as unknown as BrokerInternals).handlePermissionMessage(
          'mcp.permissions.request'
        )
      finishCheck(change === 'removed')
      await flushMicrotasks()
      await flushMicrotasks()
      if (change === 'removed') {
        expect(client.start).not.toHaveBeenCalled()
        expect(session.postMessage).toHaveBeenLastCalledWith(
          expect.objectContaining({
            payload: expect.objectContaining({ errorMessage: MCP_LOCAL_HOST_PERMISSION_ERROR })
          })
        )
      } else {
        expect(client.start).toHaveBeenCalledOnce()
        expect(client.stop).not.toHaveBeenCalled()
        expect(session.postMessage).toHaveBeenLastCalledWith(
          expect.objectContaining({ payload: expect.objectContaining({ errorMessage: null }) })
        )
      }
    }
  )

  it.each(['check-first', 'request-first', 'revoked'] as const)(
    'preserves an interactive permission request across another tab check (%s)',
    async (order) => {
      let finishRequest!: (granted: boolean) => void
      let finishCheck!: (granted: boolean) => void
      let removed!: (value: { origins: string[] }) => void
      const request = vi.fn(
        () =>
          new Promise<boolean>((resolve) => {
            finishRequest = resolve
          })
      )
      const contains = vi
        .fn(
          () =>
            new Promise<boolean>((resolve) => {
              finishCheck = resolve
            })
        )
        .mockResolvedValueOnce(true)
      vi.stubGlobal('browser', {
        ...browser,
        permissions: {
          contains,
          request,
          onRemoved: {
            addListener: vi.fn((listener: typeof removed) => {
              removed = listener
            })
          }
        },
        runtime: { onConnect: { addListener: vi.fn() }, onMessage: { addListener: vi.fn() } }
      })
      const client = createHubClient()
      const broker = new McpServiceWorkerBroker(client)
      broker.start()
      const first = createPort('https://www.figma.com/design/first/File')
      broker.handlePort(first.port)
      first.message(pageMessage('mcp.enable'))
      await vi.waitFor(() => expect(client.start).toHaveBeenCalledOnce())
      vi.mocked(client.start).mockClear()
      const prompting = (broker as unknown as BrokerInternals).handlePermissionMessage(
        'mcp.permissions.request'
      )
      expect(request).toHaveBeenCalledOnce()
      const second = createPort('https://www.figma.com/design/second/File')
      second.port.sender!.tab!.id = 2
      broker.handlePort(second.port)
      second.message(pageMessage('mcp.enable', 'second-session'))
      await vi.waitFor(() => expect(contains).toHaveBeenCalledTimes(2))
      if (order === 'revoked') removed({ origins: [MCP_LOCAL_HOST_ORIGIN] })
      if (order === 'check-first') {
        finishCheck(false)
        await flushMicrotasks()
      }
      finishRequest(true)
      await expect(prompting).resolves.toEqual({ granted: order !== 'revoked' })
      if (order !== 'check-first') finishCheck(false)
      await flushMicrotasks()
      await flushMicrotasks()
      expect(client.start).toHaveBeenCalledTimes(order === 'revoked' ? 0 : 1)
      expect(second.postMessage).toHaveBeenLastCalledWith(
        expect.objectContaining({
          payload: expect.objectContaining({
            errorMessage: order === 'revoked' ? MCP_LOCAL_HOST_PERMISSION_ERROR : null
          })
        })
      )
    }
  )

  it('keeps the newest background permission result when checks complete out of order', async () => {
    const pending: Array<(granted: boolean) => void> = []
    const contains = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          pending.push(resolve)
        })
    )
    vi.stubGlobal('browser', { ...browser, permissions: { contains } })
    const client = createHubClient()
    const broker = new McpServiceWorkerBroker(client) as unknown as BrokerInternals
    const earlier = broker.handlePermissionMessage('mcp.permissions.contains')
    const later = broker.handlePermissionMessage('mcp.permissions.contains')
    pending[1]!(true)
    await expect(later).resolves.toEqual({ granted: true })
    pending[0]!(false)
    await expect(earlier).resolves.toEqual({ granted: true })
    expect(client.stop).not.toHaveBeenCalled()
  })

  it('requests local host permissions without awaiting first, preserving user activation', async () => {
    const contains = vi.fn().mockResolvedValue(false)
    const request = vi.fn().mockResolvedValue(true)
    vi.stubGlobal('browser', {
      permissions: {
        contains,
        request
      }
    })
    const broker = new McpServiceWorkerBroker(createHubClient()) as unknown as BrokerInternals

    const pending = broker.handlePermissionMessage('mcp.permissions.request')

    expect(request).toHaveBeenCalledWith({ origins: [MCP_LOCAL_HOST_ORIGIN] })
    expect(contains).not.toHaveBeenCalled()

    await expect(pending).resolves.toEqual({ granted: true })
  })

  it('treats a request() failure as a denied permission', async () => {
    vi.stubGlobal('browser', {
      permissions: {
        contains: vi.fn().mockResolvedValue(false),
        request: vi
          .fn()
          .mockRejectedValue(new Error('This function must be called during a user gesture'))
      }
    })
    const broker = new McpServiceWorkerBroker(createHubClient()) as unknown as BrokerInternals

    await expect(broker.handlePermissionMessage('mcp.permissions.request')).resolves.toEqual({
      granted: false
    })
  })

  it('requests Firefox access only from a direct extension action', async () => {
    vi.stubEnv('FIREFOX', 'true')
    const request = vi.fn().mockResolvedValue(true)
    const onClick = vi.fn()
    const onMessage = vi.fn()
    vi.stubGlobal('browser', {
      permissions: { contains: vi.fn().mockResolvedValue(false), request },
      action: { onClicked: { addListener: onClick } },
      runtime: {
        onConnect: { addListener: vi.fn() },
        onMessage: { addListener: onMessage }
      }
    })
    new McpServiceWorkerBroker(createHubClient()).start()
    const reply = vi.fn()
    onMessage.mock.calls[0]![0](createMcpPermissionMessage('mcp.permissions.request'), {}, reply)
    await vi.waitFor(() => expect(reply).toHaveBeenCalledWith({ granted: false }))
    expect(request).not.toHaveBeenCalled()
    onClick.mock.calls[0]![0]()
    expect(request).toHaveBeenCalledWith({ origins: [MCP_LOCAL_HOST_ORIGIN] })
  })

  it('answers permission messages over sendResponse and keeps the channel open', async () => {
    let listener:
      | ((message: unknown, sender: unknown, sendResponse: (response: unknown) => void) => unknown)
      | undefined
    const request = vi.fn().mockResolvedValue(true)
    vi.stubGlobal('browser', {
      permissions: { contains: vi.fn().mockResolvedValue(false), request },
      runtime: {
        onConnect: { addListener: vi.fn() },
        onMessage: {
          addListener: vi.fn((fn: typeof listener) => {
            listener = fn
          })
        }
      }
    })
    const broker = new McpServiceWorkerBroker(createHubClient())
    broker.start()

    const sendResponse = vi.fn()
    // Returning a promise here is a Firefox-only affordance: Chromium closes the
    // channel unless the listener returns literal `true`.
    const kept = listener?.(createMcpPermissionMessage('mcp.permissions.request'), {}, sendResponse)
    expect(kept).toBe(true)

    await vi.waitFor(() => expect(sendResponse).toHaveBeenCalledWith({ granted: true }))
  })

  it('ignores unrelated runtime messages', () => {
    let listener:
      | ((message: unknown, sender: unknown, sendResponse: unknown) => unknown)
      | undefined
    vi.stubGlobal('browser', {
      permissions: { contains: vi.fn(), request: vi.fn() },
      runtime: {
        onConnect: { addListener: vi.fn() },
        onMessage: {
          addListener: vi.fn((fn: typeof listener) => {
            listener = fn
          })
        }
      }
    })
    const broker = new McpServiceWorkerBroker(createHubClient())
    broker.start()

    expect(listener?.({ type: 'something.else' }, {}, vi.fn())).toBeUndefined()
  })
})
