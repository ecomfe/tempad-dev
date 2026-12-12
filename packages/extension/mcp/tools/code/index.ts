import type {
  AssetDescriptor,
  GetCodeParametersInput,
  GetCodeResult,
  GetCodeWarning,
  TokenDefinitions,
  ToolResponseLike
} from '@tempad-dev/shared'

import {
  MCP_GET_CODE_TIMEOUT_MS,
  MCP_TOOL_INLINE_BUDGET_BYTES,
  buildGetCodeToolResult
} from '@tempad-dev/shared'

import type { DevComponent } from '@/types/plugin'
import type { CodegenConfig } from '@/utils/codegen'

import { PluginSandboxError } from '@/plugin-sandbox/client'
import { activePlugin } from '@/ui/state'
import { stringifyComponent } from '@/utils/component'
import { simplifyColorMixToRgba, stripFallback } from '@/utils/css'
import { disambiguateVariableNames } from '@/utils/figma-variables'
import { logger } from '@/utils/log'

import type { TokenReadContext } from '../token/context'
import type { SvgEntry } from './assets'
import type { AssetPlan } from './assets/plan'
import type { GetCodeCacheContext } from './cache'
import type { VisibleTree } from './model'
import type { CodeLanguage, RenderContext } from './render'
import type { PluginComponent } from './render/plugin'
import type { StyleVarResolver } from './tokens'

import { READ_RESPONSE_RESERVE_MS } from '../../read-deadline'
import { currentCodegenConfig } from '../config'
import { collectCandidateVariableIds } from '../token/candidates'
import { createTokenReadContext } from '../token/context'
import { exportVectorAssets } from './assets/export'
import { planAssets } from './assets/plan'
import { preflightGetCodeBudget } from './budget-preflight'
import { createGetCodeCacheContext } from './cache'
import { collectNodeData } from './collect'
import { CodeDeadlineExceededError, createCodeCheckpoint, withCodeDeadline } from './deadline'
import { collectUnboundColorLiteralClusters } from './literal-clusters'
import {
  CodeBudgetExceededError,
  assertToolResponseWithinBudget,
  buildGetCodeWarnings
} from './messages'
import { getOrderedChildIds, renderShellTree, renderTree } from './render'
import { resolvePluginComponents } from './render/plugin'
import { buildLayoutStyles, prepareStyles } from './styles'
import {
  createTokenConsumerResolver,
  createTokenNameRewriter,
  createStyleVarResolver,
  processTokens,
  resolveStyleMap
} from './tokens'
import { createTokenDiagnostics } from './tokens/diagnostics'
import { mapTokenValues } from './tokens/markup'
import { addVariableModeHints } from './tokens/modes'
import { addSubtreeIds, buildVisibleTree } from './tree'

// Tags that should render children without extra whitespace/newlines.
const COMPACT_TAGS = new Set([
  'a',
  'span',
  'b',
  'strong',
  'i',
  'em',
  'u',
  's',
  'strike',
  'code',
  'br',
  'wbr',
  'small',
  'sub',
  'sup',
  'label',
  'time',
  'p',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'li',
  'dt',
  'dd',
  'th',
  'td',
  'caption',
  'figcaption',
  'summary'
])

type TraceInfo = {
  now: () => number
  stamp: (label: string, start: number) => void
}

type CollectedContext = {
  styles: Map<string, Record<string, string>>
  textSegments: Map<string, StyledTextSegment[] | null>
}

type RenderMode =
  | { kind: 'full' }
  | {
      kind: 'shell'
      omittedNodeIds: string[]
    }

type ShellMode = Extract<RenderMode, { kind: 'shell' }>

type PipelineInput = {
  checkpoint?: () => void
  mode: RenderMode
  rootId: string
  tree: VisibleTree
  ctx: RenderContext
  collected: CollectedContext
  vectorRoots: Set<string>
  rootTag?: string
  lang?: CodeLanguage
  variableIds: Set<string>
  variableCache: Map<string, Variable | null>
  tokenContext: TokenReadContext
  resolveTokens?: boolean
  trace?: TraceInfo
}

type PipelineOutput = {
  code: string
  lang: CodeLanguage
  pluginApplied: boolean
  tokens?: TokenDefinitions
  tokenWarnings?: GetCodeWarning[]
}

