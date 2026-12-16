import type {
  GetCodeParametersInput,
  GetCodeReadResult,
  GetScreenshotParametersInput,
  GetScreenshotReadResult,
  GetStructureParametersInput,
  GetStructureResult
} from '@tempad-dev/shared'

import {
  ApplyCanvasParametersSchema,
  GetCodeParametersSchema,
  GetDesignSystemParametersSchema,
  GetScreenshotParametersSchema,
  GetStructureParametersSchema,
  TEMPAD_MCP_ERROR_CODES,
  buildGetCodeToolResult,
  buildGetScreenshotToolResult
} from '@tempad-dev/shared'

import type { CheckCanvasWrite } from './tools/canvas/claims'
import type { GetCodeRuntimeOptions } from './tools/code'

import { canvasAbortedError, coerceToolErrorPayload, createCodedError } from './errors'
import { loadPageForRead } from './figma-readiness'
import { readNodeBatch, resolveReadTargets, singleReadTarget } from './node-reads'
import { handleApplyCanvas } from './tools/canvas'
import { pageById, pageSnapshot, pagesByKey } from './tools/canvas/identity'
import { handleGetCode as runGetCode } from './tools/code'
import { createGetCodeCacheContext } from './tools/code/cache'
import { handleGetDesignSystem } from './tools/design-system'
import { handleGetScreenshot as runGetScreenshot } from './tools/screenshot'
import { handleGetStructure as runGetStructure } from './tools/structure'

export type WindowGetCodeParametersInput = GetCodeParametersInput & {
  _unbounded?: boolean
}

async function handleGetCode(
  args?: GetCodeParametersInput,
  runtimeOptions?: GetCodeRuntimeOptions
): Promise<GetCodeReadResult> {
  const { targets, batch } = resolveReadTargets(args)
  const { preferredLang, resolveTokens, vectorMode } = args ?? {}
  if (!batch) {
    const node = singleReadTarget(targets)
    const nodeId = args?.nodeId ? undefined : node.id
    const result = await runGetCode(
      [node],
      preferredLang,
      resolveTokens,
      vectorMode,
      !nodeId
        ? runtimeOptions
        : {
            ...runtimeOptions,
            formatResult: (result) => buildGetCodeToolResult({ ...result, nodeId })
          }
    )
    return nodeId ? { ...result, nodeId } : result
  }
  const cache = createGetCodeCacheContext()
  return readNodeBatch(
    targets,
    (node, formatResult) =>
      runGetCode([node], preferredLang, resolveTokens, vectorMode, {
        ...runtimeOptions,
        cache,
        formatResult
      }),
    buildGetCodeToolResult
  )
}

async function handleWindowGetCode(
  args?: WindowGetCodeParametersInput
): Promise<GetCodeReadResult> {
  const { _unbounded, ...rest } = args ?? {}
  return handleGetCode(rest, {
    unbounded: _unbounded
  })
}

async function handleGetScreenshot(
  args?: GetScreenshotParametersInput
): Promise<GetScreenshotReadResult> {
  const { targets, batch } = resolveReadTargets(args)
  if (!batch) {
    const node = singleReadTarget(targets)
    const nodeId = args?.nodeId ? undefined : node.id
    const result = await runGetScreenshot(node)
    return nodeId ? { ...result, nodeId } : result
  }
  return readNodeBatch(targets, (node) => runGetScreenshot(node), buildGetScreenshotToolResult)
}

async function handleGetStructure(args?: GetStructureParametersInput): Promise<GetStructureResult> {
  const { pageId, pageKey, options } = args ?? {}
  const depth = options?.depth
  if (!pageId && !pageKey) {
    const { targets, batch } = resolveReadTargets(args)
    if (!batch) return runGetStructure([singleReadTarget(targets)], depth, options?.native)
    const roots = targets.flatMap((target) => (target.node ? [target.node] : []))
    const errors = targets.flatMap((target) =>
      target.error ? [{ nodeId: target.nodeId, error: coerceToolErrorPayload(target.error) }] : []
    )
    return runGetStructure(roots, depth, options?.native, undefined, errors)
  }

  const idMatch = pageId ? pageById(pageId) : undefined
  const keyMatches = pageKey ? pagesByKey(pageKey) : []
  if (keyMatches.length > 1) {
    throw createCodedError(
      TEMPAD_MCP_ERROR_CODES.NODE_NOT_VISIBLE,
      `Page key "${pageKey}" identifies more than one local page.`
    )
  }
  const keyMatch = keyMatches[0]
  if (idMatch && keyMatch && idMatch.id !== keyMatch.id) {
    throw createCodedError(
      TEMPAD_MCP_ERROR_CODES.NODE_NOT_VISIBLE,
      `Page key "${pageKey}" does not identify page "${pageId}".`
    )
  }
  const page = idMatch ?? keyMatch
  if (!page) {
    throw createCodedError(
      TEMPAD_MCP_ERROR_CODES.NODE_NOT_VISIBLE,
      pageId ? `Page "${pageId}" does not exist.` : `Page key "${pageKey}" does not exist.`
    )
  }
  if (page.id !== figma.currentPage.id) await loadPageForRead(page)
  return runGetStructure([...page.children], depth, options?.native, pageSnapshot(page))
}

export const MCP_TOOL_HANDLERS = {
  apply_canvas: handleApplyCanvas,
  get_code: handleGetCode,
  get_design_system: handleGetDesignSystem,
  get_screenshot: handleGetScreenshot,
  get_structure: handleGetStructure
}

const MCP_TOOL_SCHEMAS = {
  apply_canvas: ApplyCanvasParametersSchema,
  get_code: GetCodeParametersSchema,
  get_design_system: GetDesignSystemParametersSchema,
  get_screenshot: GetScreenshotParametersSchema,
  get_structure: GetStructureParametersSchema
}

export type MCPHandlers = typeof MCP_TOOL_HANDLERS

export type TempadWindowHandlers = Omit<MCPHandlers, 'get_code'> & {
  get_code: (args?: WindowGetCodeParametersInput) => Promise<GetCodeReadResult>
}

declare global {
  interface Window {
    tempadTools?: Partial<TempadWindowHandlers>
  }
}

export const WINDOW_TEMPAD_TOOL_HANDLERS: TempadWindowHandlers = {
  ...MCP_TOOL_HANDLERS,
  get_code: handleWindowGetCode
}

function isMcpToolName(name: string): name is keyof MCPHandlers {
  return Object.hasOwn(MCP_TOOL_HANDLERS, name)
}

export async function runMcpTool(
  name: string,
  args: unknown,
  check?: CheckCanvasWrite
): Promise<unknown> {
  if (!isMcpToolName(name)) {
    throw new Error(`No handler registered for tool "${name}".`)
  }
  const handler = MCP_TOOL_HANDLERS[name] as (args?: unknown) => Promise<unknown>
  let parsed: unknown
  try {
    parsed = MCP_TOOL_SCHEMAS[name].parse(args ?? {})
  } catch (error) {
    throw name === 'apply_canvas' ? canvasAbortedError(error) : error
  }
  if (name === 'apply_canvas' && check)
    return handleApplyCanvas(parsed as Parameters<typeof handleApplyCanvas>[0], check)
  return handler(parsed)
}

function exposeToolsOnWindow(): void {
  if (!import.meta.env.DEV || typeof window === 'undefined') {
    return
  }
  window.tempadTools = {
    ...(window.tempadTools ?? {}),
    ...WINDOW_TEMPAD_TOOL_HANDLERS
  }
}

exposeToolsOnWindow()
