import type { CallToolResult, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js'
import type {
  DesignTask,
  GetCodeResult,
  GetScreenshotResult,
  NodeReadBatchResult,
  TempadMcpErrorCode,
  ToolName,
  ToolResponseLike,
  ToolResultMap,
  ToolSchema,
  UploadAssetResult
} from '@tempad-dev/shared'

import {
  ApplyCanvasParametersSchema,
  ApplyCanvasResultSchema,
  ManageDesignTaskParametersSchema,
  DesignAnchorSchema,
  SetDesignAnchorParametersSchema,
  FigmaSessionSchema,
  DesignTaskSchema,
  DesignTaskIdSchema,
  MCP_TOOL_INLINE_BUDGET_BYTES,
  measureCallToolResultBytes,
  buildApplyCanvasToolResult,
  buildGetCodeToolResult,
  buildGetDesignSystemToolResult,
  buildGetScreenshotToolResult,
  buildGetStructureToolResult,
  buildUploadAssetToolResult,
  GetCodeParametersSchema,
  GetDesignSystemParametersSchema,
  GetDesignSystemResultSchema,
  GetScreenshotParametersSchema,
  GetStructureParametersSchema,
  TEMPAD_MCP_ERROR_CODES,
  UploadAssetParametersSchema,
  UploadAssetResultSchema
} from '@tempad-dev/shared'
import { z, type ZodType } from 'zod'

import { compareVersions, VersionSchema } from './runtime-update/manifest'
import { getRecordProperty } from './shared'

export type {
  ApplyCanvasParametersInput,
  ApplyCanvasResult,
  AssetDescriptor,
  GetCodeParametersInput,
  GetCodeResult,
  GetDesignSystemParametersInput,
  GetDesignSystemResult,
  GetScreenshotParametersInput,
  GetScreenshotResult,
  GetStructureParametersInput,
  GetStructureResult,
  TokenEntry,
  ToolName,
  ToolResultMap,
  ToolSchema,
  UploadAssetParametersInput,
  UploadAssetResult
} from '@tempad-dev/shared'

type BaseToolMetadata<Name extends ToolName, Schema extends ZodType> = ToolSchema<Name> & {
  annotations: ToolAnnotations
  parameters: Schema
}

type ExtensionToolMetadata<Name extends ToolName, Schema extends ZodType> = BaseToolMetadata<
  Name,
  Schema
> & {
  target: 'extension'
  format: (payload: ToolResultMap[Name]) => CallToolResult
}

type HubToolMetadata<Name extends ToolName, Schema extends ZodType> = BaseToolMetadata<
  Name,
  Schema
> & {
  target: 'hub'
  outputSchema?: ZodType
}

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false
} satisfies ToolAnnotations

const CANVAS_WRITE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true
} satisfies ToolAnnotations

const ASSET_WRITE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false
} satisfies ToolAnnotations

const CONNECTIVITY_ERROR_CODES = new Set<TempadMcpErrorCode>([
  TEMPAD_MCP_ERROR_CODES.NO_ACTIVE_EXTENSION,
  TEMPAD_MCP_ERROR_CODES.EXTENSION_TIMEOUT,
  TEMPAD_MCP_ERROR_CODES.EXTENSION_DISCONNECTED,
  TEMPAD_MCP_ERROR_CODES.ASSET_SERVER_NOT_CONFIGURED,
  TEMPAD_MCP_ERROR_CODES.TRANSPORT_NOT_CONNECTED
])

const SELECTION_ERROR_CODES = new Set<TempadMcpErrorCode>([
  TEMPAD_MCP_ERROR_CODES.INVALID_SELECTION,
  TEMPAD_MCP_ERROR_CODES.NODE_NOT_VISIBLE
])
const KNOWN_ERROR_CODES = new Set<string>(Object.values(TEMPAD_MCP_ERROR_CODES))