export type GetCodeRuntimeOptions = {
  unbounded?: boolean
  formatResult?: (result: GetCodeResult) => ToolResponseLike
  cache?: GetCodeCacheContext
}

type RenderStep = 'render' | 'stringify' | 'transform'

type RenderedMarkup = {
  component: DevComponent
  serialize: (component: DevComponent) => string
  lang: CodeLanguage
  pluginApplied: boolean
  fontStyleVariableIds: Set<string>
  textStyleInputs: Array<{ style: Record<string, string>; node?: SceneNode }>
}

export async function handleGetCode(
  nodes: SceneNode[],
  preferredLang?: CodeLanguage,
  resolveTokens?: boolean,
  vectorMode: GetCodeParametersInput['vectorMode'] = 'smart',
  runtimeOptions: GetCodeRuntimeOptions = {}
): Promise<GetCodeResult> {
  const measure = typeof __DEV__ !== 'undefined' && __DEV__
  const trace = measure ? createTrace() : undefined
  const now = trace?.now ?? (() => 0)
  const stamp = trace?.stamp ?? (() => {})

  const [node] = nodes
  if (nodes.length !== 1 || !node) {
    throw new Error('Select exactly one node or provide a single root node id.')
  }

  if (!node.visible) {
    throw new Error('The selected node is not visible.')
  }

  const t = now()
  const fullTimeoutMs = (MCP_GET_CODE_TIMEOUT_MS * 2) / 3
  const startedAt = performance.now()
  const cache = runtimeOptions.cache ?? createGetCodeCacheContext(undefined, { metrics: measure })
  const tree = buildVisibleTree(
    nodes,
    runtimeOptions.unbounded ? undefined : createCodeCheckpoint(fullTimeoutMs),
    cache
  )
  stamp('tree', t)
  const rootId = tree.rootIds[0]
  if (!rootId) {
    throw new Error('No renderable nodes found for the current selection.')
  }
  if (tree.stats.capped) {
    const depth = tree.stats.depthLimit ?? tree.stats.maxDepth
    logger.warn(`[get_code] Tree depth capped at ${depth}; output may be incomplete.`)
  }

  const tokenContext = (cache.tokens ??= createTokenReadContext(
    currentCodegenConfig(),
    activePlugin.value?.code,
    cache.variables
  ))
  const pluginName = (cache.pluginName ??= activePlugin.value?.name ?? 'none')
  const assetPlan: { current?: AssetPlan } = {}
  const generate = (signal?: AbortSignal, forceShell = false, checkpoint?: () => void) =>
    generateCode({
      nodes,
      preferredLang,
      resolveTokens,
      vectorMode,
      runtimeOptions,
      tree,
      rootId,
      trace,
      tokenContext,
      assetPlan,
      cache: { ...cache, pluginName, signal, checkpoint },
      forceShell,
      checkpoint
    })
  const root = tree.nodes.get(rootId)
  if (runtimeOptions.unbounded) return generate()

  // Even a single native read can stall. Leave time for a terminal response
  // so the page and Hub can release the operation without a tab reload.
  const canSplit = root?.assetKind !== 'vector' && (!!root?.children.length || tree.stats.capped)
  const workMs = canSplit ? fullTimeoutMs : MCP_GET_CODE_TIMEOUT_MS - READ_RESPONSE_RESERVE_MS
  try {
    return await withCodeDeadline(workMs - (performance.now() - startedAt), (signal, checkpoint) =>
      generate(signal, false, checkpoint)
    )
  } catch (error) {
    if (
      !canSplit ||
      (!(error instanceof CodeDeadlineExceededError) &&
        !(error instanceof PluginSandboxError && error.code === 'timeout'))
    )
      throw error
    return withCodeDeadline(MCP_GET_CODE_TIMEOUT_MS / 6, (signal, checkpoint) =>
      generate(signal, true, checkpoint)
    )
  }
}

