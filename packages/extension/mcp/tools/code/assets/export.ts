import type { AssetDescriptor } from '@tempad-dev/shared'

import type { CodegenConfig } from '@/utils/codegen'

import type { GetCodeCacheContext } from '../cache'
import type { VisibleTree } from '../model'
import type { AssetPlan } from './plan'
import type { SvgEntry, VectorMode } from './vector'

import { getLayoutParent } from '../layout-parent'
import { exportSvgEntry } from './vector'
import { analyzeVectorColorModel } from './vector-semantics'

const VECTOR_EXPORT_CONCURRENCY = 2

// Firefox before 142 lacks scheduler.postTask. MessageChannel still yields a
// browser task without waiting for a throttled background timer.
function yieldForExport(signal?: AbortSignal) {
  if (typeof scheduler !== 'undefined') return scheduler.postTask(() => {}, { signal })
  return new Promise<void>((resolve) => {
    const { port1, port2 } = new MessageChannel()
    port1.onmessage = () => {
      port1.close()
      port2.close()
      resolve()
    }
    port2.postMessage(null)
  })
}

export async function exportVectorAssets(
  tree: VisibleTree,
  plan: AssetPlan,
  config: CodegenConfig,
  assetRegistry: Map<string, AssetDescriptor>,
  vectorMode: VectorMode = 'smart',
  cache?: GetCodeCacheContext,
  checkpoint?: () => void
): Promise<Map<string, SvgEntry>> {
  const svgs = new Map<string, SvgEntry>()
  const candidates: Array<{
    id: string
    node: SceneNode
  }> = []
  const assertActive = () => {
    cache?.signal?.throwIfAborted()
    checkpoint?.()
  }

  for (const id of plan.vectorRoots) {
    assertActive()
    if (cache?.metrics) cache.metrics.vectorExportCandidates += 1
    const snapshot = tree.nodes.get(id)
    if (!snapshot) {
      if (cache?.metrics) cache.metrics.vectorExportSkippedMissing += 1
      continue
    }
    const node = snapshot.node
    const { width, height } = snapshot.bounds
    if (width <= 0 && height <= 0 && !snapshot.renderBounds) {
      if (cache?.metrics) cache.metrics.vectorExportSkippedZeroBounds += 1
      continue
    }
    candidates.push({ id, node })
  }

  for (let index = 0; index < candidates.length; index += VECTOR_EXPORT_CONCURRENCY) {
    // Start a fresh task even for the first batch of a later root. Chained
    // native exports can stall until the next hidden-tab timer wake-up.
    if (globalThis.document?.hidden) await yieldForExport(cache?.signal)
    assertActive()
    const batch = candidates.slice(index, index + VECTOR_EXPORT_CONCURRENCY)
    const results = await Promise.all(
      batch.map(async ({ id, node }) => {
        assertActive()
        const snapshot = tree.nodes.get(id)!
        const parent = getLayoutParent(tree, snapshot)
        const flow =
          !!parent &&
          !('layoutPositioning' in node && node.layoutPositioning === 'ABSOLUTE') &&
          (('layoutMode' in parent.node && parent.node.layoutMode !== 'NONE') ||
            parent.autoLayoutHint === 'inferred')
        const exportedAssets = new Map<string, AssetDescriptor>()
        const colorModel = analyzeVectorColorModel(tree, id, cache)
        assertActive()
        const entry = await exportSvgEntry(node, config, exportedAssets, {
          vectorMode,
          flow,
          colorModel,
          assertActive
        })
        assertActive()
        return { entry, exportedAssets, id }
      })
    )

    assertActive()
    results.forEach(({ entry, exportedAssets, id }) => {
      exportedAssets.forEach((asset, hash) => {
        const existing = assetRegistry.get(hash)
        const descriptor = { ...asset }
        // Shared bytes do not establish shared variable semantics. A fixed-color
        // consumer keeps the deduplicated asset fixed, regardless of export order.
        if (existing && !existing.themeable) delete descriptor.themeable
        assetRegistry.set(hash, descriptor)
      })
      if (!entry) {
        if (cache?.metrics) cache.metrics.vectorExportNull += 1
        return
      }
      recordVectorEntryMetrics(entry, cache)
      svgs.set(id, entry)
    })
  }

  return svgs
}

function recordVectorEntryMetrics(entry: SvgEntry, cache?: GetCodeCacheContext): void {
  const metrics = cache?.metrics
  if (!metrics) return

  if (entry.props['data-src']) {
    metrics.vectorExportUploaded += 1
    return
  }

  if (entry.presentationStyle?.color) {
    metrics.vectorExportThemeableInline += 1
    return
  }

  if (entry.raw) {
    metrics.vectorExportRawInline += 1
  }
}
