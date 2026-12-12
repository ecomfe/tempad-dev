import { isVectorLikeNode } from '@/mcp/semantic-tree'
import { hasFigma3d, readFigma3d } from '@/utils/figma-3d'
import { isRenderablePaint } from '@/utils/figma-paint'

import type { GetCodeCacheContext } from '../cache'
import type { NodeSnapshot, VisibleTree } from '../model'

import { getNodeSemanticsCached, hasVisibleEffects } from '../cache'
import { addSubtreeIds } from '../tree'

export type AssetPlan = {
  vectorRoots: Set<string>
  skippedIds: Set<string>
}

type VectorContent = 'artwork' | 'masks'

export function planAssets(
  tree: VisibleTree,
  ignoredIds?: Set<string>,
  ctx?: GetCodeCacheContext
): AssetPlan {
  const vectorRoots = new Set<string>()
  const skipped = new Set<string>()
  const vectorInfo = computeVectorInfo(tree, ignoredIds, ctx)

  for (const id of tree.order) {
    if (ignoredIds?.has(id)) continue
    if (skipped.has(id)) continue
    const node = tree.nodes.get(id)
    if (!node) continue

    const isVectorGroup =
      vectorInfo.get(id) === 'artwork' &&
      isEligibleContainer(node) &&
      !hasOwnBoxSemantics(node, ctx)

    if (isVectorGroup || node.assetKind === 'vector') {
      vectorRoots.add(id)
      for (const childId of node.children) {
        if (!ignoredIds?.has(childId)) addSubtreeIds(childId, tree, skipped)
      }
    }
  }

  return { vectorRoots, skippedIds: skipped }
}

function computeVectorInfo(
  tree: VisibleTree,
  ignoredIds?: Set<string>,
  ctx?: GetCodeCacheContext
): Map<string, VectorContent> {
  // An absent entry is a structural boundary. Masks can be part of artwork
  // but cannot justify exporting a container on their own.
  const info = new Map<string, VectorContent>()

  nodes: for (let i = tree.order.length - 1; i >= 0; i--) {
    ctx?.checkpoint?.()
    const id = tree.order[i]!
    if (ignoredIds?.has(id)) continue
    const node = tree.nodes.get(id)
    if (!node) continue

    if (!node.children.length) {
      const mask = isMaskNode(node, ctx)
      if ((mask || isVectorLikeLeaf(node)) && !hasNative3d(node, ctx)) {
        info.set(id, mask ? 'masks' : 'artwork')
      }
      continue
    }

    // A component or another structural container must survive even when all of
    // its leaves are artwork. Carry that boundary through every ancestor summary.
    if (!isEligibleContainer(node) && node.assetKind !== 'vector') continue
    if (hasDesignComponentHint(node)) continue
    let content: VectorContent = 'masks'
    for (const childId of node.children) {
      const child = info.get(childId)
      if (!child) continue nodes
      if (child === 'artwork') content = child
    }
    if (!hasNative3d(node, ctx)) info.set(id, content)
  }

  return info
}

function isEligibleContainer(node: NodeSnapshot): boolean {
  return node.type === 'GROUP' || node.type === 'FRAME'
}

function hasDesignComponentHint(node: NodeSnapshot): boolean {
  return Boolean(node.dataHint?.['data-hint-design-component']?.trim())
}

function hasOwnBoxSemantics(snapshot: NodeSnapshot, ctx?: GetCodeCacheContext): boolean {
  if (ctx) {
    const semantics = getNodeSemanticsCached(snapshot.node, ctx)
    return (
      semantics.paint.hasVisibleFill ||
      semantics.paint.hasVisibleStroke ||
      semantics.paint.hasVisibleEffect ||
      semantics.layout.clipsContent
    )
  }

  return (
    hasVisiblePaints(snapshot.node, 'fills') ||
    hasVisiblePaints(snapshot.node, 'strokes') ||
    hasVisibleEffects(snapshot.node) ||
    hasClipping(snapshot.node)
  )
}

function hasNative3d(snapshot: NodeSnapshot, ctx?: GetCodeCacheContext): boolean {
  return hasFigma3d(
    ctx ? getNodeSemanticsCached(snapshot.node, ctx).geometry.threeD : readFigma3d(snapshot.node)
  )
}

function isMaskNode(snapshot: NodeSnapshot, ctx?: GetCodeCacheContext): boolean {
  if (ctx) return getNodeSemanticsCached(snapshot.node, ctx).isMask
  const node = snapshot.node as { isMask?: boolean }
  return node.isMask === true
}

function isVectorLikeLeaf(snapshot: NodeSnapshot): boolean {
  if (snapshot.assetKind === 'image') return false
  if (snapshot.assetKind === 'vector') return true
  return snapshot.type === 'RECTANGLE' || isVectorLikeNode(snapshot)
}

function hasVisiblePaints(node: SceneNode, kind: 'fills' | 'strokes'): boolean {
  if (!(kind in node)) return false
  const paints = (node as { fills?: unknown; strokes?: unknown })[kind]
  if (!Array.isArray(paints)) return false
  return paints.some((paint) => isRenderablePaint(paint))
}

function hasClipping(node: SceneNode): boolean {
  return 'clipsContent' in node && node.clipsContent === true
}