async function generateCode({
  nodes,
  preferredLang,
  resolveTokens,
  vectorMode,
  runtimeOptions,
  tree,
  rootId,
  trace,
  tokenContext,
  assetPlan,
  cache,
  forceShell,
  checkpoint
}: {
  nodes: SceneNode[]
  preferredLang?: CodeLanguage
  resolveTokens?: boolean
  vectorMode: GetCodeParametersInput['vectorMode']
  runtimeOptions: GetCodeRuntimeOptions
  tree: VisibleTree
  rootId: string
  trace?: ReturnType<typeof createTrace>
  tokenContext: TokenReadContext
  assetPlan: { current?: AssetPlan }
  cache: GetCodeCacheContext & { pluginName: string }
  forceShell: boolean
  checkpoint?: () => void
}): Promise<GetCodeResult> {
  const now = trace?.now ?? (() => 0)
  const stamp = trace?.stamp ?? (() => {})
  const traceInfo: TraceInfo | undefined = trace ? { now, stamp } : undefined
  const { config, pluginCode } = tokenContext
  const getAssetPlan = () => (assetPlan.current ??= planAssets(tree, undefined, cache))
  if (forceShell) {
    // A vector container may depend on masks or compositing across its children.
    // Reuse the full read's plan, including plugin overrides, whenever available.
    if (getAssetPlan().vectorRoots.has(rootId)) throw new CodeDeadlineExceededError()
  }
  const maxResultBytes = runtimeOptions.unbounded
    ? Number.MAX_SAFE_INTEGER
    : MCP_TOOL_INLINE_BUDGET_BYTES
  const formatResult = runtimeOptions.formatResult ?? buildGetCodeToolResult
  const budgetPreflight = forceShell
    ? undefined
    : preflightGetCodeBudget(tree, rootId, {
        maxResultBytes,
        pluginEnabled: !!pluginCode,
        unbounded: !!runtimeOptions.unbounded,
        getAssetPlan,
        checkpoint
      })
  const earlyShell = forceShell || budgetPreflight?.kind === 'shell'
  checkpoint?.()

  let t = now()
  const variableCache = cache.variables
  const nodeVariableIds = new Map<string, ReadonlySet<string>>()
  const variableIds = collectCandidateVariableIds(
    earlyShell ? nodes : [...tree.nodes.values()].map((snapshot) => snapshot.node),
    cache.readers,
    {
      checkpoint,
      traverseChildren: false,
      captureNodeId: (id) => tree.nodes.has(id),
      onNodeVariableIds: (id, ids) => nodeVariableIds.set(id, ids)
    }
  )
  cache.readers = {
    ...cache.readers,
    variableNames: disambiguateVariableNames(variableIds, cache.readers.getVariableById, checkpoint)
  }
  stamp('vars', t)
  checkpoint?.()

  const { pluginComponents, pluginSkipped } = pluginCode
    ? await collectPluginOutput(tree, config, pluginCode, preferredLang, cache, earlyShell)
    : { pluginComponents: undefined, pluginSkipped: new Set<string>() }
  cache.signal?.throwIfAborted()
  checkpoint?.()

  t = now()
  const plan = earlyShell
    ? { vectorRoots: new Set<string>(), skippedIds: new Set<string>() }
    : (assetPlan.current ?? planAssets(tree, pluginSkipped, cache))
  if (!earlyShell) assetPlan.current = plan
  stamp('plan-assets', t)

  const assetRegistry = new Map<string, AssetDescriptor>()
  // Retain child geometry for shell ordering, but visit only the root in every
  // collection, sanitization and mode-hint pass.
  const workTree = earlyShell ? { ...tree, order: tree.rootIds } : tree
  t = now()
  checkpoint?.()
  const collected = await collectNodeData(
    workTree,
    config,
    assetRegistry,
    cache,
    buildSkipIds(plan.skippedIds, pluginSkipped),
    nodeVariableIds,
    plan.vectorRoots,
    checkpoint
  )
  cache.signal?.throwIfAborted()
  checkpoint?.()
  stamp('collect', t)

  if (earlyShell) {
    ensureEarlyShellRootPositioning(rootId, tree, collected.styles)
  }

  const { layout: layoutStyles } = prepareStyles({
    tree: workTree,
    styles: collected.styles,
    vectorRoots: plan.vectorRoots,
    cache,
    trace: traceInfo
  })

  t = now()
  checkpoint?.()
  const svgs = earlyShell
    ? new Map<string, SvgEntry>()
    : await exportVectorAssets(tree, plan, config, assetRegistry, vectorMode, cache, checkpoint)
  cache.signal?.throwIfAborted()
  checkpoint?.()
  stamp('export-assets', t)

  const nodeMap = earlyShell ? new Map([[rootId, nodes[0]!]]) : buildNodeMap(collected.nodes)
  const ctx: RenderContext = {
    signal: cache.signal,
    styles: collected.styles,
    layout: layoutStyles,
    nodes: nodeMap,
    svgs,
    textSegments: collected.textSegments,
    pluginComponents,
    pluginCode,
    config,
    readers: cache.readers,
    preferredLang
  }

  const rootTag = collected.nodes.get(rootId)?.tag
  const codegen = {
    plugin: cache.pluginName,
    config
  }
  const baseInput: Omit<PipelineInput, 'mode'> = {
    checkpoint,
    rootId,
    tree: workTree,
    ctx,
    collected,
    vectorRoots: plan.vectorRoots,
    rootTag,
    lang: preferredLang,
    variableIds,
    variableCache,
    tokenContext,
    resolveTokens,
    trace: traceInfo
  }
  const allAssets = Array.from(assetRegistry.values())
  const { rootVideoPreviewAssetHashes, videoPreviewAssetHashes } = collected
  const root3dWarning = collected.threeDWarnings?.get(rootId)
  const shellTransformWarnings = root3dWarning ? [root3dWarning] : undefined

  if (earlyShell) {
    const shellMode = createShellMode(rootId, tree, ctx)
    const shell = shellMode
      ? await tryRenderPipeline({
          ...baseInput,
          mode: shellMode
        })
      : null
    if (!shell) {
      throw new Error(
        'Unable to build a shell for the selection. Retry with a smaller nodeId subtree.'
      )
    }

    const warnings = buildGetCodeWarnings(shell.code, {
      depthCapped: tree.stats.capped,
      shell: true,
      tokenWarnings: shell.tokenWarnings,
      transformWarnings: shellTransformWarnings
    })
    const assets = selectAssetsForCode(allAssets, shell.code, videoPreviewAssetHashes)
    const result = buildCodeResult(shell, codegen, assets, undefined, warnings)
    assertToolResponseWithinBudget(formatResult(result), maxResultBytes)
    if (trace) {
      logTrace(
        trace,
        `nodes=${tree.order.length} collected=1 assets=${assets.length} shell=${forceShell ? 'timeout' : 'early'} preflightNodes=${budgetPreflight?.kind === 'shell' ? budgetPreflight.scannedDescendants : 0}${formatCacheMetrics(cache)}`
      )
    }
    return result
  }

  try {
    const output = await renderPipeline({
      ...baseInput,
      mode: { kind: 'full' }
    })
    // A fallback shell may omit the plugin child that established the output language.
    baseInput.lang = output.lang
    const literalClusters = resolveTokens
      ? undefined
      : collectUnboundColorLiteralClusters(collected.styles, tree)
    const warnings = buildGetCodeWarnings(output.code, {
      depthCapped: tree.stats.capped,
      literalClusters,
      tokenWarnings: output.tokenWarnings,
      transformWarnings: [...(collected.threeDWarnings?.values() ?? [])]
    })
    const assets = selectAssetsForCode(allAssets, output.code, videoPreviewAssetHashes)
    const result = buildCodeResult(output, codegen, assets, literalClusters, warnings)
    assertToolResponseWithinBudget(formatResult(result), maxResultBytes)

    if (trace) {
      logTrace(
        trace,
        `nodes=${tree.order.length} text=${collected.textSegments.size} vectors=${plan.vectorRoots.size} assets=${assets.length}${runtimeOptions.unbounded ? ' budget=unbounded' : ''}${formatCacheMetrics(cache)}`
      )
    }

    return result
  } catch (error) {
    if (!(error instanceof CodeBudgetExceededError)) {
      throw error
    }

    const shellMode = createShellMode(rootId, tree, ctx)
    if (!shellMode) {
      throw error
    }

    const shell = await tryRenderPipeline({
      ...baseInput,
      mode: shellMode
    })
    if (shell == null) {
      throw error
    }

    const warnings = buildGetCodeWarnings(shell.code, {
      depthCapped: tree.stats.capped,
      shell: true,
      tokenWarnings: shell.tokenWarnings,
      transformWarnings: shellTransformWarnings
    })
    const assets = selectAssetsForCode(allAssets, shell.code, rootVideoPreviewAssetHashes)
    const result = buildCodeResult(shell, codegen, assets, undefined, warnings)

    try {
      assertToolResponseWithinBudget(formatResult(result), maxResultBytes)
    } catch (shellError) {
      if (shellError instanceof CodeBudgetExceededError) {
        throw error
      }
      throw shellError
    }

    if (trace) {
      logTrace(
        trace,
        `nodes=${tree.order.length} text=${collected.textSegments.size} vectors=${plan.vectorRoots.size} assets=${assets.length} shell${formatCacheMetrics(cache)}`
      )
    }

    return result
  }
}

