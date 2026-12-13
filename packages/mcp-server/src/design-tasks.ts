import type {
  AgentClient,
  AgentCapabilities,
  ClientHook,
  DesignTask,
  DesignTaskTarget,
  FigmaSession,
  TempadMcpErrorCode
} from '@tempad-dev/shared'

import {
  ClientHookParamsSchema,
  MCP_DESIGN_TASK_LEASE_MS,
  RESUMABLE_DESIGN_TASK_STATUSES
} from '@tempad-dev/shared'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

import type { HostContext } from './agent-clients/host-context'
import type { ClaudeStopNotice, DesignTaskSnapshot, DesignTaskStore } from './design-task-store'
import type { Execution } from './execution-state'
import type { ExtensionConnection } from './types'

import { codexStoreKey } from './agent-clients/host-context'
import { nativeFeedback } from './agent-clients/types'
import { HISTORY_RETENTION_MS } from './history-retention'
import {
  EXPIRED_HOOK_RESULT,
  ExpiredHookError,
  HOOK_RECEIPT_LIMIT,
  LegacyHookCapacityError,
  hookCutoff,
  hookPressureCutoff,
  hookRetentionCutoff,
  hookSignature,
  type HookReceipt
} from './hook-receipts'

type TerminalStatus = Exclude<DesignTask['status'], 'active' | 'stopping'>
type BrowserIdentity = { browserId: string; origin: string }

const ENDED_STATUSES: DesignTask['status'][] = ['completed', 'cancelled']
const RUNNING_STATUSES: DesignTask['status'][] = ['active', 'stopping']

export type DesignTaskRecord = {
  task: DesignTask
  ownerId: string
  edgeOwner?: string
  extensionId: string
  requestId: string
  ready: boolean
  ending?: TerminalStatus
  resultNodeIds?: string[]
  browser?: BrowserIdentity & { tabId: number; documentId: string }
  retiredAt?: number
  hostContext?: HostContext
  claudeStopNotice?: ClaudeStopNotice
}

// Keep the live task object stable for callers that already hold it.
function captureLease(record: DesignTaskRecord) {
  const task = { ...record.task, needsRead: record.task.needsRead }
  const { ready, ending, retiredAt } = record
  return () => {
    Object.assign(record.task, task)
    Object.assign(record, { ready, ending, retiredAt })
  }
}

/** Only a Hub begin request establishes a client binding; browser migration leaves it empty. */
export function getVerifiedTaskClient(record: DesignTaskRecord): AgentClient | undefined {
  return record.requestId ? record.task.client : undefined
}

/** A public session ID alone cannot prove that the original edge survived a Hub switch. */
export function managedEdgeOwner(sessionId: string, token: string): string {
  return `edge:${createHash('sha256').update(`${sessionId}/${token}`).digest('hex')}`
}

function isGenericEdge(ownerId: string, client?: AgentClient): boolean {
  return ownerId.startsWith('edge:') && client?.kind === 'other' && !client.sessionId
}

type Operation = {
  extensionId: string
  browserId: string
  target: DesignTaskTarget
  taskId?: string
  tabId?: number
  documentId?: string
  write: boolean
}

type Options = {
  createId: () => string
  now?: () => number
  leaseMs?: number
  onChange?: (record: DesignTaskRecord) => void
  store?: Pick<DesignTaskStore, 'load' | 'save' | 'recoveryError' | 'blockedFiles'>
  onPersistenceError?: (error: unknown) => void
  onReviewStop?: (record: DesignTaskRecord) => void
}

function fail(code: TempadMcpErrorCode, message: string): never {
  throw Object.assign(new Error(message), { code })
}

export function resolveDesignTarget(
  tasks: DesignTasks,
  extensions: readonly ExtensionConnection[],
  activeExtensionId: string | null,
  ownerId: string,
  taskId?: string,
  active = true,
  explicitSessionId?: string
): { extension: ExtensionConnection; session: FigmaSession } {
  const record = taskId ? tasks.owned(taskId, ownerId, active) : undefined
  if (record && explicitSessionId && explicitSessionId !== record.task.target.sessionId) {
    fail('DESIGN_TARGET_CHANGED', 'The requested Figma session does not match this task.')
  }
  const extension =
    extensions.find((value) =>
      explicitSessionId && !record
        ? value.sessions?.sessions.some((session) => session.sessionId === explicitSessionId)
        : value.id === (record?.extensionId ?? activeExtensionId)
    ) ??
    (!active && record
      ? extensions.find((value) =>
          value.sessions?.sessions.some(
            (session) =>
              session.sessionId === record.task.target.sessionId &&
              session.fileKey === record.task.target.fileKey
          )
        )
      : undefined)
  const sessionId =
    explicitSessionId ?? record?.task.target.sessionId ?? extension?.sessions?.activeSessionId
  const session = extension?.sessions?.sessions.find((value) => value.sessionId === sessionId)
  if (!extension || !session) {
    fail(
      'NO_ACTIVE_EXTENSION',
      record
        ? 'The bound Figma session is unavailable. Begin a new task after reconnecting; no other tab was selected.'
        : explicitSessionId
          ? `Figma session ${explicitSessionId} is unavailable. Call list_design_sessions for a current sessionId.`
          : 'No active Figma session. Activate the intended file with its TemPad Dev MCP badge.'
    )
  }
  if (record && record.task.target.fileKey !== session.fileKey) {
    fail('DESIGN_TARGET_CHANGED', 'The task file changed.')
  }
  if (record && (extension.protocolVersion ?? 0) < 16 && tasks.peerIds(record.task).length)
    fail('DESIGN_TASK_INACTIVE', 'Update the TemPad Dev extension to resume concurrent reviews.')
  const busy = extensions.some((connection) =>
    connection.sessions?.sessions.some((value) => value.fileKey === session.fileKey && value.busy)
  )
  return { extension, session: { ...session, busy } }
}

