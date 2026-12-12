import type {
  CodegenBatchRequestPayload,
  CodegenJobPayload,
  RequestPayload,
  ResponsePayload,
  SerializeOptions,
  VariableDisplayMode
} from '@/types/codegen'
import type { DesignComponent } from '@/types/plugin'

import { generateCodegenPayload } from '@/codegen/generate'
import { PluginSandboxError } from '@/plugin-sandbox/client'
import { inspectSandboxValue } from '@/plugin-sandbox/limits'
import { PLUGIN_SANDBOX_WORKER } from '@/plugin-sandbox/protocol'
import { requestPluginSandbox } from '@/plugin-sandbox/requester'
import { validateCodegenBatchResponse, validateCodegenResponse } from '@/plugin-sandbox/validation'

import { getDesignComponent } from './component'
import { applyFigma3dStyles, readFigma3d } from './figma-3d'
import { resolveStylesFromNode } from './figma-style/style-resolver'
import { formatNodeStyleForPluginVariables, formatNodeStyleForUi } from './variable-output'

const CODEGEN_PREPARE_CONCURRENCY = 4
const CODEGEN_BATCH_CONCURRENCY = 4
const CODEGEN_BATCH_MAX_JOBS = 32
const CODEGEN_JOB_WINDOW = CODEGEN_BATCH_CONCURRENCY * CODEGEN_BATCH_MAX_JOBS

export async function codegen(
  style: Record<string, string>,
  component: DesignComponent | null,
  options: SerializeOptions,
  pluginCode?: string,
  returnDevComponent?: boolean,
  pluginVariableStyle?: Record<string, string>,
  variableSyntax?: Record<string, string>
): Promise<ResponsePayload> {
  return requestCodegen(
    {
      style,
      ...(pluginVariableStyle ? { pluginVariableStyle } : {}),
      ...(variableSyntax && Object.keys(variableSyntax).length ? { variableSyntax } : {}),
      component: component ?? undefined,
      options,
      returnDevComponent
    },
    pluginCode
  )
}

async function requestCodegen(
  job: CodegenJobPayload,
  pluginCode?: string
): Promise<ResponsePayload> {
  if (!pluginCode) {
    // Keep unusual, large CSS values off Figma's main thread.
    const size = inspectSandboxValue(job)
    if (size.ok && size.bytes <= 16 * 1024) return generateCodegenPayload(job, null)
  }
  const response = await requestPluginSandbox<RequestPayload, unknown>(
    PLUGIN_SANDBOX_WORKER.codegen,
    {
      ...job,
      pluginCode
    }
  )
  return validateCodegenResponse(response)
}

async function codegenBatch(
  jobs: CodegenJobPayload[],
  pluginCode?: string
): Promise<ResponsePayload[]> {
  const response = await requestPluginSandbox<CodegenBatchRequestPayload, unknown>(
    PLUGIN_SANDBOX_WORKER.codegen,
    { jobs, pluginCode }
  )
  const results = validateCodegenBatchResponse(response)
  if (results.length !== jobs.length) {
    throw new PluginSandboxError(
      'protocol-error',
      `Plugin returned ${results.length} batch results for ${jobs.length} jobs.`
    )
  }
  return results
}

export type CodegenConfig = {
  cssUnit: 'px' | 'rem'
  rootFontSize: number
  scale: number
}

type CodegenOptions = {
  signal?: AbortSignal
  returnDevComponent?: boolean
  componentOnly?: boolean
  variableDisplay?: VariableDisplayMode
  readCss?: (node: SceneNode) => Promise<Record<string, string>>
}

export function workerUnitOptions(
  config: CodegenConfig
): Pick<SerializeOptions, 'useRem' | 'rootFontSize' | 'scale'> {
  return {
    useRem: config.cssUnit === 'rem',
    rootFontSize: config.rootFontSize,
    scale: config.scale
  }
}

export async function generateCodeBlocksForNode(
  node: SceneNode,
  config: CodegenConfig,
  pluginCode?: string,
  opts?: CodegenOptions
): Promise<ResponsePayload> {
  const job = await prepareCodegenJobForNode(node, config, pluginCode, opts)
  opts?.signal?.throwIfAborted()
  const result = await requestCodegen(job, pluginCode)
  opts?.signal?.throwIfAborted()
  return result
}

