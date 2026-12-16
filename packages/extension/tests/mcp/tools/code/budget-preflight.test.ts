import { describe, expect, it, vi } from 'vitest'

import { planAssets } from '@/mcp/tools/code/assets/plan'
import { preflightGetCodeBudget } from '@/mcp/tools/code/budget-preflight'
import { buildVisibleTree } from '@/mcp/tools/code/tree'
import { createSnapshot, createTree } from '@/tests/mcp/tools/code/test-helpers'
import { stringifyComponent } from '@/utils/component'

const defaults = { maxResultBytes: 64 * 1024, pluginEnabled: false, unbounded: false }

describe('get_code budget preflight', () => {
  it('proves an oversized UTF-8 text shell before scanning the remaining large tree', () => {
    const root = createSnapshot({ id: 'root', children: ['copy'] })
    const copy = createSnapshot({ id: 'copy', type: 'TEXT', parentId: 'root' })
    copy.node = textNode('文'.repeat(22_000))
    const trailing = Array.from({ length: 10_000 }, (_, index) =>
      createSnapshot({ id: `trailing-${index}`, parentId: 'root' })
    )
    const tree = createTree([root, copy, ...trailing])

    expect(
      preflightGetCodeBudget(tree, 'root', {
        ...defaults,
        getAssetPlan: () => {
          throw new Error('unexpected asset planning')
        }
      })
    ).toEqual({
      kind: 'shell',
      scannedDescendants: 1
    })
  })

  it('accumulates smaller text nodes and keeps full mode while they fit', () => {
    const root = createSnapshot({ id: 'root', children: ['a', 'b'] })
    const first = createSnapshot({ id: 'a', type: 'TEXT', parentId: 'root' })
    first.node = textNode('hello')
    const second = createSnapshot({ id: 'b', type: 'TEXT', parentId: 'root' })
    second.node = textNode('world')

    const tree = createTree([root, first, second])
    expect(
      preflightGetCodeBudget(tree, 'root', {
        ...defaults,
        maxResultBytes: 100,
        getAssetPlan: () => planAssets(tree)
      })
    ).toEqual({ kind: 'full' })
  })

  it('proves overflow from retained block markup but never counts collapsed geometry', () => {
    for (const type of ['FRAME', 'RECTANGLE'] as const) {
      const { tree, component } = chain(200, type)
      const getAssetPlan = vi.fn(() => planAssets(tree))
      const result = preflightGetCodeBudget(tree, '0', { ...defaults, getAssetPlan })
      expect(getAssetPlan).toHaveBeenCalledOnce()
      expect(result.kind).toBe(type === 'FRAME' ? 'shell' : 'full')
      if (type === 'FRAME') {
        for (const lang of ['jsx', 'vue'] as const) {
          const markup = stringifyComponent(component, lang)
          expect(markup.length).toBeGreaterThan(defaults.maxResultBytes)
          expect(
            preflightGetCodeBudget(tree, '0', {
              ...defaults,
              maxResultBytes: markup.length,
              getAssetPlan
            }).kind
          ).toBe('full')
        }
      }
    }
  })

  it.each(['mask', 'boolean'])('excludes oversized %s text that becomes artwork', (kind) => {
    const copy = { ...textNode('文'.repeat(30_000)), isMask: kind === 'mask' }
    const art =
      kind === 'mask'
        ? copy
        : { type: 'BOOLEAN_OPERATION', id: 'bool', visible: true, children: [copy] }
    const tree = buildVisibleTree([
      {
        id: 'root',
        visible: true,
        type: 'FRAME',
        children: [art, { id: 'rect', type: 'RECTANGLE', visible: true, fills: [] }]
      } as unknown as SceneNode
    ])
    const plan = planAssets(tree)
    expect(plan.skippedIds.has('text')).toBe(true)
    expect(
      preflightGetCodeBudget(tree, 'root', {
        ...defaults,
        getAssetPlan: () => plan
      }).kind
    ).toBe('full')
  })

  it('preserves full processing for plugins, unbounded calls, text roots, and vector roots', () => {
    const root = createSnapshot({ id: 'root', children: ['copy'] })
    const copy = createSnapshot({ id: 'copy', type: 'TEXT', parentId: 'root' })
    copy.node = textNode('x'.repeat(100))
    const tree = createTree([root, copy])
    const baseOptions = { ...defaults, maxResultBytes: 1, getAssetPlan: () => planAssets(tree) }

    expect(preflightGetCodeBudget(tree, 'root', { ...baseOptions, pluginEnabled: true }).kind).toBe(
      'full'
    )
    expect(preflightGetCodeBudget(tree, 'root', { ...baseOptions, unbounded: true }).kind).toBe(
      'full'
    )

    root.node = textNode('root')
    expect(preflightGetCodeBudget(tree, 'root', baseOptions).kind).toBe('full')
    root.node = { id: 'root', type: 'FRAME', visible: true } as unknown as SceneNode
    root.assetKind = 'vector'
    expect(preflightGetCodeBudget(tree, 'root', baseOptions).kind).toBe('full')
  })
})

function chain(size: number, leafType: 'FRAME' | 'RECTANGLE') {
  const leaf = createSnapshot({ type: leafType, id: String(size) })
  let root = leaf.node
  let component: Parameters<typeof stringifyComponent>[0] = { name: 'div', props: {}, children: [] }
  for (let i = size - 1; i >= 0; i--) {
    root = { ...createSnapshot({ id: String(i) }).node, children: [root] } as SceneNode
    component = { name: 'div', props: {}, children: [component] }
  }
  return { tree: buildVisibleTree([root]), component }
}

function textNode(characters: string): TextNode {
  return { characters, id: 'text', type: 'TEXT', visible: true } as unknown as TextNode
}
