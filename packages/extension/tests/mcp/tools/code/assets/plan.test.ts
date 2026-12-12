import { describe, expect, it } from 'vitest'

import type { VisibleTree } from '@/mcp/tools/code/model'

import { planAssets } from '@/mcp/tools/code/assets/plan'

type NodeOptions = {
  children?: string[]
  assetKind?: 'vector' | 'image'
  type?: SceneNode['type']
  isMask?: boolean
  dataHint?: Record<string, string>
  fills?: Paint[]
}

function node(
  id: string,
  { children = [], assetKind, type = 'GROUP', isMask = false, dataHint, fills }: NodeOptions = {}
): Record<string, unknown> {
  return {
    id,
    children,
    assetKind,
    type,
    dataHint,
    node: { isMask, fills: fills ?? [] }
  }
}

describe('mcp/code/assets plan', () => {
  it('keeps mask-only subtrees structural unless a sibling supplies artwork', () => {
    const nodes = new Map([
      ['root', node('root', { children: ['mask-group', 'rect'] })],
      ['mask-group', node('mask-group', { children: ['mask'] })],
      ['mask', node('mask', { type: 'TEXT', isMask: true })],
      ['rect', node('rect', { type: 'RECTANGLE' })]
    ])
    const tree = { nodes, order: [...nodes.keys()] } as unknown as VisibleTree
    expect(planAssets(tree).vectorRoots).toEqual(new Set(['root']))
    expect(planAssets(tree, new Set(['rect'])).vectorRoots).toEqual(new Set())
  })

  it('exports boolean operations once without exporting their operands', () => {
    const tree = {
      order: ['boolean', 'operand'],
      nodes: new Map([
        [
          'boolean',
          node('boolean', { type: 'BOOLEAN_OPERATION', assetKind: 'vector', children: ['operand'] })
        ],
        ['operand', node('operand', { type: 'VECTOR', assetKind: 'vector' })]
      ])
    } as unknown as VisibleTree
    expect(planAssets(tree)).toEqual({
      vectorRoots: new Set(['boolean']),
      skippedIds: new Set(['operand'])
    })
  })

  it('marks pure vector groups as roots and skips all descendants', () => {
    const tree = {
      order: ['group', 'v1', 'child-group', 'v2', 'standalone-vector', 'missing-node'],
      nodes: new Map([
        ['group', node('group', { children: ['v1', 'child-group'], type: 'GROUP' })],
        ['v1', node('v1', { assetKind: 'vector', type: 'VECTOR' })],
        ['child-group', node('child-group', { children: ['v2', 'v2'], type: 'GROUP' })],
        ['v2', node('v2', { assetKind: 'vector', type: 'VECTOR' })],
        ['standalone-vector', node('standalone-vector', { assetKind: 'vector', type: 'VECTOR' })]
      ])
    } as unknown as VisibleTree

    const result = planAssets(tree)

    expect(result.vectorRoots).toEqual(new Set(['group', 'standalone-vector']))
    expect(result.skippedIds).toEqual(new Set(['v1', 'child-group', 'v2']))
  })

  it('does not treat mixed or single-leaf groups as vector groups', () => {
    const tree = {
      order: ['mixed', 'mv', 'mi', 'single', 'sv'],
      nodes: new Map([
        ['mixed', node('mixed', { children: ['mv', 'mi'], type: 'GROUP' })],
        ['mv', node('mv', { assetKind: 'vector', type: 'VECTOR' })],
        ['mi', node('mi', { assetKind: 'image', type: 'RECTANGLE' })],
        ['single', node('single', { children: ['sv'], type: 'GROUP' })],
        ['sv', node('sv', { assetKind: 'vector', type: 'VECTOR' })]
      ])
    } as unknown as VisibleTree

    const result = planAssets(tree)

    expect(result.vectorRoots).toEqual(new Set(['mv', 'single']))
    expect(result.skippedIds).toEqual(new Set(['sv']))
  })

  it('promotes pass-through single-child shells without box semantics', () => {
    const tree = {
      order: ['shell', 'art'],
      nodes: new Map([
        ['shell', node('shell', { children: ['art'], type: 'FRAME' })],
        ['art', node('art', { assetKind: 'vector', type: 'VECTOR' })]
      ])
    } as unknown as VisibleTree

    const result = planAssets(tree)

    expect(result.vectorRoots).toEqual(new Set(['shell']))
    expect(result.skippedIds).toEqual(new Set(['art']))
  })

  it('handles missing child metadata without promoting the parent group', () => {
    const tree = {
      order: ['broken-parent', 'leaf'],
      nodes: new Map([
        [
          'broken-parent',
          node('broken-parent', { children: ['leaf', 'ghost-child'], type: 'GROUP' })
        ],
        ['leaf', node('leaf', { assetKind: 'vector', type: 'VECTOR' })]
      ])
    } as unknown as VisibleTree

    const result = planAssets(tree)

    expect(result.vectorRoots).toEqual(new Set(['leaf']))
    expect(result.skippedIds).toEqual(new Set())
  })

  it('keeps traversal defensive when descendants disappear during skipping', () => {
    const rawNodes = new Map([
      ['group', node('group', { children: ['left', 'right'], type: 'GROUP' })],
      ['left', node('left', { assetKind: 'vector', type: 'VECTOR' })],
      ['right', node('right', { children: ['volatile'], type: 'GROUP' })],
      ['volatile', node('volatile', { assetKind: 'vector', type: 'VECTOR' })]
    ])

    const accesses = new Map<string, number>()
    const flakyNodes = {
      get(id: string) {
        const next = (accesses.get(id) ?? 0) + 1
        accesses.set(id, next)

        if (id === 'volatile' && next >= 2) {
          return undefined
        }

        return rawNodes.get(id)
      }
    } as unknown as VisibleTree['nodes']

    const tree = {
      order: ['group', 'left', 'right', 'volatile'],
      nodes: flakyNodes
    } as unknown as VisibleTree

    const result = planAssets(tree)

    expect(result.vectorRoots).toEqual(new Set(['group']))
    expect(result.skippedIds).toEqual(new Set(['left', 'right']))
  })

  it('promotes GROUP with mask and vector-only non-mask descendants', () => {
    const tree = {
      order: ['group', 'mask', 'content-group', 'v1'],
      nodes: new Map([
        ['group', node('group', { children: ['mask', 'content-group'], type: 'GROUP' })],
        ['mask', node('mask', { type: 'RECTANGLE', isMask: true })],
        ['content-group', node('content-group', { children: ['v1'], type: 'GROUP' })],
        ['v1', node('v1', { assetKind: 'vector', type: 'VECTOR' })]
      ])
    } as unknown as VisibleTree

    const result = planAssets(tree)

    expect(result.vectorRoots).toEqual(new Set(['group']))
    expect(result.skippedIds).toEqual(new Set(['mask', 'content-group', 'v1']))
  })

  it('promotes FRAME with mask and vector-like non-mask descendants', () => {
    const tree = {
      order: ['frame', 'mask', 'line'],
      nodes: new Map([
        ['frame', node('frame', { children: ['mask', 'line'], type: 'FRAME' })],
        ['mask', node('mask', { type: 'RECTANGLE', isMask: true })],
        ['line', node('line', { type: 'LINE' })]
      ])
    } as unknown as VisibleTree

    const result = planAssets(tree)

    expect(result.vectorRoots).toEqual(new Set(['frame']))
    expect(result.skippedIds).toEqual(new Set(['mask', 'line']))
  })

  it('does not promote INSTANCE even when non-mask descendants are vector-like', () => {
    const tree = {
      order: ['instance', 'mask', 'vector'],
      nodes: new Map([
        ['instance', node('instance', { children: ['mask', 'vector'], type: 'INSTANCE' })],
        ['mask', node('mask', { type: 'RECTANGLE', isMask: true })],
        ['vector', node('vector', { assetKind: 'vector', type: 'VECTOR' })]
      ])
    } as unknown as VisibleTree

    const result = planAssets(tree)

    expect(result.vectorRoots).toEqual(new Set(['vector']))
    expect(result.skippedIds).toEqual(new Set())
  })

  it.each(['INSTANCE', 'COMPONENT', 'COMPONENT_SET'] as const)(
    'does not absorb a nested %s into its ancestor artwork',
    (type) => {
      const tree = {
        order: ['outer', 'shell', 'component', 'icon', 'other'],
        nodes: new Map([
          ['outer', node('outer', { children: ['shell', 'other'] })],
          ['shell', node('shell', { type: 'FRAME', children: ['component'] })],
          ['component', node('component', { type, children: ['icon'] })],
          ['icon', node('icon', { type: 'VECTOR', assetKind: 'vector' })],
          ['other', node('other', { type: 'VECTOR', assetKind: 'vector' })]
        ])
      } as unknown as VisibleTree

      expect(planAssets(tree)).toEqual({
        vectorRoots: new Set(['icon', 'other']),
        skippedIds: new Set()
      })
    }
  )

  it('preserves a nested design-component hint when planning ancestor assets', () => {
    const tree = {
      order: ['outer', 'hinted', 'icon'],
      nodes: new Map([
        ['outer', node('outer', { children: ['hinted'] })],
        [
          'hinted',
          node('hinted', {
            type: 'FRAME',
            children: ['icon'],
            dataHint: { 'data-hint-design-component': 'Icon' }
          })
        ],
        ['icon', node('icon', { type: 'VECTOR', assetKind: 'vector' })]
      ])
    } as unknown as VisibleTree

    expect(planAssets(tree)).toEqual({
      vectorRoots: new Set(['icon']),
      skippedIds: new Set()
    })
  })

  it('does not promote wrappers with component hints or own fills', () => {
    const tree = {
      order: ['component-shell', 'icon', 'button', 'bg', 'glyph'],
      nodes: new Map([
        [
          'component-shell',
          node('component-shell', {
            children: ['icon'],
            type: 'FRAME',
            dataHint: { 'data-hint-design-component': 'Icon' }
          })
        ],
        ['icon', node('icon', { assetKind: 'vector', type: 'VECTOR' })],
        [
          'button',
          node('button', {
            children: ['bg', 'glyph'],
            type: 'FRAME',
            fills: [{ type: 'SOLID', visible: true, color: { r: 1, g: 0, b: 0 } } as Paint]
          })
        ],
        ['bg', node('bg', { type: 'RECTANGLE' })],
        ['glyph', node('glyph', { assetKind: 'vector', type: 'VECTOR' })]
      ])
    } as unknown as VisibleTree

    const result = planAssets(tree)

    expect(result.vectorRoots).toEqual(new Set(['icon', 'glyph']))
    expect(result.skippedIds).toEqual(new Set())
  })

  it('does not promote mask groups that contain non-vector non-mask descendants', () => {
    const tree = {
      order: ['group', 'mask', 'text'],
      nodes: new Map([
        ['group', node('group', { children: ['mask', 'text'], type: 'GROUP' })],
        ['mask', node('mask', { type: 'RECTANGLE', isMask: true })],
        ['text', node('text', { type: 'TEXT' })]
      ])
    } as unknown as VisibleTree

    const result = planAssets(tree)

    expect(result.vectorRoots).toEqual(new Set())
    expect(result.skippedIds).toEqual(new Set())
  })

  it('promotes geometry-only GROUP/FRAME without masks as vector-like containers', () => {
    const tree = {
      order: ['group', 'rect', 'line', 'frame', 'ellipse', 'polygon'],
      nodes: new Map([
        ['group', node('group', { children: ['rect', 'line'], type: 'GROUP' })],
        ['rect', node('rect', { type: 'RECTANGLE' })],
        ['line', node('line', { type: 'LINE' })],
        ['frame', node('frame', { children: ['ellipse', 'polygon'], type: 'FRAME' })],
        ['ellipse', node('ellipse', { type: 'ELLIPSE' })],
        ['polygon', node('polygon', { type: 'POLYGON' })]
      ])
    } as unknown as VisibleTree

    const result = planAssets(tree)

    expect(result.vectorRoots).toEqual(new Set(['group', 'frame']))
    expect(result.skippedIds).toEqual(new Set(['rect', 'line', 'ellipse', 'polygon']))
  })

  it('ignores plugin-skipped ids when planning vector roots', () => {
    const tree = {
      order: ['instance', 'vector-child', 'other-vector'],
      nodes: new Map([
        ['instance', node('instance', { children: ['vector-child'], type: 'INSTANCE' })],
        ['vector-child', node('vector-child', { assetKind: 'vector', type: 'VECTOR' })],
        ['other-vector', node('other-vector', { assetKind: 'vector', type: 'VECTOR' })]
      ])
    } as unknown as VisibleTree

    const result = planAssets(tree, new Set(['vector-child']))

    expect(result.vectorRoots).toEqual(new Set(['other-vector']))
    expect(result.skippedIds).toEqual(new Set())
  })
})
