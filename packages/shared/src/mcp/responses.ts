import type {
  ApplyCanvasResult,
  GetCodeReadResult,
  GetDesignSystemResult,
  GetScreenshotResult,
  GetScreenshotReadResult,
  GetStructureResult,
  UploadAssetResult,
  NodeReadBatchResult
} from './tools'

const ENCODER = new TextEncoder()

export type ToolResponseContentBlock = {
  type: string
  text?: string
  uri?: string
  name?: string
  description?: string
  mimeType?: string
  size?: number
}

export type ToolResponseLike = {
  content?: ToolResponseContentBlock[]
  structuredContent?: unknown
  isError?: boolean
  _meta?: Record<string, unknown>
}

export function utf8Bytes(value: unknown): number {
  const serialized =
    typeof value === 'string' ? value : (JSON.stringify(value, null, 0) ?? 'undefined')
  return ENCODER.encode(serialized).length
}

export function measureCallToolResultBytes(result: ToolResponseLike): number {
  return utf8Bytes(result)
}

// These notices are part of the released Hub contract, including on older Hubs.
export const PENDING_CANVAS_NOTICE =
  'An earlier canvas operation may still be executing. Reads are provisional and cannot release its execution block. Reconnect the original Figma environment or inspect --runtime-status; do not replay the write.'
export const CANVAS_READBACK_NOTICE =
  'Canvas writes still require readback. Read a surviving node with get_structure or get_code, or an exact page with get_structure. For a resumed task, include its taskId and current taskEpoch. Empty selections and failed node reads do not clear this requirement.'

export function jsonTextToolResult(result: ToolResponseLike) {
  const { structuredContent, content = [], ...rest } = result
  const retained = content.filter(
    (block) =>
      block.type !== 'text' ||
      block.text === PENDING_CANVAS_NOTICE ||
      block.text === CANVAS_READBACK_NOTICE
  )
  let payload = structuredContent
  if (payload === undefined) {
    const text = content
      .filter((block) => block.type === 'text' && !retained.includes(block))
      .map((block) => block.text)
      .join('\n')
    try {
      payload = JSON.parse(text)
    } catch {
      payload = { message: text }
    }
  }
  return { ...rest, content: [{ type: 'text', text: JSON.stringify(payload) }, ...retained] }
}

export function measureToolResultBudgetBytes(result: ToolResponseLike): number {
  return Math.max(
    measureCallToolResultBytes(result),
    measureCallToolResultBytes(jsonTextToolResult(result))
  )
}

export function buildGetCodeToolResult(payload: GetCodeReadResult): ToolResponseLike {
  if ('results' in payload) return buildNodeReadBatchToolResult(payload, buildGetCodeToolResult)
  const summary: string[] = []
  const codeSize = utf8Bytes(payload.code)
  summary.push(`Generated \`${payload.lang}\` snippet (${formatBytes(codeSize)}).`)

  if (payload.warnings?.length) {
    summary.push(...payload.warnings.map((warning) => warning.message))
  }

  summary.push(
    payload.assets?.length
      ? `Assets attached: ${payload.assets.length}. Use asset.localPath directly when present; otherwise download asset.url.`
      : 'No binary assets were attached to this response.'
  )

  const tokenCount = payload.tokens ? Object.keys(payload.tokens).length : 0
  if (tokenCount) {
    summary.push(`Token definitions included: ${tokenCount}.`)
  }

  summary.push('Read structuredContent for the full code string and metadata.')

  return buildTextToolResult(summary.join('\n'), payload)
}