const CONNECTIVITY_TROUBLESHOOTING_LINES = [
  'Troubleshooting:',
  '- In Figma, open TemPad Dev panel and enable the MCP server in Preferences → Agent integration. Enabled permits connection; it does not prove that an extension is active.',
  "- Badge-default reads require the intended tab's active MCP badge. Exact sessionId reads require that session in list_design_sessions; browser focus does not select a default.",
  '- If the connection is missing or reports a protocol mismatch, update to TemPad Dev extension 1.0 or later and update its agent plugin, reload the same Figma tab, and reconnect. Use list_design_sessions to confirm the intended session before retrying.'
]

const MULTI_SELECTION_TROUBLESHOOTING_LINE =
  'Tip: Select one or more visible nodes, or pass nodeIds (nodeId for a single node).'
const VERIFICATION_TROUBLESHOOTING_LINE =
  'Tip: TemPad attempts to roll verification failures back. Check the reported rollback outcome and satisfy any readback requirement. Inspect the affected nodes and resources before choosing a bounded correction that preserves unrelated design intent. Do not repeat the failed write unchanged or use Undo without confirming which edit it would reverse.'

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function extTool<Name extends ToolName, Schema extends ZodType>(
  definition: ExtensionToolMetadata<Name, Schema>
): ExtensionToolMetadata<Name, Schema> {
  return definition
}

function hubTool<Name extends ToolName, Schema extends ZodType>(
  definition: HubToolMetadata<Name, Schema>
): HubToolMetadata<Name, Schema> {
  return definition
}

