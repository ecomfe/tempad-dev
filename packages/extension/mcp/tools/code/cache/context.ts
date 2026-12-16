import { getStylePaints, isRenderablePaint } from '@/utils/figma-paint'

import type { CacheMetrics, GetCodeCacheContext, PaintStyleSummary } from './types'

import { getNodeSemanticsCached } from './node-semantics'

function createDefaultMetrics(): CacheMetrics {
  return {
    nodeSemanticHits: 0,
    nodeSemanticMisses: 0,
    styleHits: 0,
    styleMisses: 0,
    paintStyleHits: 0,
    paintStyleMisses: 0,
    variableHits: 0,
    variableMisses: 0,
    textRangeHits: 0,
    textRangeMisses: 0,
    vectorAnalysisHits: 0,
    vectorAnalysisMisses: 0,
    vectorExportCandidates: 0,
    vectorExportSkippedMissing: 0,
    vectorExportSkippedZeroBounds: 0,
    vectorExportNull: 0,
    vectorExportUploaded: 0,
    vectorExportThemeableInline: 0,
    vectorExportRawInline: 0
  }
}

export function createGetCodeCacheContext(
  variableCache = new Map<string, Variable | null>(),
  options?: { metrics?: boolean }
): GetCodeCacheContext {
  const textRangeBindings = new WeakMap<
    TextNode,
    Map<string, ReturnType<TextNode['getRangeBoundVariable']>>
  >()
  const ctx: GetCodeCacheContext = {
    rawCss: new Map(),
    pluginResponses: new Map(),
    imageAssets: new Map(),
    imageSizes: new Map(),
    variables: variableCache,
    styles: new Map<string, BaseStyle | null>(),
    paintStyles: new Map<string, PaintStyleSummary | null>(),
    childOverflow: new WeakMap(),
    inferredLayouts: new Map(),
    nodeSemantics: new Map(),
    vectorAnalysis: new Map(),
    metrics: options?.metrics ? createDefaultMetrics() : undefined,
    readers: {
      getBoundVariables: (node) => getNodeSemanticsCached(node, ctx).boundVariables,
      getStyleById: (id) => getStyleByIdFromContext(id, ctx),
      getVariableById: (id) => getVariableByIdFromContext(id, ctx),
      getRangeBoundVariable: (node, start, end, field) => {
        let bindings = textRangeBindings.get(node)
        if (!bindings) {
          bindings = new Map()
          textRangeBindings.set(node, bindings)
        }
        const key = `${start}:${end}:${field}`
        if (bindings.has(key)) {
          incrementMetric(ctx.metrics, 'textRangeHits')
          return bindings.get(key)!
        }
        incrementMetric(ctx.metrics, 'textRangeMisses')
        const binding = node.getRangeBoundVariable(start, end, field)
        bindings.set(key, binding)
        return binding
      }
    }
  }

  return ctx
}

export function getRawCssCached(
  node: SceneNode,
  ctx: GetCodeCacheContext
): Promise<Record<string, string>> {
  ctx.signal?.throwIfAborted()
  ctx.checkpoint?.()
  let css = ctx.rawCss.get(node.id)
  if (!css) {
    css = readCss(node)
    ctx.rawCss.set(node.id, css)
  }
  return css
}

// Dispatch at the checkpoint, and cache synchronous throws as well as rejections.
async function readCss(node: SceneNode): Promise<Record<string, string>> {
  return node.getCSSAsync()
}

export function getVariableByIdFromContext(id: string, ctx: GetCodeCacheContext): Variable | null {
  if (ctx.variables.has(id)) {
    incrementMetric(ctx.metrics, 'variableHits')
    return ctx.variables.get(id) ?? null
  }

  incrementMetric(ctx.metrics, 'variableMisses')
  const variable = figma.variables.getVariableById(id)
  ctx.variables.set(id, variable ?? null)
  return variable ?? null
}

export function getStyleByIdFromContext(id: string, ctx: GetCodeCacheContext): BaseStyle | null {
  if (ctx.styles.has(id)) {
    incrementMetric(ctx.metrics, 'styleHits')
    return ctx.styles.get(id) ?? null
  }

  incrementMetric(ctx.metrics, 'styleMisses')
  const style = figma.getStyleById(id)
  ctx.styles.set(id, style ?? null)
  return style ?? null
}

export function getPaintStyleCached(
  styleId: string | null,
  ctx: GetCodeCacheContext
): PaintStyleSummary | null {
  if (!styleId) return null
  if (ctx.paintStyles.has(styleId)) {
    incrementMetric(ctx.metrics, 'paintStyleHits')
    return ctx.paintStyles.get(styleId) ?? null
  }

  incrementMetric(ctx.metrics, 'paintStyleMisses')

  const paints = getStylePaints(getStyleByIdFromContext(styleId, ctx))
  if (!paints) {
    ctx.paintStyles.set(styleId, null)
    return null
  }

  const visiblePaints = paints.filter(isRenderablePaint)
  const singleVisiblePaint = visiblePaints.length === 1 ? (visiblePaints[0] ?? null) : null
  const singleVisibleSolidPaint =
    singleVisiblePaint?.type === 'SOLID' && singleVisiblePaint.color ? singleVisiblePaint : null

  const summary: PaintStyleSummary = {
    id: styleId,
    paints,
    visiblePaintCount: visiblePaints.length,
    singleVisiblePaint,
    singleVisibleSolidPaint
  }

  ctx.paintStyles.set(styleId, summary)
  return summary
}

function incrementMetric(metrics: CacheMetrics | undefined, key: keyof CacheMetrics): void {
  if (!metrics) {
    return
  }

  metrics[key] += 1
}