/** One Hub coordinates file leases across its connected browser sessions. */
export class DesignTasks {
  private readonly records = new Map<string, DesignTaskRecord>()
  private readonly currentTaskIds = new Map<string, string[]>()
  private readonly operations = new Map<string, Operation>()
  private readonly filesNeedingRead = new Map<string, number>()
  private executions: Execution[] = []
  private readonly hookReceipts = new Map<string, HookReceipt>()
  private hookReceiptCutoff = 0
  private applyingHook = false
  private readGeneration = 0
  // Every retired file rejects stale unknown reviews; true also retains its Stop write fence.
  private readonly fileFences = new Map<string, boolean>()
  private readonly expiredRequests = new Map<string, Set<string>>()
  private nextHistorySweep = Infinity
  private readonly now: () => number
  private readonly leaseMs: number
  private revision = 0
  private recoveryGeneration?: string
  private persistenceError?: unknown

  constructor(private readonly options: Options) {
    this.now = options.now ?? Date.now
    this.leaseMs = options.leaseMs ?? MCP_DESIGN_TASK_LEASE_MS
  }

  retry(
    ownerId: string,
    requestId: string,
    recoveryGeneration?: string
  ): DesignTaskRecord | undefined {
    if (this.recoveryGeneration && recoveryGeneration !== this.recoveryGeneration)
      throw Object.assign(
        new Error(
          `Task storage was recovered; old tasks cannot resume. Explicitly begin a fresh task with recoveryGeneration "${this.recoveryGeneration}" and a fresh requestId, then reread its target before writing.`
        ),
        { code: 'DESIGN_TASK_INACTIVE', recoveryGeneration: this.recoveryGeneration }
      )
    this.sweep()
    if (this.expiredRequests.get(ownerId)?.has(requestId))
      fail(
        'DESIGN_TASK_INACTIVE',
        'This begin requestId has expired. Begin a new task with a fresh requestId.'
      )
    return [...this.records.values()].find(
      (record) => record.ownerId === ownerId && record.requestId === requestId
    )
  }

  begin(
    ownerId: string,
    extensionId: string,
    session: FigmaSession,
    title: string,
    requestId: string,
    client?: AgentClient,
    capabilities?: AgentCapabilities,
    browser?: BrowserIdentity & { protocolVersion?: number },
    recoveryGeneration?: string,
    hostContext?: HostContext
  ): DesignTaskRecord {
    this.assertStorageWritable(session.fileKey)
    const retry = this.retry(ownerId, requestId, recoveryGeneration)
    if (retry) {
      if (retry.task.title !== title) {
        fail('REQUEST_ID_CONFLICT', 'This begin requestId was already used with another title.')
      }
      return retry
    }
    this.assertFileIdle(session)
    const previous = this.currentTaskIds.get(session.fileKey) ?? []
    const peers = previous.filter((id) => {
      const other = this.records.get(id)!
      const { task } = other
      if (
        (browser?.protocolVersion ?? 0) >= 16 &&
        other.extensionId === extensionId &&
        task.target.sessionId === session.sessionId &&
        other.ownerId !== ownerId &&
        !task.reviewClosed &&
        task.status !== 'cancelled'
      )
        return true
      if (RUNNING_STATUSES.includes(task.status)) this.busy(other)
      return false
    })
    const { busy: _busy, tabId, documentId, ...target } = session
    const record: DesignTaskRecord = {
      ownerId,
      ...(isGenericEdge(ownerId, client) ? { edgeOwner: ownerId } : {}),
      extensionId,
      requestId,
      ready: false,
      ...(hostContext ? { hostContext } : {}),
      ...(browser && tabId !== undefined && documentId !== undefined
        ? { browser: { browserId: browser.browserId, origin: browser.origin, tabId, documentId } }
        : {}),
      task: {
        taskId: this.options.createId(),
        title,
        target,
        status: 'active',
        epoch: 0,
        ...(this.recoveryGeneration ? { needsRead: true } : {}),
        ...(client ? { client } : {}),
        ...(capabilities ? { capabilities } : {}),
        operation: null,
        expiresAt: this.now() + this.leaseMs,
        revision: 0
      }
    }
    this.records.set(record.task.taskId, record)
    this.currentTaskIds.set(session.fileKey, [...peers, record.task.taskId])
    if (!this.expiredRequests.has(ownerId)) this.expiredRequests.set(ownerId, new Set())
    for (const id of previous) this.trackRetirement(this.records.get(id)!)
    try {
      this.publish(record, true)
    } catch (error) {
      this.records.delete(record.task.taskId)
      if (previous.length) this.currentTaskIds.set(session.fileKey, previous)
      else this.currentTaskIds.delete(session.fileKey)
      for (const id of previous) this.trackRetirement(this.records.get(id)!)
      throw error
    }
    return record
  }

  confirm(taskId: string, ownerId: string): DesignTaskRecord {
    const record = this.owned(taskId, ownerId, true)
    record.ready = true
    return record
  }

  owned(taskId: string, ownerId: string, active = false): DesignTaskRecord {
    const record = this.find(taskId)
    if (!record) {
      fail(
        'DESIGN_TASK_INACTIVE',
        'Unknown or expired task. Begin a new design task and reread its target.'
      )
    }
    if (record.ownerId !== ownerId) {
      fail(
        'DESIGN_TASK_OWNER_MISMATCH',
        'This task belongs to another MCP caller. Begin your own task.'
      )
    }
    if (active && record.task.reviewClosed)
      fail('DESIGN_TASK_INACTIVE', 'This review is closed. Begin a new task before writing.')
    if (active && record.task.status !== 'active') {
      fail(
        'DESIGN_TASK_INACTIVE',
        `Design task is ${record.task.status}. ${
          record.task.status === 'cancelled'
            ? 'Begin a new task with a fresh requestId before writing.'
            : 'Use manage_design_task with action "resume" and reread the target before writing; do not replay an old write.'
        }`
      )
    }
    if (active && !this.isCurrent(record))
      fail('DESIGN_TASK_INACTIVE', 'This task was replaced by a newer task.')
    return record
  }

