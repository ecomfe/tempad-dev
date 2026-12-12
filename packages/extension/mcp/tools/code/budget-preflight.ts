import { utf8Bytes } from '@tempad-dev/shared'

import { minimumDivBytes } from '@/utils/component'

import type { AssetPlan } from './assets/plan'
import type { VisibleTree } from './model'

import { formatTextLiteral } from './text/segments'

export function preflightGetCodeBudget(
  tree: VisibleTree,
  rootId: string,
  options: {
    maxResultBytes: number
    pluginEnabled: boolean
    unbounded: boolean
    getAssetPlan: () => AssetPlan
    checkpoint?: () => void
  }
): { kind: 'full' } | { kind: 'shell'; scannedDescendants: number } {
  const root = tree.nodes.get(rootId)
  if (
    options.unbounded ||
    options.pluginEnabled ||
    !root?.children.length ||
    root.node.type === 'TEXT' ||
    root.assetKind === 'vector'
  ) {
    return { kind: 'full' }
  }

  let textBytes = 0
  let vectorDepth = Infinity
  let scannedDescendants = 0
  for (const id of tree.order) {
    options.checkpoint?.()
    if (id === rootId) continue
    scannedDescendants += 1
    const snapshot = tree.nodes.get(id)
    if (!snapshot) continue
    // Preorder keeps the descendants of a native vector contiguous. Neither
    // its text nor a text mask is guaranteed to survive as markup.
    const depth = snapshot.depth ?? 0
    if (depth > vectorDepth) continue
    vectorDepth = snapshot.assetKind === 'vector' ? depth : Infinity
    const node = snapshot.node
    if (node.type !== 'TEXT' || node.isMask) continue
    // Without styled runs the renderer drops whitespace-only literals.
    const text = formatTextLiteral(node.characters)
    if (!text) continue
    // Each UTF-16 code unit costs at least one UTF-8 byte. Avoid allocating
    // an encoded copy of an arbitrarily large string just to prove overflow.
    if (text.length > options.maxResultBytes - textBytes)
      return { kind: 'shell', scannedDescendants }
    textBytes += utf8Bytes(text)
    if (textBytes > options.maxResultBytes) return { kind: 'shell', scannedDescendants }
  }

  // This bound only decides whether a second pass could prove overflow.
  // Never charge for a div that asset planning might collapse into one SVG.
  const { totalNodes, maxDepth } = tree.stats
  if (textBytes + totalNodes * minimumDivBytes(maxDepth, true) <= options.maxResultBytes) {
    return { kind: 'full' }
  }
  const { vectorRoots, skippedIds } = options.getAssetPlan()
  let bytes = textBytes
  for (const id of tree.order) {
    options.checkpoint?.()
    if (skippedIds.has(id) || vectorRoots.has(id)) continue
    const snapshot = tree.nodes.get(id)
    if (snapshot?.tag !== 'div' || snapshot.type === 'TEXT') continue
    bytes += minimumDivBytes(snapshot.depth ?? 0, snapshot.children.length > 0)
    if (bytes > options.maxResultBytes) return { kind: 'shell', scannedDescendants }
  }

  return { kind: 'full' }
}
