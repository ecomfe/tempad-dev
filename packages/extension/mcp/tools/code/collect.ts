import type { AssetDescriptor, GetCodeWarning } from '@tempad-dev/shared'

import type { CodegenConfig } from '@/utils/codegen'

import { preprocessCssValue, stripFallback } from '@/utils/css'
import { applyFigma3dStyles, hasCss3dTransform } from '@/utils/figma-3d'
import { resolveStylesFromNodeData } from '@/utils/figma-style/style-resolver'
import { logger } from '@/utils/log'
import { toDecimalPlace } from '@/utils/number'
import { formatNodeStyleForMcp } from '@/utils/variable-output'

import type { GetCodeCacheContext } from './cache'
import type { CollectedData, NodeSnapshot, VisibleTree } from './model'

import { hasMediaFills, replaceMediaUrlsWithAssets } from './assets'
import { getNodeSemanticsCached, getPaintsFromState, getRawCssCached } from './cache'
import {
  getLayoutParent,
  hasClippedOverflow,
  isFlowGroup,
  isGroupLayoutBox,
  resolveParentLayoutMode
} from './layout-parent'
import { preprocessStyles, stripInertShadows } from './styles'
import { REQUESTED_SEGMENT_FIELDS } from './text/types'

const CSS_READ_WINDOW = 4

// Keep the root independent for shell retries. Only native reads overlap. The
// consumer still derives styles, registers assets and reports errors in order.
function* readStyles(
  tree: VisibleTree,
  cache: GetCodeCacheContext,
  skipIds: Set<string> | undefined,
  textSegments: CollectedData['textSegments'],
  assertActive: () => void
) {
  const pending: { snapshot: NodeSnapshot; raw: Promise<Record<string, string>> }[] = []
  for (const id of tree.order) {
    assertActive()
    if (skipIds?.has(id)) continue
    const snapshot = tree.nodes.get(id)
    if (!snapshot) continue
    if (!snapshot.parentId) {
      yield* pending
      pending.length = 0
      assertActive()
    }
    const { node } = snapshot
    if (node.type === 'TEXT') {
      textSegments.set(id, collectTextSegments(node))
      assertActive()
    }
    const raw = getRawCssCached(node, cache)
    if (!snapshot.parentId) {
      yield { snapshot, raw }
      continue
    }
    // A later read may reject before its turn or after the consumer times out.
    void raw.catch(() => {})
    pending.push({ snapshot, raw })
    if (pending.length === CSS_READ_WINDOW) yield pending.shift()!
  }
  yield* pending
}

