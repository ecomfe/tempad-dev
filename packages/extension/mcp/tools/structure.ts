import type {
  CanvasFigmaLayoutGrid,
  CanvasPageSnapshot,
  GetStructureResult,
  OutlineNativeProperties
} from '@tempad-dev/shared'

import {
  MCP_NODE_READ_BUDGET_BYTES,
  buildGetStructureToolResult,
  measureToolResultBudgetBytes
} from '@tempad-dev/shared'

import { buildBoundedStructureOutline } from '@/mcp/semantic-tree'
import { hasCustomOrigin, readFigma3d } from '@/utils/figma-3d'

import { readOwnedNodeKey } from './canvas/identity'

const STRUCTURE_NODE_LIMIT_STEPS = [240, 180, 140, 100, 70, 50] as const
// Keep at least the parent and one child when instance IDs are long.
const CHILD_PAGE_LIMITS = [...STRUCTURE_NODE_LIMIT_STEPS, 25, 10, 5, 2] as const
const STRUCTURE_MAX_NAME_CHARS = 48
const STRUCTURE_COORD_PRECISION = 10

type StructureNode = GetStructureResult['roots'][number]

export function handleGetStructure(
  roots: SceneNode[],
  depthLimit?: number,
  includeNative = false,
  page?: CanvasPageSnapshot,
  errors?: GetStructureResult['errors']
): GetStructureResult {
  const {
    roots: outline,
    physicalNodes,
    observedNodes
  } = buildBoundedStructureOutline(roots, depthLimit, STRUCTURE_NODE_LIMIT_STEPS[0])
  const { authoringKeys, nativeById } = collectStructureMetadata(physicalNodes, includeNative)

  const limits =
    !page && (roots.length === 1 || depthLimit === 0)
      ? CHILD_PAGE_LIMITS
      : STRUCTURE_NODE_LIMIT_STEPS
  for (const nodeLimit of limits) {
    const compactRoots = compactByNodeLimit(outline, nodeLimit, authoringKeys, nativeById)
    const included = new Set(compactRoots.map(({ id }) => id))
    const remainingNodeIds = roots
      .filter((node) => node.visible && !included.has(node.id))
      .map((node) => node.id)
    const candidate: GetStructureResult = {
      roots: compactRoots,
      ...(page ? { page } : {}),
      ...(errors?.length ? { errors } : {}),
      ...(remainingNodeIds.length ? { remainingNodeIds } : {}),
      ...(observedNodes > nodeLimit ? { truncated: true } : {})
    }
    if (!page && !errors?.length) {
      const count = candidate.truncated && compactRoots[0]?.children?.length
      // Direct children follow the single root in breadth-first order.
      const lastChild = roots.length === 1 && count ? physicalNodes[count] : undefined
      const next = nextChildPage(
        roots,
        depthLimit === 0 ? roots.at(-1) : lastChild,
        includeNative,
        nodeLimit
      )
      if (next) candidate.nextChildPage = next
    }
    if (fitStructureResult(candidate, depthLimit)) return candidate
    if (!outline.length) break
  }

  throw new Error(
    'Structure tool result exceeded the 64 KiB inline budget. Reduce selection or depth and retry.'
  )
}

// Continue with an ordinary exact-root read. Keeping the parent first bounds
// discovery to the requested subtree, even when the selection changes.
function nextChildPage(
  roots: SceneNode[],
  anchor: SceneNode | undefined,
  native: boolean,
  limit: number
): GetStructureResult['nextChildPage'] {
  const parent = roots[0]
  if (!parent || !anchor || anchor === parent || !('children' in parent)) return
  if (roots.length > 1) {
    if (roots.some((node) => node !== parent && node.parent?.id !== parent.id)) return
    // A shorter page need not cap all subsequent pages.
    limit = Math.min(limit, 1 + 2 * (roots.length - 1))
  }
  const children = parent.children
  let index = children.indexOf(anchor)
  if (index < 0) index = children.findIndex((node) => node.id === anchor.id)
  if (index < 0) return
  const nodeIds = [parent.id]
  while (++index < children.length && nodeIds.length < limit) {
    const child = children[index]!
    if (child.visible) nodeIds.push(child.id)
  }
  if (nodeIds.length > 1)
    return { nodeIds, options: { depth: 0, ...(native ? { native: true } : {}) } }
}

