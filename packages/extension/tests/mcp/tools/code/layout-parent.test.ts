import { describe, expect, it } from 'vitest'

import { getLayoutParent, isGroupLayoutBox } from '@/mcp/tools/code/layout-parent'

import { createSnapshot, createTree } from './test-helpers'

describe('mcp/code layout-parent', () => {
  it('resolves shared ancestors once, including a transparent root with no layout box', () => {
    let reads = 0
    const groups = Array.from({ length: 64 }, (_, i) => {
      const group = createSnapshot({
        id: String(i),
        type: 'GROUP',
        parentId: i ? String(i - 1) : undefined
      })
      Object.defineProperty(group.node, 'transform3d', {
        get() {
          reads++
          return undefined
        }
      })
      return group
    })
    const leaves = Array.from({ length: 64 }, (_, i) =>
      createSnapshot({ id: 'leaf-' + i, parentId: '63' })
    )
    const tree = createTree([...groups, ...leaves])
    for (const leaf of leaves) expect(getLayoutParent(tree, leaf)).toBeUndefined()
    for (const group of groups) expect(isGroupLayoutBox(tree, group)).toBe(false)
    expect(reads).toBe(groups.length)
  })

  it('keeps a boolean transparent but breaks group layout inheritance at its boundary', () => {
    const frame = createSnapshot({ id: 'frame' })
    frame.autoLayoutHint = 'inferred'
    const group = createSnapshot({ id: 'group', type: 'GROUP', parentId: 'frame' })
    const boolean = createSnapshot({ id: 'boolean', type: 'BOOLEAN_OPERATION', parentId: 'group' })
    const nested = createSnapshot({ id: 'nested', type: 'GROUP', parentId: 'boolean' })
    const leaf = createSnapshot({ id: 'leaf', parentId: 'nested' })
    const tree = createTree([frame, group, boolean, nested, leaf])
    expect(getLayoutParent(tree, leaf)).toBe(group)
    expect(isGroupLayoutBox(tree, nested)).toBe(false)
    expect(isGroupLayoutBox(tree, group)).toBe(true)

    const freeform = createSnapshot({ id: 'frame' })
    expect(getLayoutParent(createTree([freeform, group, boolean, nested, leaf]), leaf)).toBe(
      freeform
    )
  })

  it('skips GROUP and BOOLEAN_OPERATION when resolving layout parent', () => {
    const root = createSnapshot({ id: 'root', type: 'FRAME', children: ['group'] })
    const group = createSnapshot({
      id: 'group',
      type: 'GROUP',
      parentId: 'root',
      children: ['boolean']
    })
    const boolean = createSnapshot({
      id: 'boolean',
      type: 'BOOLEAN_OPERATION',
      parentId: 'group',
      children: ['child']
    })
    const child = createSnapshot({ id: 'child', type: 'RECTANGLE', parentId: 'boolean' })
    const tree = createTree([root, group, boolean, child])

    expect(getLayoutParent(tree, child)?.id).toBe('root')
  })

  it('returns undefined when parent cannot be found or when node is root', () => {
    const orphan = createSnapshot({ id: 'orphan', parentId: 'missing' })
    const root = createSnapshot({ id: 'root' })
    const tree = createTree([orphan, root])

    expect(getLayoutParent(tree, orphan)).toBeUndefined()
    expect(getLayoutParent(tree, root)).toBeUndefined()
  })

  it('keeps freeform 3D groups as layout boxes for rebased descendant offsets', () => {
    const root = createSnapshot({ id: 'root', children: ['group'] })
    const group = createSnapshot({
      id: 'group',
      type: 'GROUP',
      parentId: 'root',
      children: ['nested']
    })
    const nested = createSnapshot({
      id: 'nested',
      type: 'GROUP',
      parentId: 'group',
      children: ['child']
    })
    const child = createSnapshot({ id: 'child', parentId: 'nested' })
    Object.assign(group.node, {
      transform3d: { type: 'FIXED_ORDER', translateZ: 40, rotateX: 0, rotateY: 30, rotateZ: 0 }
    })
    const tree = createTree([root, group, nested, child])
    expect(getLayoutParent(tree, child)?.id).toBe('nested')
    expect(getLayoutParent(tree, nested)?.id).toBe('group')
    expect(getLayoutParent(tree, group)?.id).toBe('root')
  })
})