export function buildGetDesignSystemToolResult(payload: GetDesignSystemResult): ToolResponseLike {
  if ('scope' in payload && payload.scope === 'pages') {
    return buildTextToolResult(
      `Returned ${formatCount(payload.pages.length, 'Figma page')}.${payload.nextCursor === undefined ? '' : ` Continue the page list with cursor ${payload.nextCursor}.`} Use an exact pageId to limit component discovery when only that page is relevant.`,
      payload
    )
  }
  if ('scope' in payload) {
    return buildTextToolResult(
      `Returned ${payload.fonts?.length ?? payload.families?.length ?? 0} available font ${payload.fonts ? 'faces' : 'families'}.${payload.nextCursor === undefined ? '' : ` Continue with the same font filters and cursor ${payload.nextCursor}.`} Availability does not establish glyph coverage; verify rendered text.`,
      payload
    )
  }
  if (payload.details) {
    return buildTextToolResult(
      `Returned bounded ${payload.details.kind} definition ${payload.details.ref} from catalog ${payload.catalogId}.`,
      payload
    )
  }
  const summary = `Returned ${formatCount(payload.components.length, 'component')}, ${formatCount(payload.variables.length, 'variable')}, ${formatCount(payload.styles.length, 'style')}, ${formatCount(payload.collections.length, 'collection')}, and ${formatCount(payload.shaders?.length ?? 0, 'shader')} from catalog ${payload.catalogId}.`
  const warnings = payload.warnings?.length ? `\n${payload.warnings.join('\n')}` : ''
  const continuation =
    payload.nextCursor === undefined
      ? ''
      : ` Continue this catalog with cursor ${payload.nextCursor} to inspect omitted resources.`
  return buildTextToolResult(
    `${summary}${warnings}\nRead structuredContent for deterministic short refs and component tags.${continuation} Read one bounded definition with this catalogId and a returned ref.`,
    payload
  )
}

export function buildApplyCanvasToolResult(payload: ApplyCanvasResult): ToolResponseLike {
  const nodeChanges = {
    created: payload.createdNodeIds.length,
    updated: payload.updatedNodeIds.length,
    removed: payload.removedNodeIds.length
  }
  const summary = `Applied ${formatCount(payload.mutationCount, 'canvas mutation')}: ${formatCount(nodeChanges.created, 'node')} created, ${formatCount(nodeChanges.updated, 'node')} updated, and ${formatCount(nodeChanges.removed, 'node')} removed.`
  const verifiedCounts = [
    formatCount(payload.verification.nodesChecked, 'node'),
    formatCount(payload.verification.referencesChecked, 'native reference'),
    ...(payload.verification.nativeFieldsChecked === undefined
      ? []
      : [formatCount(payload.verification.nativeFieldsChecked, 'native state assertion')])
  ]
  const verification = `Structural verification ${payload.verification.status}: ${verifiedCounts.length === 2 ? `${verifiedCounts[0]} and ${verifiedCounts[1]}` : `${verifiedCounts.slice(0, -1).join(', ')}, and ${verifiedCounts.at(-1)}`} checked.`
  const warnings = payload.verification.warnings.length
    ? `\n${payload.verification.warnings.map(({ code, key, message }) => `${code}${key ? ` (${key})` : ''}: ${message}`).join('\n')}`
    : ''
  const root = payload.rootNodeId
    ? payload.rootRemoved
      ? `Root node is absent: ${payload.rootNodeId}. Repeating the same assertion is safe.`
      : `Root node: ${payload.rootNodeId}.`
    : undefined
  const page = payload.page
    ? `Page: "${payload.page.name}" (${payload.page.id}) at index ${payload.page.index}; ${payload.page.active ? 'active' : 'not active'}, ${payload.page.removed ? 'removed' : `${formatCount(payload.page.childCount, 'child', 'children')} and ${formatCount(payload.page.selectionCount, 'selected node')}`}.`
    : undefined
  const identities =
    payload.rootNodeId && !payload.rootRemoved
      ? '\nRead structuredContent.nodeIdsByKey before a follow-up update or component instance call.'
      : ''
  return buildTextToolResult(
    `${summary}\n${verification}${warnings}\n${[root, page].filter(Boolean).join('\n')}${identities}`,
    {
      ...(payload.rootNodeId ? { rootNodeId: payload.rootNodeId } : {}),
      ...(payload.rootRemoved ? { rootRemoved: true } : {}),
      nodeIdsByKey: payload.nodeIdsByKey,
      mutationCount: payload.mutationCount,
      nodeChanges,
      ...(payload.page ? { page: payload.page } : {}),
      verification: payload.verification,
      ...(payload.runtime ? { runtime: payload.runtime } : {})
    }
  )
}

