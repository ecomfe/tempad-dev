import { getSemanticMarkup, suggestDepthLimit, summarizeComponentHint } from '@/mcp/semantic-tree'
import { toDecimalPlace } from '@/utils/number'

import type { GetCodeCacheContext } from './cache'
import type { AutoLayoutHint, NodeSnapshot, TreeStats, VisibleTree } from './model'

import { getInferredAutoLayout } from './layout-parent'

const NODE_WORK_BUDGET = 2000

export function buildVisibleTree(
  roots: SceneNode[],
  checkpoint?: () => void,
  cache?: GetCodeCacheContext
): VisibleTree {
  const depthLimit = suggestDepthLimit(roots, checkpoint, NODE_WORK_BUDGET)
  const stats: TreeStats = {
    totalNodes: 0,
    maxDepth: 0,
    depthLimit,
    capped: false
  }

  const nodes = new Map<string, NodeSnapshot>()
  const order: string[] = []
  const rootIds: string[] = []

  // One cursor per level preserves preorder without depending on the JS call
  // stack or materializing an unbounded sibling list.
  const levels: { children: readonly SceneNode[]; index: number; parent?: NodeSnapshot }[] = [
    { children: roots, index: 0 }
  ]
  while (levels.length) {
    const depth = levels.length - 1
    const level = levels[depth]!
    if (level.index >= level.children.length) {
      levels.pop()
      continue
    }
    checkpoint?.()
    const node = level.children[level.index++]!
    if (!node.visible) continue
    const parent = level.parent
    if (stats.totalNodes >= NODE_WORK_BUDGET) {
      throw new Error(
        'Code read exceeds the 2,000-node work budget. Use get_structure to select a narrower node and retry.'
      )
    }

    stats.totalNodes += 1
    stats.maxDepth = Math.max(stats.maxDepth, depth)

    const { tag, assetKind } = getSemanticMarkup(node)
    const width = toDecimalPlace(node.width)
    const height = toDecimalPlace(node.height)
    const snapshot: NodeSnapshot = {
      id: node.id,
      type: node.type,
      tag,
      name: node.name ?? '',
      visible: true,
      parentId: parent?.id,
      depth,
      children: [],
      bounds: {
        x: toDecimalPlace(node.x),
        y: toDecimalPlace(node.y),
        width,
        height
      },
      // Only invisible text and zero-size export candidates need native render bounds.
      renderBounds:
        node.type === 'TEXT' || (width <= 0 && height <= 0) ? getRenderBounds(node) : undefined,
      assetKind,
      node
    }

    if (node.type === 'INSTANCE') {
      const componentHint = summarizeComponentHint(node)
      if (componentHint) snapshot.dataHint = { 'data-hint-design-component': componentHint }
    }

    const siblings = parent ? parent.children : rootIds
    siblings.push(snapshot.id)
    nodes.set(snapshot.id, snapshot)
    order.push(snapshot.id)

    if (depthLimit !== undefined && depth >= depthLimit) {
      if (
        'children' in node &&
        node.children.some((child) => {
          checkpoint?.()
          return child.visible
        })
      ) {
        stats.capped = true
        snapshot.dataHint = { ...snapshot.dataHint, 'data-hint-id': snapshot.id }
      }
      continue
    }

    if ('children' in node) {
      const children = node.children
      if (children.length) levels.push({ children, index: 0, parent: snapshot })
    }
  }

  // Bound the snapshot before native layout inference can inspect physical descendants.
  for (const snapshot of nodes.values()) {
    checkpoint?.()
    const autoLayoutHint = resolveAutoLayoutHint(snapshot.node, checkpoint, cache)
    if (autoLayoutHint) {
      snapshot.autoLayoutHint = autoLayoutHint
      snapshot.dataHint = snapshot.dataHint ?? {}
      snapshot.dataHint['data-hint-auto-layout'] = autoLayoutHint
    }
  }
  return { rootIds, nodes, order, stats }
}

function getRenderBounds(
  node: SceneNode
): { x: number; y: number; width: number; height: number } | null {
  const renderBounds = (node as { absoluteRenderBounds?: Rect | null }).absoluteRenderBounds
  if (renderBounds) {
    const { x, y, width, height } = renderBounds
    if (isFinite(x) && isFinite(y) && isFinite(width) && isFinite(height)) {
      return {
        x: toDecimalPlace(x),
        y: toDecimalPlace(y),
        width: toDecimalPlace(width),
        height: toDecimalPlace(height)
      }
    }
  }
  return null
}

function resolveAutoLayoutHint(
  node: SceneNode,
  checkpoint?: () => void,
  cache?: GetCodeCacheContext
): AutoLayoutHint | undefined {
  const mode = 'layoutMode' in node && node.layoutMode
  if (mode && mode !== 'NONE') return undefined
  if (getInferredAutoLayout(node, cache, checkpoint)) {
    return 'inferred'
  }
  return undefined
}

export function addSubtreeIds(id: string, tree: VisibleTree, target: Set<string>): void {
  const pending = [id]
  while (pending.length) {
    const current = pending.pop()!
    const node = tree.nodes.get(current)
    if (!node || target.has(current)) continue
    target.add(current)
    for (let i = node.children.length - 1; i >= 0; i--) pending.push(node.children[i]!)
  }
}
