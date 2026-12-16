import type {
  CanvasFigmaLayoutGrid,
  CanvasPageSnapshot,
  GetStructureResult,
  OutlineNativeProperties
} from '@tempad-dev/shared'

import {
  MCP_NODE_READ_BUDGET_BYTES,
  buildGetStructureToolResult,
  measureToolResultBudgetBytes,
  utf8Bytes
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
    // Direct children follow the single root in breadth-first order.
    const count = candidate.truncated && compactRoots[0]?.children?.length
    const lastChild = roots.length === 1 && count ? physicalNodes[count] : undefined
    const anchor = depthLimit === 0 ? roots.at(-1) : lastChild
    const following = !page && !errors?.length && anchor ? followingChildren(roots, anchor) : []
    if (fitStructureResult(candidate, following, includeNative)) return candidate
    if (!outline.length) break
  }

  throw new Error(
    'Structure tool result exceeded the 64 KiB inline budget. Reduce selection or depth and retry.'
  )
}

// Only a contiguous run of direct children can continue a traversal.
function followingChildren(roots: SceneNode[], anchor: SceneNode): SceneNode[] {
  const parent = roots[0]!
  if (parent === anchor || !('children' in parent)) return []
  if (roots.length > 1 && anchor.parent?.id !== parent.id) return []
  const children = parent.children
  let index = children.indexOf(anchor)
  if (index < 0) index = children.findIndex((node) => node.id === anchor.id)
  if (index < 0) return []
  let previous = index
  for (let i = roots.length - 2; i > 0; i--) {
    do {
      previous--
    } while (previous >= 0 && !children[previous]!.visible)
    if (children[previous]?.id !== roots[i]!.id) return []
  }
  // Keep one extra ID for the smallest possible continuation after the next page.
  const following: SceneNode[] = []
  while (++index < children.length && following.length < STRUCTURE_NODE_LIMIT_STEPS[0]) {
    const child = children[index]!
    if (child.visible) following.push(child)
  }
  return following
}

function compactNode(
  node: Omit<StructureNode, 'children'>,
  index: number,
  authoringKey?: string,
  native?: OutlineNativeProperties
): StructureNode {
  return {
    id: sanitizeId(node.id, `node-${index}`),
    name: sanitizeName(node.name),
    type: sanitizeType(node.type),
    x: sanitizeNumber(node.x),
    y: sanitizeNumber(node.y),
    width: sanitizeNumber(node.width),
    height: sanitizeNumber(node.height),
    ...(authoringKey ? { authoringKey } : {}),
    ...(native ? { native } : {})
  }
}

function compactByNodeLimit(
  roots: StructureNode[],
  nodeLimit: number,
  authoringKeys: ReadonlyMap<string, string>,
  nativeById: ReadonlyMap<string, OutlineNativeProperties>
): StructureNode[] {
  let seen = 0

  const compactRoots: StructureNode[] = []
  const queue: Array<{ nodes: StructureNode[]; parent?: StructureNode }> = [{ nodes: roots }]
  for (let index = 0; index < queue.length && seen < nodeLimit; index += 1) {
    const { nodes, parent } = queue[index]!
    for (const node of nodes) {
      if (seen >= nodeLimit) break
      seen++
      const compact = compactNode(node, seen, authoringKeys.get(node.id), nativeById.get(node.id))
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

// The CLI encodes JSON as text inside a second JSON envelope. The outer
// quotes also cover the comma between array entries.
function entryBytes(value: string | StructureNode): number {
  return utf8Bytes(JSON.stringify(JSON.stringify(value)))
}

function resultBytes(payload: GetStructureResult): number {
  return measureToolResultBudgetBytes(buildGetStructureToolResult(payload))
}

function fitStructureResult(
  result: GetStructureResult,
  following: SceneNode[],
  native: boolean
): boolean {
  if (!following.length) return resultBytes(result) <= MCP_NODE_READ_BUDGET_BYTES

  const parent = result.roots[0]!
  const options: NonNullable<GetStructureResult['nextChildPage']>['options'] = {
    depth: 0,
    ...(native ? { native: true } : {})
  }
  const nodeIds = [parent.id, following[0]!.id]
  result.nextChildPage = { nodeIds, options }
  let remainingBytes = MCP_NODE_READ_BUDGET_BYTES - resultBytes(result)
  if (remainingBytes < 0) return false
  if (following.length === 1) return true

  // Budget each ID twice, once here and once with the next page's actual
  // geometry and native data. Stop before reading properties further ahead.
  const preview: StructureNode[] = [{ ...parent, children: undefined }]
  let previewBudget = MCP_NODE_READ_BUDGET_BYTES
  for (let i = 0; i < following.length && preview.length < STRUCTURE_NODE_LIMIT_STEPS[0]; i++) {
    const node = following[i]!
    const idBytes = entryBytes(node.id)
    if (i > 0) {
      remainingBytes -= idBytes
      if (remainingBytes < 0) break
      nodeIds.push(node.id)
    }
    const child = compactNode(
      node,
      i + 2,
      readOwnedNodeKey(node),
      native ? describeNativeProperties(node) : undefined
    )
    preview.push(child)
    previewBudget -= entryBytes(child) + idBytes
    if (previewBudget <= 0) break
  }
  // Check the full envelope including room for the next continuation.
  while (nodeIds.length > 2) {
    const more = following[nodeIds.length - 1]
    const size = resultBytes({
      roots: preview,
      ...(more ? { nextChildPage: { nodeIds: [parent.id, more.id], options } } : {})
    })
    if (size <= MCP_NODE_READ_BUDGET_BYTES) break
    nodeIds.length = Math.max(2, Math.floor((nodeIds.length * MCP_NODE_READ_BUDGET_BYTES) / size))
    preview.length = nodeIds.length
  }
  return true
}
