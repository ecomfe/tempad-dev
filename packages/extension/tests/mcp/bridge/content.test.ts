import type { BridgeToPageMessage, DesignTask, PageToBridgeMessage } from '@tempad-dev/shared'

import {
  TEMPAD_MCP_BROWSER_PROTOCOL_VERSION,
  TEMPAD_MCP_BROWSER_SOURCE,
  TEMPAD_MCP_FIGMA_ORIGIN,
  TEMPAD_MCP_SESSION_PORT_NAME
} from '@tempad-dev/shared'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { startMcpContentBridge } from '@/mcp/bridge/content'
import { DesignReviews } from '@/mcp/broker/design-reviews'
import {
  MCP_LOCAL_HOST_PERMISSION_ERROR,
  MCP_PERMISSION_MESSAGE_SOURCE,
  MCP_PERMISSION_REQUEST_EVENT,
  createMcpPermissionMessage
} from '@/mcp/permissions'

type RuntimePort = ReturnType<typeof browser.runtime.connect>
type MessageListener = (payload: unknown) => void
type DisconnectListener = () => void
type WindowMessageListener = (event: MessageEvent<unknown>) => void
type EventListener = () => void

function createPort() {
  const messageListeners: MessageListener[] = []
  const disconnectListeners: DisconnectListener[] = []
  const port = {
    disconnect: vi.fn(() => disconnectListeners.forEach((listener) => listener())),
    onDisconnect: {
      addListener: vi.fn((listener: DisconnectListener) => disconnectListeners.push(listener))
    },
    onMessage: {
      addListener: vi.fn((listener: MessageListener) => messageListeners.push(listener))
    },
    postMessage: vi.fn()
  } as unknown as RuntimePort

  return {
    disconnect: () => disconnectListeners.forEach((listener) => listener()),
    port,
    postMessage: port.postMessage as ReturnType<typeof vi.fn>,
    receive: (payload: unknown) => messageListeners.forEach((listener) => listener(payload))
  }
}

function installBrowser(
  ports: Array<ReturnType<typeof createPort>>,
  sendMessage = vi.fn().mockResolvedValue({ granted: true })
): ReturnType<typeof vi.fn> {
  vi.stubGlobal('browser', {
    runtime: {
      id: 'test-extension',
      onMessage: { addListener: vi.fn(), removeListener: vi.fn() },
      connect: vi.fn(({ name }: { name: string }) => {
        expect(name).toBe(TEMPAD_MCP_SESSION_PORT_NAME)
        const port = createPort()
        ports.push(port)
        return port.port
      }),
      sendMessage
    }
  })
  return sendMessage
}

function installWindow() {
  const messageListeners: WindowMessageListener[] = []
  const eventListeners = new Map<string, EventListener[]>()
  const windowMock = {
    addEventListener: vi.fn((type: string, listener: WindowMessageListener | EventListener) => {
      if (type === 'message') {
        messageListeners.push(listener as WindowMessageListener)
        return
      }
      eventListeners.set(type, [...(eventListeners.get(type) ?? []), listener as EventListener])
    }),
    removeEventListener: vi.fn((type: string, listener: WindowMessageListener | EventListener) => {
      if (type === 'message') {
        const index = messageListeners.indexOf(listener as WindowMessageListener)
        if (index !== -1) messageListeners.splice(index, 1)
      } else
        eventListeners.set(
          type,
          (eventListeners.get(type) ?? []).filter((value) => value !== listener)
        )
    }),
    postMessage: vi.fn()
  }
  vi.stubGlobal('window', windowMock)

  return {
    dispatchEvent: (type: string) => {
      for (const listener of eventListeners.get(type) ?? []) {
        listener()
      }
    },
    postMessage: windowMock.postMessage,
    sendPageMessage: (data: unknown, origin = TEMPAD_MCP_FIGMA_ORIGIN) => {
      const event = {
        data,
        origin,
        source: windowMock
      } as unknown as MessageEvent<unknown>
      messageListeners.forEach((listener) => listener(event))
    }
  }
}

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 10; index++) {
    await Promise.resolve()
  }
}

function createDeferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function pageMessage(
  type: 'mcp.activateSession' | 'mcp.disable' | 'mcp.enable'
): PageToBridgeMessage {
  return {
    sessionId: 'session-1',
    source: TEMPAD_MCP_BROWSER_SOURCE,
    type,
    version: TEMPAD_MCP_BROWSER_PROTOCOL_VERSION
  }
}

