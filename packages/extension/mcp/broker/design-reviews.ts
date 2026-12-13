import type { DesignTask } from '@tempad-dev/shared'

import {
  AgentCapabilitiesSchema,
  AgentClientSchema,
  DesignTaskSchema,
  DesignTaskTargetSchema
} from '@tempad-dev/shared'

import { createSerialQueue } from './serial'

const KEY = 'tempad.design-reviews.v1'
// Storage may contain additive fields from a newer version. Wire schemas stay strict.
const StoredTaskSchema = DesignTaskSchema.strip().extend({
  target: DesignTaskTargetSchema.strip(),
  client: AgentClientSchema.strip().optional(),
  capabilities: AgentCapabilitiesSchema.strip().optional()
})
type StoredReview = { value: unknown; task?: DesignTask }
type Storage = {
  get(key: string): Promise<Record<string, unknown>>
  set(values: Record<string, unknown>): Promise<void>
}

/** Current reviews by task, including offline Done. Never contains write authority. */
export class DesignReviews {
  private readonly serial = createSerialQueue()
  private loaded = false
  private pendingStop = false
  private tasks = new Map<string, DesignTask>()
  private readonly restoringStops = new Set<DesignTask>()
  private stored: StoredReview[] = []

  constructor(
    private readonly storage: Storage,
    private readonly liveTask?: (fileKey: string, taskId?: string) => DesignTask | undefined
  ) {}

  list(fileKey: string): DesignTask[] {
    const tasks = [...this.tasks.values()].filter((task) => task.target.fileKey === fileKey)
    for (const stop of this.restoringStops)
      if (stop.target.fileKey === fileKey && !this.tasks.has(stop.taskId)) tasks.unshift(stop)
    return tasks
  }

  get(fileKey: string, taskId?: string): DesignTask | undefined {
    const id = taskId ?? this.liveTask?.(fileKey)?.taskId ?? this.list(fileKey).at(-1)?.taskId
    const task = id ? this.tasks.get(id) : undefined
    if (task && task.target.fileKey !== fileKey) return
    for (const stop of this.restoringStops) {
      if (stop.target.fileKey === fileKey && (!id || stop.taskId === id))
        return {
          ...(task ?? stop),
          status: 'cancelled',
          operation: null,
          reviewClosed: task?.reviewClosed
        }
    }
    return task
  }

  preserveFences(task: DesignTask): DesignTask {
    const previous = this.get(task.target.fileKey, task.taskId)
    if (previous?.reviewClosed) task = { ...task, reviewClosed: true }
    if (previous?.status === 'cancelled') task = { ...task, status: 'cancelled', operation: null }
    return task
  }

  ready(): Promise<void> {
    return this.serial(() => this.load())
  }

  restore(saved: DesignTask): Promise<void> {
    const fileKey = saved.target.fileKey
    // The enable message is also the surviving page's Stop receipt. Apply its fence before
    // the first session inventory, including while earlier storage operations are in flight.
    if (saved.status === 'cancelled') this.restoringStops.add(saved)
    return this.serial(async () => {
      const current = this.liveTask?.(fileKey, saved.taskId) ?? this.liveTask?.(fileKey)
      if (current && current.taskId !== saved.taskId) return
      await this.load(saved)
      const stored = this.tasks.get(saved.taskId) ?? this.list(fileKey).at(-1)
      // A newer Hub task may be live even though its storage write failed.
      const live = this.liveTask?.(fileKey, saved.taskId) ?? this.liveTask?.(fileKey)
      const previous = live && live.taskId !== stored?.taskId ? live : stored
      // A stale page cannot override the durable latest review or its Done fence.
      if (!previous) {
        await this.commit(saved)
      } else if (previous.taskId === saved.taskId && saved.status === 'cancelled') {
        await this.commit({
          ...previous,
          status: 'cancelled',
          operation: null
        })
      }
    }).finally(() => this.restoringStops.delete(saved))
  }

  save(task: DesignTask, peerIds: readonly string[] = []): Promise<DesignTask> {
    return this.serial(async () => {
      await this.load(task)
      const previous = this.tasks.get(task.taskId)
      task = this.preserveFences(task)
      if (
        previous &&
        !this.list(task.target.fileKey).some(
          (other) => other.taskId !== task.taskId && !peerIds.includes(other.taskId)
        ) &&
        !this.pendingStop &&
        JSON.stringify(previous) === JSON.stringify(task)
      )
        return previous
      return this.commit(task, undefined, peerIds)
    })
  }

