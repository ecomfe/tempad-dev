import type {
  BridgeToPageMessage,
  DesignTask,
  FeedbackDraftRequest,
  PageToBridgeMessage
} from '@tempad-dev/shared'

import {
  TEMPAD_MCP_BROWSER_PROTOCOL_VERSION,
  TEMPAD_MCP_BROWSER_SOURCE,
  TEMPAD_MCP_ERROR_CODES
} from '@tempad-dev/shared'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { AssetDownloader, AssetUploadRequest } from '@/mcp/assets'

import { MCP_LOCAL_HOST_PERMISSION_ERROR, MCP_PERMISSION_REQUEST_EVENT } from '@/mcp/permissions'
import { reportCanvasPlacement } from '@/mcp/tools/canvas/feedback'

const mocks = vi.hoisted(() => {
  const options = {
    value: {
      mcpOn: true
    }
  }
  const runtimeMode = { value: 'standard' }
  const layoutReady = { value: true }
  const listeners: Array<(event: MessageEvent<unknown>) => void> = []
  const window = {
    dispatchEvent: vi.fn(),
    postMessage: vi.fn()
  }

  return {
    layoutReady,
    listeners,
    watchCallbacks: [] as Array<() => void>,
    runMcpTool: vi.fn(),
    options,
    runtimeMode,
    setAssetDownloader: vi.fn(),
    setAssetUploader: vi.fn(),
    window
  }
})

vi.mock('vue', () => ({
  computed: (getter: () => unknown) => ({
    get value() {
      return getter()
    }
  }),
  shallowRef: (value: unknown) => ({ value }),
  shallowReactive: (value: unknown) => value,
  watch: (
    source: { value: unknown },
    callback: (value: unknown) => void,
    options?: { immediate?: boolean }
  ) => {
    mocks.watchCallbacks.push(() => callback(source.value))
    if (options?.immediate) {
      callback(source.value)
    }
    return vi.fn()
  }
}))

vi.mock('@vueuse/core', () => ({
  useIntervalFn: vi.fn(),
  createSharedComposable: <T extends (...args: never[]) => unknown>(composable: T) => composable,
  useEventListener: (
    _target: Window,
    type: string,
    listener: (event: MessageEvent<unknown>) => void
  ) => {
    expect(type).toBe('message')
    mocks.listeners.push(listener)
    return vi.fn()
  }
}))

vi.mock('@/mcp/assets', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/mcp/assets')>()),
  setAssetDownloader: mocks.setAssetDownloader,
  setAssetUploader: mocks.setAssetUploader
}))

vi.mock('@/mcp/runtime', () => ({
  runMcpTool: mocks.runMcpTool
}))

vi.mock('@/ui/state', () => ({
  layoutReady: mocks.layoutReady,
  options: mocks.options,
  runtimeMode: mocks.runtimeMode
}))

import { useMcp } from '@/composables/mcp'
import { isAssetConnected, setAssetConnection } from '@/mcp/assets'

const ORIGIN = 'https://www.figma.com'

function getPostedMessage(type: PageToBridgeMessage['type']): PageToBridgeMessage {
  const message = mocks.window.postMessage.mock.calls
    .map(([payload]) => payload as PageToBridgeMessage)
    .find((payload) => payload.type === type)
  if (!message) {
    throw new Error(`Expected ${type} message`)
  }
  return message
}

function bridgeState(
  sessionId: string,
  status: 'connected' | 'connecting',
  errorMessage: string | null,
  assetServerUrl: string | null = null
): BridgeToPageMessage {
  return {
    payload: {
      activeSessionId: status === 'connected' ? sessionId : null,
      assetServerUrl,
      errorMessage,
      sessionCount: status === 'connected' ? 1 : 0,
      sessionId,
      status
    },
    source: TEMPAD_MCP_BROWSER_SOURCE,
    type: 'mcp.state',
    version: TEMPAD_MCP_BROWSER_PROTOCOL_VERSION
  }
}

function receive(message: BridgeToPageMessage): void {
  const listener = mocks.listeners[0]
  if (!listener) {
    throw new Error('Expected MCP message listener')
  }
  listener({
    data: message,
    origin: ORIGIN,
    source: mocks.window
  } as unknown as MessageEvent<unknown>)
}

