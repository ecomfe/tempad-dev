import type { AssetDescriptor, GetCodeLiteralCluster } from '@tempad-dev/shared'

import { raw } from '@tempad-dev/plugins'
import {
  buildGetCodeToolResult,
  MCP_GET_CODE_TIMEOUT_MS,
  MCP_TOOL_INLINE_BUDGET_BYTES,
  measureCallToolResultBytes
} from '@tempad-dev/shared'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { processTokens } from '@/mcp/tools/code/tokens/process'

import { readNodeBatch } from '@/mcp/node-reads'
import { handleGetCode } from '@/mcp/tools/code'
import { createGetCodeCacheContext } from '@/mcp/tools/code/cache'
import { PluginSandboxError } from '@/plugin-sandbox/client'
import { createSnapshot, createTree } from '@/tests/mcp/tools/code/test-helpers'

const mocks = vi.hoisted(() => ({
  currentCodegenConfig: vi.fn(() => ({ cssUnit: 'px', rootFontSize: 16, scale: 1 })),
  collectCandidateVariableIds: vi.fn(() => new Set<string>()),
  planAssets: vi.fn(() => ({ vectorRoots: new Set<string>(), skippedIds: new Set<string>() })),
  collectNodeData: vi.fn(),
  prepareStyles: vi.fn(),
  buildLayoutStyles: vi.fn(() => new Map()),
  exportVectorAssets: vi.fn(() => Promise.resolve(new Map())),
  processTokens: vi.fn(),
  createStyleVarResolver: vi.fn(),
  resolveStyleMap: vi.fn(),
  renderTree: vi.fn(),
  renderShellTree: vi.fn(),
  getOrderedChildIds: vi.fn(),
  resolvePluginComponents: vi.fn(),
  buildVisibleTree: vi.fn(),
  activePlugin: { value: undefined as { name?: string; code?: string } | undefined }
}))

vi.mock('@/ui/state', () => ({
  activePlugin: mocks.activePlugin
}))

vi.mock('@/mcp/tools/config', () => ({
  currentCodegenConfig: mocks.currentCodegenConfig
}))

vi.mock('@/mcp/tools/token/candidates', () => ({
  collectCandidateVariableIds: mocks.collectCandidateVariableIds
}))

vi.mock('@/mcp/tools/code/assets/plan', () => ({
  planAssets: mocks.planAssets
}))

vi.mock('@/mcp/tools/code/collect', () => ({
  collectNodeData: mocks.collectNodeData
}))

vi.mock('@/mcp/tools/code/styles', () => ({
  prepareStyles: mocks.prepareStyles,
  buildLayoutStyles: mocks.buildLayoutStyles
}))

vi.mock('@/mcp/tools/code/assets/export', () => ({
  exportVectorAssets: mocks.exportVectorAssets
}))

vi.mock('@/mcp/tools/code/tokens', async () => ({
  processTokens: mocks.processTokens,
  createStyleVarResolver: mocks.createStyleVarResolver,
  createTokenConsumerResolver: (await import('@/mcp/tools/code/tokens/resolve'))
    .createTokenConsumerResolver,
  resolveStyleMap: mocks.resolveStyleMap,
  createTokenNameRewriter: (await import('@/mcp/tools/code/tokens/rewrite')).createTokenNameRewriter
}))

vi.mock('@/mcp/tools/code/render', () => ({
  renderTree: mocks.renderTree,
  renderShellTree: mocks.renderShellTree,
  getOrderedChildIds: mocks.getOrderedChildIds
}))

vi.mock('@/mcp/tools/code/render/plugin', () => ({
  resolvePluginComponents: mocks.resolvePluginComponents
}))

vi.mock('@/mcp/tools/code/tree', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/mcp/tools/code/tree')>()),
  buildVisibleTree: mocks.buildVisibleTree
}))

function asset(
  hash: string,
  name: string,
  metadata: Partial<AssetDescriptor> = {}
): AssetDescriptor {
  return {
    hash: hash.repeat(64),
    url: `https://assets.local/${name}`,
    mimeType: 'image/png',
    size: 1,
    ...metadata
  }
}

async function stringifyTokens({ component, serialize }: Parameters<typeof processTokens>[0]) {
  return { code: serialize(component), tokensByCanonical: {}, sourceIndex: new Map() }
}

function mockAssetCollection(
  tree: ReturnType<typeof createTree>,
  assets: AssetDescriptor[],
  videoPreviewAssetHashes: Set<string>,
  rootVideoPreviewAssetHashes = videoPreviewAssetHashes
): void {
  mocks.buildVisibleTree.mockReturnValue(tree)
  mocks.collectNodeData.mockImplementation(async (_tree, _config, registry) => {
    for (const descriptor of assets) registry.set(descriptor.hash, descriptor)
    return {
      nodes: tree.nodes,
      rootVideoPreviewAssetHashes,
      styles: new Map(),
      textSegments: new Map(),
      videoPreviewAssetHashes
    }
  })
  mocks.prepareStyles.mockReturnValue({
    styles: new Map(),
    layout: new Map()
  })
  mocks.processTokens.mockImplementation(stringifyTokens)
  vi.stubGlobal('__DEV__', false)
}

