import { isVisibleMediaPaint } from '@/mcp/media'
import { readFigma3d } from '@/utils/figma-3d'
import { isRenderablePaint, withPaintBindings } from '@/utils/figma-paint'

import type { GetCodeCacheContext, NodeSemanticSnapshot, PaintArrayState } from './types'

export function getNodeSemanticsCached(
  node: SceneNode,
  ctx: GetCodeCacheContext
): NodeSemanticSnapshot {
  ctx.checkpoint?.()
  const id = node.id
  const cached = ctx.nodeSemantics.get(id)
  if (cached) {
    if (ctx.metrics) ctx.metrics.nodeSemanticHits += 1
    return cached
  }

  if (ctx.metrics) ctx.metrics.nodeSemanticMisses += 1

  const snapshot = new CachedNodeSemantics(node)
  ctx.nodeSemantics.set(id, snapshot)
  return snapshot
}

// Share accessors across the tree without eagerly reading native properties.
class CachedNodeSemantics implements NodeSemanticSnapshot {
  readonly #node: SceneNode
  #paint?: NodeSemanticSnapshot['paint']
  #layout?: NodeSemanticSnapshot['layout']
  #geometry?: CachedGeometry
  #isMask?: boolean
  #bindings?: SceneNode['boundVariables'] | null
  #fills?: readonly Paint[] | null
  #strokes?: readonly Paint[] | null

  constructor(node: SceneNode) {
    this.#node = node
  }

