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
  const parent = snapshot.parentId ? tree.nodes.get(snapshot.parentId) : undefined
  return parent && layoutBoxForChildren(tree, parent)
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
  return snapshot.type === 'GROUP' && layoutBoxForChildren(tree, snapshot) === snapshot
}

// Resolve each group once per tree, even when the first lookup starts at a leaf.
// A transparent root has a known result (null), distinct from a cache miss.
function layoutBoxForChildren(tree: VisibleTree, node: NodeSnapshot): NodeSnapshot | undefined {
  if (!SKIP_LAYOUT_TYPES.has(node.type)) return node
  const boxes = (tree.layoutBoxes ??= new Map<NodeSnapshot, NodeSnapshot | null>())
  const cached = boxes.get(node)
  if (cached !== undefined) return cached ?? undefined

  const path: NodeSnapshot[] = []
  let parent: NodeSnapshot | undefined = node
  while (parent && SKIP_LAYOUT_TYPES.has(parent.type) && !boxes.has(parent)) {
    if (parent.type === 'GROUP' && hasFigma3d(readFigma3d(parent.node))) {
      boxes.set(parent, parent)
      break
    }
    path.push(parent)
    parent = parent.parentId ? tree.nodes.get(parent.parentId) : undefined
  }

  let box = parent && boxes.has(parent) ? boxes.get(parent) : parent
  for (let i = path.length - 1; i >= 0; i--) {
    const child = path[i]!
    // Only consecutive groups inherit a box. Booleans pass through coordinates.
    if (
      child.type === 'GROUP' &&
      parent &&
      (parent.type === 'GROUP' ? box === parent : isAutoLayoutParent(parent))
    ) {
      box = child
    }
    boxes.set(child, box ?? null)
    parent = child
  }
  return box ?? undefined
}

function isAutoLayoutParent(parent: NodeSnapshot): boolean {
  return (
    ('layoutMode' in parent.node && parent.node.layoutMode !== 'NONE') ||
    parent.autoLayoutHint === 'inferred'
  )
}