function ensureEarlyShellRootPositioning(
  rootId: string,
  tree: VisibleTree,
  styles: Map<string, Record<string, string>>
): void {
  const root = tree.nodes.get(rootId)
  if (!root?.children.length) return
  if (root.node.type === 'GROUP' || root.node.type === 'BOOLEAN_OPERATION') return
  const style = styles.get(rootId)
  if (!style || (style.position && style.position !== 'static')) return
  styles.set(rootId, { ...style, position: 'relative' })
}

async function tryRenderPipeline(input: PipelineInput): Promise<PipelineOutput | null> {
  const diagnostics = createTokenDiagnostics()
  addVariableModeHints(
    input.tree,
    input.variableIds,
    input.tokenContext,
    diagnostics.report,
    input.checkpoint
  )
  const rendered = await renderMarkup(input)
  if (!rendered) {
    return null
  }
  return finalizeRenderedOutput(input, rendered, diagnostics)
}

function createShellMode(rootId: string, tree: VisibleTree, ctx: RenderContext): ShellMode | null {
  const rootSnapshot = tree.nodes.get(rootId)
  if (!rootSnapshot?.children.length) return null

  const omittedNodeIds = getOrderedChildIds(rootSnapshot, ctx.styles.get(rootId) ?? {}, tree)
  if (!omittedNodeIds.length) return null

  return {
    kind: 'shell',
    omittedNodeIds
  }
}