export async function collectNodeData(
  tree: VisibleTree,
  config: CodegenConfig,
  assetRegistry: Map<string, AssetDescriptor>,
  cache: GetCodeCacheContext,
  skipIds?: Set<string>,
  nodeVariableIds?: ReadonlyMap<string, ReadonlySet<string>>,
  vectorRoots?: ReadonlySet<string>,
  checkpoint?: () => void
): Promise<CollectedData> {
  const styles = new Map<string, Record<string, string>>()
  const textSegments = new Map<string, StyledTextSegment[] | null>()
  const videoPreviewAssetHashes = new Set<string>()
  const rootVideoPreviewAssetHashes = new Set<string>()
  const rootIds = new Set(tree.rootIds)
  const threeDWarnings = new Map<string, GetCodeWarning>()
  const assertActive = () => {
    cache.signal?.throwIfAborted()
    checkpoint?.()
  }

  for (const { snapshot, raw } of readStyles(tree, cache, skipIds, textSegments, assertActive)) {
    const { node, id } = snapshot
    try {
      // Root-specific preprocessing must never mutate the shared raw read.
      let css = { ...(await raw) }
      assertActive()
      css = await resolveStylesFromNodeData(
        css,
        createNodePaintStyleInput(snapshot, cache),
        cache.readers
      )
      assertActive()
      css = formatNodeStyleForMcp(css, node, cache.readers, nodeVariableIds?.get(id))
      const parent = snapshot.parentId ? tree.nodes.get(snapshot.parentId) : undefined

      const semantics = getNodeSemanticsCached(node, cache)
      if (hasClippedOverflow(node, cache)) {
        // getCSSAsync also emits the inferred flex layout. Restore the native
        // clipping box before normal style processing and child positioning.
        for (const key of Object.keys(css)) {
          if (
            /^(display$|flex-direction$|flex-wrap$|align-items$|align-content$|justify-content$|gap$|row-gap$|column-gap$|padding)/.test(
              key
            )
          )
            delete css[key]
        }
        css.width = `${snapshot.bounds.width}px`
        css.height = `${snapshot.bounds.height}px`
      }

      let processed = preprocessStyles(preprocessRawStyle(css), node, parent?.node, cache)
      const isStructuralGroup =
        (node.type === 'GROUP' || node.type === 'BOOLEAN_OPERATION') && !vectorRoots?.has(id)
      const groupBox = isStructuralGroup && isGroupLayoutBox(tree, snapshot)
      const flowGroup = groupBox && isFlowGroup(tree, snapshot)
      if (groupBox) {
        if (flowGroup) processed.position = 'relative'
        processed.width = `${snapshot.bounds.width}px`
        processed.height = `${snapshot.bounds.height}px`
      }
      if (parent && (!isStructuralGroup || (groupBox && !flowGroup))) {
        processed = positionChild(processed, snapshot, tree, cache)
      }

      assertActive()
      if (hasMediaFills(node, cache)) {
        const nodeVideoPreviewAssetHashes = new Set<string>()
        processed = await replaceMediaUrlsWithAssets(processed, node, config, assetRegistry, {
          cache,
          videoPreviewAssetHashes: nodeVideoPreviewAssetHashes,
          assertActive
        })
        assertActive()
        for (const hash of nodeVideoPreviewAssetHashes) {
          videoPreviewAssetHashes.add(hash)
          if (rootIds.has(id)) rootVideoPreviewAssetHashes.add(hash)
        }
      }

      stripInertShadows(processed, node, cache)
      const threeD = semantics.geometry.threeD
      if (!vectorRoots?.has(id)) {
        processed = applyFigma3dStyles(processed, threeD, semantics.geometry.relativeTransform)
      }
      const transform = threeD.transform3d
      if (
        transform &&
        transform.type !== 'NONE' &&
        transform.visible !== false &&
        threeDWarnings.size < 3
      ) {
        if (vectorRoots?.has(id)) {
          threeDWarnings.set(id, {
            type: '3d-transform',
            message: `3D vector "${id}" uses a native SVG snapshot; its 3D transform is not applied again in CSS. Inspect its screenshot for fidelity.`
          })
        } else if (transform.type === 'FREEFORM' && !hasCss3dTransform(processed)) {
          threeDWarnings.set(id, {
            type: '3d-transform',
            message: `Imported FREEFORM transform on "${id}" has no native CSS matrix. The Plugin API cannot reconstruct it; inspect get_structure with options.native and a screenshot.`
          })
        }
      }
      styles.set(id, processed)
    } catch (error) {
      assertActive()
      logger.warn('Failed to process node styles:', error)
    }
  }

  return {
    ...(threeDWarnings.size ? { threeDWarnings } : {}),
    nodes: tree.nodes,
    rootVideoPreviewAssetHashes,
    styles,
    textSegments,
    videoPreviewAssetHashes
  }
}

function preprocessRawStyle(style: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(style)) {
    if (value == null) continue
    let next = preprocessCssValue(String(value))
    next = stripFallback(next)
    out[key] = next
  }
  return out
}

function collectTextSegments(node: TextNode): StyledTextSegment[] | null {
  try {
    if (typeof node.getStyledTextSegments !== 'function') return null
    const segments = node.getStyledTextSegments(REQUESTED_SEGMENT_FIELDS)
    return Array.isArray(segments) ? segments : null
  } catch (error) {
    logger.warn('Failed to read styled text segments:', error)
    return null
  }
}