  close(
    task: DesignTask,
    persist?: (values: Record<string, unknown>) => Promise<void>
  ): Promise<DesignTask> {
    return this.serial(async () => {
      await this.load()
      const previous = this.tasks.get(task.taskId)
      if (
        !previous &&
        this.list(task.target.fileKey).length &&
        !this.liveTask?.(task.target.fileKey, task.taskId)
      )
        throw new Error('This review has been replaced by a newer task.')
      if (previous?.status === 'cancelled') task = { ...task, status: 'cancelled', operation: null }
      return this.commit({ ...task, reviewClosed: true }, persist)
    })
  }

  private async commit(
    task: DesignTask,
    persist: (values: Record<string, unknown>) => Promise<void> = (values) =>
      this.storage.set(values),
    peerIds?: readonly string[]
  ): Promise<DesignTask> {
    // Stop remains fenced in this worker even if storage fails. Done still needs a durable receipt.
    this.rememberStop(task)
    const next = new Map(this.tasks).set(task.taskId, task)
    if (peerIds) {
      for (const other of this.list(task.target.fileKey))
        if (other.taskId !== task.taskId && !peerIds.includes(other.taskId))
          next.delete(other.taskId)
    }
    const written = new Set<string>()
    const stored = this.stored.flatMap((entry): StoredReview[] => {
      if (!entry.task) return [entry]
      const updated = next.get(entry.task.taskId)
      if (!updated) return []
      written.add(updated.taskId)
      return [{ task: updated, value: mergeStoredTask(updated, entry.value) }]
    })
    for (const updated of next.values())
      if (!written.has(updated.taskId)) stored.push({ task: updated, value: updated })
    await persist({ [KEY]: stored.map(({ value }) => value) })
    this.stored = stored
    this.tasks = next
    this.pendingStop = false
    return this.get(task.target.fileKey, task.taskId)!
  }

  private rememberStop(task: DesignTask): void {
    if (task.status !== 'cancelled') return
    const previous = this.tasks.get(task.taskId)
    const stopped = {
      ...task,
      operation: null,
      reviewClosed: previous?.taskId === task.taskId ? previous.reviewClosed : undefined
    }
    if (JSON.stringify(previous) !== JSON.stringify(stopped)) this.pendingStop = true
    this.tasks.set(task.taskId, stopped)
  }

  private async load(pending?: DesignTask): Promise<void> {
    if (this.loaded) return
    let values: unknown
    try {
      values = (await this.storage.get(KEY))[KEY]
    } catch (error) {
      if (pending) this.rememberStop(pending)
      throw error
    }
    if (Array.isArray(values))
      for (const value of values) {
        const parsed = StoredTaskSchema.safeParse(value)
        this.stored.push({ value, ...(parsed.success ? { task: parsed.data } : {}) })
        if (!parsed.success) continue
        const task = parsed.data
        const local = this.tasks.get(task.taskId)
        this.tasks.set(
          task.taskId,
          local?.taskId === task.taskId && local.status === 'cancelled'
            ? { ...task, status: 'cancelled', operation: null }
            : task
        )
      }
    this.loaded = true
  }
}

function extraFields(value: unknown, known: object): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return Object.fromEntries(Object.entries(value).filter(([key]) => !Object.hasOwn(known, key)))
}

function mergeStoredTask(task: DesignTask, raw: unknown): unknown {
  const previous = raw as Record<string, unknown>
  return {
    ...extraFields(previous, DesignTaskSchema.shape),
    ...task,
    target: { ...extraFields(previous.target, DesignTaskTargetSchema.shape), ...task.target },
    ...(task.client
      ? { client: { ...extraFields(previous.client, AgentClientSchema.shape), ...task.client } }
      : {}),
    ...(task.capabilities
      ? {
          capabilities: {
            ...extraFields(previous.capabilities, AgentCapabilitiesSchema.shape),
            ...task.capabilities
          }
        }
      : {})
  }
}
