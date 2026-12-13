import type { DesignTask, GetCodeReadResult, GetStructureResult } from '@tempad-dev/shared'

import { TEMPAD_MCP_ERROR_CODES } from '@tempad-dev/shared'

import type { ParsedCanvasInput } from './model'

import { createCodedError } from '../../errors'
import { lookupNodeById, pageByKey, walkSpecs } from './reconcile/nodes'
import { walkAuthoringNodes } from './traversal'

export type CheckCanvasWrite = (input: ParsedCanvasInput) => Promise<(() => void) | undefined>

type Claim = {
  epoch: number
  file: boolean
  roots: Set<string>
  stale: Set<string>
  fileChanged: boolean
  reread: Set<string>
}

function topRoot(target: BaseNode): SceneNode | undefined {
  let node: BaseNode = target
  while (node.parent && node.parent.type !== 'PAGE') node = node.parent
  if (node.parent?.type === 'PAGE' && node.type !== 'DOCUMENT' && node.type !== 'PAGE') return node
}

function sharedNode({ type }: { type: string }): boolean {
  return type === 'COMPONENT' || type === 'COMPONENT_SET' || type === 'INSTANCE'
}

function affectsFile(input: ParsedCanvasInput, root?: SceneNode): boolean {
  if (
    input.mode === 'remove' ||
    input.mode === 'activate' ||
    !('root' in input || 'bindings' in input) ||
    input.styles ||
    input.variableCollections ||
    (input.mode === 'update' && !root)
  )
    return true
  if ('bindings' in input) {
    for (const binding of Object.values(input.bindings))
      if (
        binding.component ||
        binding.componentProperties ||
        binding.figma?.component ||
        binding.styles ||
        binding.variables ||
        binding.variableModes
      )
        return true
  } else {
    if (
      input.removeKeys.length ||
      (input.page?.id && input.page.pageKey) ||
      Object.keys(input.page ?? {}).some((key) => key !== 'id' && key !== 'pageKey')
    )
      return true
    for (const node of walkSpecs(input.root))
      if (sharedNode(node) || node.component || node.styles || node.variables || node.variableModes)
        return true
  }
  if (root) for (const node of walkAuthoringNodes([root])) if (sharedNode(node)) return true
  return false
}

// The Hub serializes native calls. Keep only the longer-lived edit claims in the
// executing document, where actual ancestry and parsed resource effects are known.
export class CanvasClaims {
  private readonly claims = new Map<string, Claim>()

  sync(tasks: ReadonlyMap<string, DesignTask>): void {
    for (const [id, claim] of this.claims) {
      const task = tasks.get(id)
      if (
        !task ||
        !['active', 'stopping'].includes(task.status) ||
        claim.epoch !== (task.epoch ?? 0)
      )
        this.claims.delete(id)
    }
    for (const [id, task] of tasks) {
      if (task.status !== 'active' || this.claims.has(id)) continue
      const claim: Claim = {
        epoch: task.epoch ?? 0,
        file: false,
        roots: new Set(),
        stale: new Set(),
        fileChanged: !!task.needsRead && tasks.size > 1,
        reread: new Set()
      }
      for (const other of this.claims.values()) {
        if (other.file) claim.fileChanged = true
        for (const root of other.roots) claim.stale.add(root)
      }
      this.claims.set(id, claim)
    }
  }

  read(taskId: string, result: GetStructureResult | GetCodeReadResult, nodeId?: string) {
    const claim = this.claims.get(taskId)
    if (!claim || !result || (!claim.fileChanged && !claim.stale.size)) return
    if ('roots' in result) {
      for (const root of result.roots) claim.reread.add(root.id)
      if (result.page) claim.reread.add(result.page.id)
    } else if ('results' in result) {
      for (const item of result.results) if (item.result) claim.reread.add(item.nodeId)
    } else if ('code' in result) {
      const id = nodeId ?? result.nodeId
      if (id) claim.reread.add(id)
    }
  }

  created(taskId: string, rootId: string) {
    this.claims.get(taskId)?.roots.add(rootId)
  }

  check(taskId: string): CheckCanvasWrite {
    const owner = this.claims.get(taskId)
    return async (input) => {
      const id = 'targetNodeId' in input ? input.targetNodeId : undefined
      const target = id ? await lookupNodeById(id) : null
      const root = target ? topRoot(target) : undefined
      if (!owner || this.claims.get(taskId) !== owner)
        throw createCodedError(
          TEMPAD_MCP_ERROR_CODES.DESIGN_TASK_INACTIVE,
          'The design lease changed before the write.'
        )
      const file = affectsFile(input, root)
      for (const peer of this.claims.values()) {
        if (peer === owner) continue
        if (peer.file || (file && peer.roots.size) || (root && peer.roots.has(root.id)))
          throw createCodedError(
            TEMPAD_MCP_ERROR_CODES.DESIGN_TASK_BUSY,
            'Another task is editing this region or shared resources. No write was queued. Reread the affected design when available.'
          )
      }
      const staleTarget =
        root &&
        target &&
        !owner.roots.has(root.id) &&
        (owner.fileChanged || owner.stale.has(root.id)) &&
        !owner.reread.has(root.id) &&
        !owner.reread.has(target.id)
      if (staleTarget)
        throw createCodedError(
          TEMPAD_MCP_ERROR_CODES.DESIGN_TARGET_CHANGED,
          'Reread the target or its top-level region with get_code or get_structure before recomputing this edit.'
        )
      if (!root && file && (owner.fileChanged || owner.stale.size)) {
        const page = 'page' in input ? input.page : undefined
        const pageId = page?.id ?? (page?.pageKey ? pageByKey(page.pageKey)?.id : undefined)
        if (pageId ? !owner.reread.has(pageId) : !owner.reread.size)
          throw createCodedError(
            TEMPAD_MCP_ERROR_CODES.DESIGN_TARGET_CHANGED,
            pageId
              ? `Reread page "${pageId}" with get_structure using pageId before recomputing this edit.`
              : 'Reread the affected design with get_code or get_structure before recomputing this edit.'
          )
      }
      if (file) owner.file = true
      if (root) owner.roots.add(root.id)
      // A resource import can have side effects even when the subsequent apply fails.
      if (file || root)
        for (const peer of this.claims.values()) {
          if (peer === owner) continue
          if (file) peer.fileChanged = true
          if (root) peer.stale.add(root.id)
          peer.reread.clear()
        }
      if (!target || !root) return
      const originalPage = root.parent?.id
      return () => {
        if (
          target.removed ||
          root.removed ||
          topRoot(target)?.id !== root.id ||
          root.parent?.id !== originalPage
        )
          throw createCodedError(
            TEMPAD_MCP_ERROR_CODES.DESIGN_TARGET_CHANGED,
            'The target moved during preparation. Reread the affected region before writing.'
          )
      }
    }
  }
}