function draftLoad(): PageToBridgeMessage {
  return {
    ...pageMessage('mcp.enable'),
    type: 'mcp.feedbackDrafts',
    requestId: '77bf50b5-d652-4b94-9970-a537b6a32e1f',
    request: {
      operation: 'load',
      scope: {
        taskId: 'task-a',
        fileKey: 'file-a',
        clientKind: 'codex',
        conversationId: 'thread-a'
      }
    }
  }
}

function assetRequest(type: 'mcp.uploadAsset' | 'mcp.downloadAsset'): PageToBridgeMessage {
  const hash = 'a'.repeat(64)
  const request = { ...pageMessage('mcp.enable'), requestId: 'asset-request' }
  return type === 'mcp.uploadAsset'
    ? { ...request, type, payload: { base64: 'AQID', hash, mimeType: 'image/png' } }
    : { ...request, type, payload: { hash } }
}

function stateMessage(): BridgeToPageMessage {
  return {
    payload: {
      activeSessionId: 'session-1',
      assetServerUrl: null,
      errorMessage: null,
      sessionCount: 1,
      sessionId: 'session-1',
      status: 'connected'
    },
    source: TEMPAD_MCP_BROWSER_SOURCE,
    type: 'mcp.state',
    version: TEMPAD_MCP_BROWSER_PROTOCOL_VERSION
  }
}

const task: DesignTask = {
  taskId: 'task-a',
  title: 'Design',
  target: { sessionId: 'session-1', fileKey: 'file-a', fileName: 'Design', pageId: 'page-a' },
  status: 'active',
  operation: null,
  expiresAt: 1000,
  revision: 1
}

function enableReview(): Extract<PageToBridgeMessage, { type: 'mcp.enable' }> {
  return {
    ...pageMessage('mcp.enable'),
    type: 'mcp.enable',
    document: { fileKey: 'file-a', fileName: 'Design', pageId: 'page-a', busy: false }
  }
}

function taskState(value = task): BridgeToPageMessage {
  return {
    source: TEMPAD_MCP_BROWSER_SOURCE,
    version: TEMPAD_MCP_BROWSER_PROTOCOL_VERSION,
    type: 'mcp.designTaskState',
    gatewayId: 'gateway-a',
    task: value
  }
}