export const TOOL_DEFS = [
  hubTool({
    name: 'get_design_task',
    description:
      'Read this conversation’s task state and current epoch for recovery or an explicit status request. Does not renew its lease. Do not poll it for routine progress.',
    annotations: READ_ONLY_ANNOTATIONS,
    parameters: z.object({ taskId: DesignTaskIdSchema }).strict(),
    target: 'hub',
    outputSchema: DesignTaskSchema
  }),
  hubTool({
    name: 'list_design_sessions',
    description:
      'List connected Figma targets before beginning a design or an exact-session read. Select an exact sessionId when more than one file is connected.',
    annotations: READ_ONLY_ANNOTATIONS,
    parameters: z.object({}).strict(),
    target: 'hub',
    outputSchema: z.object({ sessions: z.array(FigmaSessionSchema) })
  }),
  hubTool({
    name: 'manage_design_task',
    description:
      'Manage one design task. begin requires title and a fresh UUID requestId, optionally sessionId; begin before research or writing and reuse requestId only for the same begin retry. Separate callers in one updated Figma tab can work on independent top-level regions. Older extensions reserve the whole file. Idle ownership expires after five minutes. Other actions require taskId and current epoch. resume continues the same open review after pause, expiry, interruption, or completion; pass its returned epoch as taskEpoch on subsequent work and reread the bound canvas before writing. Cancelled, closed, or replaced tasks cannot resume. complete releases ownership after the outcome and verification, keeping the review open until the user clicks Done. cancel permanently abandons the task after any running operation settles; applied changes remain. summary is optional for complete/cancel. Waiting for input is a pause, not completion. No progress or heartbeat calls are needed.',
    annotations: ASSET_WRITE_ANNOTATIONS,
    parameters: ManageDesignTaskParametersSchema,
    target: 'hub',
    outputSchema: DesignTaskSchema
  }),
  extTool({
    name: 'set_design_anchor',
    description:
      'Place this task’s controls on an existing design region or explicitly switch regions. The first created top-level Frame binds automatically. Reads, selections, and later writes never switch the anchor. This only places task UI and does not modify the node, page, viewport, or selection.',
    annotations: ASSET_WRITE_ANNOTATIONS,
    parameters: SetDesignAnchorParametersSchema,
    target: 'extension',
    outputSchema: DesignAnchorSchema,
    format: createDesignAnchorToolResponse
  }),
  extTool({
    name: 'get_code',
    description:
      'Read implementation evidence for exact nodeId/nodeIds or the current selection as JSX/Vue markup, classes, tokens, assets, codegen facts, and bounded warnings. Multi-selection and explicit nodeIds return independent results keyed by nodeId, including per-node errors. Reuse the returned sessionId and exact nodeId for follow-ups. Continue remainingNodeIds with nodeIds and the same options. Single-node calls retain the flat result.',
    annotations: READ_ONLY_ANNOTATIONS,
    parameters: GetCodeParametersSchema,
    target: 'extension',
    format: createCodeToolResponse
  }),
  extTool({
    name: 'get_design_system',
    description:
      'Discover resources, file pages, or available fonts. For fonts, use scope: "fonts" with query to find families or families to read exact native styles; this reads the environment without scanning file resources and is allowed for independent designs. Verify glyph coverage on rendered text. Resource discovery returns a bounded catalog with component tags, variable cssName and text-style className aliases. When existing-resource reuse is permitted and relevant, scope: "pages" lists page IDs cheaply; pageId loads that page and limits component discovery to it while local variables, styles, and shaders remain file-wide. Omit pageId for a quick scan; off-current pages may omit components even if queried successfully. Skip resource and page discovery when the user limits design evidence to the current page or requests an independent system. Continue catalogs by catalogId/cursor or inspect catalogId/ref.',
    annotations: READ_ONLY_ANNOTATIONS,
    parameters: GetDesignSystemParametersSchema,
    target: 'extension',
    format: createDesignSystemToolResponse
  }),
  extTool({
    name: 'apply_canvas',
    description:
      'Create, update, remove, or activate exact Figma pages and managed roots. Canvas HTML supports documented Tailwind utilities without CSS cascade: resolve conflicting classes before sending. CSS variable classes bind through catalog aliases or theme; type-* classes bind native text styles. Define new resources with variableCollections/styles and use their stable keys in theme in the same call. Markup is optional for page-only operations and native-only updates inside an exact managed root. When markup is supplied, every native key must occur in that tree. Create auto-places a root; update preserves omitted live state and topology; remove accepts an exact managed root or page; activate changes editor context without a document mutation. Exact off-current-page writes do not require activation.',
    annotations: CANVAS_WRITE_ANNOTATIONS,
    parameters: ApplyCanvasParametersSchema,
    target: 'extension',
    format: createApplyCanvasToolResponse
  }),
  extTool({
    name: 'get_screenshot',
    description:
      'Capture a bounded rendered PNG per exact nodeId/nodeIds or selected node. Multi-selection and explicit nodeIds return independent results keyed by nodeId, including per-node errors. Reuse the returned sessionId and exact nodeId for follow-ups. Continue remainingNodeIds with nodeIds. Single-node calls retain the flat result. Open each returned PNG to visually verify it.',
    annotations: READ_ONLY_ANNOTATIONS,
    parameters: GetScreenshotParametersSchema,
    target: 'extension',
    format: createScreenshotToolResponse
  }),
  extTool({
    name: 'get_structure',
    description:
      "Read a compact hierarchy and geometry outline for exact nodeId/nodeIds, exact page id/key, or the current selection. Exact roots are preserved before descendants consume the budget; options.depth: 0 returns roots only. Reuse the returned sessionId for follow-ups. Inspect errors and continue remainingNodeIds with nodeIds. For a wide parent read it alone at depth 1, then pass nextChildPage with the same session or task until absent. Its first root repeats the parent. Every x/y is relative to the node's actual Figma parent; page-query roots are page-relative. Includes stable keys on TemPad-managed nodes and exact page context for page queries. Set options.native for sparse native read-back, including 3D transforms, origins, and scenes: default/empty 3D fields are omitted, configured disabled states are retained. Missing fields alone do not prove API support or a successful clear. This does not provide rendered pixels or general appearance.",
    annotations: READ_ONLY_ANNOTATIONS,
    parameters: GetStructureParametersSchema,
    target: 'extension',
    format: createStructureToolResponse
  }),
  hubTool({
    name: 'upload_asset',
    description:
      'Store a generated PNG, JPEG, or GIF data URL in the local Hub and return its content-addressed assetHash for apply_canvas. Compose this call directly with the image-generation result; never print or copy encoded bytes into prose.',
    annotations: ASSET_WRITE_ANNOTATIONS,
    parameters: UploadAssetParametersSchema,
    target: 'hub',
    outputSchema: UploadAssetResultSchema
  })
] as const