export async function generateCodeBlocksForNodes(
  nodes: SceneNode[],
  config: CodegenConfig,
  pluginCode: string,
  opts?: CodegenOptions
): Promise<ResponsePayload[]> {
  const results: ResponsePayload[] = []
  for (const window of chunk(nodes, CODEGEN_JOB_WINDOW)) {
    const jobs: CodegenJobPayload[] = []
    for (const batch of chunk(window, CODEGEN_PREPARE_CONCURRENCY)) {
      opts?.signal?.throwIfAborted()
      jobs.push(
        ...(await Promise.all(
          batch.map((node) => prepareCodegenJobForNode(node, config, pluginCode, opts))
        ))
      )
    }

    const batches = chunk(jobs, CODEGEN_BATCH_MAX_JOBS)
    for (const group of chunk(batches, CODEGEN_BATCH_CONCURRENCY)) {
      opts?.signal?.throwIfAborted()
      const settled = await Promise.allSettled(
        group.map((batch) => codegenBatchWithRecovery(batch, pluginCode, opts?.signal))
      )
      opts?.signal?.throwIfAborted()
      for (const result of settled) {
        if (result.status === 'rejected') throw result.reason
        results.push(...result.value)
      }
    }
  }
  return results
}

async function codegenBatchWithRecovery(
  jobs: CodegenJobPayload[],
  pluginCode: string,
  signal?: AbortSignal
): Promise<ResponsePayload[]> {
  signal?.throwIfAborted()
  try {
    return await codegenBatch(jobs, pluginCode)
  } catch (error) {
    signal?.throwIfAborted()
    if (
      jobs.length <= 1 ||
      !(error instanceof PluginSandboxError) ||
      (error.code !== 'payload-too-large' && error.code !== 'timeout')
    ) {
      throw error
    }
    const midpoint = Math.ceil(jobs.length / 2)
    return [
      ...(await codegenBatchWithRecovery(jobs.slice(0, midpoint), pluginCode, signal)),
      ...(await codegenBatchWithRecovery(jobs.slice(midpoint), pluginCode, signal))
    ]
  }
}

async function prepareCodegenJobForNode(
  node: SceneNode,
  config: CodegenConfig,
  pluginCode?: string,
  opts?: CodegenOptions
): Promise<CodegenJobPayload> {
  const signal = opts?.signal
  signal?.throwIfAborted()
  const css = await (opts?.readCss ? opts.readCss(node) : node.getCSSAsync())
  signal?.throwIfAborted()

  // UI and plugin codegen may emit style-name vars when one CSS value safely represents the style.
  const resolved = await resolveStylesFromNode({ ...css }, node, undefined, {
    emitSafeStyleNameVars: true
  })
  signal?.throwIfAborted()
  const style = applyFigma3dStyles(
    resolved,
    readFigma3d(node),
    'relativeTransform' in node ? node.relativeTransform : undefined
  )
  const pluginVariableStyle = pluginCode
    ? formatNodeStyleForPluginVariables(style, node)
    : undefined
  const ui = formatNodeStyleForUi(style, node)

  const component = pluginCode ? getDesignComponent(node) : undefined
  const serializeOptions: SerializeOptions = {
    ...workerUnitOptions(config),
    variableDisplay: opts?.variableDisplay
  }

  return {
    style: ui.style,
    ...(pluginVariableStyle ? { pluginVariableStyle } : {}),
    ...(ui.variableSyntax && Object.keys(ui.variableSyntax).length
      ? { variableSyntax: ui.variableSyntax }
      : {}),
    component: component ?? undefined,
    options: serializeOptions,
    returnDevComponent: opts?.returnDevComponent,
    ...(opts?.componentOnly ? { componentOnly: true } : {})
  }
}

function chunk<T>(items: T[], size: number): T[][] {
  return Array.from({ length: Math.ceil(items.length / size) }, (_, index) =>
    items.slice(index * size, (index + 1) * size)
  )
}