  /** Reconnect an exact native conversation or its original transport-only edge. */
  attachClient(
    ownerId: string,
    client: AgentClient,
    capabilities?: AgentCapabilities,
    hostContext?: HostContext
  ): string[] {
    const mismatched: string[] = []
    const transport = !client.sessionId || ['other', 'unknown'].includes(client.kind)
    if (transport && !isGenericEdge(ownerId, client)) return mismatched
    for (const record of this.records.values()) {
      if (transport && record.edgeOwner !== ownerId) continue
      const verified = getVerifiedTaskClient(record)
      if (verified?.kind !== client.kind || verified.sessionId !== client.sessionId) continue
      // Cancelled history remains readable; only an in-flight lease keeps its transport owner.
      if (RUNNING_STATUSES.includes(record.task.status) && record.ownerId !== ownerId) continue
      if (
        nativeFeedback(client) &&
        record.hostContext &&
        codexStoreKey(record.hostContext) !== codexStoreKey(hostContext)
      ) {
        mismatched.push(record.task.taskId)
        continue
      }
      const ownerChanged = record.ownerId !== ownerId
      const changed =
        ownerChanged ||
        (hostContext && !isDeepStrictEqual(record.hostContext, hostContext)) ||
        (capabilities && !isDeepStrictEqual(record.task.capabilities, capabilities))
      record.ownerId = ownerId
      if (ownerChanged && !this.expiredRequests.has(ownerId))
        this.expiredRequests.set(ownerId, new Set())
      record.task.client = client
      if (hostContext) record.hostContext = hostContext
      if (capabilities) record.task.capabilities = capabilities
      if (changed) this.publish(record)
    }
    return mismatched
  }

  assertEpoch(taskId: string, ownerId: string, epoch?: number): DesignTaskRecord {
    const record = this.owned(taskId, ownerId)
    if ((epoch ?? 0) !== (record.task.epoch ?? 0)) {
      fail(
        'DESIGN_TASK_INACTIVE',
        'Stale task lease. Read get_design_task for the current epoch, use manage_design_task with action "resume" if inactive, and reread the canvas before writing.'
      )
    }
    return record
  }

  resume(taskId: string, ownerId: string, epoch: number, session: FigmaSession): DesignTaskRecord {
    const record = this.assertEpoch(taskId, ownerId, epoch)
    if (record.task.reviewClosed) fail('DESIGN_TASK_INACTIVE', 'This review is closed.')
    if (record.task.status === 'active') return record
    if (!RESUMABLE_DESIGN_TASK_STATUSES.includes(record.task.status)) {
      fail(
        'DESIGN_TASK_INACTIVE',
        'This task cannot resume. Wait for any stopping operation to finish, then begin a new task with a fresh requestId.'
      )
    }
    if (!this.isCurrent(record))
      fail('DESIGN_TASK_INACTIVE', 'This task was replaced by a newer task and cannot resume.')
    if (
      record.task.target.sessionId !== session.sessionId ||
      record.task.target.fileKey !== session.fileKey
    ) {
      fail(
        'DESIGN_TARGET_CHANGED',
        'The original Figma runtime is unavailable. No other session was selected.'
      )
    }
    this.assertFileIdle(session)
    for (const id of this.peerIds(record.task)) {
      const peer = this.records.get(id)!
      if (
        RUNNING_STATUSES.includes(peer.task.status) &&
        peer.task.target.sessionId !== session.sessionId
      )
        this.busy(peer)
    }
    const restore = captureLease(record)
    record.ending = undefined
    record.ready = false
    record.task.status = 'active'
    record.task.epoch = (record.task.epoch ?? 0) + 1
    delete record.task.result
    record.task.needsRead = true
    // The task keeps its page binding; switching pages is an explicit operation.
    try {
      this.renew(record, true)
    } catch (error) {
      restore()
      throw error
    }
    return record
  }

  acknowledgeRead(taskId: string, ownerId: string, epoch?: number): void {
    const record = this.assertEpoch(taskId, ownerId, epoch)
    if (record.task.status !== 'active' || !record.task.needsRead) return
    record.task.needsRead = false
    this.publish(record)
  }

  // An independent read can reconcile the file but cannot verify another
  // task's own uncertain edit.
  requireTaskRead(taskId: string): void {
    const record = this.records.get(taskId)
    if (record?.task.status !== 'active' || record.task.needsRead) return
    record.task.needsRead = true
    this.publish(record)
  }

  requireFileRead(fileKey: string): number {
    const generation = ++this.readGeneration
    this.filesNeedingRead.set(fileKey, generation)
    this.persist()
    return generation
  }

  private pendingExecution(fileKey: string): Execution | undefined {
    return this.executions.find(
      (value) => value.session.fileKey === fileKey && value.abandonedAt === undefined
    )
  }

  // A read dispatched during crash recovery can return a pre-write snapshot even
  // if the terminal receipt arrives first. Only a subsequent read can acknowledge it.
  fileReadGeneration(fileKey: string, writeId?: string): number | undefined {
    const execution = this.pendingExecution(fileKey)
    const generation = this.filesNeedingRead.get(fileKey)
    if (writeId !== undefined && (execution?.id !== writeId || generation === undefined)) {
      fail(
        'DESIGN_TASK_INACTIVE',
        'Missing durable execution record. No canvas write was dispatched.'
      )
    }
    if (execution && !writeId) return undefined
    // Zero permits task-only readback when the file has no outstanding write.
    return generation ?? 0
  }

  acknowledgeFileRead(fileKey: string, expectedGeneration?: number): void {
    if (this.pendingExecution(fileKey)) return
    const generation = this.filesNeedingRead.get(fileKey)
    if (
      generation === undefined ||
      (expectedGeneration !== undefined && expectedGeneration !== generation)
    )
      return
    this.filesNeedingRead.delete(fileKey)
    this.persist()
    if (this.persistenceError) this.filesNeedingRead.set(fileKey, generation)
  }