export function buildGetStructureToolResult(payload: GetStructureResult): ToolResponseLike {
  const roots = payload.roots.length
  const nodeCount = countOutlineNodes(payload.roots)
  const summary =
    roots === 0
      ? 'No structure nodes were returned.'
      : `Returned ${payload.truncated ? 'a truncated structure outline' : 'structure outline'} with ${formatCount(roots, 'root')} and ${formatCount(nodeCount, 'node')}.`
  const guidance = payload.nextChildPage
    ? 'For the next direct children pass nextChildPage to get_structure with the same session or task. The first root repeats the parent.'
    : payload.truncated
      ? 'The outline is partial. Read one parent at depth 1 to enumerate its direct children.'
      : 'Read structuredContent for the full outline payload.'

  const page = payload.page
    ? ` Page "${payload.page.name}" (${payload.page.id}) is ${payload.page.active ? 'active' : 'not active'} with ${formatCount(payload.page.childCount, 'child', 'children')}.`
    : ''
  const errors = payload.errors?.length
    ? ` ${payload.errors.length} root(s) failed; inspect errors.`
    : ''
  const remaining = payload.remainingNodeIds?.length
    ? ' Read omitted roots by passing remainingNodeIds as nodeIds.'
    : ''
  return {
    ...buildTextToolResult(`${summary}${page}${errors}\n${guidance}${remaining}`, payload),
    ...(!roots && payload.errors?.length && !payload.remainingNodeIds?.length
      ? { isError: true }
      : {})
  }
}

export function buildGetScreenshotToolResult(payload: GetScreenshotReadResult): ToolResponseLike {
  if ('results' in payload)
    return buildNodeReadBatchToolResult(payload, buildGetScreenshotToolResult)
  const access = payload.asset.localPath
    ? `Open the local PNG directly with an image viewer: ${payload.asset.localPath}.`
    : 'Download and open the linked PNG with an image viewer.'
  return {
    content: [
      {
        type: 'text',
        text: `${describeScreenshot(payload)}. ${access} Receiving the asset reference alone is not visual verification. If this is a representative-screen check, inspect it before applying dependent screens.`
      },
      {
        type: 'resource_link',
        uri: payload.asset.url,
        name: `Figma screenshot ${payload.asset.hash}.png`,
        description: `${payload.width}x${payload.height} rendered Figma node`,
        mimeType: payload.asset.mimeType,
        size: payload.asset.size
      }
    ],
    structuredContent: payload
  }
}

function buildNodeReadBatchToolResult<T>(
  payload: NodeReadBatchResult<T>,
  build: (result: T) => ToolResponseLike
): ToolResponseLike {
  const failures = payload.results.filter((entry) => entry.error).length
  const remaining = payload.remainingNodeIds?.length ?? 0
  const content: ToolResponseContentBlock[] = [
    {
      type: 'text',
      text: `Returned ${payload.results.length - failures} node result(s), ${failures} failure(s). Each results entry identifies its exact nodeId.${remaining ? ` ${remaining} node(s) remain; pass remainingNodeIds as nodeIds with the same options to continue.` : ''}`
    }
  ]
  for (const entry of payload.results) {
    content.push({
      type: 'text',
      text: `Node ${entry.nodeId}:${entry.error ? ` ${entry.error.code ? `[${entry.error.code}] ` : ''}${entry.error.message}` : ''}`
    })
    if (entry.result !== undefined) {
      content.push(...(build(entry.result).content ?? []))
    }
  }
  return {
    content,
    structuredContent: payload,
    ...(failures && failures === payload.results.length && !remaining ? { isError: true } : {})
  }
}

export function buildUploadAssetToolResult(payload: UploadAssetResult): ToolResponseLike {
  return buildTextToolResult(
    `Stored generated image asset ${payload.assetHash} (${formatBytes(payload.size)}, ${payload.mimeType}). Use structuredContent.assetHash in an apply_canvas IMAGE asset declaration.`,
    payload
  )
}

function buildTextToolResult(text: string, structuredContent: unknown): ToolResponseLike {
  return {
    content: [
      {
        type: 'text',
        text
      }
    ],
    structuredContent
  }
}

function countOutlineNodes(nodes: GetStructureResult['roots']): number {
  let count = 0
  const stack = [...nodes]
  while (stack.length) {
    const current = stack.pop()
    if (!current) continue
    count += 1
    if (current.children?.length) {
      stack.push(...current.children)
    }
  }
  return count
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function formatCount(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`
}

function describeScreenshot(result: GetScreenshotResult): string {
  return `Screenshot ${result.width}x${result.height} @${result.scale}x (${formatBytes(result.bytes)})`
}
