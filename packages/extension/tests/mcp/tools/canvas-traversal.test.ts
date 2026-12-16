import { describe, expect, it } from 'vitest'

import { walkRemovalOwnershipNodes } from '@/mcp/tools/canvas/reconcile/removals'
import { createApplyState } from '@/mcp/tools/canvas/reconcile/state'
import { verifyAppliedNode } from '@/mcp/tools/canvas/reconcile/verification'
import { walkAuthoringNodes, walkPhysicalNodes } from '@/mcp/tools/canvas/traversal'

import { createFixture } from '../../fakes/figma'

function leaf(id: string): SceneNode {
  return { id, type: 'RECTANGLE' } as SceneNode
}

it('verifies the ordered subsequence of managed children in one native snapshot', async () => {
  const fixture = createFixture()
  const root = fixture.createNode('FRAME')
  const state = createApplyState(null, new Set())
  root.setSharedPluginData('tempad_dev', 'canvas-key', 'root')
  state.nodeIdsByKey.root = root.id
  const children = Array.from({ length: 100 }, (_, index) => {
    const key = `child-${index}`
    const child = fixture.createNode('RECTANGLE')
    child.setSharedPluginData('tempad_dev', 'canvas-key', key)
    state.nodeIdsByKey[key] = child.id
    state.keyedNodes.set(key, child)
    root.appendChild(fixture.createNode('RECTANGLE'))
    root.appendChild(child)
    return { key, type: 'RECTANGLE' as const, size: {} }
  })
  const spec = { key: 'root', type: 'FRAME' as const, size: {}, children }
  const siblings = [...root.children]
  let reads = 0
  Object.defineProperty(root, 'children', {
    get() {
      reads++
      return siblings.slice()
    }
  })
  await expect(verifyAppliedNode(spec, root, state)).resolves.toMatchObject({ nodes: 101 })
  expect(reads).toBe(1)

  siblings.reverse()
  await expect(verifyAppliedNode(spec, root, state)).rejects.toThrow(/child order/)
  siblings.reverse().pop()
  await expect(verifyAppliedNode(spec, root, state)).rejects.toThrow(/child order/)
})

describe.each([
  ['authoring', walkAuthoringNodes],
  ['physical', walkPhysicalNodes],
  [
    'removal ownership',
    (roots: Iterable<SceneNode>) =>
      walkRemovalOwnershipNodes(roots, createApplyState(null, new Set()))
  ]
] as const)('canvas %s traversal', (_name, walk) => {
  it('retains reverse depth-first order through a wide native container', () => {
    const children = Array.from({ length: 150_000 }, (_, index) => leaf(String(index)))
    const root = {
      id: 'root',
      type: 'FRAME',
      children,
      getSharedPluginData: () => ''
    } as unknown as SceneNode
    const visited = Array.from(walk([leaf('first'), root]), (node) => node.id)

    expect(visited).toEqual(['root', ...children.map((node) => node.id).reverse(), 'first'])
  })
})

it('keeps instance descendants outside authoring traversal but inside physical traversal', () => {
  const child = leaf('definition-child')
  const instance = { id: 'instance', type: 'INSTANCE', children: [child] } as unknown as SceneNode
  const root = {
    id: 'root',
    type: 'FRAME',
    children: [leaf('sibling'), instance]
  } as unknown as SceneNode

  expect(Array.from(walkAuthoringNodes([root]), (node) => node.id)).toEqual([
    'root',
    'instance',
    'sibling'
  ])
  expect(Array.from(walkPhysicalNodes([root]), (node) => node.id)).toEqual([
    'root',
    'instance',
    'definition-child',
    'sibling'
  ])
})