  get paint() {
    return (this.#paint ??= readPaintSemantics(this.#node))
  }

  get layout() {
    return (this.#layout ??= readLayoutSemantics(this.#node))
  }

  get geometry() {
    return (this.#geometry ??= new CachedGeometry(this.#node))
  }

  get isMask() {
    return (this.#isMask ??= 'isMask' in this.#node && this.#node.isMask === true)
  }

  get boundVariables() {
    if (this.#bindings === undefined) this.#bindings = this.#node.boundVariables ?? null
    return this.#bindings ?? undefined
  }

  get fills() {
    if (this.#fills === undefined)
      this.#fills = boundPaints(this.paint.fillsState, this.boundVariables?.fills)
    return this.#fills
  }

  get strokes() {
    if (this.#strokes === undefined)
      this.#strokes = boundPaints(this.paint.strokesState, this.boundVariables?.strokes)
    return this.#strokes
  }
}

function readPaintSemantics(node: SceneNode): NodeSemanticSnapshot['paint'] {
  const fillsState = readPaintArrayState(node, 'fills')
  const strokesState = readPaintArrayState(node, 'strokes')
  return {
    fillsState,
    strokesState,
    fillStyleId: readStyleId(node, 'fillStyleId'),
    strokeStyleId: readStyleId(node, 'strokeStyleId'),
    hasVisibleFill: hasVisiblePaints(fillsState),
    hasVisibleStroke: hasVisiblePaints(strokesState),
    hasRenderableStroke: hasRenderableStrokes(node),
    hasMediaFill: hasMediaFill(fillsState),
    hasVisibleEffect: hasVisibleEffects(node)
  }
}

function readLayoutSemantics(node: SceneNode): NodeSemanticSnapshot['layout'] {
  return {
    layoutMode: readLayoutMode(node),
    clipsContent: 'clipsContent' in node && node.clipsContent === true,
    itemSpacing: readNumericLayoutValue(node, 'itemSpacing'),
    primaryAxisAlignItems: readStringLayoutValue(node, 'primaryAxisAlignItems'),
    counterAxisAlignItems: readStringLayoutValue(node, 'counterAxisAlignItems'),
    paddingTop: readNumericLayoutValue(node, 'paddingTop'),
    paddingRight: readNumericLayoutValue(node, 'paddingRight'),
    paddingBottom: readNumericLayoutValue(node, 'paddingBottom'),
    paddingLeft: readNumericLayoutValue(node, 'paddingLeft'),
    layoutSizingHorizontal: readLayoutSizing(node, 'layoutSizingHorizontal'),
    layoutSizingVertical: readLayoutSizing(node, 'layoutSizingVertical'),
    layoutAlign: readLayoutAlign(node),
    layoutPositioning: readLayoutPositioning(node)
  }
}

class CachedGeometry {
  readonly #node: SceneNode
  readonly threeD: NodeSemanticSnapshot['geometry']['threeD']
  #relativeTransform?: Transform | null
  #constraints?: Constraints | null

  constructor(node: SceneNode) {
    this.#node = node
    this.threeD = readFigma3d(node)
  }

  get relativeTransform() {
    if (this.#relativeTransform === undefined)
      this.#relativeTransform = readRelativeTransform(this.#node)
    return this.#relativeTransform
  }

  get constraints() {
    if (this.#constraints === undefined) this.#constraints = readConstraints(this.#node)
    return this.#constraints
  }
}

function boundPaints(
  state: PaintArrayState,
  bindings?: readonly VariableAlias[]
): readonly Paint[] | null {
  return state.kind === 'array' ? withPaintBindings(state.paints, bindings) : null
}

function readPaintArrayState(node: SceneNode, key: 'fills' | 'strokes'): PaintArrayState {
  if (!(key in node)) return { kind: 'missing' }

  const value = (node as { fills?: unknown; strokes?: unknown })[key]
  if (value == null) return { kind: 'missing' }
  if (!Array.isArray(value)) return { kind: 'unsupported', value }
  return { kind: 'array', paints: value }
}

function readStyleId(node: SceneNode, key: 'fillStyleId' | 'strokeStyleId'): string | null {
  if (!(key in node)) return null
  const value = (node as { fillStyleId?: unknown; strokeStyleId?: unknown })[key]
  return typeof value === 'string' && value.length > 0 ? value : null
}

function readLayoutMode(node: SceneNode): NodeSemanticSnapshot['layout']['layoutMode'] {
  if (!('layoutMode' in node)) return null
  return node.layoutMode ?? null
}

function readLayoutSizing(
  node: SceneNode,
  key: 'layoutSizingHorizontal' | 'layoutSizingVertical'
): NodeSemanticSnapshot['layout']['layoutSizingHorizontal'] {
  if (!(key in node)) return null
  const value = (node as { layoutSizingHorizontal?: string; layoutSizingVertical?: string })[key]
  return value === 'FIXED' || value === 'HUG' || value === 'FILL' ? value : null
}

function readNumericLayoutValue(
  node: SceneNode,
  key: 'itemSpacing' | 'paddingTop' | 'paddingRight' | 'paddingBottom' | 'paddingLeft'
): number | null {
  if (!(key in node)) return null
  const value = (node as unknown as Record<string, unknown>)[key]
  return typeof value === 'number' ? value : null
}

function readStringLayoutValue(
  node: SceneNode,
  key: 'primaryAxisAlignItems' | 'counterAxisAlignItems'
): string | null {
  if (!(key in node)) return null
  const value = (node as unknown as Record<string, unknown>)[key]
  return typeof value === 'string' ? value : null
}

function readLayoutAlign(node: SceneNode): string | null {
  if (!('layoutAlign' in node)) return null
  const value = node.layoutAlign
  return typeof value === 'string' ? value : null
}

function readLayoutPositioning(
  node: SceneNode
): NodeSemanticSnapshot['layout']['layoutPositioning'] {
  if (!('layoutPositioning' in node)) return null
  const value = node.layoutPositioning
  return value === 'AUTO' || value === 'ABSOLUTE' ? value : null
}

function readRelativeTransform(node: SceneNode): Transform | null {
  if (!('relativeTransform' in node)) return null
  const value = node.relativeTransform
  return Array.isArray(value) ? value : null
}

function readConstraints(node: SceneNode): Constraints | null {
  if (!('constraints' in node)) return null
  return node.constraints ?? null
}

function hasVisiblePaints(state: PaintArrayState): boolean {
  if (state.kind !== 'array') return false
  return state.paints.some(isRenderablePaint)
}

function hasMediaFill(state: PaintArrayState): boolean {
  if (state.kind !== 'array') return false
  return state.paints.some(isVisibleMediaPaint)
}

export function hasRenderableStrokes(node: SceneNode): boolean {
  const typed = node as {
    strokeWeight?: number | symbol
    strokeTopWeight?: number | symbol
    strokeRightWeight?: number | symbol
    strokeBottomWeight?: number | symbol
    strokeLeftWeight?: number | symbol
  }

  const uniform = typed.strokeWeight
  if (typeof uniform === 'number') return uniform > 0

  const perSide = [
    typed.strokeTopWeight,
    typed.strokeRightWeight,
    typed.strokeBottomWeight,
    typed.strokeLeftWeight
  ]
  const numeric = perSide.filter((value): value is number => typeof value === 'number')
  if (!numeric.length) return true
  return numeric.some((value) => value > 0)
}

export function hasVisibleEffects(node: SceneNode): boolean {
  if (!('effects' in node)) return false
  const effects = (node as { effects?: unknown }).effects
  if (effects == null) return false
  if (!Array.isArray(effects)) return true

  return effects.some((effect) => {
    if (!effect || typeof effect !== 'object') return false
    return !('visible' in effect) || effect.visible !== false
  })
}