async function renderPipeline(input: PipelineInput): Promise<PipelineOutput> {
  const output = await tryRenderPipeline(input)
  if (!output) {
    throw new Error('Unable to build markup for the current selection.')
  }

  return output
}

async function finalizeRenderedOutput(
  input: PipelineInput,
  rendered: RenderedMarkup,
  diagnostics: ReturnType<typeof createTokenDiagnostics>
): Promise<PipelineOutput> {
  const collected = getTokenCollectedContext(input)
  input.ctx.signal?.throwIfAborted()
  input.checkpoint?.()
  const {
    code: rewrittenCode,
    tokensByCanonical,
    sourceIndex,
    tokenMatcher,
    resolveNodeIds,
    rewriteMap
  } = await processTokens({
    component: rendered.component,
    serialize: rendered.serialize,
    variableIds: input.variableIds,
    variableNames: input.ctx.readers?.variableNames,
    fontStyleVariableIds: rendered.fontStyleVariableIds,
    variableCache: input.variableCache,
    styles: collected.styles,
    textSegments: collected.textSegments,
    svgs: input.ctx.svgs,
    config: input.ctx.config,
    pluginCode: input.ctx.pluginCode,
    resolveTokens: input.resolveTokens,
    tokenContext: input.tokenContext,
    report: diagnostics.report,
    stamp: input.trace?.stamp,
    now: input.trace?.now,
    checkpoint: input.checkpoint
  })
  input.ctx.signal?.throwIfAborted()
  input.checkpoint?.()

  let outputCode = rewrittenCode

  if (sourceIndex.size) {
    const now = input.trace?.now
    const stamp = input.trace?.stamp
    const t = now ? now() : 0
    const hasTargetNodes = !input.resolveTokens || !resolveNodeIds || resolveNodeIds.size > 0
    if (hasTargetNodes) {
      input.checkpoint?.()
      const resolved = await rerenderResolvedOutput({
        ...input,
        collected,
        lang: rendered.lang,
        textStyleInputs: rendered.textStyleInputs,
        sourceIndex,
        resolveNodeIds,
        tokenMatcher,
        styleResolver: input.resolveTokens
          ? undefined
          : createTokenConsumerResolver(
              tokensByCanonical,
              sourceIndex,
              rewriteMap,
              diagnostics.report
            ),
        report: diagnostics.report
      })
      if (resolved) {
        const rewriteNames = createTokenNameRewriter(rewriteMap ?? new Map())
        outputCode = resolved.serialize(
          mapTokenValues(resolved.component, (value, syntax) =>
            rewriteNames(stripFallback(value, syntax), syntax)
          )
        )
      }
    }
    if (stamp && now) {
      stamp('tokens:resolve', t)
    }
  }

  const tokensPayload = Object.keys(tokensByCanonical).length ? tokensByCanonical : undefined
  return {
    lang: rendered.lang,
    code: outputCode,
    pluginApplied: rendered.pluginApplied || !!rewriteMap?.size,
    tokenWarnings: diagnostics.warnings(),
    ...(tokensPayload ? { tokens: tokensPayload } : {})
  }
}

