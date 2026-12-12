import { hasFigma3d, readFigma3d } from '@/utils/figma-3d'

import type { GetCodeCacheContext } from './cache'
import type { NodeSnapshot, VisibleTree } from './model'

import { getNodeSemanticsCached } from './cache'
import { getChildOverflow } from './styles/overflow'

const SKIP_LAYOUT_TYPES = new Set<SceneNode['type']>(['GROUP', 'BOOLEAN_OPERATION'])

// A clipped, freeform composition cannot be represented by Figma's inferred
// flex padding: negative offsets and the clipping viewport would be lost.
export function hasClippedOverflow(
  node: SceneNode,
  cache?: GetCodeCacheContext,
  checkpoint = cache?.checkpoint
): boolean {
  if (!('layoutMode' in node) || node.layoutMode !== 'NONE') return false
  const result = getChildOverflow(node, cache, checkpoint)
  return result.x || result.y
}

export function getInferredAutoLayout(
  node: SceneNode,
  cache?: GetCodeCacheContext,
  checkpoint = cache?.checkpoint
): InferredAutoLayoutResult | null {
  checkpoint?.()
  if (!('inferredAutoLayout' in node)) return null
  // Only data crosses attempts. The current scan owns its deadline, including on retry.
  const cached = cache?.inferredLayouts.get(node.id)
  if (cached !== undefined) return cached
  const clipped = hasClippedOverflow(node, cache, checkpoint)
  checkpoint?.()
  const layout = clipped ? null : node.inferredAutoLayout
  cache?.inferredLayouts.set(node.id, layout)
  return layout
}

export function resolveParentLayoutMode(parent?: SceneNode, cache?: GetCodeCacheContext) {
  if (!parent) return
  const mode = cache
    ? getNodeSemanticsCached(parent, cache).layout.layoutMode
    : 'layoutMode' in parent
      ? parent.layoutMode
      : undefined
  if (mode && mode !== 'NONE') return mode
  const inferred = getInferredAutoLayout(parent, cache)?.layoutMode
  if (inferred && inferred !== 'NONE') return inferred
}

export function getLayoutParent(
  tree: VisibleTree,
  snapshot: NodeSnapshot
): NodeSnapshot | undefined {
  let parentId = snapshot.parentId
  while (parentId) {
    const parent = tree.nodes.get(parentId)
    if (!parent) return undefined
    if (!SKIP_LAYOUT_TYPES.has(parent.node.type)) return parent
    if (isGroupLayoutBox(tree, parent)) return parent
    parentId = parent.parentId
  }
  return undefined
}

export function isFlowGroup(tree: VisibleTree, snapshot: NodeSnapshot): boolean {
  if (snapshot.type !== 'GROUP') return false
  if ('layoutPositioning' in snapshot.node && snapshot.node.layoutPositioning === 'ABSOLUTE')
    return false
  const parent = snapshot.parentId ? tree.nodes.get(snapshot.parentId) : undefined
  if (!parent) return false
  return isAutoLayoutParent(parent)
}

// Auto Layout and 3D groups need boxes, including nested groups. Other freeform
// groups keep sharing their nearest container's coordinate system.
export function isGroupLayoutBox(tree: VisibleTree, snapshot: NodeSnapshot): boolean {
  if (snapshot.type !== 'GROUP') return false
  if (hasFigma3d(readFigma3d(snapshot.node))) return true
  let parent = snapshot.parentId ? tree.nodes.get(snapshot.parentId) : undefined
  while (parent?.type === 'GROUP') {
    if (hasFigma3d(readFigma3d(parent.node))) return true
    parent = parent.parentId ? tree.nodes.get(parent.parentId) : undefined
  }
  return !!parent && isAutoLayoutParent(parent)
}

function isAutoLayoutParent(parent: NodeSnapshot): boolean {
  return (
    ('layoutMode' in parent.node && parent.node.layoutMode !== 'NONE') ||
    parent.autoLayoutHint === 'inferred'
  )
}
