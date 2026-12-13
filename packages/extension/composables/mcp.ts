import type {
  ApplyCanvasResult,
  BridgeToPageMessage,
  DesignTask,
  DesignFeedback,
  DesignAction,
  DesignActionResult,
  DesignToolRoute,
  FeedbackDraftRequest,
  FeedbackDraftScope,
  FeedbackDraftSnapshot,
  McpBrowserStatePayload,
  PageToBridgeMessage
} from '@tempad-dev/shared'

import {
  MCP_TOOL_TIMEOUT_MS,
  DesignFeedbackSchema,
  DesignTaskSchema,
  RESUMABLE_DESIGN_TASK_STATUSES,
  TEMPAD_MCP_ERROR_CODES,
  TEMPAD_MCP_BROWSER_PROTOCOL_VERSION,
  TEMPAD_MCP_BROWSER_SOURCE,
  parseBridgeToPageMessage
} from '@tempad-dev/shared'
import { createSharedComposable, useEventListener, useIntervalFn } from '@vueuse/core'
import { computed, shallowReactive, shallowRef, watch } from 'vue'

import {
  type AssetDownloader,
  type AssetUploadRequest,
  isAssetConnected,
  setAssetConnection,
  setAssetDownloader,
  setAssetUploader
} from '@/mcp/assets'
import { getFeedbackDraftScope } from '@/mcp/design-feedback'
import { PageDesignTasks } from '@/mcp/design-task'
import { bytesToBase64 } from '@/mcp/encoding'
import { canvasAbortedError, coerceToolErrorPayload, createCodedError } from '@/mcp/errors'
import { readFigmaSession } from '@/mcp/figma-session'
import { getContainingPage, getNodeById } from '@/mcp/local-resources'
import { MCP_LOCAL_HOST_PERMISSION_ERROR, MCP_PERMISSION_REQUEST_EVENT } from '@/mcp/permissions'
import { runMcpTool } from '@/mcp/runtime'
import { CanvasClaims } from '@/mcp/tools/canvas/claims'
import { observeCanvasPlacement } from '@/mcp/tools/canvas/feedback'
import { layoutReady, options, runtimeMode } from '@/ui/state'

type PendingRequest<Result> = {
  reject: (error: Error) => void
  resolve: (result: Result) => void
  timer: ReturnType<typeof setTimeout>
}
type AssetUploadResultMessage = Extract<BridgeToPageMessage, { type: 'mcp.assetUploadResult' }>
type AssetDownloadResultMessage = Extract<BridgeToPageMessage, { type: 'mcp.assetDownloadResult' }>
type AssetDownloadPayload = NonNullable<AssetDownloadResultMessage['payload']>

function isDesignRegion(
  node: BaseNode | null
): node is FrameNode | SectionNode | ComponentNode | ComponentSetNode {
  return (
    !!node &&
    !node.removed &&
    (node.type === 'FRAME' ||
      node.type === 'SECTION' ||
      node.type === 'COMPONENT' ||
      node.type === 'COMPONENT_SET')
  )
}

function readTabRecords(key: string): unknown[] {
  try {
    const value: unknown = JSON.parse(window.sessionStorage.getItem(key) ?? '[]')
    return Array.isArray(value) ? value : [value]
  } catch {
    return []
  }
}

function saveTabRecords(key: string, records: unknown[]) {
  try {
    if (!records.length) window.sessionStorage.removeItem(key)
    else
      window.sessionStorage.setItem(
        key,
        JSON.stringify(records.length === 1 ? records[0] : records)
      )
  } catch {
    // Storage is best effort. Live controls still work without it.
  }
}

type DesignReview = {
  task: DesignTask
  anchor: SceneNode | null
  restored: boolean
  closing: boolean
  result: DesignActionResult | null
}

type CanvasListener = (result: ApplyCanvasResult, resourcesChanged: boolean) => void