function getTokenCollectedContext(input: PipelineInput): CollectedContext {
  if (input.mode.kind !== 'shell') {
    return input.collected
  }

  const styles = new Map<string, Record<string, string>>()
  const rootStyle = input.collected.styles.get(input.rootId)
  if (rootStyle) {
    styles.set(input.rootId, rootStyle)
  }

  const textSegments = new Map<string, StyledTextSegment[] | null>()
  const rootSegments = input.collected.textSegments.get(input.rootId)
  if (rootSegments !== undefined) {
    textSegments.set(input.rootId, rootSegments)
  }

  return { styles, textSegments }
}

async function rerenderResolvedOutput({
  sourceIndex,
  resolveNodeIds,
  tokenMatcher,
  styleResolver,
  textStyleInputs,
  report,
  ...input
}: {
  sourceIndex: Map<string, string>
  resolveNodeIds?: Set<string>
  tokenMatcher?: (value: string) => boolean
  styleResolver?: StyleVarResolver
  textStyleInputs: RenderedMarkup['textStyleInputs']
  report: ReturnType<typeof createTokenDiagnostics>['report']
} & PipelineInput & {
    lang: CodeLanguage
  }): Promise<RenderedMarkup | null> {
  const resolveStyleVars =
    styleResolver ??
    createStyleVarResolver(
      sourceIndex,
      input.variableCache,
      input.ctx.config,
      resolveNodeIds,
      tokenMatcher,
      input.tokenContext,
      report
    )
  const resolvedStyles = resolveStyleMap(input.collected.styles, input.ctx.nodes, resolveStyleVars)
  const resolvedSvgs = resolveSvgEntries(input.ctx.svgs, input.ctx.nodes, resolveStyleVars)
  if (
    !resolvedEntriesChanged(input.collected.styles, resolvedStyles) &&
    !resolvedEntriesChanged(input.ctx.svgs, resolvedSvgs) &&
    !textStyleInputs.some(({ style, node }) => resolveStyleVars(style, node) !== style)
  ) {
    return null
  }
  const resolvedLayout = buildLayoutStyles(resolvedStyles, input.vectorRoots)
  const resolvedCtx: RenderContext = {
    ...input.ctx,
    // Each render detects its language independently; keep the first result language below.
    detectedLang: undefined,
    styles: resolvedStyles,
    layout: resolvedLayout,
    svgs: resolvedSvgs,
    resolveStyleVars
  }

  return renderMarkup({
    ...input,
    ctx: resolvedCtx,
    lang: input.lang,
    transform: simplifyColorMixToRgba
  })
}

function resolvedEntriesChanged<T>(original: Map<string, T>, resolved: Map<string, T>): boolean {
  if (original === resolved) return false
  for (const [id, value] of resolved) {
    if (value !== original.get(id)) return true
  }
  return false
}

function resolveSvgEntries(
  svgs: Map<string, SvgEntry>,
  nodes: Map<string, SceneNode>,
  resolver: (style: Record<string, string>, node?: SceneNode) => Record<string, string>
): Map<string, SvgEntry> {
  const out = new Map<string, SvgEntry>()

  for (const [id, entry] of svgs.entries()) {
    const presentationStyle = entry.presentationStyle
    if (!presentationStyle || !Object.keys(presentationStyle).length) {
      out.set(id, entry)
      continue
    }

    const resolvedPresentationStyle = resolver(presentationStyle, nodes.get(id))
    if (resolvedPresentationStyle === presentationStyle) {
      out.set(id, entry)
      continue
    }

    out.set(id, {
      ...entry,
      presentationStyle: resolvedPresentationStyle
    })
  }

  return out
}