function stopTask(taskId = task.taskId): PageToBridgeMessage {
  return {
    ...pageMessage('mcp.enable'),
    type: 'mcp.designAction',
    action: {
      requestId: '00000000-0000-4000-8000-000000000001',
      taskId,
      epoch: 0,
      action: 'stop'
    }
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('mcp/bridge/content', () => {
  it.each(['connect', 'postMessage', 'permission', 'disconnect'] as const)(
    'detects extension invalidation through the actual %s path without retrying',
    async (path) => {
      vi.useFakeTimers()
      const ports: Array<ReturnType<typeof createPort>> = []
      const sendMessage = installBrowser(ports)
      const page = installWindow()
      startMcpContentBridge()
      const invalidated = new Error('Extension context invalidated.')
      if (path === 'permission') sendMessage.mockRejectedValue(invalidated)
      page.sendPageMessage(pageMessage('mcp.enable'))
      await flushMicrotasks()
      if (path === 'connect') {
        vi.mocked(browser.runtime.connect).mockImplementation(() => {
          throw invalidated
        })
        ports[0]!.disconnect()
        await vi.advanceTimersByTimeAsync(1000)
      } else if (path === 'postMessage') {
        ports[0]!.postMessage.mockImplementation(() => {
          throw invalidated
        })
        page.sendPageMessage(pageMessage('mcp.activateSession'))
        await flushMicrotasks()
      } else if (path === 'disconnect') {
        Reflect.deleteProperty(browser.runtime, 'id')
        ports[0]!.disconnect()
      }
      expect(page.postMessage).toHaveBeenLastCalledWith(
        expect.objectContaining({
          type: 'mcp.state',
          payload: expect.objectContaining({
            errorMessage: expect.stringContaining('Reload this Figma tab')
          })
        }),
        TEMPAD_MCP_FIGMA_ORIGIN
      )
      const attempts = vi.mocked(browser.runtime.connect).mock.calls.length
      const permissionChecks = sendMessage.mock.calls.length
      await vi.advanceTimersByTimeAsync(5000)
      page.sendPageMessage(pageMessage('mcp.enable'))
      page.dispatchEvent(MCP_PERMISSION_REQUEST_EVENT)
      await flushMicrotasks()
      expect(browser.runtime.connect).toHaveBeenCalledTimes(attempts)
      expect(sendMessage).toHaveBeenCalledTimes(permissionChecks)
    }
  )

  it.each([false, true])(
    'disconnects and stops retrying when invalidated (listener cleanup fails=%s)',
    async (cleanupFails) => {
      vi.useFakeTimers()
      const ports: Array<ReturnType<typeof createPort>> = []
      installBrowser(ports)
      const page = installWindow()
      const invalidate = startMcpContentBridge()
      page.sendPageMessage(pageMessage('mcp.enable'))
      await flushMicrotasks()
      if (cleanupFails)
        vi.mocked(browser.runtime.onMessage.removeListener).mockImplementation(() => {
          throw new Error('Extension context invalidated.')
        })
      invalidate()
      expect(ports[0]!.port.disconnect).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(5000)
      expect(ports).toHaveLength(1)
      expect(page.postMessage).toHaveBeenLastCalledWith(
        expect.objectContaining({
          type: 'mcp.state',
          payload: expect.objectContaining({
            status: 'connecting',
            errorMessage: expect.stringContaining('Reload this Figma tab')
          })
        }),
        TEMPAD_MCP_FIGMA_ORIGIN
      )
    }
  )
  it('forwards page messages and replays the last enable after reconnect', async () => {
    vi.useFakeTimers()
    const ports: Array<ReturnType<typeof createPort>> = []
    const windowMock = installWindow()
    installBrowser(ports)

    startMcpContentBridge()
    const enable = pageMessage('mcp.enable')
    windowMock.sendPageMessage(enable)
    await flushMicrotasks()

    expect(ports[0]?.postMessage).toHaveBeenCalledWith(enable)

    ports[0]?.disconnect()
    vi.advanceTimersByTime(1000)

    expect(ports).toHaveLength(2)
    expect(ports[1]?.postMessage).toHaveBeenCalledWith(enable)
    ports[1]!.disconnect()
    vi.advanceTimersByTime(1999)
    expect(ports).toHaveLength(2)
    vi.advanceTimersByTime(1)
    expect(ports[2]?.postMessage).toHaveBeenCalledWith(enable)
    ports[2]!.receive(stateMessage())
    ports[2]!.disconnect()
    vi.advanceTimersByTime(1000)
    expect(ports[3]?.postMessage).toHaveBeenCalledWith(enable)
  })

  it('preserves both task identities and the right Stop through worker loss', async () => {
    vi.useFakeTimers()
    const ports: Array<ReturnType<typeof createPort>> = []
    const page = installWindow()
    installBrowser(ports)
    startMcpContentBridge()
    page.sendPageMessage(enableReview())
    await flushMicrotasks()
    ports[0]!.receive(taskState())
    const second = { ...task, taskId: 'second', revision: 2 }
    ports[0]!.receive({ ...taskState(second), peerIds: [task.taskId] })
    page.sendPageMessage(stopTask(task.taskId))
    ports[0]!.disconnect()
    await vi.advanceTimersByTimeAsync(1000)
    expect(ports[1]!.postMessage.mock.calls[0]![0]).toMatchObject({
      reviewTasks: [{ taskId: task.taskId, status: 'cancelled' }, second]
    })
  })

  it.each(['owner', 'other-tab'])(
    'recovers an unsaved Stop after worker replacement for the %s review',
    async (claim) => {
      vi.useFakeTimers()
      const ports: Array<ReturnType<typeof createPort>> = []
      const page = installWindow()
      installBrowser(ports)
      startMcpContentBridge()
      page.sendPageMessage(enableReview())
      await flushMicrotasks()
      const current = {
        ...task,
        operation: 'writing' as const,
        target: { ...task.target, sessionId: claim === 'owner' ? 'session-1' : 'other-tab' }
      }
      ports[0]!.receive(taskState(current))
      const storage = {
        get: async () => ({}),
        set: vi.fn().mockRejectedValue(new Error('Storage full'))
      }
      const worker = new DesignReviews(storage)
      const stopped = { ...current, status: 'cancelled' as const, operation: null }
      page.sendPageMessage(stopTask())
      await expect(worker.save(stopped)).rejects.toThrow('Storage full')
      expect(worker.get('file-a')?.status).toBe('cancelled')
      ports[0]!.receive(taskState({ ...current, revision: 2 }))
      ports[0]!.disconnect()
      await vi.advanceTimersByTimeAsync(1000)

      const replay = ports[1]!.postMessage.mock.calls[0]![0] as ReturnType<typeof enableReview>
      expect(replay.reviewTask).toMatchObject({
        taskId: task.taskId,
        status: 'cancelled',
        operation: null
      })
      const replacement = new DesignReviews(storage)
      await replacement.ready()
      expect(replacement.get('file-a')).toBeUndefined()
      await expect(replacement.restore(replay.reviewTask!)).rejects.toThrow('Storage full')
      expect(replacement.get('file-a')).toMatchObject({ status: 'cancelled' })
    }
  )

  it('caches Stop before reconnecting and does not let a stale task stop its replacement', async () => {
    vi.useFakeTimers()
    const ports: Array<ReturnType<typeof createPort>> = []
    const page = installWindow()
    installBrowser(ports)
    startMcpContentBridge()
    page.sendPageMessage(enableReview())
    await flushMicrotasks()
    ports[0]!.receive(taskState())
    ports[0]!.disconnect()
    page.sendPageMessage(stopTask())
    await flushMicrotasks()
    expect(ports[1]!.postMessage.mock.calls.map(([message]) => message)).toEqual([
      expect.objectContaining({ reviewTask: { ...task, status: 'cancelled' } }),
      stopTask()
    ])
    const next = { ...task, taskId: 'new-task', revision: 3 }
    ports[1]!.receive(taskState(next))
    page.sendPageMessage(stopTask())
    // A replaced runtime port cannot overwrite the current task snapshot.
    ports[0]!.receive(taskState({ ...task, status: 'cancelled', revision: 4 }))
    ports[1]!.disconnect()
    await vi.advanceTimersByTimeAsync(2000)
    expect(ports[2]!.postMessage).toHaveBeenCalledWith({ ...enableReview(), reviewTask: next })
  })

  it('keeps Stop before Done when re-enabling with a stale snapshot', async () => {
    vi.useFakeTimers()
    const ports: Array<ReturnType<typeof createPort>> = []
    const page = installWindow()
    installBrowser(ports)
    startMcpContentBridge()
    page.sendPageMessage({ ...enableReview(), reviewTask: task })
    await flushMicrotasks()
    page.sendPageMessage(stopTask())
    ports[0]!.receive({
      source: TEMPAD_MCP_BROWSER_SOURCE,
      version: TEMPAD_MCP_BROWSER_PROTOCOL_VERSION,
      type: 'mcp.designReviewClosed',
      taskId: task.taskId,
      fileKey: task.target.fileKey
    })
    page.sendPageMessage({ ...enableReview(), reviewTask: task })
    await flushMicrotasks()
    ports[0]!.disconnect()
    await vi.advanceTimersByTimeAsync(1000)
    expect(ports[1]!.postMessage).toHaveBeenCalledWith({
      ...enableReview(),
      reviewTask: { ...task, status: 'cancelled', reviewClosed: true }
    })
  })

  it("does not restore another tab's active review or invalid task state as this page's claim", async () => {
    vi.useFakeTimers()
    const ports: Array<ReturnType<typeof createPort>> = []
    const page = installWindow()
    installBrowser(ports)
    startMcpContentBridge()
    page.sendPageMessage(enableReview())
    await flushMicrotasks()
    ports[0]!.receive(taskState({ ...task, target: { ...task.target, sessionId: 'other-tab' } }))
    ports[0]!.receive({ ...taskState(), task: { ...task, client: { kind: 'invalid' } } })
    ports[0]!.disconnect()
    await vi.advanceTimersByTimeAsync(1000)
    expect(ports[1]!.postMessage).toHaveBeenCalledWith(enableReview())
  })

  it.each(['file', 'session', 'disable'])(
    'does not carry a stopped review across a changed %s',
    async (change) => {
      vi.useFakeTimers()
      const ports: Array<ReturnType<typeof createPort>> = []
      const page = installWindow()
      installBrowser(ports)
      startMcpContentBridge()
      page.sendPageMessage(enableReview())
      await flushMicrotasks()
      ports[0]!.receive(taskState())
      page.sendPageMessage(stopTask())
      if (change === 'file')
        page.sendPageMessage({
          ...enableReview(),
          type: 'mcp.sessionInfo',
          document: { ...enableReview().document!, fileKey: 'file-b' }
        })
      else {
        if (change === 'disable') page.sendPageMessage(pageMessage('mcp.disable'))
        page.sendPageMessage({
          ...enableReview(),
          sessionId: change === 'session' ? 'session-2' : 'session-1'
        })
      }
      await flushMicrotasks()
      // Neither foreign-file state nor an old session's Stop may claim the new scope.
      ports[0]!.receive(taskState({ ...task, target: { ...task.target, fileKey: 'foreign' } }))
      page.sendPageMessage(stopTask())
      ports[0]!.disconnect()
      await vi.advanceTimersByTimeAsync(1000)
      expect(ports[1]!.postMessage.mock.calls[0]![0]).not.toHaveProperty('reviewTask')
    }
  )

  it('shows reload guidance when the runtime object disappears during disconnect', async () => {
    vi.useFakeTimers()
    const ports: Array<ReturnType<typeof createPort>> = []
    const page = installWindow()
    const sendMessage = installBrowser(ports)
    startMcpContentBridge()
    page.sendPageMessage(pageMessage('mcp.enable'))
    await flushMicrotasks()
    Reflect.deleteProperty(browser, 'runtime')
    expect(() => ports[0]!.disconnect()).not.toThrow()
    expect(page.postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: 'mcp.state',
        payload: expect.objectContaining({
          errorMessage: expect.stringContaining('Reload this Figma tab')
        })
      }),
      TEMPAD_MCP_FIGMA_ORIGIN
    )
    await vi.advanceTimersByTimeAsync(5000)
    page.sendPageMessage(pageMessage('mcp.enable'))
    page.dispatchEvent(MCP_PERMISSION_REQUEST_EVENT)
    expect(ports).toHaveLength(1)
    expect(sendMessage).toHaveBeenCalledTimes(1)
  })

  it('forwards an initial draft load after permission checking and session registration', async () => {
    const ports: Array<ReturnType<typeof createPort>> = []
    const windowMock = installWindow()
    const permission = createDeferred<{ granted: boolean }>()
    installBrowser(ports, vi.fn().mockReturnValue(permission.promise))
    startMcpContentBridge()
    const enable = pageMessage('mcp.enable')
    const request = draftLoad()
    windowMock.sendPageMessage(enable)
    windowMock.sendPageMessage(request)
    await flushMicrotasks()
    expect(ports).toHaveLength(0)
    permission.resolve({ granted: true })
    await flushMicrotasks()
    expect(ports[0]?.postMessage.mock.calls.map(([message]) => message)).toEqual([enable, request])
  })

  it('registers the session before forwarding a draft load during reconnect', async () => {
    vi.useFakeTimers()
    const ports: Array<ReturnType<typeof createPort>> = []
    const windowMock = installWindow()
    installBrowser(ports)
    startMcpContentBridge()
    const enable = pageMessage('mcp.enable')
    windowMock.sendPageMessage(enable)
    await flushMicrotasks()
    ports[0]!.disconnect()
    const request = draftLoad()
    windowMock.sendPageMessage(request)
    await flushMicrotasks()
    expect(ports[1]?.postMessage.mock.calls.map(([message]) => message)).toEqual([enable, request])
  })

  it.each(['pending', 'denied', 'runtime connect failure', 'different session'] as const)(
    'fails asset requests locally while the registration is %s',
    async (state) => {
      vi.useFakeTimers()
      const ports: Array<ReturnType<typeof createPort>> = []
      const windowMock = installWindow()
      const permission = createDeferred<{ granted: boolean }>()
      installBrowser(ports, vi.fn().mockReturnValue(permission.promise))
      if (state === 'runtime connect failure') {
        vi.mocked(browser.runtime.connect).mockImplementationOnce(() => {
          throw new Error('Worker unavailable')
        })
      }
      startMcpContentBridge()
      const enable = pageMessage('mcp.enable')
      windowMock.sendPageMessage(enable)
      if (state !== 'pending') permission.resolve({ granted: state !== 'denied' })
      await flushMicrotasks()
      const request = {
        ...assetRequest('mcp.downloadAsset'),
        ...(state === 'different session' ? { sessionId: 'old-session' } : {})
      }
      windowMock.sendPageMessage(request)
      expect(windowMock.postMessage).toHaveBeenLastCalledWith(
        expect.objectContaining({
          type: 'mcp.assetDownloadResult',
          sessionId: request.sessionId,
          requestId: 'asset-request',
          error: { message: 'MCP asset connection is unavailable.' }
        }),
        TEMPAD_MCP_FIGMA_ORIGIN
      )
      if (state === 'pending') permission.resolve({ granted: true })
      await vi.advanceTimersByTimeAsync(1000)
      expect(ports.flatMap((port) => port.postMessage.mock.calls.flat())).not.toContainEqual(
        request
      )
    }
  )

  it.each(['port lost', 'post failed', 'extension invalidated'] as const)(
    'signals invalidation and never replays an asset request when the %s',
    async (state) => {
      vi.useFakeTimers()
      const ports: Array<ReturnType<typeof createPort>> = []
      const windowMock = installWindow()
      installBrowser(ports)
      startMcpContentBridge()
      const enable = pageMessage('mcp.enable')
      windowMock.sendPageMessage(enable)
      await flushMicrotasks()
      const port = ports[0]!
      const first = assetRequest('mcp.downloadAsset')
      windowMock.sendPageMessage(first)
      expect(port.postMessage).toHaveBeenLastCalledWith(first)
      if (state === 'port lost') port.disconnect()
      else
        port.postMessage.mockImplementationOnce(() => {
          throw new Error(
            state === 'extension invalidated' ? 'Extension context invalidated.' : 'Port closed'
          )
        })
      windowMock.sendPageMessage(assetRequest('mcp.uploadAsset'))
      expect(windowMock.postMessage.mock.calls.map(([message]) => message)).toEqual([
        expect.objectContaining({
          type: 'mcp.state',
          payload: expect.objectContaining({ status: 'connecting', sessionId: 'session-1' })
        }),
        expect.objectContaining({
          type: 'mcp.assetUploadResult',
          requestId: 'asset-request',
          error: { message: 'MCP asset connection is unavailable.' }
        })
      ])
      port.receive(stateMessage())
      expect(windowMock.postMessage).toHaveBeenCalledTimes(2)
      expect(ports).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(1000)
      if (state === 'extension invalidated') expect(ports).toHaveLength(1)
      else expect(ports[1]?.postMessage.mock.calls.flat()).toEqual([enable])
    }
  )

  it.each(['denied', 'disabled', 'replaced'])(
    'rejects a waiting draft request when enabling is %s instead of dropping or replaying it',
    async (outcome) => {
      const ports: Array<ReturnType<typeof createPort>> = []
      const windowMock = installWindow()
      const permission = createDeferred<{ granted: boolean }>()
      installBrowser(ports, vi.fn().mockReturnValue(permission.promise))
      startMcpContentBridge()
      windowMock.sendPageMessage(pageMessage('mcp.enable'))
      windowMock.sendPageMessage(draftLoad())
      if (outcome === 'disabled') windowMock.sendPageMessage(pageMessage('mcp.disable'))
      if (outcome === 'replaced') windowMock.sendPageMessage(pageMessage('mcp.enable'))
      permission.resolve({ granted: outcome !== 'denied' })
      await flushMicrotasks()
      expect(
        ports.flatMap((port) => port.postMessage.mock.calls.map(([message]) => message))
      ).not.toContainEqual(draftLoad())
      expect(windowMock.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'mcp.feedbackDraftsResult',
          requestId: '77bf50b5-d652-4b94-9970-a537b6a32e1f',
          sessionId: 'session-1',
          error: { message: 'Comments unavailable.' }
        }),
        TEMPAD_MCP_FIGMA_ORIGIN
      )
    }
  )

  it('rejects a draft request immediately when the runtime port cannot send it', async () => {
    vi.useFakeTimers()
    const ports: Array<ReturnType<typeof createPort>> = []
    const windowMock = installWindow()
    installBrowser(ports)
    startMcpContentBridge()
    windowMock.sendPageMessage(pageMessage('mcp.enable'))
    await flushMicrotasks()
    ports[0]!.postMessage.mockImplementationOnce(() => {
      throw new Error('Disconnected')
    })
    windowMock.sendPageMessage(draftLoad())
    await flushMicrotasks()
    expect(windowMock.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'mcp.feedbackDraftsResult',
        error: { message: 'Comments unavailable.' }
      }),
      TEMPAD_MCP_FIGMA_ORIGIN
    )
    await vi.advanceTimersByTimeAsync(1000)
    expect(ports[1]!.postMessage).toHaveBeenCalledExactlyOnceWith(pageMessage('mcp.enable'))
  })

  it('clears replayed enable state after disable', async () => {
    vi.useFakeTimers()
    const ports: Array<ReturnType<typeof createPort>> = []
    const windowMock = installWindow()
    installBrowser(ports)

    startMcpContentBridge()
    const enable = pageMessage('mcp.enable')
    const disable = pageMessage('mcp.disable')
    windowMock.sendPageMessage(enable)
    await flushMicrotasks()
    windowMock.sendPageMessage(disable)

    ports[0]?.disconnect()
    vi.advanceTimersByTime(1000)

    expect(ports).toHaveLength(1)
  })

  it('ignores disconnects from a replaced runtime port', async () => {
    vi.useFakeTimers()
    const ports: Array<ReturnType<typeof createPort>> = []
    const windowMock = installWindow()
    installBrowser(ports)

    startMcpContentBridge()
    windowMock.sendPageMessage(pageMessage('mcp.enable'))
    await flushMicrotasks()
    ports[0]?.postMessage.mockImplementationOnce(() => {
      throw new Error('port closed')
    })

    windowMock.sendPageMessage(pageMessage('mcp.activateSession'))
    vi.advanceTimersByTime(1000)
    expect(ports).toHaveLength(2)

    ports[0]?.disconnect()
    vi.advanceTimersByTime(1000)

    expect(ports).toHaveLength(2)
    windowMock.sendPageMessage(pageMessage('mcp.activateSession'))
    expect(ports[1]?.postMessage).toHaveBeenLastCalledWith(pageMessage('mcp.activateSession'))
  })

  it('forwards valid broker messages back to the page', async () => {
    const ports: Array<ReturnType<typeof createPort>> = []
    const windowMock = installWindow()
    installBrowser(ports)

    startMcpContentBridge()
    windowMock.sendPageMessage(pageMessage('mcp.enable'))
    await flushMicrotasks()
    const state = stateMessage()
    ports[0]?.receive(state)
    ports[0]?.receive({ type: 'unknown' })

    expect(windowMock.postMessage).toHaveBeenCalledTimes(1)
    expect(windowMock.postMessage).toHaveBeenCalledWith(state, TEMPAD_MCP_FIGMA_ORIGIN)
  })

  it('does not connect or reconnect while MCP is disabled', async () => {
    vi.useFakeTimers()
    const ports: Array<ReturnType<typeof createPort>> = []
    const windowMock = installWindow()
    installBrowser(ports)

    startMcpContentBridge()

    expect(ports).toHaveLength(0)

    windowMock.sendPageMessage(pageMessage('mcp.disable'))
    await flushMicrotasks()
    expect(ports).toHaveLength(0)

    windowMock.sendPageMessage(pageMessage('mcp.enable'))
    await flushMicrotasks()
    windowMock.sendPageMessage(pageMessage('mcp.disable'))
    ports[0]?.disconnect()
    vi.advanceTimersByTime(1000)

    expect(ports).toHaveLength(1)
  })

  it('requests local host permission from the explicit page event before enabling', async () => {
    const ports: Array<ReturnType<typeof createPort>> = []
    const windowMock = installWindow()
    const sendMessage = installBrowser(ports, vi.fn().mockResolvedValue({ granted: true }))

    startMcpContentBridge()
    windowMock.dispatchEvent(MCP_PERMISSION_REQUEST_EVENT)
    windowMock.sendPageMessage(pageMessage('mcp.enable'))
    await flushMicrotasks()

    expect(sendMessage).toHaveBeenNthCalledWith(
      1,
      createMcpPermissionMessage('mcp.permissions.request')
    )
    expect(ports).toHaveLength(1)
  })

  it.each(['enabled', 'disabled', 'invalidated'] as const)(
    'rechecks an external permission change only for a live %s page',
    async (state) => {
      const ports: Array<ReturnType<typeof createPort>> = []
      const send = installBrowser(ports, vi.fn().mockResolvedValue({ granted: false }))
      const page = installWindow()
      const dispose = startMcpContentBridge()
      const changed = vi.mocked(browser.runtime.onMessage.addListener).mock.calls[0]![0]
      const message = { source: MCP_PERMISSION_MESSAGE_SOURCE, type: 'mcp.permissions.changed' }
      page.sendPageMessage(pageMessage('mcp.enable'))
      await flushMicrotasks()
      expect(ports).toHaveLength(0)
      changed(message, { id: 'other-extension' }, vi.fn())
      changed({ ...message, source: 'unknown' }, { id: 'test-extension' }, vi.fn())
      expect(send).toHaveBeenCalledTimes(1)
      if (state === 'disabled') page.sendPageMessage(pageMessage('mcp.disable'))
      if (state === 'invalidated') dispose()
      send.mockResolvedValue({ granted: true })
      changed(message, { id: 'test-extension' }, vi.fn())
      await flushMicrotasks()
      expect(ports).toHaveLength(state === 'enabled' ? 1 : 0)
      if (state === 'enabled') {
        expect(send).toHaveBeenLastCalledWith(
          createMcpPermissionMessage('mcp.permissions.contains')
        )
        expect(ports[0]!.postMessage).toHaveBeenCalledWith(pageMessage('mcp.enable'))
      }
      dispose()
      expect(browser.runtime.onMessage.removeListener).toHaveBeenCalledWith(changed)
    }
  )

  it('ignores an older denied check after an external permission grant', async () => {
    const ports: Array<ReturnType<typeof createPort>> = []
    const earlier = createDeferred<{ granted: boolean }>()
    installBrowser(
      ports,
      vi.fn().mockReturnValueOnce(earlier.promise).mockResolvedValue({ granted: true })
    )
    const page = installWindow()
    const dispose = startMcpContentBridge()
    page.sendPageMessage(pageMessage('mcp.enable'))
    const changed = vi.mocked(browser.runtime.onMessage.addListener).mock.calls[0]![0]
    changed(
      { source: MCP_PERMISSION_MESSAGE_SOURCE, type: 'mcp.permissions.changed' },
      { id: 'test-extension' },
      vi.fn()
    )
    await flushMicrotasks()
    expect(ports).toHaveLength(1)
    page.postMessage.mockClear()
    earlier.resolve({ granted: false })
    await flushMicrotasks()
    expect(page.postMessage).not.toHaveBeenCalled()
    dispose()
  })

  it('does not prompt while auto-enabling and reports missing local host permission', async () => {
    const ports: Array<ReturnType<typeof createPort>> = []
    const windowMock = installWindow()
    const sendMessage = installBrowser(ports, vi.fn().mockResolvedValue({ granted: false }))

    startMcpContentBridge()
    windowMock.sendPageMessage(pageMessage('mcp.enable'))
    await flushMicrotasks()

    expect(sendMessage).toHaveBeenCalledWith(createMcpPermissionMessage('mcp.permissions.contains'))
    expect(ports).toHaveLength(0)
    expect(windowMock.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({
          errorMessage: MCP_LOCAL_HOST_PERMISSION_ERROR,
          status: 'connecting'
        }),
        type: 'mcp.state'
      }),
      TEMPAD_MCP_FIGMA_ORIGIN
    )
  })

  it('does not connect when disabled before the permission request completes', async () => {
    const ports: Array<ReturnType<typeof createPort>> = []
    const windowMock = installWindow()
    const permission = createDeferred<{ granted: boolean }>()
    installBrowser(ports, vi.fn().mockReturnValue(permission.promise))

    startMcpContentBridge()
    windowMock.dispatchEvent(MCP_PERMISSION_REQUEST_EVENT)
    windowMock.sendPageMessage(pageMessage('mcp.enable'))
    windowMock.sendPageMessage(pageMessage('mcp.disable'))
    permission.resolve({ granted: true })
    await flushMicrotasks()

    expect(ports).toHaveLength(0)
  })
  it.each([true, false])(
    'waits for permission (%s) while the page publishes its initial document',
    async (granted) => {
      vi.useFakeTimers()
      const ports: Array<ReturnType<typeof createPort>> = []
      const windowMock = installWindow()
      const permission = createDeferred<{ granted: boolean }>()
      installBrowser(ports, vi.fn().mockReturnValue(permission.promise))
      startMcpContentBridge()
      const enable = pageMessage('mcp.enable')
      const document = { fileKey: 'file-1', fileName: 'File', pageId: '1:1', busy: false }
      windowMock.sendPageMessage(enable)
      windowMock.sendPageMessage({ ...enable, type: 'mcp.sessionInfo', document })
      windowMock.sendPageMessage(pageMessage('mcp.activateSession'))
      await vi.advanceTimersByTimeAsync(2000)
      expect(ports).toHaveLength(0)
      permission.resolve({ granted })
      await flushMicrotasks()
      if (granted) {
        expect(ports).toHaveLength(1)
        expect(ports[0]?.postMessage).toHaveBeenCalledExactlyOnceWith({ ...enable, document })
        ports[0]?.disconnect()
        await vi.advanceTimersByTimeAsync(1000)
        expect(ports[1]?.postMessage).toHaveBeenCalledExactlyOnceWith({ ...enable, document })
      } else {
        expect(ports).toHaveLength(0)
        expect(windowMock.postMessage).toHaveBeenCalledWith(
          expect.objectContaining({
            payload: expect.objectContaining({ errorMessage: MCP_LOCAL_HOST_PERMISSION_ERROR })
          }),
          TEMPAD_MCP_FIGMA_ORIGIN
        )
      }
    }
  )

  it('does not revive an earlier enable when permission completes after disable and re-enable', async () => {
    const ports: Array<ReturnType<typeof createPort>> = []
    const windowMock = installWindow()
    const first = createDeferred<{ granted: boolean }>()
    const second = createDeferred<{ granted: boolean }>()
    installBrowser(
      ports,
      vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    )
    startMcpContentBridge()
    const enable = pageMessage('mcp.enable')
    windowMock.sendPageMessage(enable)
    windowMock.sendPageMessage(pageMessage('mcp.disable'))
    windowMock.sendPageMessage(enable)
    first.resolve({ granted: true })
    await flushMicrotasks()
    expect(ports).toHaveLength(0)
    second.resolve({ granted: true })
    await flushMicrotasks()
    expect(ports[0]?.postMessage).toHaveBeenCalledExactlyOnceWith(enable)
  })
})