  needsFileRead(fileKey: string): boolean {
    return this.filesNeedingRead.has(fileKey)
  }

  executionState(): Execution[] {
    return structuredClone(this.executions)
  }

  saveExecutions(executions: Execution[]): void {
    const previous = this.executions
    const addedReads: string[] = []
    const previousById = new Map(previous.map((execution) => [execution.id, execution]))
    const retiring = new Map<DesignTaskRecord, () => void>()
    this.executions = executions
    for (const execution of executions) {
      const prior = previousById.get(execution.id)
      // Exclusion and its eventual read fence are one atomic snapshot.
      const { fileKey } = execution.session
      if (prior?.revision !== execution.revision && !this.filesNeedingRead.has(fileKey)) {
        addedReads.push(fileKey)
        this.filesNeedingRead.set(fileKey, ++this.readGeneration)
      }
      if (
        execution.abandonedAt === undefined ||
        !execution.taskId ||
        prior?.abandonedAt !== undefined
      )
        continue
      const record = this.records.get(execution.taskId)
      if (record && RUNNING_STATUSES.includes(record.task.status)) {
        retiring.set(record, captureLease(record))
        record.task.status = record.ending === 'cancelled' ? 'cancelled' : 'paused'
        record.task.epoch = (record.task.epoch ?? 0) + 1
        record.task.needsRead = true
        record.task.operation = null
        record.task.revision = ++this.revision
        record.ready = false
        record.ending = undefined
        this.trackRetirement(record)
      }
    }
    this.persist()
    if (this.persistenceError) {
      this.executions = previous
      for (const fileKey of addedReads) this.filesNeedingRead.delete(fileKey)
      for (const restore of retiring.values()) restore()
      fail(
        'DESIGN_TASK_INACTIVE',
        'Design task state could not be saved. No canvas write was dispatched or execution block released. Restore storage before retrying.'
      )
    }
    for (const record of retiring.keys()) this.notify(record)
  }

  isOperationPending(requestId: string): boolean {
    return this.operations.has(requestId)
  }

  get pendingOperationCount(): number {
    return this.operations.size
  }

  pendingOperations() {
    return [...this.operations].map(([id, operation]) => ({
      id,
      extensionId: operation.extensionId,
      write: operation.write
    }))
  }

  flush(): void {
    this.persist()
    if (this.options.store?.recoveryError || this.persistenceError)
      throw new Error('Task state cannot be flushed; runtime switch is blocked.')
  }

  applyHook(
    invocationId: string,
    input: unknown,
    apply: () => Record<string, unknown>,
    retireExpired?: () => void
  ): Record<string, unknown> {
    this.compactHookReceipts(invocationId)
    const signature = hookSignature(input)
    const existing = this.hookReceipts.get(invocationId)
    if (existing && existing.signature !== signature)
      throw new Error('Lifecycle invocation ID was reused with different content.')
    const parsed = ClientHookParamsSchema.safeParse(input)
    let expired = false
    if (parsed.success) {
      try {
        this.hookReceiptCutoff = hookCutoff(parsed.data, this.hookReceiptCutoff, this.now())
      } catch (error) {
        if (!(error instanceof ExpiredHookError) || !retireExpired) throw error
        this.hookReceiptCutoff = error.cutoff
        expired = true
      }
    }
    if (existing && (!expired || existing.retired)) {
      this.flush()
      if (existing.error && !existing.retired)
        throw new Error(`Lifecycle effect remains uncertain: ${existing.error}`)
      return existing.result
    }
    if (!existing && !expired && parsed.success && parsed.data.version === 2) {
      this.compactHookReceipts(invocationId, true)
      hookCutoff(parsed.data, this.hookReceiptCutoff, this.now())
    }
    if (
      !existing &&
      parsed.success &&
      parsed.data.version === 1 &&
      [...this.hookReceipts.values()].filter((receipt) => receipt.issuedAt === undefined).length >=
        HOOK_RECEIPT_LIMIT
    )
      throw new LegacyHookCapacityError()
    if (
      !existing &&
      !expired &&
      parsed.success &&
      parsed.data.version === 2 &&
      [...this.hookReceipts.values()].filter((receipt) => receipt.issuedAt !== undefined).length >=
        HOOK_RECEIPT_LIMIT
    )
      throw new Error('Hook result history is waiting for uncertain lifecycle effects.')
    if (
      !existing &&
      !expired &&
      [...this.hookReceipts.values()].filter((receipt) => receipt.error && !receipt.retired)
        .length >= HOOK_RECEIPT_LIMIT
    )
      throw new Error(
        'Runtime hook receipt capacity reached. Preserve the runtime state for diagnosis.'
      )
    if (this.applyingHook) throw new Error('A lifecycle transaction is already in progress.')
    const receipt: HookReceipt = existing ?? {
      invocationId,
      signature,
      result: {},
      recordedAt: this.now()
    }
    if (parsed.success && parsed.data.version === 2) receipt.issuedAt = parsed.data.issuedAt
    this.applyingHook = true
    try {
      if (expired) {
        // Retire uncertain lifecycle intent only with its session/task fences in
        // the same snapshot. Never replay it or report that it was applied.
        retireExpired!()
        receipt.retired = 'expired'
        receipt.result = EXPIRED_HOOK_RESULT
      } else receipt.result = apply()
      return receipt.result
    } catch (error) {
      receipt.error = String(error).slice(0, 1000)
      throw error
    } finally {
      // A newly observed expired invocation is already fenced by the durable cutoff.
      // Its idempotent retirement needs no new receipt slot, even at full capacity.
      if (existing || !expired) this.hookReceipts.set(invocationId, receipt)
      this.applyingHook = false
      this.flush()
    }
  }