async function collectPluginOutput(
  tree: VisibleTree,
  config: CodegenConfig,
  pluginCode: string,
  preferredLang: CodeLanguage | undefined,
  cache: GetCodeCacheContext,
  rootOnly: boolean
): Promise<{
  pluginComponents: Map<string, PluginComponent | null>
  pluginSkipped: Set<string>
}> {
  const pluginComponents = new Map<string, PluginComponent | null>()
  const pluginSkipped = new Set<string>()
  let pending = tree.rootIds

  // Batch the outermost available instances first. Descend only if the plugin
  // falls back, since a replacement never renders its native children.
  while (pending.length) {
    const instances: InstanceNode[] = []
    const stack = pending.toReversed()
    while (stack.length) {
      cache.checkpoint?.()
      const snapshot = tree.nodes.get(stack.pop()!)
      if (!snapshot) continue
      if (snapshot.node.type === 'INSTANCE') {
        instances.push(snapshot.node)
      } else if (!rootOnly) {
        for (let index = snapshot.children.length - 1; index >= 0; index -= 1) {
          stack.push(snapshot.children[index]!)
        }
      }
    }

    pending = []
    if (!instances.length) break
    const components = await resolvePluginComponents(
      instances,
      config,
      pluginCode,
      preferredLang,
      cache
    )
    for (const [index, node] of instances.entries()) {
      const component = components[index] ?? null
      pluginComponents.set(node.id, component)
      const children = tree.nodes.get(node.id)!.children
      if (component) {
        for (const id of children) addSubtreeIds(id, tree, pluginSkipped)
      } else if (!rootOnly) {
        for (const id of children) pending.push(id)
      }
    }
  }

  return { pluginComponents, pluginSkipped }
}

function buildSkipIds(base: Set<string>, extra: Set<string>): Set<string> {
  if (!extra.size) return base
  if (!base.size) return extra
  return new Set<string>([...base, ...extra])
}

function buildNodeMap(nodes: Map<string, { node: SceneNode }>): Map<string, SceneNode> {
  const out = new Map<string, SceneNode>()
  nodes.forEach((snap, id) => out.set(id, snap.node))
  return out
}

async function renderMarkup({
  mode,
  rootId,
  tree,
  ctx,
  rootTag,
  lang,
  transform,
  trace,
  checkpoint
}: PipelineInput & {
  transform?: (markup: string) => string
}): Promise<RenderedMarkup | null> {
  const clock = trace?.now
  let t = clock ? clock() : 0
  checkpoint?.()
  const fontStyleVariableIds = new Set<string>()
  let pluginApplied = false
  const textStyleInputs: RenderedMarkup['textStyleInputs'] = []
  const renderContext: RenderContext = {
    ...ctx,
    fontStyleVariableIds,
    onPluginReplacement: () => {
      pluginApplied = true
    },
    // Capture the actual run styles while rendering, including inheritance pruning
    // and normal-weight resets. Token checks can reuse them without native reads.
    resolveStyleVars:
      ctx.resolveStyleVars ??
      ((style, node) => {
        textStyleInputs.push({ style, node })
        return style
      })
  }
  const rendered = await renderTreeForMode(mode, rootId, tree, renderContext)
  checkpoint?.()
  if (!rendered) {
    return null
  }
  stampRenderPhase(trace, mode, 'render', t)

  const resolvedLang = lang ?? renderContext.detectedLang ?? 'jsx'
  t = clock ? clock() : 0
  const component: DevComponent =
    typeof rendered === 'string'
      ? { name: rootTag || 'div', props: { 'data-hint-id': rootId }, children: [rendered] }
      : rendered
  const transformed = transform ? mapTokenValues(component, transform) : component
  stampRenderPhase(trace, mode, 'transform', t)
  const serialize = (value: DevComponent) => {
    const start = clock ? clock() : 0
    const code = stringifyComponent(value, { lang: resolvedLang, isInline: isCompactTag })
    stampRenderPhase(trace, mode, 'stringify', start)
    return code
  }
  return {
    component: transformed,
    serialize,
    lang: resolvedLang,
    pluginApplied,
    fontStyleVariableIds,
    textStyleInputs
  }
}