describe('composables/mcp', () => {
  afterEach(() => vi.useRealTimers())

  it('keeps concurrent comments, receipts and Stop bound to their own reviews', async () => {
    Object.assign(mocks.window, {
      figma: { fileKey: 'file-a', root: { name: 'Design' }, currentPage: { id: 'page-a' } },
      INITIAL_OPTIONS: { editor_type: 'design' }
    })
    const mcp = useMcp()
    const state = bridgeState(mcp.sessionId, 'connected', null)
    if (state.type === 'mcp.state') state.payload.gatewayId = 'gateway-a'
    receive(state)
    const base = {
      source: TEMPAD_MCP_BROWSER_SOURCE,
      version: TEMPAD_MCP_BROWSER_PROTOCOL_VERSION
    } as const
    for (const [index, id] of ['a', 'b'].entries()) {
      receive({
        ...base,
        type: 'mcp.designTaskState',
        gatewayId: 'gateway-a',
        peerIds: index ? ['a'] : [],
        task: {
          taskId: id,
          title: id,
          status: 'active',
          operation: null,
          target: {
            sessionId: mcp.sessionId,
            fileKey: 'file-a',
            fileName: 'Design',
            pageId: 'page-a'
          },
          client: { kind: 'codex-app', name: 'Codex', sessionId: 'thread-' + id },
          expiresAt: Date.now() + 300000,
          revision: index + 1
        }
      })
    }
    const feedback = {
      id: '77bf50b5-d652-4b94-9970-a537b6a32e1f',
      mode: 'queue' as const,
      fileKey: 'file-a',
      comment: 'First design',
      items: [],
      createdAt: 1
    }
    await expect(mcp.sendDesignFeedback(feedback)).rejects.toThrow('no longer available')
    const sent = mcp.sendDesignFeedback(feedback, 'a')
    expect(getPostedMessage('mcp.designAction')).toMatchObject({
      action: { taskId: 'a', action: 'feedback' },
      draftScope: { conversationId: 'thread-a' }
    })
    receive({
      ...base,
      type: 'mcp.designActionResult',
      result: {
        requestId: feedback.id,
        taskId: 'a',
        status: 'delivered',
        message: 'Delivered'
      }
    })
    await sent
    mocks.window.postMessage.mockClear()
    mcp.stopDesignTask('b')
    expect(getPostedMessage('mcp.designAction')).toMatchObject({
      action: { taskId: 'b', action: 'stop' }
    })
    expect(mcp.designReviews.value).toMatchObject([
      { task: { taskId: 'a', status: 'active' }, result: { taskId: 'a' } },
      { task: { taskId: 'b', status: 'cancelled' }, result: null }
    ])
  })

  beforeEach(() => {
    mocks.options.value.mcpOn = true
    mocks.runtimeMode.value = 'standard'
    mocks.layoutReady.value = true
    mocks.listeners.length = 0
    mocks.watchCallbacks.length = 0
    mocks.runMcpTool.mockReset()
    Reflect.deleteProperty(mocks.window, 'figma')
    Reflect.deleteProperty(mocks.window, 'INITIAL_OPTIONS')
    Reflect.deleteProperty(mocks.window, 'sessionStorage')
    mocks.window.dispatchEvent.mockReset()
    mocks.window.postMessage.mockReset()
    setAssetConnection(null)
    mocks.setAssetDownloader.mockReset()
    mocks.setAssetUploader.mockReset()
    vi.stubGlobal('window', mocks.window)
    vi.stubGlobal('location', { origin: ORIGIN })
  })

  it('binds a Design task after same-document navigation from the file browser', () => {
    vi.stubGlobal('location', { origin: ORIGIN, pathname: '/design/file-a/Design', search: '' })
    Object.assign(mocks.window, {
      INITIAL_OPTIONS: {},
      figma: {
        editorType: 'figma',
        mode: 'default',
        fileKey: 'file-a',
        root: { name: 'Design' },
        currentPage: { id: 'page-a' }
      }
    })
    const { sessionId } = useMcp()
    const state = bridgeState(sessionId, 'connected', null)
    if (state.type === 'mcp.state') state.payload.gatewayId = 'gateway-a'
    receive(state)
    const task = {
      taskId: 'task-a',
      title: 'Settings',
      status: 'active',
      operation: null,
      target: { sessionId, fileKey: 'file-a', fileName: 'Design', pageId: 'page-a' },
      expiresAt: Date.now() + 300000,
      revision: 1
    }
    receive({
      type: 'mcp.toolCall',
      source: TEMPAD_MCP_BROWSER_SOURCE,
      version: TEMPAD_MCP_BROWSER_PROTOCOL_VERSION,
      callId: 'begin',
      route: { gatewayId: 'gateway-a', sessionId, fileKey: 'file-a' },
      payload: { name: '__begin_design', args: task }
    })
    expect(getPostedMessage('mcp.toolResult')).toMatchObject({ payload: task })
  })

  it('reports a lost result when a completed write cannot be transferred', async () => {
    Object.assign(mocks.window, {
      figma: { fileKey: 'file-a', root: { name: 'Design' }, currentPage: { id: 'page-a' } },
      INITIAL_OPTIONS: { editor_type: 'design' }
    })
    const mcp = useMcp()
    const state = bridgeState(mcp.sessionId, 'connected', null)
    if (state.type === 'mcp.state') state.payload.gatewayId = 'gateway-a'
    receive(state)
    mocks.runMcpTool.mockResolvedValueOnce({ rootNodeId: 'written', mutationCount: 1 })
    mocks.window.postMessage.mockImplementation((message: PageToBridgeMessage) => {
      if (message.type === 'mcp.toolResult' && 'payload' in message)
        throw new DOMException('Cannot clone result', 'DataCloneError')
    })
    receive({
      type: 'mcp.toolCall',
      source: TEMPAD_MCP_BROWSER_SOURCE,
      version: TEMPAD_MCP_BROWSER_PROTOCOL_VERSION,
      callId: 'write',
      route: { gatewayId: 'gateway-a', sessionId: mcp.sessionId, fileKey: 'file-a' },
      payload: { name: 'apply_canvas', args: { mode: 'create' } }
    })
    await vi.waitFor(() =>
      expect(mocks.window.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          callId: 'write',
          error: expect.objectContaining({ code: TEMPAD_MCP_ERROR_CODES.EXTENSION_RESULT_LOST })
        }),
        ORIGIN
      )
    )
    expect(mocks.runMcpTool).toHaveBeenCalledOnce()
  })

  it.each([false, true])(
    'synchronizes a dismissed offline Stop after re-enable (storage unavailable=%s)',
    async (unavailable) => {
      const storage = new Map<string, string>()
      Object.assign(mocks.window, {
        figma: { fileKey: 'file-a', root: { name: 'Design' }, currentPage: { id: 'page-a' } },
        INITIAL_OPTIONS: { editor_type: 'design' },
        sessionStorage: {
          getItem: (key: string) => storage.get(key) ?? null,
          setItem: (key: string, value: string) => {
            if (unavailable) throw new Error('Storage unavailable')
            storage.set(key, value)
          },
          removeItem: (key: string) => storage.delete(key)
        }
      })
      const mcp = useMcp()
      const state = bridgeState(mcp.sessionId, 'connected', null)
      if (state.type === 'mcp.state') state.payload.gatewayId = 'gateway-a'
      receive(state)
      const task: DesignTask = {
        taskId: 'task-a',
        title: 'Design',
        status: 'active',
        operation: null,
        target: {
          sessionId: mcp.sessionId,
          fileKey: 'file-a',
          fileName: 'Design',
          pageId: 'page-a'
        },
        expiresAt: Date.now() + 300000,
        revision: 1
      }
      receive({
        type: 'mcp.designTaskState',
        gatewayId: 'gateway-a',
        task,
        source: TEMPAD_MCP_BROWSER_SOURCE,
        version: TEMPAD_MCP_BROWSER_PROTOCOL_VERSION
      })
      mocks.options.value.mcpOn = false
      mocks.watchCallbacks.forEach((callback) => callback())
      mcp.stopDesignTask()
      await Promise.resolve()
      mcp.dismissDesignTask(task.taskId)
      expect(mcp.designTask.value).toBeNull()
      if (!unavailable)
        expect(JSON.parse(storage.get('tempad-dev:design-task')!)).toMatchObject({
          status: 'cancelled'
        })
      mocks.window.postMessage.mockClear()
      mocks.options.value.mcpOn = true
      mocks.watchCallbacks.forEach((callback) => callback())
      expect(getPostedMessage('mcp.enable')).toMatchObject({
        reviewTask: { taskId: task.taskId, status: 'cancelled' }
      })
    }
  )

  it.each([
    ['stop', 'Stop acknowledgement timed out.'],
    ['done', 'Finishing the review timed out.'],
    ['feedback', 'Sending comments timed out.']
  ] as const)('identifies the %s action when its reply times out', async (action, message) => {
    vi.useFakeTimers()
    try {
      Object.assign(mocks.window, {
        figma: { fileKey: 'file-a', root: { name: 'Design' }, currentPage: { id: 'page-a' } },
        INITIAL_OPTIONS: { editor_type: 'design' }
      })
      const mcp = useMcp()
      const state = bridgeState(mcp.sessionId, 'connected', null)
      if (state.type === 'mcp.state') state.payload.gatewayId = 'gateway-a'
      receive(state)
      const task: DesignTask = {
        taskId: 'task-a',
        title: 'Design',
        status: 'active',
        operation: null,
        target: {
          sessionId: mcp.sessionId,
          fileKey: 'file-a',
          fileName: 'Design',
          pageId: 'page-a'
        },
        client: { kind: 'codex-app', name: 'Codex', sessionId: 'thread-a' },
        expiresAt: Date.now() + 300000,
        revision: 1
      }
      receive({
        type: 'mcp.designTaskState',
        gatewayId: 'gateway-a',
        task,
        source: TEMPAD_MCP_BROWSER_SOURCE,
        version: TEMPAD_MCP_BROWSER_PROTOCOL_VERSION
      })
      const request =
        action === 'stop'
          ? mcp.stopDesignTask()
          : action === 'done'
            ? mcp.closeDesignReview('task-a')
            : mcp.sendDesignFeedback({
                id: '77bf50b5-d652-4b94-9970-a537b6a32e1f',
                mode: 'queue',
                fileKey: 'file-a',
                comment: 'Keep this',
                items: [],
                createdAt: Date.now()
              })
      const rejection = request?.catch((error: unknown) => error)
      await vi.advanceTimersByTimeAsync(30000)
      if (request) expect(await rejection).toEqual(new Error(message))
      expect(mcp.designActionResult.value).toMatchObject({ status: 'failed', message })
      expect(vi.getTimerCount()).toBe(0)
      if (action === 'stop') expect(mcp.designTask.value?.status).toBe('cancelled')
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([
    ['load', 'Loading comments', {}],
    ['clear', 'Clearing comments', {}],
    ['comment', 'Saving comments', { comment: 'Keep this' }],
    [
      'save',
      'Saving comments',
      {
        item: {
          nodeId: 'node-a',
          nodeName: 'Node',
          pageId: 'page-a',
          text: 'Keep this',
          createdAt: 1
        }
      }
    ],
    ['remove', 'Removing comments', { nodeId: 'node-a' }]
  ] as const)(
    'identifies draft operation %s when its request times out or disconnects',
    async (operation, action, payload) => {
      vi.useFakeTimers()
      try {
        Object.assign(mocks.window, {
          figma: { fileKey: 'file-a', root: { name: 'Design' }, currentPage: { id: 'page-a' } },
          INITIAL_OPTIONS: { editor_type: 'design' }
        })
        const mcp = useMcp()
        const request = {
          operation,
          scope: {
            taskId: 'task-a',
            fileKey: 'file-a',
            clientKind: 'codex-app',
            conversationId: 'thread-a'
          },
          ...payload
        } as FeedbackDraftRequest
        const timeout = mcp.requestFeedbackDrafts(request).catch((error: unknown) => error)
        await vi.advanceTimersByTimeAsync(8000)
        expect(await timeout).toEqual(new Error(`${action} timed out.`))
        const disconnected = mcp.requestFeedbackDrafts(request).catch((error: unknown) => error)
        mocks.options.value.mcpOn = false
        mocks.watchCallbacks.forEach((callback) => callback())
        expect(await disconnected).toEqual(new Error(`Disconnected while ${action.toLowerCase()}.`))
        expect(vi.getTimerCount()).toBe(0)
      } finally {
        vi.useRealTimers()
      }
    }
  )

  it.each([
    { kind: 'feedback', failure: 'post' },
    { kind: 'drafts', failure: 'post' },
    { kind: 'feedback', failure: 'invalidated' },
    { kind: 'feedback', failure: 'disable' },
    { kind: 'drafts', failure: 'disable' }
  ])(
    'cleans $kind RPC state after $failure without a later timeout overwriting a new result',
    async ({ kind, failure }) => {
      vi.useFakeTimers()
      try {
        Object.assign(mocks.window, {
          figma: { fileKey: 'file-a', root: { name: 'Design' }, currentPage: { id: 'page-a' } },
          INITIAL_OPTIONS: { editor_type: 'design' }
        })
        const mcp = useMcp()
        receive(bridgeState(mcp.sessionId, 'connected', null))
        mcp.designReviews.value = [
          {
            anchor: null,
            restored: false,
            closing: false,
            result: null,
            task: {
              taskId: 'task-a',
              title: 'Design',
              status: 'completed',
              operation: null,
              target: {
                sessionId: mcp.sessionId,
                fileKey: 'file-a',
                fileName: 'Design',
                pageId: 'page-a'
              },
              client: { kind: 'codex-app', name: 'Codex', sessionId: 'thread-a' },
              expiresAt: Date.now() + 300000,
              revision: 1
            }
          }
        ]
        if (failure === 'post') {
          mocks.window.postMessage.mockImplementationOnce(() => {
            throw new DOMException('Cannot clone request', 'DataCloneError')
          })
        }
        const request =
          kind === 'feedback'
            ? mcp.sendDesignFeedback({
                id: '77bf50b5-d652-4b94-9970-a537b6a32e1f',
                mode: 'queue',
                fileKey: 'file-a',
                items: [],
                comment: 'Keep this',
                createdAt: Date.now()
              })
            : mcp.requestFeedbackDrafts({
                operation: 'load',
                scope: {
                  taskId: 'task-a',
                  fileKey: 'file-a',
                  clientKind: 'codex-app',
                  conversationId: 'thread-a'
                }
              })
        if (failure === 'invalidated') {
          receive(
            bridgeState(
              mcp.sessionId,
              'connecting',
              'TemPad Dev was updated. Reload this Figma tab to reconnect.'
            )
          )
        } else if (failure === 'disable') {
          mocks.options.value.mcpOn = false
          mocks.watchCallbacks.forEach((callback) => callback())
        }
        await expect(request).rejects.toThrow(
          failure === 'post' ? 'Cannot clone request' : /disconnected/i
        )
        expect(vi.getTimerCount()).toBe(0)
        const newer = {
          requestId: 'new-action',
          taskId: 'task-a',
          status: 'delivered' as const,
          message: 'Sent'
        }
        mcp.designReviews.value[0]!.result = newer
        await vi.advanceTimersByTimeAsync(30000)
        expect(mcp.designActionResult.value).toEqual(newer)
      } finally {
        vi.useRealTimers()
      }
    }
  )

  it('applies another tab’s durable Done while offline and ignores later task state', () => {
    Object.assign(mocks.window, {
      figma: { fileKey: 'file-a', root: { name: 'Design' }, currentPage: { id: 'page-a' } },
      INITIAL_OPTIONS: { editor_type: 'design' }
    })
    const mcp = useMcp()
    const connected = bridgeState(mcp.sessionId, 'connected', null)
    if (connected.type === 'mcp.state') connected.payload.gatewayId = 'gateway-a'
    receive(connected)
    const task = {
      taskId: 'task-a',
      title: 'Design',
      status: 'completed' as const,
      operation: null,
      target: { sessionId: mcp.sessionId, fileKey: 'file-a', fileName: 'Design', pageId: 'page-a' },
      expiresAt: 1000,
      revision: 1
    }
    const publish = (revision: number) =>
      receive({
        type: 'mcp.designTaskState',
        gatewayId: 'gateway-a',
        task: { ...task, revision },
        source: TEMPAD_MCP_BROWSER_SOURCE,
        version: TEMPAD_MCP_BROWSER_PROTOCOL_VERSION
      })
    publish(1)
    receive(bridgeState(mcp.sessionId, 'connecting', null))
    const close = (fileKey: string) =>
      receive({
        type: 'mcp.designReviewClosed',
        taskId: task.taskId,
        fileKey,
        source: TEMPAD_MCP_BROWSER_SOURCE,
        version: TEMPAD_MCP_BROWSER_PROTOCOL_VERSION
      })
    close('other-file')
    expect(mcp.designTask.value?.taskId).toBe(task.taskId)
    close('file-a')
    expect(mcp.designTask.value).toBeNull()
    receive(connected)
    publish(3)
    expect(mcp.designTask.value).toBeNull()
  })

  it('dismisses only terminal bindings without reviving late state or clearing the execution fence', () => {
    Object.assign(mocks.window, {
      figma: { fileKey: 'file-a', root: { name: 'Design' }, currentPage: { id: 'page-a' } },
      INITIAL_OPTIONS: { editor_type: 'design' }
    })
    const mcp = useMcp()
    const state = bridgeState(mcp.sessionId, 'connected', null)
    if (state.type === 'mcp.state') state.payload.gatewayId = 'gateway-a'
    receive(state)
    const task = {
      taskId: 'task-a',
      title: 'Settings',
      status: 'active' as const,
      operation: null,
      target: { sessionId: mcp.sessionId, fileKey: 'file-a', fileName: 'Design', pageId: 'page-a' },
      expiresAt: Date.now() + 300000,
      revision: 1
    }
    const update = (
      value: typeof task | (Omit<typeof task, 'status'> & { status: 'completed' | 'cancelled' })
    ) =>
      receive({
        type: 'mcp.designTaskState',
        gatewayId: 'gateway-a',
        task: value,
        source: TEMPAD_MCP_BROWSER_SOURCE,
        version: TEMPAD_MCP_BROWSER_PROTOCOL_VERSION
      })
    update(task)
    mcp.dismissDesignTask('task-a')
    expect(mcp.designTask.value?.status).toBe('active')
    update({ ...task, status: 'cancelled', revision: 2 })
    mcp.dismissDesignTask('wrong-task')
    expect(mcp.designTask.value?.status).toBe('cancelled')
    mcp.dismissDesignTask('task-a')
    expect(mcp.designTask.value).toBeNull()
    update({ ...task, status: 'cancelled', revision: 3 })
    expect(mcp.designTask.value).toBeNull()
    receive({
      type: 'mcp.toolCall',
      source: TEMPAD_MCP_BROWSER_SOURCE,
      version: TEMPAD_MCP_BROWSER_PROTOCOL_VERSION,
      callId: 'stale-write',
      route: {
        gatewayId: 'gateway-a',
        sessionId: mcp.sessionId,
        fileKey: 'file-a',
        taskId: 'task-a'
      },
      payload: { name: 'apply_canvas', args: { mode: 'create' } }
    })
    expect(mocks.runMcpTool).not.toHaveBeenCalled()
    expect(getPostedMessage('mcp.toolResult')).toMatchObject({
      callId: 'stale-write',
      error: {
        code: TEMPAD_MCP_ERROR_CODES.CANVAS_APPLY_ABORTED,
        message: expect.stringContaining('DESIGN_TASK_INACTIVE')
      }
    })
    update({ ...task, taskId: 'task-b', revision: 4 })
    mcp.dismissDesignTask('task-a')
    expect(mcp.designTask.value?.taskId).toBe('task-b')
    update({ ...task, taskId: 'task-b', status: 'completed', revision: 5 })
    mcp.dismissDesignTask('task-b')
    expect(mcp.designTask.value).toBeNull()
  })

  it.each(['active', 'paused', 'expired', 'interrupted', 'completed'] as const)(
    'keeps the tab-owned %s task across refresh until Stop or Done',
    async (status) => {
      const data = new Map<string, string>()
      const storage = {
        getItem: (key: string) => data.get(key) ?? null,
        setItem: (key: string, value: string) => {
          data.set(key, value)
        },
        removeItem: (key: string) => {
          data.delete(key)
        }
      }
      const node = {
        id: 'frame-a',
        type: 'FRAME',
        removed: false,
        parent: { id: 'page-a', type: 'PAGE' }
      }
      const api = {
        fileKey: 'file-a',
        root: { name: 'Design' },
        currentPage: { id: 'page-a' },
        getNodeByIdAsync: vi.fn(async () => node)
      }
      Object.assign(mocks.window, { figma: api, sessionStorage: storage })
      vi.stubGlobal('figma', api)
      const first = useMcp()
      const connect = (mcp: ReturnType<typeof useMcp>) => {
        const state = bridgeState(mcp.sessionId, 'connected', null)
        if (state.type === 'mcp.state') state.payload.gatewayId = 'gateway-a'
        receive(state)
      }
      const publish = (task: DesignTask) =>
        receive({
          type: 'mcp.designTaskState',
          task,
          gatewayId: 'gateway-a',
          source: TEMPAD_MCP_BROWSER_SOURCE,
          version: TEMPAD_MCP_BROWSER_PROTOCOL_VERSION
        })
      const task: DesignTask = {
        taskId: 'task-a',
        title: 'Awaiting review',
        status,
        operation: null,
        expiresAt: Date.now() + 300000,
        revision: 1,
        target: {
          sessionId: first.sessionId,
          fileKey: 'file-a',
          fileName: 'Design',
          pageId: 'page-a'
        }
      }
      storage.setItem(
        'tempad-dev:design-anchor',
        JSON.stringify({ taskId: task.taskId, fileKey: 'file-a', nodeId: node.id })
      )
      connect(first)
      publish(task)
      await vi.waitFor(() => expect(first.designAnchor.value).toBe(node))
      expect(JSON.parse(data.get('tempad-dev:design-task')!).status).toBe(status)

      mocks.listeners.length = 0
      const refreshed = useMcp()
      expect(refreshed.sessionId).not.toBe(first.sessionId)
      expect(refreshed.designTask.value?.status).toBe(status === 'active' ? 'interrupted' : status)
      expect(refreshed.designTaskRestored.value).toBe(true)
      expect(refreshed.designTask.value?.target.sessionId).toBe(first.sessionId)
      await vi.waitFor(() => expect(refreshed.designAnchor.value).toBe(node))
      expect(mocks.runMcpTool).not.toHaveBeenCalled()
      connect(refreshed)
      publish({ ...task, revision: 2 })
      expect(refreshed.designTask.value?.status).toBe(status === 'active' ? 'paused' : status)
      if (status === 'completed') refreshed.dismissDesignTask(task.taskId)
      else {
        refreshed.stopDesignTask()
        const action = mocks.window.postMessage.mock.calls
          .map(([message]) => message)
          .findLast((message) => message.type === 'mcp.designAction').action
        receive({
          type: 'mcp.designActionResult',
          source: TEMPAD_MCP_BROWSER_SOURCE,
          version: TEMPAD_MCP_BROWSER_PROTOCOL_VERSION,
          result: {
            requestId: action.requestId,
            taskId: task.taskId,
            status: 'delivered',
            message: 'Stopped'
          }
        })
        expect(refreshed.designTask.value?.status).toBe('cancelled')
        refreshed.dismissDesignTask(task.taskId)
      }
      expect(refreshed.designTask.value).toBeNull()
      if (status === 'completed') expect(data.has('tempad-dev:design-task')).toBe(false)
      else
        expect(JSON.parse(data.get('tempad-dev:design-task')!)).toMatchObject({
          status: 'cancelled'
        })
      expect(data.has('tempad-dev:design-anchor')).toBe(false)
      mocks.listeners.length = 0
      const closed = useMcp()
      expect(closed.designTask.value).toBeNull()
      connect(closed)
      publish({
        ...task,
        status: 'active',
        epoch: 3,
        revision: 3,
        target: { ...task.target, sessionId: closed.sessionId }
      })
      expect(closed.designTask.value).toBeNull()
      receive({
        type: 'mcp.toolCall',
        source: TEMPAD_MCP_BROWSER_SOURCE,
        version: TEMPAD_MCP_BROWSER_PROTOCOL_VERSION,
        callId: 'stale-write',
        route: {
          gatewayId: 'gateway-a',
          sessionId: closed.sessionId,
          fileKey: 'file-a',
          taskId: task.taskId,
          epoch: 3
        },
        payload: { name: 'apply_canvas', args: { mode: 'create' } }
      })
      expect(mocks.runMcpTool).not.toHaveBeenCalled()
      expect(getPostedMessage('mcp.toolResult')).toMatchObject({
        error: {
          code: TEMPAD_MCP_ERROR_CODES.CANVAS_APPLY_ABORTED,
          message: expect.stringContaining('DESIGN_TASK_INACTIVE')
        }
      })
    }
  )

  it.each(['wrong-file', 'malformed', 'cancelled', 'unavailable'])(
    'does not restore an unusable saved task (%s)',
    (scenario) => {
      const saved = {
        taskId: 'task-a',
        title: 'Old design',
        operation: null,
        expiresAt: 300000,
        revision: 1,
        status: scenario === 'cancelled' ? 'cancelled' : 'completed',
        target: {
          sessionId: 'old-session',
          fileKey: scenario === 'wrong-file' ? 'other-file' : 'file-a',
          fileName: 'Design',
          pageId: 'page-a'
        }
      }
      Object.assign(mocks.window, {
        figma: { fileKey: 'file-a', currentPage: { id: 'page-a' } },
        sessionStorage: {
          getItem: (key: string) => {
            if (scenario === 'unavailable') throw new Error('No storage')
            return key === 'tempad-dev:design-task'
              ? scenario === 'malformed'
                ? '{'
                : JSON.stringify(saved)
              : null
          }
        }
      })
      expect(useMcp().designTask.value).toBeNull()
    }
  )

  it.each([true, false])(
    'sends captured targets with advertised Queue %s and keeps receiving the final receipt',
    async (queue) => {
      Object.assign(mocks.window, {
        figma: {
          fileKey: 'file-a',
          root: { name: 'Design' },
          currentPage: { id: 'page-b', selection: [{ id: 'unrelated-selection' }] }
        },
        INITIAL_OPTIONS: { editor_type: 'design' }
      })
      vi.stubGlobal('location', { origin: ORIGIN, pathname: '/design/file-a/Design' })
      const mcp = useMcp()
      const sessionId = mcp.sessionId
      const state = bridgeState(sessionId, 'connected', null)
      if (state.type === 'mcp.state') state.payload.gatewayId = 'gateway-a'
      receive(state)
      const task = {
        taskId: 'task-a',
        title: 'Settings',
        status: 'active' as const,
        operation: null,
        target: { sessionId, fileKey: 'file-a', fileName: 'Design', pageId: 'page-b' },
        client: { kind: 'codex-app' as const, name: 'Codex App', sessionId: 'thread-a' },
        capabilities: { interrupt: true, queue, steer: true, continue: false },
        expiresAt: Date.now() + 300000,
        revision: 1
      }
      receive({
        type: 'mcp.toolCall',
        source: TEMPAD_MCP_BROWSER_SOURCE,
        version: TEMPAD_MCP_BROWSER_PROTOCOL_VERSION,
        callId: 'begin',
        route: { gatewayId: 'gateway-a', sessionId, fileKey: 'file-a' },
        payload: { name: '__begin_design', args: task }
      })
      const feedback = {
        id: '77bf50b5-d652-4b94-9970-a537b6a32e1f',
        mode: 'queue' as const,
        fileKey: 'file-a',
        items: [
          {
            nodeId: 'captured-node',
            nodeName: 'Heading',
            pageId: 'page-a',
            text: 'Increase spacing',
            createdAt: 1000
          }
        ],
        createdAt: 1001
      }
      const delivered = vi.fn()
      const promise = mcp.sendDesignFeedback(feedback).then(delivered)
      expect(getPostedMessage('mcp.designAction')).toMatchObject({
        action: { feedback },
        draftScope: {
          taskId: 'task-a',
          fileKey: 'file-a',
          clientKind: 'codex-app',
          conversationId: 'thread-a'
        }
      })
      receive({
        type: 'mcp.designActionResult',
        source: TEMPAD_MCP_BROWSER_SOURCE,
        version: TEMPAD_MCP_BROWSER_PROTOCOL_VERSION,
        result: {
          requestId: feedback.id,
          taskId: 'task-a',
          status: 'accepted',
          message: 'Processing'
        }
      })
      await promise
      expect(delivered).toHaveBeenCalledWith(expect.objectContaining({ status: 'accepted' }))
      mocks.window.postMessage.mockClear()
      receive({
        type: 'mcp.designActionResult',
        source: TEMPAD_MCP_BROWSER_SOURCE,
        version: TEMPAD_MCP_BROWSER_PROTOCOL_VERSION,
        result: {
          requestId: 'old-steer-control',
          taskId: 'task-a',
          status: 'delivered',
          message: 'Unrelated'
        }
      })
      expect(mcp.designActionResult.value?.requestId).toBe(feedback.id)
      expect(mcp.designActionResult.value?.status).toBe('accepted')
      receive({
        type: 'mcp.designActionResult',
        source: TEMPAD_MCP_BROWSER_SOURCE,
        version: TEMPAD_MCP_BROWSER_PROTOCOL_VERSION,
        result: { requestId: feedback.id, taskId: 'task-a', status: 'delivered', message: 'Sent' }
      })
      await promise
      expect(mcp.designActionResult.value?.status).toBe('delivered')
      const scope = {
        taskId: 'task-a',
        fileKey: 'file-a',
        clientKind: 'codex-app' as const,
        conversationId: 'thread-a'
      }
      const restore = mcp.requestFeedbackDrafts({ operation: 'load', scope })
      const request = getPostedMessage('mcp.feedbackDrafts') as Extract<
        PageToBridgeMessage,
        { type: 'mcp.feedbackDrafts' }
      >
      receive({
        type: 'mcp.feedbackDraftsResult',
        source: TEMPAD_MCP_BROWSER_SOURCE,
        version: TEMPAD_MCP_BROWSER_PROTOCOL_VERSION,
        sessionId,
        requestId: request.requestId,
        payload: { items: feedback.items }
      })
      await expect(restore).resolves.toEqual({ items: feedback.items })
      // Stop still reaches the broker while the Hub is offline.
      receive(bridgeState(sessionId, 'connecting', null))
      mocks.window.postMessage.mockClear()
      mcp.stopDesignTask()
      expect(mcp.designTask.value?.status).toBe('cancelled')
      const stop = getPostedMessage('mcp.designAction') as Extract<
        PageToBridgeMessage,
        { type: 'mcp.designAction' }
      >
      expect(stop.action).toMatchObject({ action: 'stop', taskId: task.taskId, epoch: 0 })
      receive({
        type: 'mcp.designActionResult',
        source: TEMPAD_MCP_BROWSER_SOURCE,
        version: TEMPAD_MCP_BROWSER_PROTOCOL_VERSION,
        result: {
          requestId: stop.action.requestId,
          taskId: task.taskId,
          status: 'delivered',
          message: 'Stopped'
        }
      })
    }
  )

  it.each([undefined, { name: 'Destination' }])(
    'pins implicit creation with page %j and drains its result when disabled',
    async (page) => {
      Object.assign(mocks.window, {
        figma: { fileKey: 'file-a', root: { name: 'Design' }, currentPage: { id: 'page-a' } },
        INITIAL_OPTIONS: { editor_type: 'design' }
      })
      vi.stubGlobal('location', { origin: ORIGIN, pathname: '/design/file-a/Design' })
      const mcp = useMcp()
      const sessionId = mcp.sessionId
      const state = bridgeState(sessionId, 'connected', null)
      if (state.type === 'mcp.state') state.payload.gatewayId = 'gateway-a'
      receive(state)
      const task = {
        taskId: 'task-a',
        title: 'Settings',
        status: 'active' as const,
        operation: null,
        target: { sessionId, fileKey: 'file-a', fileName: 'Design', pageId: 'page-a' },
        expiresAt: Date.now() + 300000,
        revision: 1
      }
      const route = { gatewayId: 'gateway-a', sessionId, fileKey: 'file-a' }
      receive({
        type: 'mcp.toolCall',
        source: TEMPAD_MCP_BROWSER_SOURCE,
        version: TEMPAD_MCP_BROWSER_PROTOCOL_VERSION,
        callId: 'begin',
        route,
        payload: { name: '__begin_design', args: task }
      })
      expect(mcp.designTask.value?.taskId).toBe('task-a')
      let finish!: (value: unknown) => void
      mocks.runMcpTool.mockReturnValue(
        new Promise((resolve) => {
          finish = resolve
        })
      )
      receive({
        type: 'mcp.toolCall',
        source: TEMPAD_MCP_BROWSER_SOURCE,
        version: TEMPAD_MCP_BROWSER_PROTOCOL_VERSION,
        callId: 'write',
        route: { ...route, taskId: 'task-a' },
        payload: {
          name: 'apply_canvas',
          args: { mode: 'create', markup: '<div />', ...(page ? { page } : {}) }
        }
      })
      expect(mocks.runMcpTool).toHaveBeenCalledWith(
        'apply_canvas',
        {
          mode: 'create',
          markup: '<div />',
          page: { ...page, id: 'page-a' }
        },
        expect.any(Function)
      )
      mocks.options.value.mcpOn = false
      mocks.watchCallbacks.forEach((callback) => callback())
      expect(
        mocks.window.postMessage.mock.calls.some(([message]) => message.type === 'mcp.disable')
      ).toBe(false)
      expect(mcp.designTask.value?.status).toBe('stopping')
      finish({ ok: true })
      await vi.waitFor(() =>
        expect(
          mocks.window.postMessage.mock.calls.some(([message]) => message.type === 'mcp.disable')
        ).toBe(true)
      )
      const messages = mocks.window.postMessage.mock.calls.map(([message]) => message)
      const resultIndex = messages.findIndex(
        (message) => message.type === 'mcp.toolResult' && message.callId === 'write'
      )
      expect(resultIndex).toBeGreaterThan(-1)
      expect(messages.findIndex((message) => message.type === 'mcp.disable')).toBeGreaterThan(
        resultIndex
      )
      expect(
        messages
          .slice(0, resultIndex)
          .some((message) => message.type === 'mcp.sessionInfo' && message.document.busy === false)
      ).toBe(true)
    }
  )

  it.each([
    'valid',
    'SECTION',
    'COMPONENT',
    'COMPONENT_SET',
    'INSTANCE',
    'legacy-completed',
    'removed',
    'missing',
    'wrong-task',
    'wrong-file',
    'malformed',
    'unavailable'
  ])('restores only a usable anchor for the recovered local task (%s)', async (scenario) => {
    const node = {
      id: 'frame-a',
      type: ['SECTION', 'COMPONENT', 'COMPONENT_SET', 'INSTANCE'].includes(scenario)
        ? scenario
        : 'FRAME',
      removed: scenario === 'removed',
      parent: { id: 'page-a', type: 'PAGE' }
    }
    const saved = JSON.stringify({
      taskId: scenario === 'wrong-task' ? 'other-task' : 'task-a',
      fileKey: scenario === 'wrong-file' ? 'other-file' : 'file-a',
      nodeId: node.id
    })
    const storage = {
      getItem: vi.fn((key: string) => {
        if (scenario === 'unavailable') throw new Error('Storage unavailable')
        return key === 'tempad-dev:design-anchor' ? (scenario === 'malformed' ? '{' : saved) : null
      }),
      setItem: vi.fn(),
      removeItem: vi.fn()
    }
    const api = {
      fileKey: 'file-a',
      root: { name: 'Design' },
      currentPage: { id: 'page-a' },
      getNodeByIdAsync: vi.fn(async () => (scenario === 'missing' ? null : node))
    }
    Object.assign(mocks.window, { figma: api, sessionStorage: storage })
    vi.stubGlobal('figma', api)
    const mcp = useMcp()
    const state = bridgeState(mcp.sessionId, 'connected', null)
    if (state.type === 'mcp.state') state.payload.gatewayId = 'gateway-a'
    receive(state)
    const task = {
      taskId: 'task-a',
      title: 'Recovered design',
      status: scenario === 'legacy-completed' ? ('completed' as const) : ('active' as const),
      operation: null,
      expiresAt: Date.now() + 300000,
      revision: 1,
      target: {
        sessionId: 'before-reload',
        fileKey: 'file-a',
        fileName: 'Design',
        pageId: 'page-a'
      }
    }
    const publish = (value: typeof task) =>
      receive({
        type: 'mcp.designTaskState',
        source: TEMPAD_MCP_BROWSER_SOURCE,
        version: TEMPAD_MCP_BROWSER_PROTOCOL_VERSION,
        gatewayId: 'gateway-a',
        task: value
      })
    publish(task)
    if (scenario === 'legacy-completed') {
      await vi.waitFor(() => expect(mcp.designAnchor.value).toBe(node))
      expect(mcp.designTaskRestored.value).toBe(true)
    } else {
      expect(mcp.designAnchor.value).toBeNull()
      expect(api.getNodeByIdAsync).not.toHaveBeenCalled()
    }
    publish({ ...task, revision: 2, target: { ...task.target, sessionId: mcp.sessionId } })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(mcp.designAnchor.value).toBe(
      ['valid', 'SECTION', 'COMPONENT', 'COMPONENT_SET', 'legacy-completed'].includes(scenario)
        ? node
        : null
    )
    expect(api.currentPage.id).toBe('page-a')
    expect(mocks.runMcpTool).not.toHaveBeenCalled()
  })

  it.each(['new-task', 'stop', 'done', 'explicit-anchor'])(
    'does not let delayed anchor recovery override %s',
    async (change) => {
      const oldNode = {
        id: 'old-frame',
        type: 'FRAME',
        removed: false,
        parent: { id: 'page-a', type: 'PAGE' }
      }
      const newNode = { ...oldNode, id: 'new-frame' }
      let resolveNode!: (value: typeof oldNode) => void
      const pendingNode = new Promise<typeof oldNode>((resolve) => {
        resolveNode = resolve
      })
      const storage = {
        getItem: (key: string) =>
          key === 'tempad-dev:design-anchor'
            ? JSON.stringify({ taskId: 'task-a', fileKey: 'file-a', nodeId: oldNode.id })
            : null,
        setItem: vi.fn(),
        removeItem: vi.fn()
      }
      const api = {
        fileKey: 'file-a',
        root: { name: 'Design' },
        currentPage: { id: 'page-a' },
        getNodeByIdAsync: vi.fn((id: string) =>
          id === oldNode.id ? pendingNode : Promise.resolve(newNode)
        )
      }
      Object.assign(mocks.window, { figma: api, sessionStorage: storage })
      vi.stubGlobal('figma', api)
      const mcp = useMcp()
      const state = bridgeState(mcp.sessionId, 'connected', null)
      if (state.type === 'mcp.state') state.payload.gatewayId = 'gateway-a'
      receive(state)
      const task = {
        taskId: 'task-a',
        title: 'Recovered design',
        status: 'active' as const,
        operation: null,
        expiresAt: Date.now() + 300000,
        revision: 1,
        target: {
          sessionId: mcp.sessionId,
          fileKey: 'file-a',
          fileName: 'Design',
          pageId: 'page-a'
        }
      }
      const publish = (value: import('@tempad-dev/shared').DesignTask) =>
        receive({
          type: 'mcp.designTaskState',
          source: TEMPAD_MCP_BROWSER_SOURCE,
          version: TEMPAD_MCP_BROWSER_PROTOCOL_VERSION,
          gatewayId: 'gateway-a',
          task: value
        })
      publish(task)
      if (change === 'new-task') publish({ ...task, taskId: 'task-b', revision: 2 })
      else if (change === 'stop') publish({ ...task, status: 'cancelled', revision: 2 })
      else if (change === 'done') {
        publish({ ...task, status: 'completed', revision: 2 })
        mcp.dismissDesignTask(task.taskId)
      } else {
        receive({
          type: 'mcp.toolCall',
          source: TEMPAD_MCP_BROWSER_SOURCE,
          version: TEMPAD_MCP_BROWSER_PROTOCOL_VERSION,
          callId: 'choose-anchor',
          route: {
            gatewayId: 'gateway-a',
            sessionId: mcp.sessionId,
            fileKey: 'file-a',
            taskId: task.taskId
          },
          payload: { name: 'set_design_anchor', args: { nodeId: newNode.id } }
        })
        await vi.waitFor(() => expect(mcp.designAnchor.value).toBe(newNode))
        expect(storage.setItem).toHaveBeenCalledWith(
          'tempad-dev:design-anchor',
          JSON.stringify({ taskId: task.taskId, fileKey: 'file-a', nodeId: newNode.id })
        )
      }
      resolveNode(oldNode)
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(mcp.designAnchor.value).toBe(change === 'explicit-anchor' ? newNode : null)
      if (change === 'done')
        expect(storage.removeItem).toHaveBeenCalledWith('tempad-dev:design-anchor')
    }
  )

  it('binds a stable anchor only for successful creates or explicit choices, without navigating Figma', async () => {
    const page = { id: 'page-b', type: 'PAGE' }
    const node = {
      id: 'node-b',
      removed: false,
      type: 'FRAME',
      parent: page,
      absoluteBoundingBox: { x: 0, y: 0, width: 100, height: 100 }
    }
    const api = {
      fileKey: 'file-a',
      root: { name: 'Design' },
      currentPage: { id: 'page-a' },
      getNodeByIdAsync: vi.fn(async (id: string) => (id === node.id ? node : page)),
      setCurrentPageAsync: vi.fn(),
      viewport: { scrollAndZoomIntoView: vi.fn() }
    }
    Object.assign(mocks.window, { figma: api, INITIAL_OPTIONS: { editor_type: 'design' } })
    vi.stubGlobal('figma', api)
    vi.stubGlobal('location', { origin: ORIGIN, pathname: '/design/file-a/Design' })
    const onApplied = vi.fn()
    const mcp = useMcp(onApplied)
    const sessionId = mcp.sessionId
    const state = bridgeState(sessionId, 'connected', null)
    if (state.type === 'mcp.state') state.payload.gatewayId = 'gateway-a'
    receive(state)
    const route = { gatewayId: 'gateway-a', sessionId, fileKey: 'file-a' }
    receive({
      type: 'mcp.toolCall',
      source: TEMPAD_MCP_BROWSER_SOURCE,
      version: TEMPAD_MCP_BROWSER_PROTOCOL_VERSION,
      callId: 'begin',
      route,
      payload: {
        name: '__begin_design',
        args: {
          taskId: 'task-a',
          title: 'Settings',
          status: 'active',
          operation: null,
          target: { sessionId, fileKey: 'file-a', fileName: 'Design', pageId: 'page-a' },
          expiresAt: Date.now() + 300000,
          revision: 1
        }
      }
    })
    let call = 0
    async function apply(result: unknown, name = 'apply_canvas', mode = 'create') {
      const callId = `write-${++call}`
      if (typeof result === 'function')
        mocks.runMcpTool.mockImplementationOnce(result as () => Promise<unknown>)
      else if (result instanceof Error) mocks.runMcpTool.mockRejectedValueOnce(result)
      else mocks.runMcpTool.mockResolvedValueOnce(result)
      receive({
        type: 'mcp.toolCall',
        source: TEMPAD_MCP_BROWSER_SOURCE,
        version: TEMPAD_MCP_BROWSER_PROTOCOL_VERSION,
        callId,
        route: { ...route, taskId: 'task-a' },
        payload: { name, args: { mode, page: { id: 'page-b' } } }
      })
      await vi.waitFor(() =>
        expect(
          mocks.window.postMessage.mock.calls.some(
            ([message]) => message.type === 'mcp.toolResult' && message.callId === callId
          )
        ).toBe(true)
      )
    }
    const result = { mutationCount: 1, rootNodeId: node.id, page: { id: page.id } }
    expect(mcp.designAnchor.value).toBeNull()
    await apply(result, 'get_structure')
    expect(onApplied).not.toHaveBeenCalled()
    const activated = { mutationCount: 0, page: { id: page.id } }
    await apply(activated, 'apply_canvas', 'activate')
    expect(onApplied).toHaveBeenCalledWith(activated, false)
    await apply(async () => {
      reportCanvasPlacement(node as unknown as SceneNode)
      expect(mcp.designAnchor.value).toBe(node)
      node.removed = true
      throw new Error('Rolled back after placement')
    })
    expect(mcp.designAnchor.value).toBeNull()
    node.removed = false
    await apply(result, 'apply_canvas', 'update')
    expect(mcp.designAnchor.value).toBeNull()
    onApplied.mockImplementationOnce(() => {
      throw new Error('Inspector detached')
    })
    await apply(result)
    expect(mcp.designAnchor.value).toBe(node)
    await apply({ ...result, mutationCount: 0 })
    await apply(new Error('Rolled back'))
    await apply(result)
    await apply({ mutationCount: 1, page: { id: page.id } })
    expect(mcp.designAnchor.value).toBe(node)
    const nextNode = { ...node, id: 'next-frame' }
    api.getNodeByIdAsync.mockImplementation(async (id: string) =>
      id === nextNode.id ? nextNode : id === node.id ? node : page
    )
    await apply({ ...result, rootNodeId: nextNode.id })
    expect(mcp.designAnchor.value).toBe(node)
    async function anchor(nodeId: string, bound = true) {
      const callId = `anchor-${++call}`
      receive({
        type: 'mcp.toolCall',
        source: TEMPAD_MCP_BROWSER_SOURCE,
        version: TEMPAD_MCP_BROWSER_PROTOCOL_VERSION,
        callId,
        route: { ...route, ...(bound ? { taskId: 'task-a' } : {}) },
        payload: { name: 'set_design_anchor', args: { nodeId } }
      })
      await vi.waitFor(() =>
        expect(
          mocks.window.postMessage.mock.calls.some(
            ([message]) => message.type === 'mcp.toolResult' && message.callId === callId
          )
        ).toBe(true)
      )
      return mocks.window.postMessage.mock.calls.find(([message]) => message.callId === callId)![0]
    }
    expect(await anchor(page.id)).toMatchObject({ error: { code: 'NODE_NOT_VISIBLE' } })
    expect(await anchor(nextNode.id, false)).toMatchObject({
      error: { code: 'DESIGN_TASK_INACTIVE' }
    })
    expect(mcp.designAnchor.value).toBe(node)
    for (const type of ['SECTION', 'COMPONENT', 'COMPONENT_SET']) {
      nextNode.type = type
      expect(await anchor(nextNode.id)).toMatchObject({
        payload: { nodeId: nextNode.id, pageId: page.id }
      })
    }
    nextNode.type = 'FRAME'
    expect(await anchor(nextNode.id)).toMatchObject({
      payload: { nodeId: nextNode.id, pageId: page.id }
    })
    expect(mcp.designAnchor.value).toBe(nextNode)
    const completed = { ...mcp.designTask.value!, status: 'completed' as const, revision: 2 }
    receive({
      type: 'mcp.designTaskState',
      task: completed,
      gatewayId: 'gateway-a',
      source: TEMPAD_MCP_BROWSER_SOURCE,
      version: TEMPAD_MCP_BROWSER_PROTOCOL_VERSION
    })
    expect(mcp.designAnchor.value).toBe(nextNode)
    receive({
      type: 'mcp.toolCall',
      source: TEMPAD_MCP_BROWSER_SOURCE,
      version: TEMPAD_MCP_BROWSER_PROTOCOL_VERSION,
      callId: 'resume-completed-review',
      route: { ...route, taskId: 'task-a', epoch: 1 },
      payload: {
        name: '__begin_design',
        args: { ...completed, status: 'active', epoch: 1, revision: 3, needsRead: true }
      }
    })
    await vi.waitFor(() =>
      expect(mcp.designTask.value).toMatchObject({ taskId: 'task-a', status: 'active', epoch: 1 })
    )
    expect(mcp.designAnchor.value).toBe(nextNode)
    expect(api.currentPage.id).toBe('page-a')
    expect(api.setCurrentPageAsync).not.toHaveBeenCalled()
    expect(api.viewport.scrollAndZoomIntoView).not.toHaveBeenCalled()
  })

  it('keeps MCP enabled while retrying local-host permission', () => {
    const mcp = useMcp()
    const sessionId = getPostedMessage('mcp.enable').sessionId

    receive(bridgeState(sessionId, 'connecting', MCP_LOCAL_HOST_PERMISSION_ERROR))

    expect(mcp.needsLocalHostPermission.value).toBe(true)
    expect(mocks.options.value.mcpOn).toBe(true)
    expect(
      mocks.window.postMessage.mock.calls.some(
        ([payload]) => (payload as PageToBridgeMessage).type === 'mcp.disable'
      )
    ).toBe(false)

    mocks.window.postMessage.mockClear()
    mcp.requestLocalHostPermission()

    expect(mocks.window.dispatchEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: MCP_PERMISSION_REQUEST_EVENT })
    )
    expect(getPostedMessage('mcp.enable')).toMatchObject({ sessionId, type: 'mcp.enable' })
  })

  it('keeps a previously enabled MCP setting when permission is already granted', () => {
    const mcp = useMcp()
    const sessionId = getPostedMessage('mcp.enable').sessionId

    receive(bridgeState(sessionId, 'connected', null))

    expect(mcp.needsLocalHostPermission.value).toBe(false)
    expect(mocks.options.value.mcpOn).toBe(true)
    expect(
      mocks.window.postMessage.mock.calls.some(
        ([payload]) => (payload as PageToBridgeMessage).type === 'mcp.disable'
      )
    ).toBe(false)
  })

  it('routes asset downloads through the active browser session', async () => {
    useMcp()
    const sessionId = getPostedMessage('mcp.enable').sessionId
    receive(bridgeState(sessionId, 'connected', null, 'http://127.0.0.1:9000/fixture'))
    const download = mocks.setAssetDownloader.mock.calls[0]?.[0] as
      | ((hash: string) => Promise<{ base64: string; mimeType: string; size: number }>)
      | undefined
    expect(download).toBeTypeOf('function')

    const pending = download!('a'.repeat(64))
    const request = getPostedMessage('mcp.downloadAsset') as Extract<
      PageToBridgeMessage,
      { type: 'mcp.downloadAsset' }
    >
    receive({
      payload: { base64: 'AQID', mimeType: 'image/png', size: 3 },
      requestId: request.requestId,
      sessionId,
      source: TEMPAD_MCP_BROWSER_SOURCE,
      type: 'mcp.assetDownloadResult',
      version: TEMPAD_MCP_BROWSER_PROTOCOL_VERSION
    })

    await expect(pending).resolves.toEqual({
      base64: 'AQID',
      mimeType: 'image/png',
      size: 3
    })

    mocks.window.postMessage.mockClear()
    const failed = download!('b'.repeat(64))
    const failedRequest = getPostedMessage('mcp.downloadAsset') as Extract<
      PageToBridgeMessage,
      { type: 'mcp.downloadAsset' }
    >
    receive({
      error: {
        code: TEMPAD_MCP_ERROR_CODES.ASSET_NOT_FOUND,
        message: 'Asset not found.'
      },
      requestId: failedRequest.requestId,
      sessionId,
      source: TEMPAD_MCP_BROWSER_SOURCE,
      type: 'mcp.assetDownloadResult',
      version: TEMPAD_MCP_BROWSER_PROTOCOL_VERSION
    })

    await expect(failed).rejects.toMatchObject({
      code: TEMPAD_MCP_ERROR_CODES.ASSET_NOT_FOUND,
      message: 'Asset not found.'
    })
  })

  it('routes asset uploads through the same request lifecycle', async () => {
    useMcp()
    const sessionId = getPostedMessage('mcp.enable').sessionId
    receive(bridgeState(sessionId, 'connected', null, 'http://127.0.0.1:9000/fixture'))
    const upload = mocks.setAssetUploader.mock.calls[0]?.[0] as
      | ((request: {
          bytes: Uint8Array
          hash: string
          metadata?: { width?: number }
          mimeType: string
        }) => Promise<void>)
      | undefined
    expect(upload).toBeTypeOf('function')

    const pending = upload!({
      bytes: new Uint8Array([1, 2, 3]),
      hash: 'c'.repeat(64),
      metadata: { width: 12 },
      mimeType: 'image/png'
    })
    const request = getPostedMessage('mcp.uploadAsset') as Extract<
      PageToBridgeMessage,
      { type: 'mcp.uploadAsset' }
    >
    expect(request.payload).toEqual({
      base64: 'AQID',
      hash: 'c'.repeat(64),
      metadata: { width: 12 },
      mimeType: 'image/png'
    })
    receive({
      requestId: request.requestId,
      sessionId,
      source: TEMPAD_MCP_BROWSER_SOURCE,
      type: 'mcp.assetUploadResult',
      version: TEMPAD_MCP_BROWSER_PROTOCOL_VERSION
    })

    await expect(pending).resolves.toBeUndefined()
  })

  it.each(['disconnect', 'disable', 'endpoint', 'gateway'] as const)(
    'settles both asset requests immediately on %s and ignores late results',
    async (change) => {
      vi.useFakeTimers()
      const { sessionId } = useMcp()
      const url = 'http://127.0.0.1:9000/fixture'
      const upload = mocks.setAssetUploader.mock.calls[0]![0] as (
        request: AssetUploadRequest
      ) => Promise<void>
      const download = mocks.setAssetDownloader.mock.calls[0]![0] as AssetDownloader
      const hash = 'a'.repeat(64)
      await expect(download(hash)).rejects.toThrow('MCP is not connected.')
      expect(vi.getTimerCount()).toBe(0)
      expect(mocks.window.postMessage.mock.calls.flat()).not.toContainEqual(
        expect.objectContaining({ type: 'mcp.downloadAsset' })
      )
      receive(bridgeState(sessionId, 'connected', null, url))
      const pendingUpload = expect(
        upload({ bytes: new Uint8Array([1]), hash, mimeType: 'image/png' })
      ).rejects.toThrow(/asset connection changed/)
      const pendingDownload = expect(download(hash)).rejects.toThrow(/asset connection changed/)
      const uploadRequest = getPostedMessage('mcp.uploadAsset') as Extract<
        PageToBridgeMessage,
        { type: 'mcp.uploadAsset' }
      >
      const downloadRequest = getPostedMessage('mcp.downloadAsset') as Extract<
        PageToBridgeMessage,
        { type: 'mcp.downloadAsset' }
      >

      // A change in active tab or session count leaves the transport intact.
      const same = bridgeState(sessionId, 'connected', null, url)
      if (same.type !== 'mcp.state') throw new Error('Expected state')
      receive({ ...same, payload: { ...same.payload, activeSessionId: null, sessionCount: 2 } })
      expect(vi.getTimerCount()).toBe(2)

      if (change === 'disable') {
        mocks.options.value.mcpOn = false
        mocks.watchCallbacks[0]!()
      } else if (change === 'disconnect') {
        receive(bridgeState(sessionId, 'connecting', 'Disconnected', url))
        expect(isAssetConnected()).toBe(false)
      } else if (change === 'endpoint') {
        receive(bridgeState(sessionId, 'connected', null, `${url}-new`))
      } else {
        receive({ ...same, payload: { ...same.payload, gatewayId: 'new-gateway' } })
      }
      await Promise.all([pendingUpload, pendingDownload])
      expect(vi.getTimerCount()).toBe(0)

      if (change === 'disable') {
        mocks.options.value.mcpOn = true
        mocks.watchCallbacks[0]!()
      }
      receive(bridgeState(sessionId, 'connected', null, `${url}-new`))
      mocks.window.postMessage.mockClear()
      const current = download(hash)
      const nextRequest = getPostedMessage('mcp.downloadAsset') as typeof downloadRequest
      const payload = { base64: 'AQID', mimeType: 'image/png', size: 3 }
      const { source, version } = downloadRequest
      receive({
        type: 'mcp.assetUploadResult',
        requestId: uploadRequest.requestId,
        source,
        version,
        sessionId
      })
      receive({
        type: 'mcp.assetDownloadResult',
        requestId: downloadRequest.requestId,
        payload,
        source,
        version,
        sessionId
      })
      expect(vi.getTimerCount()).toBe(1)
      receive({
        type: 'mcp.assetDownloadResult',
        requestId: nextRequest.requestId,
        payload,
        source,
        version,
        sessionId
      })
      await expect(current).resolves.toEqual(payload)
      expect(vi.getTimerCount()).toBe(0)
    }
  )
})