  private compactHookReceipts(preserveId?: string, reserveResult = false): void {
    this.hookReceiptCutoff = hookRetentionCutoff(this.hookReceiptCutoff, this.now())
    const legacyCutoff = hookRetentionCutoff(0, this.now())
    if (reserveResult) {
      const completed: number[] = []
      const unresolved: number[] = []
      for (const receipt of this.hookReceipts.values())
        if (receipt.issuedAt !== undefined)
          (receipt.error && !receipt.retired ? unresolved : completed).push(receipt.issuedAt)
      this.hookReceiptCutoff = hookPressureCutoff(this.hookReceiptCutoff, completed, unresolved)
    }
    for (const [id, receipt] of this.hookReceipts) {
      if (receipt.error && !receipt.retired) continue
      if (receipt.issuedAt !== undefined) {
        if (id !== preserveId && receipt.issuedAt <= this.hookReceiptCutoff)
          this.hookReceipts.delete(id)
      } else if (!receipt.retired && receipt.recordedAt <= legacyCutoff) {
        receipt.retired = 'expired'
        receipt.result = EXPIRED_HOOK_RESULT
      }
    }
  }

  /** Called only by a fresh lifecycle hook; never restore a session's liveness from disk. */
  takeClaudeStopNotice(input: ClientHook): { taskId?: string; staleTurn?: boolean } {
    if (input.kind !== 'claude') return {}
    let taskId: string | undefined
    let changed = false
    let staleTurn = false
    for (const record of this.records.values()) {
      const notice = record.claudeStopNotice
      if (!notice || notice.sessionId !== input.sessionId) continue
      if (
        input.event !== 'UserPromptSubmit' &&
        notice.turnId &&
        input.turnId &&
        notice.turnId !== input.turnId
      ) {
        staleTurn = true
        continue
      }
      delete record.claudeStopNotice
      changed = true
      const client = getVerifiedTaskClient(record)
      if (
        (input.event === 'PreToolUse' || input.event === 'PostToolUse') &&
        client?.kind === 'claude' &&
        client.sessionId === input.sessionId &&
        (record.task.status === 'cancelled' ||
          (record.task.status === 'stopping' && record.ending === 'cancelled'))
      )
        taskId = record.task.taskId
    }
    // applyHook includes this retirement and its response receipt in the same durable save.
    if (changed) this.persist()
    return { ...(taskId ? { taskId } : {}), ...(!changed && staleTurn ? { staleTurn: true } : {}) }
  }

  find(taskId: string): DesignTaskRecord | undefined {
    this.sweep()
    return this.records.get(taskId)
  }

  list(): DesignTaskRecord[] {
    this.sweep()
    return [...this.records.values()]
  }

  /** The most recent review remains the fallback for single-task snapshots. */
  current(fileKey: string): DesignTaskRecord | undefined {
    const taskId = this.currentTaskIds.get(fileKey)?.at(-1)
    return taskId ? this.records.get(taskId) : undefined
  }

  isCurrent({ task }: DesignTaskRecord): boolean {
    return this.currentTaskIds.get(task.target.fileKey)?.includes(task.taskId) ?? false
  }

  peerIds(task: DesignTask): string[] {
    return this.currentTaskIds.get(task.target.fileKey)?.filter((id) => id !== task.taskId) ?? []
  }

  private busy(record: DesignTaskRecord): never {
    fail(
      'DESIGN_TASK_BUSY',
      `This file is occupied by “${record.task.title}”. Stop that task in TemPad Dev to take over, or retry after its idle lease expires. No request was queued.`
    )
  }

  private hasPendingOperation(fileKey: string): boolean {
    return [...this.operations.values()].some((operation) => operation.target.fileKey === fileKey)
  }

  private assertFileIdle(session: FigmaSession, checkExecution = true): void {
    const execution = checkExecution && this.pendingExecution(session.fileKey)
    if (execution)
      fail(
        'DESIGN_TASK_BUSY',
        `An earlier operation may still be executing in this file. Reconnect the original Figma tab, or use --runtime-status and interactive --resolve-runtime-block ${execution.id} after stopping that execution environment. Restarting the Hub or reading the file does not release this block.`
      )
    if (session.busy || this.hasPendingOperation(session.fileKey)) {
      fail(
        'DESIGN_TASK_BUSY',
        'An operation in this file has not finished. Wait for its definitive result; if its runtime is stuck, reload the executing Figma tab before taking over.'
      )
    }
  }

  checkOperation(ownerId: string, session: FigmaSession, taskId?: string, write = false): void {
    this.sweep()
    if (write) this.assertStorageWritable(session.fileKey)
    this.assertFileIdle(session, write)
    const record = taskId ? this.owned(taskId, ownerId, true) : undefined
    if (record && (!record.ready || record.task.target.sessionId !== session.sessionId)) {
      fail('DESIGN_TARGET_CHANGED', 'The task is not bound to this Figma session.')
    }
    if (write && record?.task.needsRead) {
      fail('DESIGN_TASK_INACTIVE', 'The resumed task has not confirmed its bound canvas state.')
    }
    if (write && this.filesNeedingRead.has(session.fileKey)) {
      fail(
        'DESIGN_TASK_INACTIVE',
        'The previous write did not confirm its final canvas state. Do not replay the write.'
      )
    }
    if (write && !taskId) {
      for (const id of this.currentTaskIds.get(session.fileKey) ?? []) {
        const other = this.records.get(id)!
        if (RUNNING_STATUSES.includes(other.task.status)) this.busy(other)
      }
    }
    if (
      write &&
      !taskId &&
      (this.recoveryGeneration ||
        this.fileFences.get(session.fileKey) ||
        [...this.records.values()].some(
          ({ task }) => task.target.fileKey === session.fileKey && task.status === 'cancelled'
        ))
    )
      fail(
        'DESIGN_TASK_INACTIVE',
        this.recoveryGeneration
          ? 'Task storage was recovered. Begin a new task before writing.'
          : 'This file has a stopped task. Begin a new task before writing.'
      )
  }

