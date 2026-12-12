import { isVectorLikeNode } from '@/mcp/semantic-tree'
import { toDecimalPlace } from '@/utils/number'

import type { GetCodeCacheContext } from '../cache'
import type { LayoutBounds, StyleMap } from './types'

export function applyOverflowStyles(style: StyleMap, node?: SceneNode): StyleMap {
  if (!node || isVectorLikeNode(node)) return style

  const dir = 'overflowDirection' in node ? node.overflowDirection : undefined
  if (dir === 'BOTH') {
    style.overflow ||= 'auto'
    return style
  }
  // A full-size child can paint across a rounded corner or cast a shadow outside its box.
  const clip = clipsChildren(node)

  // Explicit scrolling takes precedence over clipping on that axis.
  if (dir === 'HORIZONTAL') {
    style['overflow-x'] ||= 'auto'
    if (clip) style['overflow-y'] ||= 'hidden'
  } else if (dir === 'VERTICAL') {
    style['overflow-y'] ||= 'auto'
    if (clip) style['overflow-x'] ||= 'hidden'
  } else if (clip) {
    style.overflow ||= 'hidden'
  }
  return style
}

type OverflowInfo = { x: boolean; y: boolean }

// Each transformed edge contributes independently to an axis. The minimum
// corner includes just the negative contributions, the maximum the positive.
function axisMin(u: number, v: number, offset: number): number {
  return Math.min(0, u) + Math.min(0, v) + offset
}

function axisMax(u: number, v: number, offset: number): number {
  return Math.max(0, u) + Math.max(0, v) + offset
}

function axisOverflows(u: number, v: number, offset: number, size: number): boolean {
  return axisMin(u, v, offset) < -0.5 || axisMax(u, v, offset) > size + 0.5
}

export function getChildOverflow(
  node: SceneNode,
  cache?: GetCodeCacheContext,
  checkpoint = cache?.checkpoint
): OverflowInfo {
  checkpoint?.()
  const cached = cache?.childOverflow.get(node)
  if (cached) return cached
  const overflow = hasClipsContent(node)
    ? computeChildOverflow(node, checkpoint)
    : { x: false, y: false }
  cache?.childOverflow.set(node, overflow)
  return overflow
}

export function computeChildOverflow(node: SceneNode, checkpoint?: () => void): OverflowInfo {
  checkpoint?.()
  const none = { x: false, y: false }
  if (!('children' in node)) return none
  const children = node.children
  if (!Array.isArray(children)) return none
  const width = node.width
  const height = node.height
  if (Number.isFinite(width) && Number.isFinite(height)) {
    const overflow = { x: false, y: false }
    for (const child of children) {
      checkpoint?.()
      if (!child.visible) continue
      const transform = child.relativeTransform
      if (!transform) return computeBoundsOverflow(node, children, checkpoint)
      // A later missing transform still selects the bounds fallback for every
      // child; only geometry work can stop until that choice is established.
      if (overflow.x && overflow.y) continue
      const [[a, c, x], [b, d, y]] = transform
      const w = child.width
      const h = child.height
      overflow.x ||= axisOverflows(a * w, c * h, x, width)
      overflow.y ||= axisOverflows(b * w, d * h, y, height)
    }
    checkpoint?.()
    return overflow
  }

  return computeBoundsOverflow(node, children, checkpoint)
}

function computeBoundsOverflow(
  node: SceneNode,
  children: readonly SceneNode[],
  checkpoint?: () => void
): OverflowInfo {
  checkpoint?.()
  const none = { x: false, y: false }
  const parentBounds = getLayoutBounds(node)
  if (!parentBounds) return none
  if (parentBounds.width === 0 || parentBounds.height === 0) return none

  const { x: px, y: py, width: pw, height: ph } = parentBounds
  const tol = 0.5 // guard against minor float noise
  const minX = px - tol
  const minY = py - tol
  const maxX = px + pw + tol
  const maxY = py + ph + tol

  let overflowX = false
  let overflowY = false

  for (const child of children) {
    checkpoint?.()
    if (!child.visible) continue
    const bounds = getLayoutBounds(child)
    if (!bounds) continue
    const cx1 = bounds.x
    const cy1 = bounds.y
    const cx2 = bounds.x + bounds.width
    const cy2 = bounds.y + bounds.height
    if (cx1 < minX || cx2 > maxX) overflowX = true
    if (cy1 < minY || cy2 > maxY) overflowY = true
    if (overflowX && overflowY) break
  }

  checkpoint?.()
  return { x: overflowX, y: overflowY }
}

function getLayoutBounds(node: SceneNode): LayoutBounds | null {
  const bbox = 'absoluteBoundingBox' in node ? node.absoluteBoundingBox : null
  if (bbox) {
    const { x, y, width, height } = bbox
    if (isFinite(x) && isFinite(y) && isFinite(width) && isFinite(height)) {
      return {
        x: toDecimalPlace(x),
        y: toDecimalPlace(y),
        width: toDecimalPlace(width),
        height: toDecimalPlace(height)
      }
    }
  }

  const transform = 'absoluteTransform' in node ? node.absoluteTransform : null
  if (transform && transform.length >= 2) {
    if ('width' in node && 'height' in node) {
      const width = node.width
      const height = node.height
      const [[a, c, x], [b, d, y]] = transform
      const minX = axisMin(a * width, c * height, x)
      const maxX = axisMax(a * width, c * height, x)
      const minY = axisMin(b * width, d * height, y)
      const maxY = axisMax(b * width, d * height, y)
      return {
        x: toDecimalPlace(minX),
        y: toDecimalPlace(minY),
        width: toDecimalPlace(maxX - minX),
        height: toDecimalPlace(maxY - minY)
      }
    }
  }

  return null
}

function clipsChildren(node: SceneNode): boolean {
  if (!hasClipsContent(node) || !('children' in node) || !node.children.length) return false
  const { width, height } = node
  if (Number.isFinite(width) && Number.isFinite(height)) return width > 0 && height > 0
  const bounds = getLayoutBounds(node)
  return !!bounds && bounds.width > 0 && bounds.height > 0
}

function hasClipsContent(node: SceneNode): boolean {
  return 'clipsContent' in node && node.clipsContent === true
}
