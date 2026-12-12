import type { OutlineNode } from '@tempad-dev/shared'

import { isVisibleMediaPaint } from '@/mcp/media'
import { CANVAS_NODE_KEY_NAME, readAuthoringKey } from '@/mcp/tools/canvas/identity'
import { hasCustomOrigin, hasFigma3d, readFigma3d } from '@/utils/figma-3d'
import { toPascalCase } from '@/utils/string'

const NODE_CAP = 2048
const NODE_TARGET = 1536

const VECTOR_LIKE_TYPES = new Set<SceneNode['type']>([
  'VECTOR',
  'BOOLEAN_OPERATION',
  'STAR',
  'LINE',
  'ELLIPSE',
  'POLYGON'
])

export function isVectorLikeNode(node: Pick<SceneNode, 'type'>): boolean {
  return VECTOR_LIKE_TYPES.has(node.type)
}

function getWrapperChild(node: SceneNode): SceneNode | undefined {
  if (
    !('children' in node) ||
    (node.type !== 'FRAME' && node.type !== 'GROUP') ||
    ('clipsContent' in node && node.clipsContent) ||
    node.isMask ||
    node.rotation ||
    node.opacity < 1 ||
    hasExplicitOverflow(node) ||
    hasExplicitAutoLayout(node) ||
    hasPadding(node)
  ) {
    return undefined
  }
  let found: SceneNode | undefined
  for (const child of node.children) {
    if (!child.visible) continue
    if (found) return undefined
    found = child
  }
  if (!found || hasVisibleSurface(node)) return
  // Keep addressable or transformed parents at every outline depth.
  if (readAuthoringKey(node, CANVAS_NODE_KEY_NAME)) return
  const spatial = readFigma3d(node)
  if (hasFigma3d(spatial) || (spatial.transformOrigin && hasCustomOrigin(spatial.transformOrigin)))
    return
  return found
}

export function getSemanticMarkup(node: SceneNode): {
  tag: string
  assetKind?: 'vector' | 'image'
} {
  if (node.type === 'TEXT') {
    return { tag: node.characters.includes('\n') ? 'p' : 'span' }
  }
  if (isVectorLikeNode(node)) return { tag: 'svg', assetKind: 'vector' }
  if (node.type === 'RECTANGLE') {
    const fills = node.fills
    if (Array.isArray(fills) && fills.some(isVisibleMediaPaint)) {
      return { tag: 'img', assetKind: 'image' }
    }
  }
  return { tag: 'div' }
}

function hasExplicitOverflow(node: SceneNode): boolean {
  if (!('overflowDirection' in node)) return false
  const dir = (node as { overflowDirection?: string }).overflowDirection
  return dir !== undefined && dir !== 'NONE'
}

function hasExplicitAutoLayout(node: SceneNode): boolean {
  const mode = 'layoutMode' in node && node.layoutMode
  return !!mode && mode !== 'NONE'
}

function hasVisibleSurface(node: SceneNode): boolean {
  for (const key of ['fills', 'strokes', 'effects'] as const) {
    const items = (node as Partial<GeometryMixin & BlendMixin>)[key]
    if (Array.isArray(items) && items.some((item) => item.visible !== false)) return true
  }
  return false
}

function hasPadding(node: SceneNode): boolean {
  const paddingKeys: Array<keyof BaseFrameMixin> = [
    'paddingTop',
    'paddingRight',
    'paddingBottom',
    'paddingLeft'
  ]
  return paddingKeys.some((key) => typeof (node as Partial<BaseFrameMixin>)[key] === 'number')
}

type ComponentPropertyValueLike =
  | { type: 'BOOLEAN'; value: boolean }
  | { type: 'TEXT'; value: string }
  | { type: 'VARIANT'; value: string }
  | { type: 'INSTANCE_SWAP'; value: string }
  | { type: string; value: unknown }

function getComponentProperties(
  node: InstanceNode
): Record<string, ComponentPropertyValueLike> | undefined {
  try {
    const { componentProperties: props } = node
    if (!props || typeof props !== 'object') {
      return undefined
    }
    return props as Record<string, ComponentPropertyValueLike>
  } catch {
    return undefined
  }
}