  startOperation(
    requestId: string,
    ownerId: string,
    extensionId: string,
    browserId: string,
    session: FigmaSession,
    taskId?: string,
    write = false
  ): void {
    this.checkOperation(ownerId, session, taskId, write)
    const record = taskId ? this.records.get(taskId)! : undefined
    const { busy: _busy, tabId, documentId, ...target } = session
    this.operations.set(requestId, {
      extensionId,
      browserId,
      target,
      taskId,
      tabId,
      documentId,
      write
    })
    if (!record) return
    record.task.operation = write ? 'writing' : 'reading'
    this.renew(record)
  }

  finishOperation(requestId: string, extensionId: string, definitive = true): void {
    const operation = this.operations.get(requestId)
    if (!operation || operation.extensionId !== extensionId || (!definitive && operation.write))
      return
    this.operations.delete(requestId)
    if (!operation.taskId) return
    const record = this.records.get(operation.taskId)
    if (!record) return
    record.task.operation = null
    if (record.ending) this.finish(record, record.ending)
    else if (record.task.status === 'active') this.renew(record)
  }

  reconcileSessions(browserId: string, sessions: FigmaSession[], openTabIds?: number[]): void {
    for (const [requestId, operation] of this.operations) {
      if (browserId !== operation.browserId) continue
      const tabClosed =
        operation.tabId !== undefined &&
        openTabIds !== undefined &&
        !openTabIds.includes(operation.tabId)
      const documentReplaced =
        operation.tabId !== undefined &&
        operation.documentId !== undefined &&
        sessions.some(
          (value) =>
            value.tabId === operation.tabId &&
            value.documentId !== undefined &&
            value.documentId !== operation.documentId
        )
      // Idle snapshots have no causal link to the pending operation. Only a
      // definitive result or loss of its executing document can release the fence.
      if (tabClosed || documentReplaced) {
        this.finishOperation(requestId, operation.extensionId)
      }
    }
  }

  /** A new document in the same browser tab can restore the task, never an old write. */
  recoverSessions(extensions: readonly ExtensionConnection[]): {
    record: DesignTaskRecord
    extension: ExtensionConnection
    session: FigmaSession
  }[] {
    const recovered = []
    for (const record of this.list()) {
      const { task, browser } = record
      if (
        !browser ||
        task.reviewClosed ||
        !this.isCurrent(record) ||
        !RESUMABLE_DESIGN_TASK_STATUSES.includes(task.status) ||
        extensions.some((extension) =>
          extension.sessions?.sessions.some(
            (session) => session.sessionId === task.target.sessionId
          )
        )
      )
        continue
      const candidates = extensions.flatMap((extension) => {
        if (
          extension.origin !== browser.origin ||
          extension.sessions?.browserId !== browser.browserId
        )
          return []
        return extension.sessions.sessions
          .filter(
            (session) =>
              session.tabId === browser.tabId &&
              session.documentId !== undefined &&
              session.documentId !== browser.documentId &&
              session.fileKey === task.target.fileKey
          )
          .map((session) => ({ extension, session }))
      })
      if (candidates.length !== 1) continue
      const { extension, session } = candidates[0]!
      if (this.peerIds(task).length && (extension.protocolVersion ?? 0) < 16) continue
      if (
        this.hasPendingOperation(session.fileKey) ||
        extensions.some((connection) =>
          connection.sessions?.sessions.some(
            (value) => value.fileKey === session.fileKey && value.busy
          )
        )
      )
        continue

      record.extensionId = extension.id
      record.browser = { ...browser, documentId: session.documentId! }
      record.ready = false
      task.target = { ...task.target, sessionId: session.sessionId, fileName: session.fileName }
      task.epoch = (task.epoch ?? 0) + 1
      task.needsRead = true
      if (task.status === 'interrupted') {
        record.ending = undefined
        task.status = 'active'
        task.expiresAt = this.now() + this.leaseMs
        recovered.push({ record, extension, session })
      }
      this.publish(record)
    }
    return recovered
  }

  captureResult(taskId: string, rootNodeId: string, removed: boolean): void {
    const record = this.records.get(taskId)
    if (!record) return
    const ids = (record.resultNodeIds ?? []).filter((id) => id !== rootNodeId)
    const next = (removed ? ids : [...ids, rootNodeId]).slice(-20)
    if (isDeepStrictEqual(record.resultNodeIds ?? [], next)) return
    record.resultNodeIds = next
    this.persist()
  }

  snapshotResult(taskId: string, summary?: string): void {
    const record = this.records.get(taskId)
    if (!record || record.task.result) return
    record.task.result = {
      nodeIds: record.resultNodeIds ?? [],
      capturedAt: this.now(),
      ...(summary ? { summary } : {})
    }
    this.persist()
  }

  stop(
    taskId: string,
    outcome: TerminalStatus,
    claudeStopNotice?: ClaudeStopNotice
  ): DesignTask | undefined {
    const record = this.records.get(taskId)
    if (!record || record.task.status === 'cancelled' || record.task.status === outcome)
      return record?.task
    if (
      outcome === 'cancelled' &&
      claudeStopNotice &&
      getVerifiedTaskClient(record)?.kind === 'claude' &&
      record.task.client?.sessionId === claudeStopNotice.sessionId
    ) {
      for (const previous of this.records.values())
        if (previous.claudeStopNotice?.sessionId === claudeStopNotice.sessionId)
          delete previous.claudeStopNotice
      // The next publish saves the intent together with cancelled/stopping state.
      record.claudeStopNotice = claudeStopNotice
    }
    if (!RUNNING_STATUSES.includes(record.task.status)) {
      if (outcome === 'completed' || outcome === 'cancelled') this.finish(record, outcome)
      return record.task
    }
    // Explicit cancellation also ends a lifecycle pause that is already draining.
    if (outcome === 'cancelled' || !record.ending) record.ending = outcome
    const executing = [...this.operations.values()].some((value) => value.taskId === taskId)
    if (executing) {
      record.task.status = 'stopping'
      this.publish(record)
    } else this.finish(record, record.ending)
    return record.task
  }

  disconnectOwner(ownerId: string): void {
    for (const record of this.records.values()) {
      if (record.ownerId === ownerId) this.stop(record.task.taskId, 'paused')
    }
    this.expiredRequests.delete(ownerId)
  }

