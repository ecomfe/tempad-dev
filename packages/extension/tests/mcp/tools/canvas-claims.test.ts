import type { DesignTask } from '@tempad-dev/shared'

import { afterEach, expect, it, vi } from 'vitest'

import { handleApplyCanvas } from '@/mcp/tools/canvas'
import { CanvasClaims } from '@/mcp/tools/canvas/claims'
import { pageSnapshot } from '@/mcp/tools/canvas/identity'

import { createFixture } from '../../fakes/figma'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function setup() {
  const fixture = createFixture()
  const claims = new CanvasClaims()
  const tasks = new Map<string, DesignTask>()
  for (const id of ['a', 'b'])
    tasks.set(id, {
      taskId: id,
      title: id,
      operation: null,
      status: 'active',
      revision: 1,
      expiresAt: 1000,
      target: { fileKey: 'file', fileName: 'Figma', pageId: figma.currentPage.id, sessionId: 'tab' }
    })
  claims.sync(tasks)
  async function create(owner: string) {
    const result = await handleApplyCanvas(
      {
        mode: 'create',
        markup:
          '<div data-key="box" class="flex w-80 h-80"><div data-key="child" class="w-20 h-20"/></div>'
      },
      claims.check(owner)
    )
    claims.created(owner, result.rootNodeId!)
    return { root: result.rootNodeId!, child: result.nodeIdsByKey.child! }
  }
  const rename = (owner: string, targetNodeId: string, name: string) =>
    handleApplyCanvas(
      {
        mode: 'update',
        targetNodeId,
        native: { child: { figma: { name } } }
      },
      claims.check(owner)
    )
  return { fixture, claims, tasks, create, rename }
}

it('interleaves same-page creates and updates while protecting siblings and stale edits after release', async () => {
  const { fixture, claims, tasks, create, rename } = setup()
  const a = await create('a')
  const b = await create('b')
  expect(a.root).not.toBe(b.root)
  await rename('b', b.root, 'B')
  await rename('a', a.child, 'A')
  await expect(rename('b', a.root, 'lost')).rejects.toMatchObject({
    code: 'CANVAS_APPLY_ABORTED',
    message: expect.stringContaining('DESIGN_TASK_BUSY')
  })
  expect(fixture.getNode(a.child).name).toBe('A')
  expect(fixture.getNode(b.child).name).toBe('B')
  tasks.get('a')!.status = 'completed'
  claims.sync(tasks)
  claims.read('b', { roots: [{ id: b.root }] } as Parameters<CanvasClaims['read']>[1])
  await expect(rename('b', a.child, 'stale')).rejects.toThrow('DESIGN_TARGET_CHANGED')
  claims.read('b', { roots: [{ id: a.child }] } as Parameters<CanvasClaims['read']>[1])
  await rename('b', a.child, 'fresh')
  expect(fixture.getNode(a.child).name).toBe('fresh')
})

it('keeps destructive and page-wide work out of another active region', async () => {
  const { claims, create, fixture } = setup()
  const a = await create('a')
  const page = figma.currentPage
  const original = page.name
  await expect(
    handleApplyCanvas({ mode: 'update', page: { id: page.id, name: 'changed' } }, claims.check('b'))
  ).rejects.toThrow('DESIGN_TASK_BUSY')
  await expect(
    handleApplyCanvas({ mode: 'remove', targetNodeId: a.root }, claims.check('b'))
  ).rejects.toThrow('DESIGN_TASK_BUSY')
  expect(page.name).toBe(original)
  expect(fixture.getNode(a.root).removed).toBe(false)
})

it.each(['id', 'key'])(
  'requires a read of the exact page before a stale edit by %s',
  async (by) => {
    const { claims, tasks } = setup()
    const pageKey = 'review'
    const created = await handleApplyCanvas(
      { mode: 'create', page: { pageKey, name: 'Review' } },
      claims.check('a')
    )
    const page = created.page!
    tasks.get('a')!.status = 'completed'
    claims.sync(tasks)
    const other = pageSnapshot(figma.currentPage)
    expect(page.id).not.toBe(other.id)
    claims.read('b', { roots: [], page: other })
    const identity = by === 'id' ? { id: page.id } : { pageKey }
    const update = () =>
      handleApplyCanvas(
        { mode: 'update', page: { ...identity, name: 'Revised' } },
        claims.check('b')
      )
    await expect(update()).rejects.toThrow(`Reread page "${page.id}" with get_structure`)
    claims.read('b', { roots: [], page })
    expect((await update()).page?.name).toBe('Revised')
  }
)

it('protects a whole existing top-level region across native and markup edits', async () => {
  const { claims, fixture, rename } = setup()
  const created = await handleApplyCanvas({
    mode: 'create',
    markup:
      '<div data-key="box" class="flex w-80 h-80"><div data-key="child" class="w-20 h-20"/><div data-key="other" class="w-20 h-20"/></div>'
  })
  await rename('a', created.nodeIdsByKey.child!, 'A')
  const other = created.nodeIdsByKey.other!
  const before = fixture.getNode(other).width
  await expect(
    handleApplyCanvas(
      { mode: 'update', targetNodeId: other, markup: '<div data-key="other" class="w-32 h-20"/>' },
      claims.check('b')
    )
  ).rejects.toThrow('DESIGN_TASK_BUSY')
  expect(fixture.getNode(other).width).toBe(before)
})
