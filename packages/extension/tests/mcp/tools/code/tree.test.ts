import { describe, expect, it, vi } from 'vitest'

import { suggestDepthLimit } from '@/mcp/semantic-tree'
import { createGetCodeCacheContext } from '@/mcp/tools/code/cache'
import { createCodeCheckpoint } from '@/mcp/tools/code/deadline'
import { getChildOverflow } from '@/mcp/tools/code/styles/overflow'
import { buildVisibleTree } from '@/mcp/tools/code/tree'

vi.mock('@/mcp/semantic-tree', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/mcp/semantic-tree')>()),
  suggestDepthLimit: vi.fn()
}))

vi.mock('@/utils/log', () => ({
  logger: {
    warn: vi.fn()
  }
}))

function createNode(
  type: SceneNode['type'],
  id: string,
  overrides: Record<string, unknown> = {},
  children?: SceneNode[]
): SceneNode {
  const base: Record<string, unknown> = {
    id,
    name: id,
    type,
    visible: true,
    x: 1.1111,
    y: 2.2222,
    width: 100.5678,
    height: 80.9876,
    ...overrides
  }

  if (children) {
    base.children = children
  }

  return base as unknown as SceneNode
}

describe('mcp/tools/code/tree', () => {
  it.each(['NONE', 'HORIZONTAL'] as const)(
    'shares observed clipped overflow with semantics without eager work for %s layout',
    (layoutMode) => {
      vi.mocked(suggestDepthLimit).mockReturnValue(undefined)
      const child = createNode('RECTANGLE', 'child')
      const transform = vi.fn(() => [
        [1, 0, 200],
        [0, 1, 200]
      ])
      Object.defineProperty(child, 'relativeTransform', { get: transform })
      const root = createNode(
        'FRAME',
        'root',
        {
          clipsContent: true,
          layoutMode,
          inferredAutoLayout: { layoutMode: 'HORIZONTAL' }
        },
        [child]
      )
      const cache = createGetCodeCacheContext()
      const tree = buildVisibleTree([root], undefined, cache)
      expect(transform).toHaveBeenCalledTimes(layoutMode === 'NONE' ? 1 : 0)
      expect(tree.nodes.get(root.id)?.autoLayoutHint).toBeUndefined()
      expect(getChildOverflow(root, cache)).toEqual({ x: true, y: true })
      expect(transform).toHaveBeenCalledTimes(1)
      transform.mockReturnValue([
        [1, 0, 0],
        [0, 1, 0]
      ])
      const nextRequest = createGetCodeCacheContext()
      buildVisibleTree([root], undefined, nextRequest)
      expect(getChildOverflow(root, nextRequest)).toEqual({
        x: false,
        y: false
      })
      expect(transform).toHaveBeenCalledTimes(2)
    }
  )

  it('does not retain overflow from an interrupted scan', () => {
    vi.mocked(suggestDepthLimit).mockReturnValue(undefined)
    let interrupted = false
    let left = 200
    const child = createNode('RECTANGLE', 'child', { width: 10, height: 10 })
    const transform = vi.fn(() => {
      interrupted = true
      return [
        [1, 0, left],
        [0, 1, 0]
      ]
    })
    Object.defineProperty(child, 'relativeTransform', { get: transform })
    const root = createNode(
      'FRAME',
      'root',
      {
        clipsContent: true,
        layoutMode: 'NONE',
        inferredAutoLayout: { layoutMode: 'HORIZONTAL' }
      },
      [child]
    )
    const cache = createGetCodeCacheContext()
    expect(() =>
      buildVisibleTree(
        [root],
        () => {
          if (interrupted) throw new Error('deadline')
        },
        cache
      )
    ).toThrow('deadline')
    left = 0
    expect(getChildOverflow(root, cache)).toEqual({ x: false, y: false })
    expect(transform).toHaveBeenCalledTimes(2)
  })

  it.each([undefined, 0])('checks hidden children even at depth cap %s', (depthLimit) => {
    vi.mocked(suggestDepthLimit).mockReturnValue(depthLimit)
    let reads = 0
    const time = vi.spyOn(performance, 'now').mockImplementation(() => reads * 10)
    try {
      const checkpoint = createCodeCheckpoint(20)
      const children = Array.from({ length: 100 }, (_, index) => {
        const child = createNode('RECTANGLE', String(index))
        Object.defineProperty(child, 'visible', {
          get() {
            reads++
            return false
          }
        })
        return child
      })
      expect(() =>
        buildVisibleTree([createNode('FRAME', 'root', {}, children)], checkpoint)
      ).toThrow('timed out')
      expect(reads).toBe(2)
    } finally {
      time.mockRestore()
    }
  })
  it('rejects a wide clipped tree before inspecting its children for inferred layout', () => {
    vi.mocked(suggestDepthLimit).mockReturnValue(undefined)
    let transformReads = 0
    const children = Array.from({ length: 20_000 }, (_, index) => {
      const child = createNode('RECTANGLE', String(index))
      Object.defineProperty(child, 'relativeTransform', {
        get() {
          transformReads++
          return [
            [1, 0, 0],
            [0, 1, 0]
          ]
        }
      })
      return child
    })
    const root = createNode(
      'FRAME',
      'wide',
      {
        clipsContent: true,
        layoutMode: 'NONE',
        inferredAutoLayout: { layoutMode: 'HORIZONTAL' }
      },
      children
    )
    expect(() => buildVisibleTree([root])).toThrow('2,000-node work budget')
    expect(transformReads).toBe(0)
  })

  it('bounds wide trees before collecting all native node semantics', () => {
    vi.mocked(suggestDepthLimit).mockReturnValue(undefined)
    const root = createNode(
      'FRAME',
      'wide',
      {},
      Array.from({ length: 2001 }, (_, index) => createNode('FRAME', String(index)))
    )
    expect(() => buildVisibleTree([root])).toThrow('2,000-node work budget')
  })

  it('exposes a continuation id for a capped ordinary frame', () => {
    vi.mocked(suggestDepthLimit).mockReturnValue(0)
    const root = createNode('FRAME', 'root', {}, [createNode('RECTANGLE', 'child')])
    expect(buildVisibleTree([root]).nodes.get('root')?.dataHint).toEqual({ 'data-hint-id': 'root' })
  })

  it('builds visible tree with semantic tags and composed hints', () => {
    vi.mocked(suggestDepthLimit).mockReturnValue(undefined)

    const text = createNode('TEXT', 'text-1', {
      characters: 'a\nb',
      absoluteRenderBounds: { x: 10.1234, y: 20.5678, width: 30.9876, height: 40.1111 }
    })
    const image = createNode('RECTANGLE', 'image-1', {
      fills: [{ type: 'IMAGE', visible: true }]
    })
    const video = createNode('RECTANGLE', 'video-1', {
      fills: [{ type: 'VIDEO', visible: true, videoHash: 'video-hash' }]
    })
    const vector = createNode('VECTOR', 'vector-1')

    const instance = createNode(
      'INSTANCE',
      'instance-1',
      {
        mainComponent: {
          name: 'Button',
          parent: {
            type: 'COMPONENT_SET',
            name: 'Button Group'
          }
        },
        componentProperties: {
          Size: { type: 'VARIANT', value: 'Large' },
          Disabled: { type: 'BOOLEAN', value: false },
          Text: { type: 'TEXT', value: 'Submit' },
          Swap: { type: 'INSTANCE_SWAP', value: 'skip' }
        },
        layoutMode: 'NONE',
        inferredAutoLayout: { layoutMode: 'HORIZONTAL' }
      },
      [text, image, video, vector]
    )

    const tree = buildVisibleTree([instance])

    expect(tree.rootIds).toEqual(['instance-1'])
    expect(tree.order).toEqual(['instance-1', 'text-1', 'image-1', 'video-1', 'vector-1'])
    expect(tree.stats).toEqual({
      totalNodes: 5,
      maxDepth: 1,
      depthLimit: undefined,
      capped: false
    })

    const root = tree.nodes.get('instance-1')
    expect(root?.tag).toBe('div')
    expect(tree.nodes.get('text-1')?.renderBounds).toEqual({
      x: 10.123,
      y: 20.568,
      width: 30.988,
      height: 40.111
    })
    expect(root?.dataHint?.['data-hint-design-component']).toContain('ButtonGroup')
    expect(root?.dataHint?.['data-hint-design-component']).toContain('[Size=Large]')
    expect(root?.dataHint?.['data-hint-design-component']).toContain('[Disabled=off]')
    expect(root?.dataHint?.['data-hint-design-component']).toContain('[Text=Submit]')
    expect(root?.dataHint?.['data-hint-auto-layout']).toBe('inferred')
    expect(root?.autoLayoutHint).toBe('inferred')

    expect(tree.nodes.get('text-1')?.tag).toBe('p')
    expect(tree.nodes.get('image-1')?.tag).toBe('img')
    expect(tree.nodes.get('image-1')?.assetKind).toBe('image')
    expect(tree.nodes.get('video-1')?.tag).toBe('img')
    expect(tree.nodes.get('video-1')?.assetKind).toBe('image')
    expect(tree.nodes.get('vector-1')?.tag).toBe('svg')
    expect(tree.nodes.get('vector-1')?.assetKind).toBe('vector')
  })

  it('classifies media once and only queries render bounds for nodes that consume them', () => {
    vi.mocked(suggestDepthLimit).mockReturnValue(undefined)
    const image = createNode('RECTANGLE', 'image')
    const point = createNode('VECTOR', 'point', { width: 0, height: 0 })
    const root = createNode('FRAME', 'root', {}, [image, point])
    const fills = vi.fn(() => [{ type: 'IMAGE', visible: true }])
    const renderBounds = vi.fn(() => ({ x: 0, y: 0, width: 1, height: 1 }))
    const visible = vi.fn(() => true)
    Object.defineProperty(image, 'fills', { get: fills })
    for (const node of [root, image, point]) {
      Object.defineProperty(node, 'absoluteRenderBounds', { get: renderBounds })
      Object.defineProperty(node, 'visible', { get: visible })
    }
    const tree = buildVisibleTree([root])
    expect(visible).toHaveBeenCalledTimes(3)
    expect(fills).toHaveBeenCalledOnce()
    expect(renderBounds).toHaveBeenCalledOnce()
    expect(tree.nodes.get('point')?.renderBounds?.width).toBe(1)
    expect(tree.nodes.get('image')).toMatchObject({ tag: 'img', assetKind: 'image' })
  })

  it('caps traversal at depth limit', () => {
    vi.mocked(suggestDepthLimit).mockReturnValue(1)
    ;(globalThis as unknown as { figma: PluginAPI }).figma = {
      variables: {
        getVariableCollectionById: vi.fn()
      }
    } as unknown as PluginAPI

    const leaf = createNode('TEXT', 'leaf-1', { characters: 'leaf' })
    const child = createNode('FRAME', 'child-1', {}, [leaf])
    const root = createNode('FRAME', 'root-1', {}, [child])

    const tree = buildVisibleTree([root])

    expect(tree.order).toEqual(['root-1', 'child-1'])
    expect(tree.stats.capped).toBe(true)
    expect(tree.nodes.get('child-1')?.children).toEqual([])
  })
})