function summarizeComponentProperties(node: InstanceNode): string | undefined {
  const properties = getComponentProperties(node)
  if (!properties) {
    return undefined
  }

  const variants: string[] = []
  const others: string[] = []

  for (const [rawKey, prop] of Object.entries(properties)) {
    if (!prop) continue
    const key = rawKey.split('#')[0]

    switch (prop.type) {
      case 'BOOLEAN':
        others.push(`${key}=${prop.value ? 'on' : 'off'}`)
        break
      case 'TEXT':
        if (typeof prop.value === 'string' && prop.value.trim()) {
          others.push(`${key}=${prop.value}`)
        }
        break
      case 'VARIANT':
        if (typeof prop.value === 'string' && prop.value.trim()) {
          variants.push(`${key}=${prop.value}`)
        }
        break
      case 'INSTANCE_SWAP':
        // Skip instance swap for data-hint
        break
      default:
        break
    }
  }

  const entries = [...variants, ...others]
  return entries.length ? entries.map((e) => `[${e}]`).join('') : undefined
}

export function summarizeComponentHint(node: InstanceNode): string | undefined {
  const { mainComponent } = node
  const name =
    mainComponent?.parent?.type === 'COMPONENT_SET'
      ? mainComponent.parent.name
      : (mainComponent?.name ?? node.name)
  return name ? `${toPascalCase(name)}${summarizeComponentProperties(node) ?? ''}` : undefined
}

export function suggestDepthLimit(
  roots: SceneNode[],
  checkpoint?: () => void,
  nodeLimit?: number
): number | undefined {
  let visibleCount = 0
  let targetDepth: number | undefined
  // Keep parents, not native child arrays. An overflowing level never needs
  // to read the next level, even for siblings visited before the cutoff.
  let level: Array<Pick<ChildrenMixin, 'children'>> = [{ children: roots }]

  for (let depth = 0; level.length; depth += 1) {
    const nextLevel: typeof level = []
    for (const source of level) {
      checkpoint?.()
      for (const node of source.children) {
        checkpoint?.()
        if (!node.visible) continue
        visibleCount += 1
        // A work budget must exclude the overflowing level, not cut through its siblings.
        if (nodeLimit !== undefined && visibleCount > nodeLimit) return Math.max(0, depth - 1)
        if (visibleCount === NODE_TARGET + 1) targetDepth = depth
        if (nodeLimit === undefined && visibleCount === NODE_CAP + 1) return targetDepth
        if ('children' in node) nextLevel.push(node)
      }
    }
    level = nextLevel
  }
  checkpoint?.()
  return undefined
}

export function buildBoundedStructureOutline(
  roots: SceneNode[],
  depthLimit: number | undefined,
  nodeLimit: number
): { roots: OutlineNode[]; physicalNodes: SceneNode[]; observedNodes: number } {
  const effectiveDepthLimit = depthLimit ?? suggestDepthLimit(roots)
  let observedNodes = 0
  const outlineRoots: OutlineNode[] = []
  const physicalNodes: SceneNode[] = []

  // Visit exact roots first, then descendants by level. Lazy child reads keep
  // wide trees bounded without letting the first subtree displace later roots.
  let level: Array<{ source: Pick<ChildrenMixin, 'children'>; parent?: OutlineNode }> = [
    { source: { children: roots } }
  ]
  for (let depth = 0; level.length && observedNodes <= nodeLimit; depth += 1) {
    const nextLevel: typeof level = []
    const capped = effectiveDepthLimit !== undefined && depth >= effectiveDepthLimit
    for (const { source, parent } of level) {
      for (let node of source.children) {
        if (!node.visible) continue
        observedNodes += 1
        if (observedNodes > nodeLimit) break
        if (depth > 0 && !capped) {
          let child: SceneNode | undefined
          while ((child = getWrapperChild(node))) node = child
        }
        physicalNodes.push(node)
        const outline: OutlineNode = {
          id: node.id,
          name: node.name,
          type: node.type,
          x: node.x,
          y: node.y,
          width: node.width,
          height: node.height
        }
        if (parent) (parent.children ??= []).push(outline)
        else outlineRoots.push(outline)
        if (!capped && 'children' in node) nextLevel.push({ source: node, parent: outline })
      }
      if (observedNodes > nodeLimit) break
    }
    level = nextLevel
  }
  return { roots: outlineRoots, physicalNodes, observedNodes }
}
