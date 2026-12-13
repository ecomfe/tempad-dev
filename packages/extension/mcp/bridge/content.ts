import type { DesignTask } from '@tempad-dev/shared'

import {
  TEMPAD_MCP_BROWSER_PROTOCOL_VERSION,
  TEMPAD_MCP_BROWSER_SOURCE,
  TEMPAD_MCP_FIGMA_ORIGIN,
  TEMPAD_MCP_SESSION_PORT_NAME,
  parseBridgeToPageMessage,
  parsePageToBridgeMessage,
  type PageToBridgeMessage
} from '@tempad-dev/shared/browser-gateway'

import {
  MCP_LOCAL_HOST_PERMISSION_ERROR,
  MCP_PERMISSION_CHANGE_MESSAGE,
  MCP_PERMISSION_REQUEST_EVENT,
  type McpPermissionMessageType,
  createMcpPermissionMessage,
  isMcpPermissionResponse
} from '../permissions'

const RECONNECT_DELAY_MS = 1000
type EnableMessage = Extract<PageToBridgeMessage, { type: 'mcp.enable' }>

export function startMcpContentBridge(): () => void {
  let invalidated = false
  let enableMessage: EnableMessage | null = null
  const tasks = new Map<string, DesignTask>()
  let enableReady: Promise<void> | null = null
  let enableRevision = 0
  let port: ReturnType<typeof browser.runtime.connect> | null = null
  let permissionGranted = false
  let permissionRequest: Promise<boolean> | null = null
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  let reconnectDelay = RECONNECT_DELAY_MS

  function clearReconnectTimer(): void {
    if (!reconnectTimer) return
    clearTimeout(reconnectTimer)
    reconnectTimer = null
  }

  function rememberTask(task: DesignTask): void {
    if (!enableMessage || task.target.fileKey !== enableMessage.document?.fileKey) return
    const previous = tasks.get(task.taskId)
    tasks.set(task.taskId, {
      ...task,
      ...(previous?.status === 'cancelled' ? { status: 'cancelled', operation: null } : {}),
      ...(previous?.reviewClosed ? { reviewClosed: true } : {})
    })
    // Preserve Stop and Done from any tab, but never claim another tab's live task.
    const local = [...tasks.values()].filter(
      (saved) =>
        saved.target.sessionId === enableMessage!.sessionId ||
        enableMessage!.reviewTask?.taskId === saved.taskId ||
        enableMessage!.reviewTasks?.some((item) => item.taskId === saved.taskId) ||
        saved.status === 'cancelled' ||
        saved.reviewClosed
    )
    delete enableMessage.reviewTask
    delete enableMessage.reviewTasks
    if (local.length === 1) enableMessage.reviewTask = local[0]
    else if (local.length) enableMessage.reviewTasks = local
  }

  function scheduleReconnect(): void {
    if (invalidated || !enableMessage || !permissionGranted || reconnectTimer) return
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      if (enableMessage) postToServiceWorker(enableMessage)
    }, reconnectDelay)
    reconnectDelay = Math.min(reconnectDelay * 2, 15_000)
  }

  function connect(): boolean {
    if (invalidated || invalidateIfNeeded()) return false
    if (port) return true
    let nextPort: ReturnType<typeof browser.runtime.connect>
    try {
      nextPort = browser.runtime.connect({ name: TEMPAD_MCP_SESSION_PORT_NAME })
      port = nextPort
      clearReconnectTimer()
    } catch (error) {
      if (!invalidateIfNeeded(error)) scheduleReconnect()
      return false
    }

    nextPort.onMessage.addListener((raw) => {
      if (invalidated || port !== nextPort) return
      const message = parseBridgeToPageMessage(raw)
      if (!message) return
      if (message.type === 'mcp.state' && message.payload.status === 'connected')
        reconnectDelay = RECONNECT_DELAY_MS
      if (
        message.type === 'mcp.designTaskState' &&
        message.task.target.fileKey === enableMessage?.document?.fileKey
      ) {
        for (const id of tasks.keys())
          if (id !== message.task.taskId && !message.peerIds?.includes(id)) tasks.delete(id)
        rememberTask(message.task)
      }
      if (message.type === 'mcp.designReviewClosed') {
        const task = tasks.get(message.taskId)
        if (task && message.fileKey === task.target.fileKey)
          rememberTask({ ...task, reviewClosed: true })
      }
      window.postMessage(message, TEMPAD_MCP_FIGMA_ORIGIN)
    })

    nextPort.onDisconnect.addListener(() => {
      if (port !== nextPort) return
      port = null
      if (invalidateIfNeeded()) return
      if (enableMessage) postDisconnected('Agent disconnected. Reconnecting…')
      scheduleReconnect()
    })

    return true
  }

  function postToServiceWorker(message: PageToBridgeMessage): boolean {
    if (message.type !== 'mcp.disable' && !permissionGranted) return false
    const connected = !!port
    if (!connect() || !port) return false
    try {
      // A request can arrive before the scheduled reconnect re-registers this tab.
      if (!connected && message.type !== 'mcp.enable' && enableMessage)
        port.postMessage(enableMessage)
      port.postMessage(message)
      return true
    } catch (error) {
      if (!invalidateIfNeeded(error)) {
        port = null
        postDisconnected('Agent disconnected. Reconnecting…')
        scheduleReconnect()
      }
      return false
    }
  }

  async function enable(message: EnableMessage): Promise<void> {
    const revision = ++enableRevision
    const granted = await ensureLocalHostPermission()
    if (invalidated || enableMessage !== message || revision !== enableRevision) return
    if (!granted) {
      postMissingLocalHostPermission(message.sessionId)
      return
    }
    permissionGranted = true
    postToServiceWorker(message)
  }

  async function forwardToServiceWorker(raw: unknown): Promise<void> {
    if (invalidated) return
    const message = parsePageToBridgeMessage(raw)
    if (!message) return

    if (message.type === 'mcp.uploadAsset' || message.type === 'mcp.downloadAsset') {
      // These requests belong to the current port. Reconnect only the session registration.
      if (enableMessage?.sessionId === message.sessionId && port && postToServiceWorker(message))
        return
      window.postMessage(
        {
          source: TEMPAD_MCP_BROWSER_SOURCE,
          version: TEMPAD_MCP_BROWSER_PROTOCOL_VERSION,
          type:
            message.type === 'mcp.uploadAsset'
              ? 'mcp.assetUploadResult'
              : 'mcp.assetDownloadResult',
          sessionId: message.sessionId,
          requestId: message.requestId,
          error: { message: 'MCP asset connection is unavailable.' }
        },
        TEMPAD_MCP_FIGMA_ORIGIN
      )
      return
    }

    if (message.type === 'mcp.enable') {
      if (
        enableMessage?.sessionId !== message.sessionId ||
        enableMessage.document?.fileKey !== message.document?.fileKey
      )
        tasks.clear()
      enableMessage = message
      const saved =
        message.reviewTasks ?? (message.reviewTask ? [message.reviewTask] : [...tasks.values()])
      for (const task of saved) rememberTask(task)
      permissionGranted = false
      enableReady = enable(message)
      return enableReady
    } else {
      if (enableMessage?.sessionId !== message.sessionId) return
      if (message.type === 'mcp.feedbackDrafts') {
        const currentEnable = enableMessage
        // Restored task UI can request drafts while the initial permission check is pending.
        await enableReady
        if (enableMessage !== currentEnable || !postToServiceWorker(message)) {
          window.postMessage(
            {
              source: TEMPAD_MCP_BROWSER_SOURCE,
              version: TEMPAD_MCP_BROWSER_PROTOCOL_VERSION,
              type: 'mcp.feedbackDraftsResult',
              sessionId: message.sessionId,
              requestId: message.requestId,
              error: { message: 'Comments unavailable.' }
            },
            TEMPAD_MCP_FIGMA_ORIGIN
          )
        }
        return
      }
      if (message.type === 'mcp.sessionInfo') {
        if (enableMessage.document?.fileKey !== message.document.fileKey) {
          tasks.clear()
          delete enableMessage.reviewTask
          delete enableMessage.reviewTasks
        }
        enableMessage.document = message.document
      }
      if (message.type === 'mcp.designAction' && message.action.action === 'stop') {
        const task = tasks.get(message.action.taskId)
        if (task) rememberTask({ ...task, status: 'cancelled', operation: null })
      }
      if (message.type === 'mcp.disable') {
        enableMessage = null
        reconnectDelay = RECONNECT_DELAY_MS
        tasks.clear()
        permissionGranted = false
        clearReconnectTimer()
      }
    }

    if (message.type === 'mcp.disable' && !port) return
    postToServiceWorker(message)
  }

  function requestLocalHostPermission(): Promise<boolean> {
    if (!permissionRequest) {
      permissionRequest = sendPermissionMessage('mcp.permissions.request').finally(() => {
        permissionRequest = null
      })
    }
    return permissionRequest
  }

  function ensureLocalHostPermission(): Promise<boolean> {
    return permissionRequest ?? sendPermissionMessage('mcp.permissions.contains')
  }

  async function sendPermissionMessage(type: McpPermissionMessageType): Promise<boolean> {
    try {
      const response = await browser.runtime.sendMessage(createMcpPermissionMessage(type))
      return isMcpPermissionResponse(response) && response.granted
    } catch (error) {
      invalidateIfNeeded(error)
      return false
    }
  }

  function postMissingLocalHostPermission(sessionId: string): void {
    window.postMessage(
      {
        payload: {
          activeSessionId: null,
          errorMessage: MCP_LOCAL_HOST_PERMISSION_ERROR,
          sessionCount: 0,
          sessionId,
          status: 'connecting'
        },
        source: TEMPAD_MCP_BROWSER_SOURCE,
        type: 'mcp.state',
        version: TEMPAD_MCP_BROWSER_PROTOCOL_VERSION
      },
      TEMPAD_MCP_FIGMA_ORIGIN
    )
  }

  function handlePageMessage(event: MessageEvent<unknown>): void {
    // The MCP runtime uses Figma's page-world API, so the exact Figma origin is
    // intentionally the trust boundary. The broker still validates port/session ownership.
    if (event.source !== window || event.origin !== TEMPAD_MCP_FIGMA_ORIGIN) {
      return
    }
    void forwardToServiceWorker(event.data).catch(() => {
      postDisconnected('The extension connection is unavailable. Reload this Figma tab.')
    })
  }

  function handlePermissionRequest(): void {
    void requestLocalHostPermission()
  }

  const runtimeMessages = browser.runtime.onMessage
  const handlePermissionChange: Parameters<typeof runtimeMessages.addListener>[0] = (
    message,
    sender
  ) => {
    if (
      invalidated ||
      !enableMessage ||
      permissionGranted ||
      sender.id !== browser.runtime?.id ||
      message?.source !== MCP_PERMISSION_CHANGE_MESSAGE.source ||
      message?.type !== MCP_PERMISSION_CHANGE_MESSAGE.type
    )
      return
    enableReady = enable(enableMessage)
  }

  window.addEventListener('message', handlePageMessage)
  window.addEventListener(MCP_PERMISSION_REQUEST_EVENT, handlePermissionRequest)
  runtimeMessages.addListener(handlePermissionChange)

  function postDisconnected(message: string): void {
    if (!enableMessage) return
    window.postMessage(
      {
        payload: {
          activeSessionId: null,
          errorMessage: message,
          sessionCount: 0,
          sessionId: enableMessage.sessionId,
          status: 'connecting'
        },
        source: TEMPAD_MCP_BROWSER_SOURCE,
        type: 'mcp.state',
        version: TEMPAD_MCP_BROWSER_PROTOCOL_VERSION
      },
      TEMPAD_MCP_FIGMA_ORIGIN
    )
  }

  function invalidateIfNeeded(error?: unknown): boolean {
    if (
      !browser.runtime?.id ||
      (error instanceof Error && error.message.includes('Extension context invalidated'))
    ) {
      invalidate()
      return true
    }
    return false
  }

  function invalidate(): void {
    if (invalidated) return
    invalidated = true
    clearReconnectTimer()
    window.removeEventListener('message', handlePageMessage)
    window.removeEventListener(MCP_PERMISSION_REQUEST_EVENT, handlePermissionRequest)
    const previousPort = port
    port = null
    try {
      runtimeMessages.removeListener(handlePermissionChange)
    } catch {
      // A stale listener must not prevent disconnecting its port.
    }
    try {
      previousPort?.disconnect()
    } catch {
      // Invalidated contexts may reject disconnect as well as messaging.
    }
    postDisconnected('TemPad Dev was updated. Reload this Figma tab to reconnect.')
  }

  return invalidate
}