describe('mcp/code handleGetCode', () => {
  it('stops descendant text preflight at the deadline before reading the remaining text', async () => {
    let elapsed = 0
    let reads = 0
    vi.spyOn(performance, 'now').mockImplementation(() => elapsed)
    const children = Array.from({ length: 100 }, (_, index) => {
      const child = createSnapshot({ id: `text-${index}`, type: 'TEXT', parentId: 'root' })
      Object.defineProperty(child.node, 'characters', {
        get() {
          elapsed = ++reads * 10_000
          return 'text'
        }
      })
      return child
    })
    const root = createSnapshot({ id: 'root', children: children.map(({ id }) => id) })
    const tree = createTree([root, ...children])
    mockAssetCollection(tree, [], new Set())
    mocks.getOrderedChildIds.mockReturnValue(root.children)
    mocks.renderShellTree.mockResolvedValue(raw('<div>shell</div>'))

    const result = await handleGetCode([root.node])

    expect(reads).toBe(2)
    expect(result.warnings?.map(({ type }) => type)).toEqual(['shell'])
    expect(mocks.collectCandidateVariableIds).toHaveBeenCalledOnce()
    expect(mocks.collectCandidateVariableIds).toHaveBeenCalledWith(
      [root.node],
      expect.any(Object),
      expect.objectContaining({ traverseChildren: false })
    )
    expect(mocks.renderTree).not.toHaveBeenCalled()
  })

  it('does not leak full-render font metadata into the shell retry', async () => {
    const root = createSnapshot({ id: 'root', children: ['child'] })
    const tree = createTree([root, createSnapshot({ id: 'child', parentId: 'root' })])
    mockAssetCollection(tree, [], new Set())
    mocks.renderTree.mockImplementationOnce(async (_root, _tree, ctx) => {
      ctx.fontStyleVariableIds.add('omitted-face')
      return raw('X'.repeat(90000))
    })
    mocks.getOrderedChildIds.mockReturnValue(['child'])
    mocks.renderShellTree.mockResolvedValue(raw('<div>shell</div>'))
    expect((await handleGetCode([root.node], 'jsx', false)).code).toContain('shell')
    expect(mocks.processTokens.mock.calls[0]?.[0].fontStyleVariableIds).toEqual(
      new Set(['omitted-face'])
    )
    expect(mocks.processTokens.mock.calls.at(-1)?.[0].fontStyleVariableIds).toEqual(new Set())
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.clearAllMocks()
    mocks.activePlugin.value = undefined
    mocks.currentCodegenConfig.mockReturnValue({ cssUnit: 'px', rootFontSize: 16, scale: 1 })
    vi.unstubAllGlobals()
  })

  it('deducts tree construction from the full-generation deadline', async () => {
    vi.useFakeTimers()
    let elapsed = 0
    vi.spyOn(performance, 'now').mockImplementation(() => elapsed)
    const root = createSnapshot({ id: 'root', children: ['child'] })
    const tree = createTree([root])
    mockAssetCollection(tree, [], new Set())
    mocks.buildVisibleTree.mockImplementationOnce(() => {
      elapsed = 12_000
      return tree
    })
    mocks.collectNodeData.mockReturnValueOnce(new Promise(() => {}))
    mocks.getOrderedChildIds.mockReturnValue(['child'])
    mocks.renderShellTree.mockResolvedValue(raw('<div>shell</div>'))
    const pending = handleGetCode([root.node])
    await vi.advanceTimersByTimeAsync(7_999)
    expect(mocks.renderShellTree).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect((await pending).warnings?.map(({ type }) => type)).toEqual(['shell'])
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['plan', 'prepare'] as const)(
    'does not dispatch more full work after synchronous %s exceeds the deadline',
    async (stage) => {
      let elapsed = 0
      vi.spyOn(performance, 'now').mockImplementation(() => elapsed)
      const root = createSnapshot({ id: 'root', children: ['child'] })
      const tree = createTree([root, createSnapshot({ id: 'child', parentId: 'root' })])
      mockAssetCollection(tree, [], new Set())
      mocks.renderTree.mockResolvedValue(raw('<div>full</div>'))
      if (stage === 'plan') {
        mocks.planAssets.mockImplementationOnce(() => {
          elapsed = 20_000
          return { vectorRoots: new Set(), skippedIds: new Set() }
        })
      } else {
        mocks.prepareStyles.mockImplementationOnce(() => {
          elapsed = 20_000
          return { layout: new Map() }
        })
      }
      mocks.getOrderedChildIds.mockReturnValue(['child'])
      mocks.renderShellTree.mockResolvedValue(raw('<div>shell</div>'))
      const result = await handleGetCode([root.node])
      expect(result.warnings?.map(({ type }) => type)).toEqual(['shell'])
      expect(mocks.exportVectorAssets).not.toHaveBeenCalled()
      expect(mocks.collectNodeData).toHaveBeenCalledTimes(stage === 'plan' ? 1 : 2)
      // The final collection belongs exclusively to the root-only fallback.
      expect(mocks.collectNodeData.mock.calls.at(-1)?.[0].order).toEqual(['root'])
      expect(mocks.renderTree).not.toHaveBeenCalled()
    }
  )

  it.each([false, true])(
    'only falls back when tree construction has completed: %s',
    async (complete) => {
      let elapsed = 0
      vi.spyOn(performance, 'now').mockImplementation(() => elapsed)
      const root = createSnapshot({ id: 'root', children: ['child'] })
      const tree = createTree([root])
      mockAssetCollection(tree, [], new Set())
      mocks.buildVisibleTree.mockImplementationOnce((_nodes, checkpoint) => {
        elapsed = 20_000
        if (!complete) checkpoint()
        return tree
      })
      mocks.getOrderedChildIds.mockReturnValue(['child'])
      mocks.renderShellTree.mockResolvedValue(raw('<div>shell</div>'))
      const pending = handleGetCode([root.node])
      if (complete) {
        expect((await pending).warnings?.map(({ type }) => type)).toEqual(['shell'])
      } else {
        await expect(pending).rejects.toThrow('Code generation timed out')
        expect(mocks.collectNodeData).not.toHaveBeenCalled()
        expect(mocks.renderShellTree).not.toHaveBeenCalled()
      }
      expect(mocks.renderTree).not.toHaveBeenCalled()
    }
  )

  it.each(['collect', 'export', 'render', 'tokens', 'plugin'])(
    'returns an ordered shell when %s stalls, and fences late full results',
    async (phase) => {
      vi.useFakeTimers()
      const root = createSnapshot({ id: 'root', children: ['a', 'b'] })
      const tree = createTree([
        root,
        createSnapshot({
          id: 'a',
          parentId: 'root',
          type: phase === 'plugin' ? 'INSTANCE' : 'FRAME'
        }),
        createSnapshot({ id: 'b', parentId: 'root' })
      ])
      mockAssetCollection(tree, [], new Set())
      mocks.renderTree.mockResolvedValue(raw('<div>full</div>'))
      mocks.getOrderedChildIds.mockReturnValue(['b', 'a'])
      mocks.renderShellTree.mockResolvedValue(
        raw('<div className="flex">{/* omitted direct children: b,a */}</div>')
      )
      let finish!: (value: never) => void
      const stalled = new Promise<never>((resolve) => {
        finish = resolve
      })
      const stage = {
        collect: mocks.collectNodeData,
        export: mocks.exportVectorAssets,
        render: mocks.renderTree,
        tokens: mocks.processTokens,
        plugin: mocks.resolvePluginComponents
      }[phase]!
      stage.mockReturnValueOnce(stalled)
      if (phase === 'plugin') mocks.activePlugin.value = { name: 'test', code: 'plugin' }

      const pending = handleGetCode([root.node], 'vue', true)
      await vi.advanceTimersByTimeAsync(20_000)
      const result = await pending

      expect(result.code).toContain('omitted direct children: b,a')
      expect(result.lang).toBe('vue')
      expect(result.warnings?.map(({ type }) => type)).toEqual(['shell'])
      expect(result.literalClusters).toBeUndefined()
      expect(mocks.collectNodeData).toHaveBeenLastCalledWith(
        { ...tree, order: ['root'] },
        expect.any(Object),
        expect.any(Map),
        expect.any(Object),
        new Set(),
        expect.any(Map),
        new Set(),
        expect.any(Function)
      )
      const calls = mocks.renderTree.mock.calls.length
      const lateValues = {
        collect: { nodes: tree.nodes, styles: new Map(), textSegments: new Map() },
        export: new Map(),
        render: raw('<div>late full result</div>'),
        tokens: { code: 'late', tokensByCanonical: {}, sourceIndex: new Map() },
        plugin: []
      }
      finish(lateValues[phase as keyof typeof lateValues] as never)
      await vi.runAllTimersAsync()
      expect(mocks.renderTree).toHaveBeenCalledTimes(calls)
      expect(vi.getTimerCount()).toBe(0)
    }
  )

  it('bounds a stalled shell attempt too', async () => {
    vi.useFakeTimers()
    const root = createSnapshot({ id: 'root', children: ['child'] })
    mockAssetCollection(createTree([root]), [], new Set())
    mocks.collectNodeData.mockImplementation(() => new Promise(() => {}))
    const pending = handleGetCode([root.node])
    const rejected = expect(pending).rejects.toThrow('Code generation timed out')
    await vi.advanceTimersByTimeAsync(25_000)
    await rejected
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['full', 'shell'])(
    'retains a completed %s result when final response formatting overruns the deadline',
    async (phase) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      let elapsed = 0
      vi.spyOn(performance, 'now').mockImplementation(() => elapsed)
      const root = createSnapshot({ id: 'root', children: ['child'] })
      const tree = createTree([root, createSnapshot({ id: 'child', parentId: 'root' })])
      mockAssetCollection(tree, [], new Set())
      mocks.renderTree.mockResolvedValue(raw('<div>full</div>'))
      if (phase === 'shell') {
        mocks.renderTree.mockRejectedValueOnce(
          new PluginSandboxError('timeout', 'Plugin timed out')
        )
      }
      mocks.getOrderedChildIds.mockReturnValue(['child'])
      mocks.renderShellTree.mockResolvedValue(raw('<div>shell</div>'))

      const result = await handleGetCode([root.node], 'jsx', false, 'smart', {
        formatResult: (output) => {
          elapsed += phase === 'full' ? 20_001 : 5_001
          return buildGetCodeToolResult(output)
        }
      })

      expect(result.code).toContain(`<div>${phase}</div>`)
      expect(mocks.renderShellTree).toHaveBeenCalledTimes(phase === 'shell' ? 1 : 0)
      expect(vi.getTimerCount()).toBe(0)
    }
  )

  it('keeps a depth-capped root under the deadline even without snapshot children', async () => {
    vi.useFakeTimers()
    const root = createSnapshot({ id: 'root', children: [] })
    const tree = createTree([root])
    tree.stats.capped = true
    mockAssetCollection(tree, [], new Set())
    mocks.collectNodeData.mockImplementation(() => new Promise(() => {}))
    let failure: unknown
    void handleGetCode([root.node]).catch((error: unknown) => {
      failure = error
    })
    await vi.advanceTimersByTimeAsync(25_000)
    expect(failure).toBeInstanceOf(Error)
    expect((failure as Error).message).toContain('Code generation timed out')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not split a container exported as a single vector asset after a timeout', async () => {
    vi.useFakeTimers()
    const root = createSnapshot({ id: 'root', children: ['mask', 'artwork'] })
    const tree = createTree([root])
    mockAssetCollection(tree, [], new Set())
    mocks.planAssets.mockReturnValueOnce({
      vectorRoots: new Set(['root']),
      skippedIds: new Set(['mask', 'artwork'])
    })
    mocks.exportVectorAssets.mockReturnValueOnce(new Promise(() => {}))
    const rejected = expect(handleGetCode([root.node])).rejects.toThrow('Code generation timed out')
    await vi.advanceTimersByTimeAsync(20_000)
    await rejected
    expect(mocks.planAssets).toHaveBeenCalledOnce()
    expect(mocks.renderShellTree).not.toHaveBeenCalled()
  })

  it('checks vector-container eligibility when a plugin times out before asset planning', async () => {
    const root = createSnapshot({ id: 'root', children: ['mask', 'artwork'] })
    const artwork = createSnapshot({ id: 'artwork', type: 'INSTANCE', parentId: 'root' })
    mockAssetCollection(createTree([root, artwork]), [], new Set())
    mocks.activePlugin.value = { name: 'test', code: 'plugin' }
    mocks.resolvePluginComponents.mockRejectedValueOnce(
      new PluginSandboxError('timeout', 'Plugin timed out')
    )
    mocks.planAssets.mockReturnValueOnce({
      vectorRoots: new Set(['root']),
      skippedIds: new Set(['mask', 'artwork'])
    })
    await expect(handleGetCode([root.node])).rejects.toThrow('Code generation timed out')
    expect(mocks.collectNodeData).not.toHaveBeenCalled()
    expect(mocks.renderShellTree).not.toHaveBeenCalled()
  })

  it('does not turn unrelated failures into shell responses', async () => {
    const root = createSnapshot({ id: 'root', children: ['child'] })
    mockAssetCollection(createTree([root]), [], new Set())
    mocks.collectNodeData.mockRejectedValueOnce(new Error('unrelated failure'))
    await expect(handleGetCode([root.node])).rejects.toThrow('unrelated failure')
    expect(mocks.renderShellTree).not.toHaveBeenCalled()
  })

  it('falls back immediately when a plugin reports a timeout', async () => {
    const root = createSnapshot({ id: 'root', children: ['child'] })
    const child = createSnapshot({ id: 'child', type: 'INSTANCE', parentId: 'root' })
    mockAssetCollection(createTree([root, child]), [], new Set())
    mocks.activePlugin.value = { name: 'test', code: 'plugin' }
    mocks.resolvePluginComponents.mockRejectedValueOnce(
      new PluginSandboxError('timeout', 'Plugin timed out')
    )
    mocks.getOrderedChildIds.mockReturnValue(['child'])
    mocks.renderShellTree.mockResolvedValue(
      raw('<div>{/* omitted direct children: child */}</div>')
    )
    const result = await handleGetCode([root.node])
    expect(result.warnings?.map(({ type }) => type)).toEqual(['shell'])
    expect(mocks.renderTree).not.toHaveBeenCalled()
  })

  it.each(['leaf', 'vector', 'unbounded'])('keeps %s reads on the full path', async (kind) => {
    vi.useFakeTimers()
    const root = createSnapshot({ id: 'root', children: kind === 'leaf' ? [] : ['child'] })
    if (kind === 'vector') root.assetKind = 'vector'
    const tree = createTree([root])
    mockAssetCollection(tree, [], new Set())
    let finish!: (value: Map<string, never>) => void
    mocks.exportVectorAssets.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve
      })
    )
    mocks.renderTree.mockResolvedValue(raw('<div>full</div>'))
    const pending = handleGetCode([root.node], 'jsx', false, 'smart', {
      unbounded: kind === 'unbounded'
    })
    await vi.advanceTimersByTimeAsync(kind === 'unbounded' ? 60_000 : 26_999)
    expect(mocks.renderShellTree).not.toHaveBeenCalled()
    finish(new Map<string, never>())
    expect((await pending).code).toContain('full')
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['leaf', 'vector'])(
    'releases a stalled %s read before the Hub deadline',
    async (kind) => {
      vi.useFakeTimers()
      const root = createSnapshot({ id: 'root', children: kind === 'leaf' ? [] : ['child'] })
      if (kind === 'vector') root.assetKind = 'vector'
      mockAssetCollection(createTree([root]), [], new Set())
      const exportResult = Promise.withResolvers<Map<string, never>>()
      mocks.exportVectorAssets.mockReturnValueOnce(exportResult.promise)
      const rejected = vi.fn()
      const request = handleGetCode([root.node]).catch(rejected)
      await vi.advanceTimersByTimeAsync(MCP_GET_CODE_TIMEOUT_MS - 1)
      expect(rejected).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'CodeDeadlineExceededError' })
      )
      exportResult.resolve(new Map<string, never>())
      await request
      await vi.advanceTimersByTimeAsync(0)
      expect(mocks.renderTree).not.toHaveBeenCalled()
      expect(mocks.renderShellTree).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
    }
  )

  it('preserves a mixed-fill video preview that supplements a rendered image asset', async () => {
    const root = createSnapshot({ id: 'root' })
    const tree = createTree([root])
    const image = asset('a', 'image', {
      figmaImageHash: 'image-hash'
    })
    const video = asset('b', 'video-preview', {
      figmaVideoHashes: ['video-hash']
    })

    mockAssetCollection(tree, [image, video], new Set([video.hash]))
    mocks.renderTree.mockResolvedValue(raw(`<img src="${image.url}" />`))

    const result = await handleGetCode([{ id: 'root', visible: true } as SceneNode], 'jsx', false)

    expect(result.code).toContain(image.url)
    expect(result.code).not.toContain(video.url)
    expect(result.assets).toEqual([image, video])
  })

  it('adds repeated unbound color diagnostics only to unresolved-token full responses', async () => {
    const root = createSnapshot({ id: 'root', children: ['first', 'second'] })
    const first = createSnapshot({ id: 'first', parentId: 'root' })
    first.name = 'overview / label'
    const second = createSnapshot({ id: 'second', parentId: 'root' })
    second.name = 'workspace / label'
    const tree = createTree([root, first, second])
    const styles = new Map<string, Record<string, string>>([
      ['root', { display: 'flex' }],
      ['first', { color: '#ffffff' }],
      ['second', { color: 'rgb(255, 255, 255)' }]
    ])

    mocks.buildVisibleTree.mockReturnValue(tree)
    mocks.collectNodeData.mockResolvedValue({
      nodes: tree.nodes,
      styles,
      textSegments: new Map()
    })
    mocks.prepareStyles.mockImplementation(
      ({ styles: input }: { styles: Map<string, Record<string, string>> }) => ({
        styles: input,
        layout: new Map()
      })
    )
    mocks.processTokens.mockImplementation(stringifyTokens)
    mocks.renderTree.mockResolvedValue(
      raw('<div><span className="text-white">A</span><span className="text-white">B</span></div>')
    )
    vi.stubGlobal('__DEV__', false)

    const unresolved = await handleGetCode(
      [{ id: 'root', visible: true } as SceneNode],
      'jsx',
      false
    )
    const resolved = await handleGetCode([{ id: 'root', visible: true } as SceneNode], 'jsx', true)

    expect(unresolved.literalClusters).toEqual([
      {
        kind: 'color',
        value: '#FFFFFF',
        occurrences: 2,
        consumers: [
          { nodeId: 'first', nodeName: 'overview / label', properties: ['color'] },
          { nodeId: 'second', nodeName: 'workspace / label', properties: ['color'] }
        ]
      }
    ])
    expect(unresolved.warnings?.map((warning) => warning.type)).toEqual(['literal-cluster'])
    expect(unresolved.warnings?.[0]?.message).toContain('literalClusters')
    expect(resolved.literalClusters).toBeUndefined()
    expect(resolved.warnings).toBeUndefined()
  })

  it('omits supplemental video previews for children excluded from a shell response', async () => {
    const root = createSnapshot({ id: 'root', children: ['child'] })
    const child = createSnapshot({ id: 'child', parentId: 'root' })
    const tree = createTree([root, child])
    const image = asset('a', 'image')
    const rootVideo = asset('b', 'root-video-preview', {
      figmaVideoHashes: ['root-video-hash']
    })
    const childVideo = asset('c', 'child-video-preview', {
      figmaVideoHashes: ['child-video-hash']
    })

    mockAssetCollection(
      tree,
      [image, rootVideo, childVideo],
      new Set([rootVideo.hash, childVideo.hash]),
      new Set([rootVideo.hash])
    )
    mocks.renderTree.mockResolvedValue(raw('X'.repeat(90000)))
    mocks.getOrderedChildIds.mockReturnValue(['child'])
    mocks.renderShellTree.mockResolvedValue(raw(`<img src="${image.url}" />`))

    const result = await handleGetCode([{ id: 'root', visible: true } as SceneNode], 'jsx', false)

    expect(result.assets).toEqual([image, rootVideo])
  })

  it('returns a shell response with inline omitted ids when full output exceeds budget', async () => {
    const root = createSnapshot({ id: 'root', children: ['b', 'c'] })
    const b = createSnapshot({ id: 'b', parentId: 'root' })
    const c = createSnapshot({ id: 'c', parentId: 'root' })
    const tree = createTree([root, b, c])

    mocks.buildVisibleTree.mockReturnValue(tree)
    mocks.collectNodeData.mockResolvedValue({
      nodes: tree.nodes,
      styles: new Map([
        ['root', { display: 'flex', 'flex-direction': 'row' }],
        ['b', { color: '#fff' }],
        ['c', { color: '#fff' }]
      ]),
      textSegments: new Map()
    })
    mocks.prepareStyles.mockImplementation(
      ({ styles }: { styles: Map<string, Record<string, string>> }) => ({
        styles,
        layout: new Map()
      })
    )
    mocks.processTokens.mockImplementation(stringifyTokens)
    mocks.renderTree.mockResolvedValue(raw('X'.repeat(90000)))
    mocks.getOrderedChildIds.mockReturnValue(['c', 'b'])
    mocks.renderShellTree.mockResolvedValue(
      raw('<div className="flex">{/* omitted direct children: c,b */}</div>')
    )
    vi.stubGlobal('__DEV__', false)

    const result = await handleGetCode([{ id: 'root', visible: true } as SceneNode], 'jsx', false)

    expect(result.code).toContain('{/* omitted direct children: c,b */}')
    expect(result.warnings?.map((item) => item.type)).toEqual(['shell'])
    expect(result.literalClusters).toBeUndefined()
    expect(result.warnings?.[0]?.message).toContain('Call get_code for them in that order')
    expect(mocks.processTokens).toHaveBeenCalledWith(
      expect.objectContaining({
        styles: new Map([
          ['root', { display: 'flex', 'flex-direction': 'row' }],
          ['b', { color: '#fff' }],
          ['c', { color: '#fff' }]
        ]),
        textSegments: new Map()
      })
    )
    expect(mocks.renderShellTree).toHaveBeenCalledWith(
      expect.any(String),
      tree,
      expect.any(Object),
      ['c', 'b']
    )
    expect(result.assets).toBeUndefined()
  })

  it('retains plugin-detected language when a large full result falls back to a shell', async () => {
    const root = createSnapshot({ id: 'root', children: ['child'] })
    const tree = createTree([root, createSnapshot({ id: 'child', parentId: 'root' })])
    mockAssetCollection(tree, [], new Set())
    mocks.renderTree.mockImplementation(async (_root, _tree, ctx) => {
      ctx.detectedLang = 'vue'
      return raw('X'.repeat(90_000))
    })
    mocks.getOrderedChildIds.mockReturnValue(['child'])
    mocks.renderShellTree.mockResolvedValue(
      raw('<div><!-- omitted direct children: child --></div>')
    )
    vi.stubGlobal('__DEV__', false)

    const result = await handleGetCode([root.node])

    expect(result.lang).toBe('vue')
    expect(result.warnings?.map(({ type }) => type)).toEqual(['shell'])
  })

  it('includes literal diagnostics in the final byte budget and omits them from fallback shells', async () => {
    const children = ['a', 'b', 'c'].map((id) => {
      const snapshot = createSnapshot({ id, parentId: 'root' })
      snapshot.name = `${id}-${'consumer-path-'.repeat(7)}`
      return snapshot
    })
    const root = createSnapshot({ id: 'root', children: children.map((child) => child.id) })
    const tree = createTree([root, ...children])
    const repeatedColors = {
      color: '#111111',
      'background-color': '#222222',
      'border-top-color': '#333333',
      'border-right-color': '#444444',
      'border-bottom-color': '#555555',
      'border-left-color': '#666666'
    }
    const styles = new Map<string, Record<string, string>>([
      ['root', { display: 'flex' }],
      ...children.map((child) => [child.id, { ...repeatedColors }] as const)
    ])
    const code = 'X'.repeat(62_000)
    const literalClusters: GetCodeLiteralCluster[] = Object.values(repeatedColors).map((value) => ({
      kind: 'color',
      value,
      occurrences: 3,
      consumers: children.map((child) => ({
        nodeId: child.id,
        nodeName: child.name,
        properties: ['color']
      }))
    }))
    const codegen = {
      plugin: 'none',
      config: { cssUnit: 'px' as const, rootFontSize: 16, scale: 1 }
    }

    expect(
      measureCallToolResultBytes(buildGetCodeToolResult({ lang: 'jsx', code, codegen }))
    ).toBeLessThan(MCP_TOOL_INLINE_BUDGET_BYTES)
    expect(
      measureCallToolResultBytes(
        buildGetCodeToolResult({
          lang: 'jsx',
          code,
          codegen,
          literalClusters,
          warnings: [{ type: 'literal-cluster', message: 'Repeated literals.' }]
        })
      )
    ).toBeGreaterThan(MCP_TOOL_INLINE_BUDGET_BYTES)

    mocks.buildVisibleTree.mockReturnValue(tree)
    mocks.collectNodeData.mockResolvedValue({
      nodes: tree.nodes,
      styles,
      textSegments: new Map()
    })
    mocks.prepareStyles.mockImplementation(
      ({ styles: input }: { styles: Map<string, Record<string, string>> }) => ({
        styles: input,
        layout: new Map()
      })
    )
    mocks.processTokens.mockImplementation(stringifyTokens)
    mocks.renderTree.mockResolvedValue(raw(code))
    mocks.getOrderedChildIds.mockReturnValue(children.map((child) => child.id))
    mocks.renderShellTree.mockResolvedValue(
      raw('<div>{/* omitted direct children: a,b,c */}</div>')
    )
    vi.stubGlobal('__DEV__', false)

    const result = await handleGetCode([{ id: 'root', visible: true } as SceneNode], 'jsx', false)

    expect(result.warnings?.map((warning) => warning.type)).toEqual(['shell'])
    expect(result.literalClusters).toBeUndefined()
  })

  it('uses a root-only shell path when descendant text alone exceeds the budget', async () => {
    const root = createSnapshot({ id: 'root', children: ['copy'] })
    const copy = createSnapshot({ id: 'copy', type: 'TEXT', parentId: 'root' })
    copy.node = {
      id: 'copy',
      type: 'TEXT',
      visible: true,
      characters: '文'.repeat(30_000)
    } as unknown as TextNode
    const tree = createTree([root, copy])

    mocks.buildVisibleTree.mockReturnValue(tree)
    mocks.collectNodeData.mockResolvedValue({
      nodes: tree.nodes,
      styles: new Map([['root', { display: 'flex' }]]),
      textSegments: new Map()
    })
    mocks.prepareStyles.mockImplementation(
      ({ styles }: { styles: Map<string, Record<string, string>> }) => ({
        styles,
        layout: new Map()
      })
    )
    mocks.processTokens.mockImplementation(stringifyTokens)
    mocks.getOrderedChildIds.mockReturnValue(['copy'])
    mocks.renderShellTree.mockResolvedValue(
      raw('<div className="relative flex">{/* omitted direct children: copy */}</div>')
    )
    vi.stubGlobal('__DEV__', false)

    const result = await handleGetCode([{ id: 'root', visible: true } as SceneNode], 'jsx', false)

    expect(result.warnings?.map((warning) => warning.type)).toEqual(['shell'])
    expect(mocks.collectCandidateVariableIds).toHaveBeenCalledWith(
      expect.any(Array),
      expect.any(Object),
      {
        checkpoint: expect.any(Function),
        traverseChildren: false,
        captureNodeId: expect.any(Function),
        onNodeVariableIds: expect.any(Function)
      }
    )
    expect(mocks.collectNodeData).toHaveBeenCalledWith(
      { ...tree, order: ['root'] },
      expect.any(Object),
      expect.any(Map),
      expect.any(Object),
      new Set(),
      expect.any(Map),
      new Set(),
      expect.any(Function)
    )
    expect(mocks.prepareStyles).toHaveBeenCalledWith(
      expect.objectContaining({
        styles: new Map([['root', { display: 'flex', position: 'relative' }]])
      })
    )
    expect(mocks.planAssets).not.toHaveBeenCalled()
    expect(mocks.exportVectorAssets).not.toHaveBeenCalled()
    expect(mocks.renderTree).not.toHaveBeenCalled()
  })

  it('preserves the original budget error when a shell cannot be rendered', async () => {
    const root = createSnapshot({ id: 'root', children: ['b'] })
    const child = createSnapshot({ id: 'b', parentId: 'root' })
    const tree = createTree([root, child])

    mocks.buildVisibleTree.mockReturnValue(tree)
    mocks.collectNodeData.mockResolvedValue({
      nodes: tree.nodes,
      styles: new Map([['root', { display: 'flex' }]]),
      textSegments: new Map()
    })
    mocks.prepareStyles.mockImplementation(
      ({ styles }: { styles: Map<string, Record<string, string>> }) => ({
        styles,
        layout: new Map()
      })
    )
    mocks.processTokens.mockImplementation(stringifyTokens)
    mocks.renderTree.mockResolvedValue(raw('X'.repeat(90000)))
    mocks.getOrderedChildIds.mockReturnValue(['b'])
    mocks.renderShellTree.mockResolvedValue(null)
    vi.stubGlobal('__DEV__', false)

    await expect(
      handleGetCode([{ id: 'root', visible: true } as SceneNode], 'jsx', false)
    ).rejects.toThrow('Tool result exceeds inline budget')
  })

  it('defers a later root without shell degradation when the batch is full', async () => {
    const root = createSnapshot({ id: 'root', children: ['child'] })
    const tree = createTree([root, createSnapshot({ id: 'child', parentId: 'root' })])
    mockAssetCollection(tree, [], new Set())
    mocks.renderTree.mockResolvedValue(raw('X'.repeat(40_000)))
    const targets = ['first', 'second'].map((nodeId) => ({
      nodeId,
      node: { id: nodeId, visible: true } as SceneNode
    }))
    const result = await readNodeBatch(
      targets,
      (node, formatResult) => handleGetCode([node], 'jsx', false, 'smart', { formatResult }),
      buildGetCodeToolResult
    )
    expect(result.results[0]?.result?.code).toHaveLength(40_000)
    expect(result.remainingNodeIds).toEqual(['second'])
    expect(mocks.renderShellTree).not.toHaveBeenCalled()
    expect(measureCallToolResultBytes(buildGetCodeToolResult(result))).toBeLessThanOrEqual(
      MCP_TOOL_INLINE_BUDGET_BYTES
    )
  })

  it('returns full output without shell when unbounded mode is enabled', async () => {
    const root = createSnapshot({ id: 'root' })
    const tree = createTree([root])
    tree.stats.capped = true
    tree.stats.depthLimit = 3

    mocks.buildVisibleTree.mockReturnValue(tree)
    mocks.collectNodeData.mockResolvedValue({
      nodes: tree.nodes,
      styles: new Map([['root', { display: 'flex' }]]),
      textSegments: new Map()
    })
    mocks.prepareStyles.mockImplementation(
      ({ styles }: { styles: Map<string, Record<string, string>> }) => ({
        styles,
        layout: new Map()
      })
    )
    mocks.processTokens.mockImplementation(stringifyTokens)
    mocks.renderTree.mockResolvedValue(
      raw(`<div data-hint-auto-layout="inferred">${'X'.repeat(40000)}</div>`)
    )
    vi.stubGlobal('__DEV__', false)

    const result = await handleGetCode(
      [{ id: 'root', visible: true } as SceneNode],
      'jsx',
      false,
      'smart',
      { unbounded: true }
    )

    expect(result.code).toContain('data-hint-auto-layout="inferred"')
    expect(result.code.length).toBeGreaterThan(40000)
    expect(result.warnings?.map((item) => item.type)).toEqual(['auto-layout', 'depth-cap'])
    expect(mocks.renderShellTree).not.toHaveBeenCalled()
  })

  it('rerenders themeable vector presentation styles when resolveTokens is enabled', async () => {
    const icon = createSnapshot({ id: 'icon', type: 'VECTOR' })
    const tree = createTree([icon])
    const resolver = vi.fn((style: Record<string, string>) => ({
      ...style,
      color: style.color === 'var(--icon-color)' ? '#fff' : style.color
    }))

    vi.stubGlobal('__DEV__', false)
    mocks.buildVisibleTree.mockReturnValue(tree)
    mocks.planAssets.mockReturnValue({
      vectorRoots: new Set(['icon']),
      skippedIds: new Set<string>()
    })
    mocks.collectNodeData.mockResolvedValue({
      nodes: tree.nodes,
      styles: new Map(),
      textSegments: new Map()
    })
    mocks.prepareStyles.mockImplementation(
      ({ styles }: { styles: Map<string, Record<string, string>> }) => ({
        styles,
        layout: new Map()
      })
    )
    mocks.exportVectorAssets.mockResolvedValue(
      new Map([
        [
          'icon',
          {
            props: {
              width: '16px',
              height: '16px',
              viewBox: '0 0 16 16'
            },
            presentationStyle: {
              color: 'var(--icon-color)'
            },
            raw: '<svg><path fill="currentColor" /></svg>'
          }
        ]
      ])
    )
    mocks.processTokens.mockResolvedValue({
      code: '<svg data-color="var(--icon-color)" />',
      tokensByCanonical: {
        '--icon-color': { kind: 'color', value: '#fff' }
      },
      sourceIndex: new Map([['--icon-color', 'var-1']]),
      tokenMatcher: vi.fn((value: string) => value.includes('--icon-color')),
      resolveNodeIds: new Set(['icon'])
    })
    mocks.createStyleVarResolver.mockReturnValue(resolver)
    mocks.resolveStyleMap.mockImplementation(
      (styles: Map<string, Record<string, string>>) => new Map(styles)
    )
    mocks.renderTree.mockImplementation(
      async (
        _rootId: string,
        _tree: unknown,
        ctx: { svgs: Map<string, { presentationStyle?: Record<string, string> }> }
      ) => raw(`<svg data-color="${ctx.svgs.get('icon')?.presentationStyle?.color}" />`)
    )

    const result = await handleGetCode([{ id: 'icon', visible: true } as SceneNode], 'jsx', true)

    expect(result.code).toContain('data-color="#fff"')
    expect(mocks.renderTree).toHaveBeenCalledTimes(2)
  })

  it('normalizes unresolved opacity without changing shared token definitions or length consumers', async () => {
    const root = createSnapshot({ id: 'opacity' })
    const tree = createTree([root])
    mockAssetCollection(tree, [], new Set())
    const styles = new Map([['opacity', { opacity: 'var(--shared)', gap: 'var(--shared)' }]])
    mocks.collectNodeData.mockResolvedValue({ nodes: tree.nodes, styles, textSegments: new Map() })
    mocks.prepareStyles.mockReturnValue({ styles, layout: new Map() })
    const tokens = { '--plugin-shared': { kind: 'number', value: { Light: '50px', Dark: '0px' } } }
    mocks.processTokens.mockResolvedValue({
      code: '<div />',
      tokensByCanonical: tokens,
      sourceIndex: new Map([['--shared', 'v']]),
      rewriteMap: new Map([['--shared', '--plugin-shared']])
    })
    mocks.resolveStyleMap.mockImplementation(
      (await import('@/mcp/tools/code/tokens/resolve')).resolveStyleMap
    )
    mocks.renderTree.mockImplementation(async (_id, _tree, ctx) => {
      const style = ctx.styles.get('opacity')
      return raw(`<div style="opacity:${style.opacity};gap:${style.gap}" />`)
    })

    const result = await handleGetCode([root.node], 'jsx', false)
    expect(result.code).toContain('opacity:calc(var(--plugin-shared) / 100px)')
    expect(result.code).toContain('gap:var(--plugin-shared)')
    expect(result.tokens).toEqual(tokens)
    expect(mocks.renderTree).toHaveBeenCalledTimes(2)
    expect(mocks.createStyleVarResolver).not.toHaveBeenCalled()
  })

  it('retains encoded token names and removes every fallback after a token rerender', async () => {
    const root = createSnapshot({ id: 'opacity' })
    const tree = createTree([root])
    mockAssetCollection(tree, [], new Set())
    const styles = new Map([['opacity', { opacity: 'var(--source_token)' }]])
    mocks.collectNodeData.mockResolvedValue({ nodes: tree.nodes, styles, textSegments: new Map() })
    mocks.prepareStyles.mockReturnValue({ styles, layout: new Map() })
    mocks.processTokens.mockResolvedValue({
      code: '<div />',
      tokensByCanonical: { '--next_token': { kind: 'number', value: '50px' } },
      sourceIndex: new Map([['--source_token', 'v']]),
      rewriteMap: new Map([['--source_token', '--next_token']])
    })
    mocks.resolveStyleMap.mockImplementation(
      (await import('@/mcp/tools/code/tokens/resolve')).resolveStyleMap
    )
    mocks.renderTree.mockImplementation(async (_id, _tree, ctx) => ({
      name: 'div',
      props: {
        style: ctx.styles.get('opacity'),
        className: String.raw`w-[calc(var(--source\_token,_8px)_+_var(--source\_token,_4px))] h-(--source_token)`
      },
      children: []
    }))

    const result = await handleGetCode([root.node], 'jsx', false)
    expect(mocks.renderTree).toHaveBeenCalledTimes(2)
    expect(result.code).toContain(
      String.raw`w-[calc(var(--next\_token)_+_var(--next\_token))] h-(--next\_token)`
    )
    expect(result.code).toContain('var(--next_token)')
    expect(result.code).not.toContain('--source')
  })

  it.each([{ segments: null }, { segments: [] }])(
    'skips an unchanged token rerender with $segments text segments',
    async ({ segments }) => {
      const root = createSnapshot({ id: 'text', type: 'TEXT' })
      const tree = createTree([root])
      mockAssetCollection(tree, [], new Set())
      const styles = new Map([['text', { color: 'var(--color)' }]])
      mocks.collectNodeData.mockResolvedValue({
        nodes: tree.nodes,
        styles,
        textSegments: new Map([['text', segments]])
      })
      mocks.prepareStyles.mockReturnValue({
        styles,
        layout: new Map()
      })
      const code = '<span className="text-(--color)">Text</span>'
      mocks.processTokens.mockResolvedValue({
        code,
        tokensByCanonical: { '--color': { kind: 'color', value: '#F00' } },
        sourceIndex: new Map([['--color', 'v']])
      })
      mocks.resolveStyleMap.mockImplementation(
        (await import('@/mcp/tools/code/tokens/resolve')).resolveStyleMap
      )
      mocks.renderTree.mockResolvedValue(raw(code))

      const result = await handleGetCode([root.node], 'jsx', false)
      expect(result.code).toBe(code)
      expect(result.tokens).toEqual({ '--color': { kind: 'color', value: '#F00' } })
      expect(mocks.renderTree).toHaveBeenCalledTimes(1)
    }
  )

  it('rerenders unresolved font-weight tokens present only in text runs', async () => {
    const root = createSnapshot({ id: 'text', type: 'TEXT' })
    const tree = createTree([root])
    mockAssetCollection(tree, [], new Set())
    mocks.collectNodeData.mockResolvedValue({
      nodes: tree.nodes,
      styles: new Map(),
      textSegments: new Map([['text', [{ characters: 'Text', start: 0, end: 4, fontWeight: 600 }]]])
    })
    mocks.processTokens.mockResolvedValue({
      code: '<span className="font-(--weight)">Text</span>',
      tokensByCanonical: { '--weight': { kind: 'number', value: '600px' } },
      sourceIndex: new Map([['--weight', 'v']])
    })
    mocks.resolveStyleMap.mockImplementation(
      (await import('@/mcp/tools/code/tokens/resolve')).resolveStyleMap
    )
    mocks.renderTree.mockImplementation(async (_id, _tree, ctx) => {
      const style = { 'font-weight': 'var(--weight)' }
      const resolved = ctx.resolveStyleVars?.(style, root.node) ?? style
      return raw(`<span style="font-weight:${resolved['font-weight']}">Text</span>`)
    })
    const result = await handleGetCode([root.node], 'jsx', false)
    expect(result.code).toContain('font-weight:calc(var(--weight) / 100px * 100)')
    expect(mocks.renderTree).toHaveBeenCalledTimes(2)
  })

  it('reports failed text-run resolutions and retains rewritten names without rerendering', async () => {
    const text = createSnapshot({ id: 'text', type: 'TEXT' })
    const tree = createTree([text])
    mockAssetCollection(tree, [], new Set())
    mocks.collectNodeData.mockResolvedValue({
      nodes: tree.nodes,
      styles: new Map(),
      textSegments: new Map([['text', [{ characters: 'Text', start: 0, end: 4, fontSize: 12 }]]])
    })
    mocks.processTokens.mockImplementation(async ({ report }) => {
      report('token-definition', 'Alias definition unavailable.')
      return {
        code: '<span>var(--renamed)</span>',
        tokensByCanonical: {},
        sourceIndex: new Map([['--source', 'v']]),
        resolveNodeIds: new Set(['text']),
        rewriteMap: new Map([['--source', '--renamed']])
      }
    })
    mocks.createStyleVarResolver.mockImplementation(
      (_source, _cache, _config, _ids, _matcher, _context, report) =>
        (style: Record<string, string>) => {
          report('token-resolution', 'Variable v, node text.')
          return style
        }
    )
    mocks.resolveStyleMap.mockImplementation((styles) => styles)
    mocks.renderTree.mockImplementation(async (_id, _tree, ctx) => {
      const style = { fontSize: 'var(--source, 12px)' }
      return raw(
        `<span>${ctx.resolveStyleVars?.(style, text.node).fontSize ?? style.fontSize}</span>`
      )
    })
    const result = await handleGetCode([text.node], 'jsx', true)
    expect(mocks.renderTree).toHaveBeenCalledTimes(1)
    expect(result.code).toContain('var(--renamed)')
    expect(result.code).not.toContain('12px')
    expect(result.warnings?.map((warning) => warning.type)).toEqual([
      'token-definition',
      'token-resolution'
    ])
    expect(measureCallToolResultBytes(buildGetCodeToolResult(result))).toBeLessThan(
      MCP_TOOL_INLINE_BUDGET_BYTES
    )
  })

  it('shares one config/plugin snapshot per call and isolates warnings between roots', async () => {
    const root = createSnapshot({ id: 'root' })
    mockAssetCollection(createTree([root]), [], new Set())
    mocks.renderTree.mockResolvedValue(raw('<div />'))
    let fail = true
    mocks.processTokens.mockImplementation(async ({ component, serialize, report }) => {
      if (fail) report('token-definition', 'First root only.')
      return { code: serialize(component), tokensByCanonical: {}, sourceIndex: new Map() }
    })
    mocks.activePlugin.value = { name: 'first', code: 'first-code' }
    const cache = createGetCodeCacheContext()
    const first = await handleGetCode([root.node], 'jsx', false, 'smart', { cache })
    mocks.activePlugin.value = { name: 'changed', code: 'changed-code' }
    mocks.currentCodegenConfig.mockReturnValue({ cssUnit: 'px', rootFontSize: 20, scale: 2 })
    fail = false
    const second = await handleGetCode([root.node], 'jsx', false, 'smart', { cache })
    expect(second.codegen).toEqual(first.codegen)
    expect(second.codegen.plugin).toBe('none')
    expect(mocks.processTokens.mock.calls.map(([input]) => input.pluginCode)).toEqual([
      'first-code',
      'first-code'
    ])
    expect(first.warnings?.[0]?.type).toBe('token-definition')
    expect(second.warnings).toBeUndefined()
    const next = await handleGetCode([root.node], 'jsx', false)
    expect(next.codegen).toMatchObject({
      plugin: 'none',
      config: { scale: 2, rootFontSize: 20 }
    })
  })

  it('prunes replaced plugin subtrees while batching fallbacks and reports the emitted plugin', async () => {
    const root = createSnapshot({ id: 'root', children: ['replaced', 'fallback'] })
    const replaced = createSnapshot({
      id: 'replaced',
      type: 'INSTANCE',
      parentId: 'root',
      children: ['skipped']
    })
    const fallback = createSnapshot({
      id: 'fallback',
      type: 'INSTANCE',
      parentId: 'root',
      children: ['visible']
    })
    const skipped = createSnapshot({ id: 'skipped', type: 'INSTANCE', parentId: 'replaced' })
    const visible = createSnapshot({ id: 'visible', type: 'INSTANCE', parentId: 'fallback' })
    const tree = createTree([root, replaced, skipped, fallback, visible])
    mockAssetCollection(tree, [], new Set())
    mocks.activePlugin.value = { name: 'component-plugin', code: 'plugin' }
    mocks.resolvePluginComponents
      .mockResolvedValueOnce([{ code: '<Parent />' }, null])
      .mockResolvedValueOnce([{ code: '<Visible />' }])
    mocks.renderTree.mockImplementation(async (_id, _tree, context) => {
      expect(context.pluginComponents?.has('skipped')).toBe(false)
      expect(context.pluginComponents?.get('visible')).toEqual({ code: '<Visible />' })
      context.onPluginReplacement?.()
      return raw('<div><Parent /><Visible /></div>')
    })

    const result = await handleGetCode([root.node])

    expect(
      mocks.resolvePluginComponents.mock.calls.map(([nodes]) =>
        nodes.map((node: InstanceNode) => node.id)
      )
    ).toEqual([['replaced', 'fallback'], ['visible']])
    expect(result.codegen.plugin).toBe('component-plugin')
  })

  it('resolves all plugin instances through one batched collection call', async () => {
    const instances = Array.from({ length: 10 }, (_, index) =>
      createSnapshot({ id: `instance-${index}`, type: 'INSTANCE' })
    )
    const tree = createTree(instances)

    mocks.activePlugin.value = { name: 'test-plugin', code: 'plugin-code' }
    mocks.buildVisibleTree.mockReturnValue(tree)
    mocks.resolvePluginComponents.mockResolvedValue(instances.map(() => null))
    mocks.collectNodeData.mockResolvedValue({
      nodes: tree.nodes,
      styles: new Map(),
      textSegments: new Map()
    })
    mocks.prepareStyles.mockReturnValue({
      styles: new Map(),
      layout: new Map()
    })
    mocks.renderTree.mockResolvedValue(raw('<div />'))
    mocks.processTokens.mockImplementation(stringifyTokens)
    vi.stubGlobal('__DEV__', false)

    await handleGetCode([instances[0]?.node as SceneNode], 'jsx', false)

    expect(mocks.resolvePluginComponents).toHaveBeenCalledOnce()
    expect(mocks.resolvePluginComponents).toHaveBeenCalledWith(
      instances.map((snapshot) => snapshot.node),
      { cssUnit: 'px', rootFontSize: 16, scale: 1 },
      'plugin-code',
      'jsx',
      expect.objectContaining({ rawCss: expect.any(Map), pluginResponses: expect.any(Map) })
    )
  })
})
