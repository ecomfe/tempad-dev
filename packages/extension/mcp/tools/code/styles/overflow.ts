import { isVectorLikeNode } from '@/mcp/semantic-tree'
import { toDecimalPlace } from '@/utils/number'

import type { GetCodeCacheContext } from '../cache'
import type { LayoutBounds, OverflowDirection, StyleMap } from './types'

export function applyOverflowStyles(
  style: StyleMap,
  node?: SceneNode,
  cache?: GetCodeCacheContext
): StyleMap {
  if (!node || !('overflowDirection' in node)) return style
  if (isVectorLikeNode(node)) return style

  const dir = getOverflowDirection(node)
  const overflow = getChildOverflow(node, cache)

  // Explicit scrolling takes precedence over clipping on that axis.
  if (dir === 'HORIZONTAL') {
    style['overflow-x'] ||= 'auto'
    if (overflow.y) style['overflow-y'] ||= 'hidden'
  } else if (dir === 'VERTICAL') {
    style['overflow-y'] ||= 'auto'
    if (overflow.x) style['overflow-x'] ||= 'hidden'
  } else if (dir === 'BOTH') {
    style.overflow ||= 'auto'
  } else if (overflow.x || overflow.y) {
    style.overflow ||= 'hidden'
  }
  return style
}

type OverflowInfo = { x: boolean; y: boolean }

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
      for (const [u, v] of [
        [0, 0],
        [child.width, 0],
        [0, child.height],
        [child.width, child.height]
      ]) {
        const left = a * u + c * v + x
        const top = b * u + d * v + y
        overflow.x ||= left < -0.5 || left > width + 0.5
        overflow.y ||= top < -0.5 || top > height + 0.5
      }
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
      const points = [
        applyTransform(transform, 0, 0),
        applyTransform(transform, width, 0),
        applyTransform(transform, 0, height),
        applyTransform(transform, width, height)
      ]
      const xs = points.map((p) => p[0])
      const ys = points.map((p) => p[1])
      const minX = Math.min(...xs)
      const maxX = Math.max(...xs)
      const minY = Math.min(...ys)
      const maxY = Math.max(...ys)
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

function getOverflowDirection(
  node: SceneNode & { overflowDirection: unknown }
): OverflowDirection | undefined {
  const direction = node.overflowDirection
  if (
    direction === 'NONE' ||
    direction === 'HORIZONTAL' ||
    direction === 'VERTICAL' ||
    direction === 'BOTH'
  ) {
    return direction
  }
  return undefined
}

function hasClipsContent(node: SceneNode): boolean {
  return 'clipsContent' in node && node.clipsContent === true
}

function applyTransform(transform: Transform, x: number, y: number): [number, number] {
  const [[a, c, e], [b, d, f]] = transform
  return [a * x + c * y + e, b * x + d * y + f]
}