function isCompactTag(tag: string): boolean {
  return COMPACT_TAGS.has(tag)
}

async function renderTreeForMode(
  mode: RenderMode,
  rootId: string,
  tree: VisibleTree,
  ctx: RenderContext
): Promise<DevComponent | string | null> {
  if (mode.kind === 'shell') {
    return renderShellTree(rootId, tree, ctx, mode.omittedNodeIds)
  }

  return renderTree(rootId, tree, ctx)
}

function stampRenderPhase(
  trace: TraceInfo | undefined,
  mode: RenderMode,
  step: RenderStep,
  start: number
): void {
  if (!trace) {
    return
  }

  const label = mode.kind === 'shell' ? `${step}:shell` : step
  trace.stamp(label, start)
}

function selectAssetsForCode(
  assets: AssetDescriptor[],
  code: string,
  supplementalAssetHashes?: ReadonlySet<string>
): AssetDescriptor[] {
  return assets.filter(
    (asset) =>
      code.includes(asset.url) ||
      code.includes(asset.hash) ||
      supplementalAssetHashes?.has(asset.hash)
  )
}

function buildCodeResult(
  output: PipelineOutput,
  codegen: GetCodeResult['codegen'],
  assets: AssetDescriptor[],
  literalClusters?: GetCodeResult['literalClusters'],
  warnings?: GetCodeResult['warnings']
): GetCodeResult {
  return {
    lang: output.lang,
    code: output.code,
    ...(assets.length ? { assets } : {}),
    ...(output.tokens ? { tokens: output.tokens } : {}),
    ...(literalClusters?.length ? { literalClusters } : {}),
    codegen: { ...codegen, plugin: output.pluginApplied ? codegen.plugin : 'none' },
    ...(warnings?.length ? { warnings } : {})
  }
}

function createTrace() {
  const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now())
  const startedAt = now()
  const timings: Array<[string, number]> = []
  const stamp = (label: string, start: number) => {
    const elapsed = Math.round((now() - start) * 10) / 10
    timings.push([label, elapsed])
  }

  return { now, startedAt, timings, stamp }
}

function logTrace(
  trace: { now: () => number; startedAt: number; timings: Array<[string, number]> },
  info: string
) {
  const elapsed = Math.round((trace.now() - trace.startedAt) * 10) / 10
  logger.debug(`get_code total ${elapsed}ms`)
  if (trace.timings.length) {
    const detail = trace.timings.map(([label, ms]) => `${label}=${ms}ms`).join(' ')
    logger.debug(`get_code timings ${detail} (${info})`)
  }
}

function formatCacheMetrics(cache: { metrics?: { [key: string]: number } }): string {
  if (!cache.metrics) return ''
  const {
    nodeSemanticHits,
    nodeSemanticMisses,
    styleHits,
    styleMisses,
    paintStyleHits,
    paintStyleMisses,
    variableHits,
    variableMisses,
    textRangeHits,
    textRangeMisses,
    vectorAnalysisHits,
    vectorAnalysisMisses,
    vectorExportCandidates,
    vectorExportSkippedMissing,
    vectorExportSkippedZeroBounds,
    vectorExportNull,
    vectorExportUploaded,
    vectorExportThemeableInline,
    vectorExportRawInline
  } = cache.metrics
  return [
    `cache=node(${nodeSemanticHits}/${nodeSemanticMisses})`,
    `style(${styleHits}/${styleMisses})`,
    `paint-style(${paintStyleHits}/${paintStyleMisses})`,
    `var(${variableHits}/${variableMisses})`,
    `text-range(${textRangeHits}/${textRangeMisses})`,
    `vector-analysis(${vectorAnalysisHits}/${vectorAnalysisMisses})`,
    `vector-export(candidates=${vectorExportCandidates} missing=${vectorExportSkippedMissing} zero=${vectorExportSkippedZeroBounds} null=${vectorExportNull} uploaded=${vectorExportUploaded} themeable-inline=${vectorExportThemeableInline} raw-inline=${vectorExportRawInline})`
  ].join(' ')
}