function compactByNodeLimit(
  roots: StructureNode[],
  nodeLimit: number,
  authoringKeys: ReadonlyMap<string, string>,
  nativeById: ReadonlyMap<string, OutlineNativeProperties>
): StructureNode[] {
  let seen = 0

  const compactNode = (node: StructureNode): StructureNode => {
    seen += 1
    const authoringKey = authoringKeys.get(node.id)
    const native = nativeById.get(node.id)

    const compact: StructureNode = {
      id: sanitizeId(node.id, `node-${seen}`),
      name: sanitizeName(node.name),
      type: sanitizeType(node.type),
      x: sanitizeNumber(node.x),
      y: sanitizeNumber(node.y),
      width: sanitizeNumber(node.width),
      height: sanitizeNumber(node.height),
      ...(authoringKey ? { authoringKey } : {}),
      ...(native ? { native } : {})
    }

    return compact
  }

  const compactRoots: StructureNode[] = []
  const queue: Array<{ nodes: StructureNode[]; parent?: StructureNode }> = [{ nodes: roots }]
  for (let index = 0; index < queue.length && seen < nodeLimit; index += 1) {
    const { nodes, parent } = queue[index]!
    for (const node of nodes) {
      if (seen >= nodeLimit) break
      const compact = compactNode(node)
      if (parent) (parent.children ??= []).push(compact)
      else compactRoots.push(compact)
      if (node.children?.length) queue.push({ nodes: node.children, parent: compact })
    }
  }
  return compactRoots
}

function collectStructureMetadata(
  physicalNodes: SceneNode[],
  includeNative: boolean
): {
  authoringKeys: Map<string, string>
  nativeById: Map<string, OutlineNativeProperties>
} {
  const authoringKeys = new Map<string, string>()
  const nativeById = new Map<string, OutlineNativeProperties>()
  for (const node of physicalNodes) {
    const key = readOwnedNodeKey(node)
    if (key) authoringKeys.set(node.id, key)

    if (includeNative) {
      const native = describeNativeProperties(node)
      if (native) nativeById.set(node.id, native)
    }
  }

  return { authoringKeys, nativeById }
}

function describeNativeProperties(node: SceneNode): OutlineNativeProperties | undefined {
  const native: OutlineNativeProperties = {}
  const { transform3d, transformOrigin, scene3d } = readFigma3d(node)
  if (transform3d && transform3d.type !== 'NONE') native.transform3d = transform3d
  if (transformOrigin && hasCustomOrigin(transformOrigin)) native.transformOrigin = transformOrigin
  if (scene3d && (scene3d.perspective !== -1 || scene3d.preserve3d || scene3d.visible === false))
    native.scene3d = scene3d

  if ('isMask' in node && node.isMask && 'maskType' in node) {
    native.mask = node.maskType
  }

  if ('fills' in node && Array.isArray(node.fills)) {
    const imageFills = node.fills
      .filter((fill): fill is ImagePaint => fill.type === 'IMAGE')
      .map((fill) => ({
        imageHash: fill.imageHash,
        scaleMode: fill.scaleMode,
        visible: fill.visible ?? true,
        opacity: fill.opacity ?? 1
      }))
    if (imageFills.length) native.imageFills = imageFills
  }

  if ('layoutGrids' in node && Array.isArray(node.layoutGrids) && node.layoutGrids.length) {
    native.layoutGrids = node.layoutGrids.map(describeLayoutGrid)
  }

  if ('guides' in node && Array.isArray(node.guides) && node.guides.length) {
    native.guides = node.guides.map(({ axis, offset }) => ({ axis, offset }))
  }

  return Object.keys(native).length ? native : undefined
}

function describeLayoutGrid(grid: LayoutGrid): CanvasFigmaLayoutGrid {
  const { boundVariables, ...fields } = grid
  const variableEntries = Object.entries(boundVariables ?? {}).flatMap(([field, variable]) =>
    variable ? [[field, { id: variable.id }] as const] : []
  )
  const variables = variableEntries.length ? Object.fromEntries(variableEntries) : undefined

  return {
    ...fields,
    ...(grid.pattern === 'GRID'
      ? {}
      : {
          count: grid.count === Infinity ? ('AUTO' as const) : grid.count
        }),
    ...(variables ? { variables } : {})
  } as CanvasFigmaLayoutGrid
}

function sanitizeName(value: unknown): string {
  if (typeof value !== 'string') return ''
  const normalized = value.replace(/\s+/g, ' ').trim()
  if (!normalized) return ''
  if (normalized.length <= STRUCTURE_MAX_NAME_CHARS) return normalized
  return `${normalized.slice(0, Math.max(0, STRUCTURE_MAX_NAME_CHARS - 3))}...`
}

function sanitizeId(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback
  const trimmed = value.trim()
  return trimmed || fallback
}

function sanitizeType(value: unknown): string {
  if (typeof value !== 'string') return 'UNKNOWN'
  const trimmed = value.trim()
  return trimmed || 'UNKNOWN'
}

function sanitizeNumber(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0
  return Math.round(value * STRUCTURE_COORD_PRECISION) / STRUCTURE_COORD_PRECISION
}

function fitStructureResult(result: GetStructureResult, depth: number | undefined): boolean {
  // Instance paths may be much longer than the IDs on the previous page.
  // Shorten the next request before deferring roots already requested by ID.
  const nextIds = depth === 0 ? result.nextChildPage?.nodeIds : undefined
  while (
    measureToolResultBudgetBytes(buildGetStructureToolResult(result)) > MCP_NODE_READ_BUDGET_BYTES
  ) {
    if (!nextIds || nextIds.length <= 2) return false
    nextIds.length = 1 + Math.floor(nextIds.length / 2)
  }
  return true
}