  disconnectExtension(extensionId: string): void {
    for (const record of this.records.values()) {
      if (record.extensionId === extensionId) {
        this.stop(record.task.taskId, 'interrupted')
        record.extensionId = ''
      }
    }
  }

  updatePage(taskId: string, pageId: string): void {
    const record = this.records.get(taskId)
    if (!record || record.task.status !== 'active' || record.task.target.pageId === pageId) return
    record.task.target.pageId = pageId
    this.publish(record)
  }

  touch(taskId: string, ownerId: string): void {
    this.renew(this.owned(taskId, ownerId, true))
  }

  sweep(): void {
    if (this.persistenceError) this.persist()
    const now = this.now()
    // Historical tasks never own a lease. Retain their fences without scanning
    // every record on each lookup and operation.
    for (const ids of this.currentTaskIds.values())
      for (const taskId of ids) {
        const record = this.records.get(taskId)!
        if (
          record.task.status === 'active' &&
          !record.task.operation &&
          record.task.expiresAt <= now
        ) {
          this.finish(record, 'expired')
        }
      }
    this.pruneHistory(now)
  }

  private trackRetirement(record: DesignTaskRecord): void {
    const { task } = record
    if (
      !RUNNING_STATUSES.includes(task.status) &&
      (task.reviewClosed || task.status === 'cancelled' || !this.isCurrent(record))
    ) {
      record.retiredAt ??= this.now()
      this.nextHistorySweep = Math.min(
        this.nextHistorySweep,
        record.retiredAt + HISTORY_RETENTION_MS
      )
    } else {
      delete record.retiredAt
    }
  }

  private pruneHistory(now: number): void {
    if (now < this.nextHistorySweep || this.persistenceError) return
    this.nextHistorySweep = Infinity
    const pendingTasks = new Set([...this.operations.values()].map(({ taskId }) => taskId))
    let changed = false
    for (const [taskId, record] of this.records) {
      if (record.retiredAt === undefined) continue
      const deadline = record.retiredAt + HISTORY_RETENTION_MS
      if (
        deadline > now ||
        RUNNING_STATUSES.includes(record.task.status) ||
        pendingTasks.has(taskId)
      ) {
        this.nextHistorySweep = Math.min(
          this.nextHistorySweep,
          deadline > now ? deadline : now + 60_000
        )
        continue
      }
      const fileKey = record.task.target.fileKey
      this.fileFences.set(
        fileKey,
        this.fileFences.get(fileKey) === true || record.task.status === 'cancelled'
      )
      if (record.requestId) this.expiredRequests.get(record.ownerId)?.add(record.requestId)
      this.records.delete(taskId)
      const ids = this.currentTaskIds.get(fileKey)
      if (ids?.includes(taskId)) {
        ids.splice(ids.indexOf(taskId), 1)
        if (!ids.length) this.currentTaskIds.delete(fileKey)
      }
      changed = true
    }
    if (changed) this.persist()
  }

  private renew(record: DesignTaskRecord, requireDurable = false): void {
    record.task.expiresAt = this.now() + this.leaseMs
    this.publish(record, requireDurable)
  }

  private finish(record: DesignTaskRecord, status: TerminalStatus): void {
    record.task.status = status
    record.task.operation = null
    this.publish(record)
  }

  private publish(record: DesignTaskRecord, requireDurable = false): void {
    record.task.revision = ++this.revision
    this.trackRetirement(record)
    this.persist()
    if (requireDurable && this.persistenceError) throw this.persistenceError
    this.notify(record)
  }

  private notify(record: DesignTaskRecord): void {
    if (this.isCurrent(record)) this.options.onChange?.(record)
  }

  /** Load only after acquiring the Hub lock. Every old lease remains inactive. */
  restore(): void {
    const snapshot = this.options.store?.load()
    if (!snapshot) return
    this.revision = snapshot.revision
    this.recoveryGeneration = snapshot.recoveryGeneration
    this.executions = snapshot.executions ?? []
    for (const receipt of snapshot.hookReceipts ?? [])
      this.hookReceipts.set(receipt.invocationId, receipt)
    this.hookReceiptCutoff = snapshot.hookReceiptCutoff ?? 0
    this.compactHookReceipts()
    for (const fileKey of snapshot.filesNeedingRead ?? [])
      this.filesNeedingRead.set(fileKey, ++this.readGeneration)
    for (const [fileKey, stopped] of Object.entries(snapshot.fileFences ?? {}))
      this.fileFences.set(fileKey, stopped)
    for (const saved of snapshot.records) {
      const task = {
        ...saved.task,
        operation: null,
        epoch: (saved.task.epoch ?? 0) + 1,
        needsRead: true,
        capabilities: undefined,
        expiresAt: this.now(),
        revision: ++this.revision
      }
      if (task.status === 'stopping') task.status = 'cancelled'
      else if (['active', 'interrupted'].includes(task.status)) task.status = 'paused'
      this.records.set(task.taskId, {
        ...saved,
        task,
        ownerId: `restored:${task.taskId}`,
        extensionId: '',
        ready: false
      })
    }
    for (const [fileKey, taskId] of Object.entries(snapshot.current)) {
      const primary = this.records.get(taskId)
      if (primary?.task.target.fileKey !== fileKey) continue
      const peers = Object.hasOwn(snapshot.peers ?? {}, fileKey) ? snapshot.peers![fileKey]! : []
      this.currentTaskIds.set(
        fileKey,
        [...new Set([...peers, taskId])].filter(
          (id) => this.records.get(id)?.task.target.fileKey === fileKey
        )
      )
    }
    for (const record of this.records.values()) this.trackRetirement(record)
    this.persist()
  }