function extractToolErrorCode(error: unknown): TempadMcpErrorCode | undefined {
  const code = getRecordProperty(error, 'code')
  if (isTempadMcpErrorCode(code)) return code
  const cause = getRecordProperty(error, 'cause')
  const causeCode = getRecordProperty(cause, 'code')
  if (isTempadMcpErrorCode(causeCode)) return causeCode
  return undefined
}

function isTempadMcpErrorCode(value: unknown): value is TempadMcpErrorCode {
  return typeof value === 'string' && KNOWN_ERROR_CODES.has(value)
}

function extractToolErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message || 'Unknown error occurred.'
  if (typeof error === 'string') return error
  const message = getRecordProperty(error, 'message')
  if (typeof message === 'string' && message.trim()) return message
  return 'Unknown error occurred.'
}

function createToolErrorResponse(toolName: string, error: unknown): CallToolResult {
  const message = extractToolErrorMessage(error)
  const code = extractToolErrorCode(error)
  const codeLabel = code ? ` [${code}]` : ''
  const troubleshooting = buildTroubleshootingText(code, message)
  const recovery =
    toolName === 'manage_design_task' && code === TEMPAD_MCP_ERROR_CODES.DESIGN_TASK_INACTIVE
      ? ManageDesignTaskParametersSchema.shape.recoveryGeneration.safeParse(
          getRecordProperty(error, 'recoveryGeneration')
        )
      : undefined

  return {
    isError: true,
    ...(recovery?.success && recovery.data
      ? { _meta: { code, message, recoveryGeneration: recovery.data } }
      : {}),
    content: [
      {
        type: 'text' as const,
        text: `Tool "${toolName}" failed${codeLabel}: ${message}${troubleshooting}`
      }
    ]
  }
}

function buildTroubleshootingText(code: TempadMcpErrorCode | undefined, message: string): string {
  const help: string[] = []

  if (isConnectivityToolError(code, message)) {
    help.push(...CONNECTIVITY_TROUBLESHOOTING_LINES)
  }

  if (isSelectionToolError(code, message)) {
    help.push(MULTI_SELECTION_TROUBLESHOOTING_LINE)
  }

  if (
    (code === TEMPAD_MCP_ERROR_CODES.INVALID_CANVAS_SPEC ||
      code === TEMPAD_MCP_ERROR_CODES.CANVAS_APPLY_ABORTED ||
      code === TEMPAD_MCP_ERROR_CODES.CANVAS_APPLY_FAILED) &&
    /verification failed/i.test(message)
  ) {
    help.push(VERIFICATION_TROUBLESHOOTING_LINE)
  }

  return help.length ? `\n\n${help.join('\n')}` : ''
}

function isConnectivityToolError(code: TempadMcpErrorCode | undefined, message: string): boolean {
  return (
    (code ? CONNECTIVITY_ERROR_CODES.has(code) : false) ||
    /no active tempad dev extension/i.test(message) ||
    /asset server url is not configured/i.test(message) ||
    /\bwebsocket (?:connection )?(?:closed|disconnected|failed|unavailable|error)\b/i.test(message)
  )
}

function isSelectionToolError(code: TempadMcpErrorCode | undefined, message: string): boolean {
  return (
    (code ? SELECTION_ERROR_CODES.has(code) : false) ||
    /select exactly one visible node/i.test(message) ||
    /select one or more visible nodes/i.test(message) ||
    /no visible node found/i.test(message)
  )
}