const DEFAULT_CONSTRAINTS: Constraints = { horizontal: 'MIN', vertical: 'MIN' }

function positionChild(
  style: Record<string, string>,
  node: NodeSnapshot,
  tree: VisibleTree,
  cache: GetCodeCacheContext
): Record<string, string> {
  const parentSnapshot = getLayoutParent(tree, node)
  if (!parentSnapshot) return style
  const currentSemantics = getNodeSemanticsCached(node.node, cache)
  const parentLayoutMode = resolveParentLayoutMode(parentSnapshot.node, cache)
  if (parentLayoutMode && currentSemantics.layout.layoutPositioning !== 'ABSOLUTE') return style

  const parentWidth = toDecimalPlace(parentSnapshot.bounds.width)
  const parentHeight = toDecimalPlace(parentSnapshot.bounds.height)

  if (!parentWidth || !parentHeight) return style

  const transform = currentSemantics.geometry.relativeTransform
  if (!transform || transform.length < 2 || transform[0].length < 3 || transform[1].length < 3) {
    return style
  }

  const result: Record<string, string> = { ...style, position: 'absolute' }
  if (parentLayoutMode) {
    if (!result.left && !result.right) result.left = `${toDecimalPlace(transform[0][2])}px`
    if (!result.top && !result.bottom) result.top = `${toDecimalPlace(transform[1][2])}px`
    return result
  }

  const origin = parentSnapshot.type === 'GROUP' ? parentSnapshot.bounds : undefined
  const left = toDecimalPlace(transform[0][2] - (origin?.x ?? 0))
  const top = toDecimalPlace(transform[1][2] - (origin?.y ?? 0))
  const { horizontal, vertical } = currentSemantics.geometry.constraints ?? DEFAULT_CONSTRAINTS
  applyConstraint(result, 'left', horizontal, left, node.bounds.width, parentWidth)
  applyConstraint(result, 'top', vertical, top, node.bounds.height, parentHeight)
  return result
}

function applyConstraint(
  style: Record<string, string>,
  start: 'left' | 'top',
  constraint: ConstraintType,
  offset: number,
  size: number,
  parentSize: number
): void {
  const end = start === 'left' ? 'right' : 'bottom'
  const length = toDecimalPlace(size)
  const remaining = toDecimalPlace(parentSize - length - offset)
  switch (constraint) {
    case 'MIN':
      style[start] = `${offset}px`
      break
    case 'MAX':
      style[end] = `${remaining}px`
      break
    case 'CENTER': {
      // Preserve the rounding of half-pixel offsets in generated CSS.
      const center = length / 2 + (parentSize / 2 - length / 2 - offset)
      style[start] = `calc(50% - ${toDecimalPlace(center)}px)`
      break
    }
    case 'STRETCH':
      style[start] = `${offset}px`
      style[end] = `${remaining}px`
      break
    case 'SCALE':
      style[start] = `${toDecimalPlace((offset / parentSize) * 100)}%`
      style[end] = `${toDecimalPlace((remaining / parentSize) * 100)}%`
      break
    default:
      if (!style[start] && !style[end]) style[start] = `${offset}px`
  }
}

function createNodePaintStyleInput(snapshot: NodeSnapshot, cache: GetCodeCacheContext) {
  const semantics = getNodeSemanticsCached(snapshot.node, cache)
  const width = snapshot.bounds.width
  const height = snapshot.bounds.height

  return {
    fillStyleId: semantics.paint.fillStyleId,
    strokeStyleId: semantics.paint.strokeStyleId,
    fills: getPaintsFromState(semantics.paint.fillsState),
    strokes: getPaintsFromState(semantics.paint.strokesState),
    dimensions:
      Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0
        ? { width, height }
        : undefined
  }
}