  /** A registered page can recover its saved review, never its execution authority. */
  restoreReview(
    saved: DesignTask,
    extension: ExtensionConnection,
    session: FigmaSession
  ): boolean | undefined {
    if (saved.target.fileKey !== session.fileKey || !extension.sessions) return
    let record = this.records.get(saved.taskId)
    if (
      record &&
      (record.task.target.fileKey !== saved.target.fileKey ||
        record.task.client?.kind !== saved.client?.kind ||
        record.task.client?.sessionId !== saved.client?.sessionId)
    )
      return
    if (!record) {
      // Migrate a tab saved before durable Hub records existed. Never replace a newer task.
      if (
        this.recoveryGeneration ||
        this.current(session.fileKey) ||
        this.fileFences.has(session.fileKey)
      )
        return
      record = {
        task: {
          ...saved,
          status:
            saved.status === 'cancelled'
              ? 'cancelled'
              : saved.status === 'completed'
                ? 'completed'
                : 'paused',
          operation: null,
          capabilities: undefined,
          epoch: (saved.epoch ?? 0) + 1,
          needsRead: true,
          expiresAt: this.now()
        },
        ownerId: `restored:${saved.taskId}`,
        extensionId: '',
        requestId: '',
        ready: false
      }
      this.records.set(saved.taskId, record)
      this.currentTaskIds.set(session.fileKey, [saved.taskId])
      this.publish(record)
    }
    if (
      (record.extensionId && record.extensionId !== extension.id) ||
      (record.browser &&
        (record.browser.browserId !== extension.sessions.browserId ||
          record.browser.origin !== extension.origin))
    )
      return
    if (saved.status === 'cancelled') {
      if (!ENDED_STATUSES.includes(record.task.status) && this.isCurrent(record))
        this.options.onReviewStop?.(record)
      this.stop(saved.taskId, 'cancelled')
      if (saved.reviewClosed) this.closeReview(saved.taskId)
      return true
    }
    if (saved.reviewClosed) {
      this.closeReview(saved.taskId)
      return true
    }
    if (record.task.reviewClosed || !this.isCurrent(record)) return
    if (this.peerIds(record.task).length && (extension.protocolVersion ?? 0) < 16) return
    // Preserve normal exact-tab refresh recovery, including its fresh write epoch.
    // Hub-restored tasks are paused and never enter this automatic recovery path.
    if (
      record.task.status === 'interrupted' &&
      record.browser &&
      record.browser.tabId === session.tabId &&
      session.documentId !== undefined &&
      record.browser.documentId !== session.documentId
    )
      return
    // A live original runtime wins over a copied or stale tab snapshot.
    if (
      extension.sessions.sessions.some(
        (value) => value.sessionId === record.task.target.sessionId
      ) &&
      record.task.target.sessionId !== session.sessionId
    )
      return
    if (record.task.target.sessionId === session.sessionId && record.extensionId === extension.id)
      return
    if (RUNNING_STATUSES.includes(record.task.status)) return
    record.extensionId = extension.id
    record.ready = false
    record.task.target = {
      ...record.task.target,
      sessionId: session.sessionId,
      fileName: session.fileName
    }
    if (session.tabId !== undefined && session.documentId !== undefined)
      record.browser = {
        browserId: extension.sessions.browserId,
        origin: extension.origin,
        tabId: session.tabId,
        documentId: session.documentId
      }
    this.publish(record)
  }

  closeReview(taskId: string): void {
    const record = this.records.get(taskId)
    if (!record || record.task.reviewClosed) return
    record.task.reviewClosed = true
    if (!ENDED_STATUSES.includes(record.task.status)) this.stop(taskId, 'cancelled')
    else this.publish(record)
  }

  private persist(): void {
    if (!this.options.store || this.applyingHook) return
    const current = [...this.currentTaskIds]
    const peers = current.filter(([, ids]) => ids.length > 1)
    const snapshot: DesignTaskSnapshot = {
      revision: this.revision,
      ...(this.hookReceipts.size ? { hookReceipts: [...this.hookReceipts.values()] } : {}),
      ...(this.hookReceiptCutoff ? { hookReceiptCutoff: this.hookReceiptCutoff } : {}),
      ...(this.executions.length ? { executions: this.executions } : {}),
      ...(this.recoveryGeneration ? { recoveryGeneration: this.recoveryGeneration } : {}),
      ...(this.filesNeedingRead.size
        ? { filesNeedingRead: [...this.filesNeedingRead.keys()] }
        : {}),
      current: Object.fromEntries(current.map(([file, ids]) => [file, ids.at(-1)!])),
      ...(peers.length
        ? { peers: Object.fromEntries(peers.map(([file, ids]) => [file, ids.slice(0, -1)])) }
        : {}),
      ...(this.fileFences.size ? { fileFences: Object.fromEntries(this.fileFences) } : {}),
      records: [...this.records.values()].map(
        ({
          task,
          requestId,
          edgeOwner,
          browser,
          resultNodeIds,
          retiredAt,
          hostContext,
          claudeStopNotice
        }) => ({
          task: { ...task, capabilities: undefined, operation: null },
          requestId,
          edgeOwner,
          browser,
          resultNodeIds,
          retiredAt,
          hostContext,
          claudeStopNotice
        })
      )
    }
    try {
      this.options.store.save(snapshot)
      this.persistenceError = undefined
    } catch (error) {
      if (!this.persistenceError) this.options.onPersistenceError?.(error)
      this.persistenceError = error
    }
  }

  private assertStorageWritable(fileKey: string): void {
    if (this.options.store?.blockedFiles?.has(fileKey))
      fail(
        'DESIGN_TASK_INACTIVE',
        'This Figma file has an incompatible saved task. If it was written by a newer Hub, upgrade TemPad Dev MCP and reconnect all clients. If the current version still rejects it, preserve the snapshot for diagnosis or restore a verified complete backup including the latest Stop fences. Do not reset readable task storage; other files are unaffected.'
      )
    if (this.options.store?.recoveryError || this.persistenceError)
      fail(
        'DESIGN_TASK_INACTIVE',
        this.options.store?.recoveryError ??
          'Design task state could not be saved. Canvas writes are blocked until storage recovers; stopped tasks remain fenced.'
      )
  }
}