export function createCodeToolResponse(payload: ToolResultMap['get_code']): CallToolResult {
  return formatToolResult(
    'get_code',
    payload,
    (value): value is ToolResultMap['get_code'] =>
      isCodeResult(value) || isNodeReadBatchResult(value, isCodeResult),
    buildGetCodeToolResult
  )
}

export function createDesignSystemToolResponse(
  payload: ToolResultMap['get_design_system']
): CallToolResult {
  return formatToolResult(
    'get_design_system',
    payload,
    isDesignSystemResult,
    buildGetDesignSystemToolResult
  )
}

export function createApplyCanvasToolResponse(
  payload: ToolResultMap['apply_canvas']
): CallToolResult {
  return formatToolResult('apply_canvas', payload, isApplyCanvasResult, buildApplyCanvasToolResult)
}

export function createStructureToolResponse(
  payload: ToolResultMap['get_structure']
): CallToolResult {
  return formatToolResult('get_structure', payload, isStructureResult, buildGetStructureToolResult)
}

export function createScreenshotToolResponse(
  payload: ToolResultMap['get_screenshot']
): CallToolResult {
  return formatToolResult(
    'get_screenshot',
    payload,
    (value): value is ToolResultMap['get_screenshot'] =>
      isScreenshotResult(value) || isNodeReadBatchResult(value, isScreenshotResult),
    buildGetScreenshotToolResult
  )
}

function formatToolResult<Result>(
  toolName: ToolName,
  payload: Result,
  isValid: (payload: unknown) => payload is Result,
  build: (payload: Result) => ToolResponseLike
): CallToolResult {
  if (!isValid(payload)) throw new Error(`Invalid ${toolName} payload received from extension.`)
  return toCallToolResult(build(payload))
}

function isScreenshotResult(payload: unknown): payload is GetScreenshotResult {
  return (
    isRecord(payload) &&
    isRecord(payload.asset) &&
    typeof payload.width === 'number' &&
    typeof payload.height === 'number' &&
    typeof payload.scale === 'number' &&
    typeof payload.bytes === 'number' &&
    typeof payload.format === 'string'
  )
}

function isDesignSystemResult(payload: unknown): payload is ToolResultMap['get_design_system'] {
  return GetDesignSystemResultSchema.safeParse(payload).success
}

function isApplyCanvasResult(payload: unknown): payload is ToolResultMap['apply_canvas'] {
  return ApplyCanvasResultSchema.safeParse(payload).success
}

function isCodeResult(payload: unknown): payload is GetCodeResult {
  return (
    isRecord(payload) &&
    typeof payload.code === 'string' &&
    typeof payload.lang === 'string' &&
    (payload.assets === undefined || Array.isArray(payload.assets))
  )
}

function isNodeReadBatchResult<T>(
  payload: unknown,
  isResult: (value: unknown) => value is T
): payload is NodeReadBatchResult<T> {
  return (
    isRecord(payload) &&
    Array.isArray(payload.results) &&
    (payload.remainingNodeIds === undefined ||
      (Array.isArray(payload.remainingNodeIds) &&
        payload.remainingNodeIds.every((id) => typeof id === 'string' && id.length > 0))) &&
    payload.results.every(
      (entry) =>
        isRecord(entry) &&
        typeof entry.nodeId === 'string' &&
        entry.nodeId.length > 0 &&
        (entry.error === undefined
          ? isResult(entry.result)
          : entry.result === undefined &&
            isRecord(entry.error) &&
            typeof entry.error.message === 'string' &&
            (entry.error.code === undefined || isTempadMcpErrorCode(entry.error.code)))
    )
  )
}

function isStructureResult(payload: unknown): payload is ToolResultMap['get_structure'] {
  return isRecord(payload) && Array.isArray(payload.roots)
}

export function createUploadAssetToolResponse(payload: UploadAssetResult): CallToolResult {
  return toCallToolResult(buildUploadAssetToolResult(payload))
}