export const useMcp = createSharedComposable((onApplied?: CanvasListener) => {
  const sessionId = crypto.randomUUID()
  const pageMessageBase = {
    sessionId,
    source: TEMPAD_MCP_BROWSER_SOURCE,
    version: TEMPAD_MCP_BROWSER_PROTOCOL_VERSION
  } satisfies Pick<PageToBridgeMessage, 'sessionId' | 'source' | 'version'>

  const status = shallowRef<McpBrowserStatePayload['status']>('disabled')
  const count = shallowRef(0)
  const activeSessionId = shallowRef<string | null>(null)
  const errorMessage = shallowRef<string | null>(null)
  const designReviews = shallowRef<DesignReview[]>([])
  const singleReview = computed(() =>
    designReviews.value.length === 1 ? designReviews.value[0] : undefined
  )
  const designTask = computed(() => singleReview.value?.task ?? null)
  const designAnchor = computed(() => singleReview.value?.anchor ?? null)
  const designTaskRestored = computed(() => !!singleReview.value?.restored)
  const dismissedTaskIds = new Set<string>()
  const taskStorageKey = 'tempad-dev:design-task'
  const dismissedStorageKey = 'tempad-dev:dismissed-design-tasks'
  const restoredIds = new Set<string>()
  try {
    const saved: unknown = JSON.parse(window.sessionStorage.getItem(dismissedStorageKey) ?? '[]')
    if (Array.isArray(saved))
      for (const id of saved.filter((id): id is string => typeof id === 'string').slice(-256))
        dismissedTaskIds.add(id)
  } catch {
    // Current-tab controls still work when storage is unavailable.
  }
  const designActionResult = computed(() => singleReview.value?.result ?? null)
  const pendingDesignActions = new Map<
    string,
    PendingRequest<DesignActionResult> & { local: boolean }
  >()
  const pendingFeedbackDrafts = new Map<
    string,
    PendingRequest<FeedbackDraftSnapshot> & { action: string }
  >()
  const sentDesignActions = new Set<string>()
  const anchorStorageKey = 'tempad-dev:design-anchor'

  let enabled = false
  let disableRequested = false
  let lastSessionInfo = ''
  const claims = new CanvasClaims()
  const taskGuard: PageDesignTasks = new PageDesignTasks({
    session: () => readFigmaSession(sessionId, taskGuard.busy),
    stoppedStorage: () => window.sessionStorage,
    onChange: syncReviews
  })

  function reviewFor(id?: string) {
    return id ? designReviews.value.find((r) => r.task.taskId === id) : singleReview.value
  }

  function syncReviews() {
    claims.sync(taskGuard.tasks)
    const next: DesignReview[] = []
    const restore: DesignReview[] = []
    for (const task of taskGuard.tasks.values()) {
      const id = task.taskId
      const current = reviewFor(id)
      if (task.reviewClosed && !current?.closing && !dismissedTaskIds.has(id)) {
        rememberDismissal(id)
        saveDesignAnchor(id, null)
      }
      if (dismissedTaskIds.has(id)) continue
      if (current && current.task.target.sessionId === task.target.sessionId) {
        if (!task.reviewClosed) current.task = task
        next.push(current)
      } else {
        const review = shallowReactive<DesignReview>({
          task,
          anchor: null,
          restored: restoredIds.has(id) && task.target.sessionId !== sessionId,
          closing: false,
          result: null
        })
        next.push(review)
        restore.push(review)
      }
    }
    designReviews.value = next
    for (const review of restore) void restoreDesignAnchor(review)
    saveTabRecords(taskStorageKey, localTasks())
    publishSessionInfo()
  }

  function localTasks() {
    return [...taskGuard.tasks.values()].filter(
      (task) =>
        (task.target.sessionId === sessionId || restoredIds.has(task.taskId)) &&
        !task.reviewClosed &&
        (!dismissedTaskIds.has(task.taskId) || task.status === 'cancelled')
    )
  }

  function rememberDismissal(id: string) {
    dismissedTaskIds.add(id)
    if (dismissedTaskIds.size > 256)
      dismissedTaskIds.delete(dismissedTaskIds.values().next().value!)
    try {
      window.sessionStorage.setItem(dismissedStorageKey, JSON.stringify([...dismissedTaskIds]))
    } catch {
      // The broker retains the durable Done fence.
    }
  }
  const pendingAssetUploads = new Map<string, PendingRequest<void>>()
  const pendingAssetDownloads = new Map<string, PendingRequest<AssetDownloadPayload>>()

  const selfActive = computed(() => activeSessionId.value === sessionId)
  const needsLocalHostPermission = computed(
    () => errorMessage.value === MCP_LOCAL_HOST_PERMISSION_ERROR
  )
  const canEnable = computed(
    () => runtimeMode.value === 'standard' && options.value.mcpOn && layoutReady.value
  )

  function postPageMessage(message: PageToBridgeMessage): void {
    window.postMessage(message, location.origin)
  }

  function sendEnable() {
    disableRequested = false
    enabled = true
    updateAssetConnection(null)
    status.value = 'connecting'
    errorMessage.value = null
    const document = readSessionDocument()
    const saved = readTabRecords(taskStorageKey).flatMap((value) => {
      const parsed = DesignTaskSchema.strip().safeParse(value)
      return parsed.success && parsed.data.target.fileKey === document?.fileKey ? [parsed.data] : []
    })
    if (!taskGuard.tasks.size)
      for (const task of saved) {
        if (dismissedTaskIds.has(task.taskId) || task.reviewClosed || task.status === 'cancelled')
          continue
        restoredIds.add(task.taskId)
        taskGuard.restore(task)
      }
    const tasks = localTasks().filter((task) => task.target.fileKey === document?.fileKey)
    for (const task of saved)
      if (task.status === 'cancelled' && !tasks.some((t) => t.taskId === task.taskId))
        tasks.push(task)
    postPageMessage({
      ...pageMessageBase,
      type: 'mcp.enable',
      ...(tasks.length > 1 ? { reviewTasks: tasks } : tasks.length ? { reviewTask: tasks[0] } : {}),
      ...(document ? { document } : {})
    })
  }

  function stop() {
    updateAssetConnection(null)
    if (taskGuard.busy) {
      disableRequested = true
      taskGuard.connect(null)
      return
    }
    disableRequested = false
    taskGuard.connect(null)
    if (enabled) {
      enabled = false
      postPageMessage({
        ...pageMessageBase,
        type: 'mcp.disable'
      })
    }
    rejectPending(pendingDesignActions, 'Agent disconnected.')
    for (const [requestId, { action }] of pendingFeedbackDrafts) {
      takePending(pendingFeedbackDrafts, requestId)?.reject(
        new Error(`Disconnected while ${action.toLowerCase()}.`)
      )
    }
    sentDesignActions.clear()
    count.value = 0
    activeSessionId.value = null
    status.value = 'disabled'
    errorMessage.value = null
  }

  function handleBridgeMessage(event: MessageEvent<unknown>): void {
    if (event.source !== window || event.origin !== location.origin) return

    const message = parseBridgeToPageMessage(event.data)
    if (!message) return
    if (!enabled) return

    if (message.type === 'mcp.assetUploadResult') {
      handleAssetUploadResult(message)
      return
    }
    if (message.type === 'mcp.assetDownloadResult') {
      handleAssetDownloadResult(message)
      return
    }

    if (message.type === 'mcp.feedbackDraftsResult') {
      if (message.sessionId !== sessionId) return
      const pending = takePending(pendingFeedbackDrafts, message.requestId)
      if (message.error) pending?.reject(new Error(message.error.message))
      else pending?.resolve(message.payload!)
      return
    }

    if (message.type === 'mcp.state') {
      const state = message.payload
      if (state.sessionId !== sessionId) return
      const connected = state.status === 'connected' && !disableRequested
      const gatewayId = connected ? (state.gatewayId ?? null) : null
      updateAssetConnection(connected ? (state.assetServerUrl ?? null) : null, gatewayId)
      activeSessionId.value = state.activeSessionId
      count.value = state.sessionCount
      errorMessage.value = state.errorMessage
      status.value = state.status

      taskGuard.connect(gatewayId)
      if (state.status !== 'connected') {
        // Local controls remain available while the Hub reconnects.
        for (const [requestId, pending] of pendingDesignActions) {
          if (pending.local) continue
          takePending(pendingDesignActions, requestId)?.reject(new Error('Agent disconnected.'))
          sentDesignActions.delete(requestId)
        }
      }
      return
    }

    if (message.type === 'mcp.toolCall') {
      const { name, args } = message.payload
      void processToolCall(message.callId, name, args, message.route)
    }

    if (
      message.type === 'mcp.designActionResult' &&
      sentDesignActions.has(message.result.requestId)
    ) {
      const review = reviewFor(message.result.taskId)
      if (review) review.result = message.result
      // Acceptance ends the short transport deadline. Keep listening for a final
      // receipt; native delivery can happen much later than the initial request.
      const pending = takePending(pendingDesignActions, message.result.requestId)
      pending?.resolve(message.result)
      if (message.result.status !== 'accepted') {
        sentDesignActions.delete(message.result.requestId)
      }
    }

    if (
      message.type === 'mcp.designReviewClosed' &&
      message.fileKey === readFigmaSession(sessionId, false)?.fileKey
    )
      taskGuard.closeReview(message.taskId)

    if (message.type === 'mcp.designTaskState') {
      taskGuard.receive(message.task, message.gatewayId, message.peerIds)
    }
  }

  useEventListener(window, 'message', handleBridgeMessage)
  useIntervalFn(() => {
    taskGuard.expire()
    publishSessionInfo()
  }, 1000)
  setAssetUploader(uploadAsset)
  setAssetDownloader(downloadAsset)

  watch(
    canEnable,
    (shouldEnable) => {
      if (shouldEnable) {
        sendEnable()
      } else {
        stop()
      }
    },
    { immediate: true }
  )

  function activate() {
    if (!enabled) return
    postPageMessage({
      ...pageMessageBase,
      type: 'mcp.activateSession'
    })
  }

  function requestLocalHostPermission() {
    window.dispatchEvent(new Event(MCP_PERMISSION_REQUEST_EVENT))
    sendEnable()
  }

  async function processToolCall(
    callId: string,
    name: string,
    args: unknown,
    route?: DesignToolRoute
  ) {
    let finish: (() => void) | undefined
    let stopFeedback: (() => void) | undefined
    let result: unknown
    let error: ReturnType<typeof coerceToolErrorPayload> | undefined
    let handlerStarted = false
    try {
      if (name === '__begin_design') {
        if (window.INITIAL_OPTIONS?.editor_type !== 'design') {
          throw Object.assign(new Error('Design tasks require an editable Figma Design file.'), {
            code: 'CANVAS_UNSUPPORTED_EDITOR'
          })
        }
        result = taskGuard.bind(args, route)
      } else {
        finish = taskGuard.enter(name, args, route)
        if (name === 'set_design_anchor') {
          result = await setDesignAnchor(args, route)
        } else {
          if (name === 'apply_canvas' && route?.taskId) {
            stopFeedback = trackCanvasAnchor(route.taskId, args)
          }
          // Resolve an implicit create page before asynchronous font/asset work;
          // manual page switching must not move the task's output to another page.
          const input =
            args && typeof args === 'object' ? (args as Record<string, unknown>) : undefined
          const page = input?.page as { id?: string; pageKey?: string } | undefined
          const bound = route?.taskId && taskGuard.tasks.get(route.taskId)
          const pinnedArgs =
            route?.taskId &&
            name === 'apply_canvas' &&
            input?.mode === 'create' &&
            !page?.id &&
            !page?.pageKey &&
            bound
              ? { ...input, page: { ...page, id: bound.target.pageId } }
              : args
          handlerStarted = true
          result =
            bound && name === 'apply_canvas'
              ? await runMcpTool(name, pinnedArgs, claims.check(bound.taskId))
              : await runMcpTool(name, pinnedArgs)
          if (bound && (name === 'get_structure' || name === 'get_code'))
            claims.read(
              bound.taskId,
              result as Parameters<CanvasClaims['read']>[1],
              typeof input?.nodeId === 'string' ? input.nodeId : undefined
            )
          if (name === 'apply_canvas') {
            const applied = result as ApplyCanvasResult
            try {
              onApplied?.(applied, !!(input?.variableCollections || input?.styles))
            } catch {
              // Inspector refresh must not turn a committed write into a failed tool call.
            }
            if (route?.taskId && input?.mode === 'create') {
              if (applied?.rootNodeId) claims.created(route.taskId, applied.rootNodeId)
              await recordCreatedAnchor(applied, route.taskId)
            }
          }
        }
      }
    } catch (caught: unknown) {
      error = coerceToolErrorPayload(
        name === 'apply_canvas' && !handlerStarted ? canvasAbortedError(caught) : caught
      )
    } finally {
      stopFeedback?.()
      finish?.()
    }
    try {
      postPageMessage({
        ...pageMessageBase,
        callId,
        ...(error ? { error } : { payload: result }),
        type: 'mcp.toolResult'
      })
    } catch {
      postPageMessage({
        ...pageMessageBase,
        callId,
        error: {
          code: TEMPAD_MCP_ERROR_CODES.EXTENSION_RESULT_LOST,
          message:
            'The tool result could not be transferred. Inspect the canvas before retrying a write.'
        },
        type: 'mcp.toolResult'
      })
    } finally {
      if (disableRequested) stop()
    }
  }

  function trackCanvasAnchor(taskId: string, args: unknown): () => void {
    const creating = args && typeof args === 'object' && 'mode' in args && args.mode === 'create'
    const previous = reviewFor(taskId)?.anchor
    const stop = observeCanvasPlacement((node) => {
      if (creating) bindCreatedAnchor(taskId, node)
    })
    return () => {
      stop()
      if (!previous && reviewFor(taskId)?.anchor?.removed) saveDesignAnchor(taskId, null)
    }
  }

  function bindCreatedAnchor(taskId: string, node: SceneNode): void {
    if (
      !reviewFor(taskId)?.anchor &&
      node.type === 'FRAME' &&
      node.parent?.type === 'PAGE' &&
      !node.removed
    )
      saveDesignAnchor(taskId, node)
  }

  async function setDesignAnchor(args: unknown, route?: DesignToolRoute) {
    const task = route?.taskId && taskGuard.tasks.get(route.taskId)
    if (!task)
      throw createCodedError(
        TEMPAD_MCP_ERROR_CODES.DESIGN_TASK_INACTIVE,
        'A bound active design task is required.'
      )
    const nodeId = args && typeof args === 'object' && 'nodeId' in args ? args.nodeId : undefined
    const node = typeof nodeId === 'string' ? await getNodeById(nodeId) : null
    const current = taskGuard.tasks.get(task.taskId)
    if (
      current?.status !== 'active' ||
      current.epoch !== task.epoch ||
      readFigmaSession(sessionId, taskGuard.busy)?.fileKey !== task.target.fileKey
    )
      throw createCodedError(
        TEMPAD_MCP_ERROR_CODES.DESIGN_TASK_INACTIVE,
        'The design task changed while resolving its anchor.'
      )
    const page = isDesignRegion(node) && getContainingPage(node)
    if (!page)
      throw createCodedError(
        TEMPAD_MCP_ERROR_CODES.NODE_NOT_VISIBLE,
        'Choose an existing Frame, Section, Component, or ComponentSet as the design region.'
      )
    saveDesignAnchor(task.taskId, node)
    return { nodeId: node.id, pageId: page.id }
  }

  function saveDesignAnchor(taskId: string, node: SceneNode | null): void {
    const review = reviewFor(taskId)
    if (review) review.anchor = node
    saveTabRecords(
      anchorStorageKey,
      designReviews.value.flatMap(({ task, anchor, restored }) =>
        anchor && (task.target.sessionId === sessionId || restored)
          ? [{ taskId: task.taskId, fileKey: task.target.fileKey, nodeId: anchor.id }]
          : []
      )
    )
  }

  async function restoreDesignAnchor(review: DesignReview): Promise<void> {
    const { task } = review
    if (task.status === 'cancelled') return
    const saved = readTabRecords(anchorStorageKey).find(
      (item): item is Record<string, unknown> =>
        !!item && typeof item === 'object' && 'taskId' in item && item.taskId === task.taskId
    )
    if (saved?.fileKey !== task.target.fileKey || typeof saved.nodeId !== 'string') return
    if (task.target.sessionId !== sessionId && !review.restored) {
      if (!RESUMABLE_DESIGN_TASK_STATUSES.includes(task.status)) return
      restoredIds.add(task.taskId)
      review.restored = true
    }
    try {
      const node = await getNodeById(saved.nodeId)
      if (
        reviewFor(task.taskId) === review &&
        !review.anchor &&
        review.task.status !== 'cancelled' &&
        readFigmaSession(sessionId, taskGuard.busy)?.fileKey === task.target.fileKey &&
        isDesignRegion(node) &&
        getContainingPage(node)
      )
        review.anchor = node
    } catch {
      // Missing native nodes leave controls in the panel.
    }
  }

  async function recordCreatedAnchor(applied: ApplyCanvasResult, taskId: string): Promise<void> {
    const review = reviewFor(taskId)
    if (!review || review.anchor || !applied?.mutationCount || !applied.rootNodeId) return
    try {
      const node = await getNodeById(applied.rootNodeId)
      if (review === reviewFor(taskId) && node?.type === 'FRAME') bindCreatedAnchor(taskId, node)
    } catch {
      // Anchor bookkeeping must not turn a successful native write into a failure.
    }
  }

  function readSessionDocument() {
    const session = readFigmaSession(sessionId, taskGuard.busy)
    if (!session) return undefined
    const { sessionId: _sessionId, ...document } = session
    return document
  }

  function publishSessionInfo() {
    if (!enabled) return
    const document = readSessionDocument()
    if (!document) return
    const serialized = JSON.stringify(document)
    if (serialized === lastSessionInfo) return
    lastSessionInfo = serialized
    postPageMessage({ ...pageMessageBase, type: 'mcp.sessionInfo', document })
  }

  async function closeDesignReview(taskId: string): Promise<void> {
    const review = reviewFor(taskId)
    if (!review) throw new Error('This review has changed.')
    const task = review.task
    review.closing = true
    try {
      const result = await sendDesignAction({
        requestId: crypto.randomUUID(),
        taskId,
        epoch: task.epoch ?? 0,
        action: 'done'
      })
      if (result.status === 'failed') throw new Error(result.message)
    } catch (error) {
      review.closing = false
      throw error
    }
  }

  function dismissDesignTask(taskId: string) {
    const task = reviewFor(taskId)?.task
    if (!task || !['completed', 'cancelled'].includes(task.status)) return
    rememberDismissal(taskId)
    taskGuard.acknowledge(taskId)
    saveDesignAnchor(taskId, null)
    syncReviews()
  }

  function stopDesignTask(taskId = singleReview.value?.task.taskId) {
    if (!taskId) return
    const task = reviewFor(taskId)?.task
    if (!task) return
    taskGuard.stop(taskId)
    void sendDesignAction({
      requestId: crypto.randomUUID(),
      taskId,
      epoch: task.epoch ?? 0,
      action: 'stop'
    }).catch(() => undefined)
  }

  function sendDesignAction(
    action: DesignAction,
    draftScope?: FeedbackDraftScope
  ): Promise<DesignActionResult> {
    if (!enabled || (!['stop', 'done'].includes(action.action) && status.value !== 'connected'))
      return Promise.reject(new Error('The agent connection is unavailable.'))
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingDesignActions.delete(action.requestId)
        const result: DesignActionResult = {
          requestId: action.requestId,
          taskId: action.taskId,
          status: 'failed',
          message:
            action.action === 'stop'
              ? 'Stop acknowledgement timed out.'
              : action.action === 'done'
                ? 'Finishing the review timed out.'
                : 'Sending comments timed out.'
        }
        const review = reviewFor(result.taskId)
        if (review) review.result = result
        reject(new Error(result.message))
      }, 30000)
      pendingDesignActions.set(action.requestId, {
        resolve,
        reject,
        timer,
        local: ['stop', 'done'].includes(action.action)
      })
      try {
        postPageMessage({
          ...pageMessageBase,
          type: 'mcp.designAction',
          action,
          ...(draftScope ? { draftScope } : {})
        })
        sentDesignActions.add(action.requestId)
        if (sentDesignActions.size > 1024)
          sentDesignActions.delete(sentDesignActions.values().next().value!)
      } catch (error) {
        takePending(pendingDesignActions, action.requestId)?.reject(
          error instanceof Error ? error : new Error('Failed to send design action.')
        )
      }
    })
  }

  async function sendDesignFeedback(
    input: DesignFeedback,
    taskId?: string
  ): Promise<DesignActionResult> {
    const task = reviewFor(taskId)?.task
    const session = readFigmaSession(sessionId, taskGuard.busy)
    const feedback = DesignFeedbackSchema.parse(input)
    if (
      !task ||
      !session ||
      session.fileKey !== task.target.fileKey ||
      feedback.fileKey !== session.fileKey
    )
      throw new Error('The design task is no longer available in this file.')
    const scope = getFeedbackDraftScope(task)
    if (!scope) throw new Error('Agent not connected.')
    // The saved drafts already own their element identities. Never read the send-time selection.
    return sendDesignAction(
      {
        requestId: feedback.id,
        taskId: task.taskId,
        epoch: task.epoch ?? 0,
        action: 'feedback',
        feedback
      },
      scope
    )
  }

  function requestFeedbackDrafts(request: FeedbackDraftRequest): Promise<FeedbackDraftSnapshot> {
    const session = readFigmaSession(sessionId, taskGuard.busy)
    if (!enabled || session?.fileKey !== request.scope.fileKey)
      return Promise.reject(new Error('Comments are unavailable in this file.'))
    const action = {
      load: 'Loading comments',
      clear: 'Clearing comments',
      comment: 'Saving comments',
      save: 'Saving comments',
      remove: 'Removing comments'
    }[request.operation]
    return new Promise((resolve, reject) => {
      const requestId = crypto.randomUUID()
      const timer = setTimeout(() => {
        pendingFeedbackDrafts.delete(requestId)
        reject(new Error(`${action} timed out.`))
      }, 8000)
      pendingFeedbackDrafts.set(requestId, { resolve, reject, timer, action })
      try {
        postPageMessage({ ...pageMessageBase, type: 'mcp.feedbackDrafts', requestId, request })
      } catch (error) {
        takePending(pendingFeedbackDrafts, requestId)?.reject(
          error instanceof Error ? error : new Error('Failed to request saved comments.')
        )
      }
    })
  }

  function uploadAsset(request: AssetUploadRequest): Promise<void> {
    return sendAssetRequest(pendingAssetUploads, 'upload', (requestId) =>
      postPageMessage({
        ...pageMessageBase,
        payload: {
          base64: bytesToBase64(request.bytes),
          hash: request.hash,
          metadata: request.metadata,
          mimeType: request.mimeType
        },
        requestId,
        type: 'mcp.uploadAsset'
      })
    )
  }

  function updateAssetConnection(url: string | null, gatewayId?: string | null): void {
    if (!setAssetConnection(url, gatewayId)) return
    const message = 'MCP asset connection changed before the transfer completed.'
    rejectPending(pendingAssetUploads, message)
    rejectPending(pendingAssetDownloads, message)
  }

  function handleAssetUploadResult(message: AssetUploadResultMessage): void {
    if (message.sessionId !== sessionId) return
    const pending = takePending(pendingAssetUploads, message.requestId)
    if (!pending) return
    if (message.error) {
      pending.reject(new Error(message.error.message))
      return
    }
    pending.resolve()
  }

  function downloadAsset(hash: string): ReturnType<AssetDownloader> {
    return sendAssetRequest(pendingAssetDownloads, 'download', (requestId) =>
      postPageMessage({
        ...pageMessageBase,
        payload: { hash },
        requestId,
        type: 'mcp.downloadAsset'
      })
    )
  }

  function sendAssetRequest<Result>(
    pendingRequests: Map<string, PendingRequest<Result>>,
    action: 'download' | 'upload',
    send: (requestId: string) => void
  ): Promise<Result> {
    if (!isAssetConnected()) {
      return Promise.reject(new Error('MCP is not connected.'))
    }
    const requestId = crypto.randomUUID()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingRequests.delete(requestId)
        reject(new Error(`MCP asset ${action} timed out.`))
      }, MCP_TOOL_TIMEOUT_MS)
      pendingRequests.set(requestId, { reject, resolve, timer })
      try {
        send(requestId)
      } catch (error) {
        pendingRequests.delete(requestId)
        clearTimeout(timer)
        reject(error instanceof Error ? error : new Error(`Failed to request asset ${action}.`))
      }
    })
  }

  function handleAssetDownloadResult(message: AssetDownloadResultMessage): void {
    if (message.sessionId !== sessionId) return
    const pending = takePending(pendingAssetDownloads, message.requestId)
    if (!pending) return
    if (message.error) {
      pending.reject(Object.assign(new Error(message.error.message), { code: message.error.code }))
      return
    }
    pending.resolve(message.payload!)
  }

  function takePending<Result>(
    requests: Map<string, PendingRequest<Result>>,
    requestId: string
  ): PendingRequest<Result> | undefined {
    const pending = requests.get(requestId)
    if (!pending) return undefined
    requests.delete(requestId)
    clearTimeout(pending.timer)
    return pending
  }

  function rejectPending<Result>(
    requests: Map<string, PendingRequest<Result>>,
    message: string
  ): void {
    for (const pending of requests.values()) {
      clearTimeout(pending.timer)
      pending.reject(new Error(message))
    }
    requests.clear()
  }

  return {
    designReviews,
    designTask,
    designActionResult,
    sendDesignFeedback,
    requestFeedbackDrafts,
    designAnchor,
    designTaskRestored,
    sessionId,
    stopDesignTask,
    dismissDesignTask,
    closeDesignReview,
    status,
    count,
    selfActive,
    needsLocalHostPermission,
    errorMessage,
    activate,
    requestLocalHostPermission
  }
})