export function createDesignTaskToolResponse(payload: DesignTask): CallToolResult {
  const task = DesignTaskSchema.parse(payload)
  return { content: [{ type: 'text', text: JSON.stringify(task) }], structuredContent: task }
}

export function createDesignAnchorToolResponse(
  payload: ToolResultMap['set_design_anchor']
): CallToolResult {
  const anchor = DesignAnchorSchema.parse(payload)
  return { content: [{ type: 'text', text: JSON.stringify(anchor) }], structuredContent: anchor }
}

export function createInlineBudgetExceededToolResponse(
  toolName: ToolName,
  actualBytes: number
): CallToolResult {
  const guidance = getBudgetRetryGuidance(toolName)
  return {
    isError: true,
    content: [
      {
        type: 'text' as const,
        text: `Tool "${toolName}" exceeded the 64 KiB inline budget (${actualBytes} UTF-8 bytes > ${MCP_TOOL_INLINE_BUDGET_BYTES}). ${guidance}`
      }
    ]
  }
}

/** OpenCode's model adapter reads content. Since 1.17.12 an empty list selects its JSON fallback. */
export function presentClientToolResult(
  name: ToolName,
  client: { name: string; version: string } | undefined,
  result: CallToolResult,
  preserveNotices = false
): CallToolResult {
  if (
    client?.name !== 'opencode' ||
    !['get_code', 'get_structure', 'get_design_system', 'apply_canvas'].includes(name) ||
    result.isError ||
    !result.structuredContent ||
    result.content.some((item) => item.type !== 'text')
  )
    return result

  let payload = result.structuredContent
  if (name === 'apply_canvas') {
    const { rootNodeId, rootRemoved, nodeIdsByKey } = payload
    if (!rootNodeId || rootRemoved || !isRecord(nodeIdsByKey) || !Object.keys(nodeIdsByKey).length)
      return result
    // Always preserve the write summary, warnings and any outstanding readback fence.
    payload = { nodeIdsByKey }
  } else if (!preserveNotices) {
    const version = VersionSchema.safeParse(client.version)
    if (
      version.success &&
      version.data.startsWith('1.') &&
      compareVersions(version.data, '1.17.12') >= 0
    )
      return { ...result, content: [] }
  }

  // Keep separate readback notices and the payload consumed by host plugins.
  const text = { type: 'text' as const, text: JSON.stringify(payload) }
  const mirrored = { ...result, content: [...result.content, text] }
  if (measureCallToolResultBytes(mirrored) <= MCP_TOOL_INLINE_BUDGET_BYTES) return mirrored
  const guidance = {
    type: 'text' as const,
    text:
      name === 'apply_canvas'
        ? 'Read the reported root with get_structure for node IDs before continuing. Do not replay this write.'
        : getBudgetRetryGuidance(name)
  }
  const retry = { ...result, content: [...result.content, guidance] }
  return measureCallToolResultBytes(retry) <= MCP_TOOL_INLINE_BUDGET_BYTES ? retry : result
}

function toCallToolResult(result: ToolResponseLike): CallToolResult {
  return result as CallToolResult
}

function getBudgetRetryGuidance(toolName: ToolName): string {
  switch (toolName) {
    case 'get_design_task':
    case 'list_design_sessions':
    case 'manage_design_task':
    case 'set_design_anchor':
      return 'Retry the same task lifecycle request without changing its identity.'
    case 'apply_canvas':
      return 'The write may have completed. Read the original target before continuing; do not replay the write.'
    case 'get_code':
      return 'Reduce selection size or request a smaller nodeId subtree and retry.'
    case 'get_design_system':
      return 'Continue from another catalog cursor or avoid the oversized exact definition.'
    case 'get_structure':
      return 'Reduce selection size or pass a smaller depth and retry.'
    case 'get_screenshot':
      return 'Pass a smaller nodeId and retry.'
    case 'upload_asset':
      return 'Generate a smaller PNG, JPEG, or GIF and retry without printing its data URL.'
  }
}

export { createToolErrorResponse }
