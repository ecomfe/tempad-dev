import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { page } from 'vitest/browser'
import { computed, nextTick, useTemplateRef } from 'vue'

import MetaSection from '@/components/sections/MetaSection.vue'
import { selection, selectionRevision } from '@/ui/state'

import { mount, unmountAll } from './mount'

vi.mock('@/composables', async () => ({
  ...(await import('@/composables/dev-resources')),
  useCopy: () => async () => {}
}))
vi.mock('@/ui/state', async () => {
  const { shallowRef, computed } = await import('vue')
  const selection = shallowRef<SceneNode[]>([])
  const selectionRevision = shallowRef(0)
  return {
    selection,
    selectionRevision,
    selectedNode: computed(() => selection.value[0] ?? null),
    selectedTemPadComponent: computed(() => {
      void selectionRevision.value
      return null
    })
  }
})

type Resource = { name: string; url: string }
function node(read: () => Promise<Resource[]>): SceneNode {
  return {
    id: 'node',
    type: 'FRAME',
    name: 'Layer',
    getDevResourcesAsync: read
  } as unknown as SceneNode
}
function deferred() {
  let resolve!: (links: Resource[]) => void
  const promise = new Promise<Resource[]>((done) => (resolve = done))
  return { promise, resolve }
}
const link = (name: string) => ({ name, url: `https://example.com/${name}` })
beforeEach(() => {
  vi.stubGlobal('computed', computed)
  vi.stubGlobal('useTemplateRef', useTemplateRef)
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null, { status: 404 }))
  )
})
afterEach(() => {
  unmountAll()
  selection.value = []
  vi.unstubAllGlobals()
})

it('updates the title and copied name when the same ordinary layer is renamed', async () => {
  const selected = node(async () => [])
  selection.value = [selected]
  const host = mount(MetaSection)
  const title = host.querySelector('.tp-meta-title .tp-copyable')!
  expect(title.textContent).toBe('Layer')
  selected.name = 'Renamed layer'
  selectionRevision.value++
  await nextTick()
  expect(title.textContent).toBe('Renamed layer')
  expect(title.getAttribute('data-tooltip')).toBe('Click to copy layer name: Renamed layer')
})

it('reads added and removed links when reselecting a layer', async () => {
  const read = vi.fn<() => Promise<Resource[]>>().mockResolvedValue([])
  const selected = node(read)
  selection.value = [selected]
  const host = mount(MetaSection)
  await expect.poll(() => read.mock.calls.length).toBe(1)
  expect(host.querySelector('[aria-label="Refresh links"]')).toBeNull()
  read.mockResolvedValue([link('Added')])
  selection.value = []
  await nextTick()
  selection.value = [selected]
  await expect.element(page.getByRole('link', { name: 'Added' })).toBeVisible()
  read.mockResolvedValue([])
  selection.value = []
  await nextTick()
  selection.value = [selected]
  await expect.poll(() => read.mock.calls.length).toBe(3)
  await expect.poll(() => host.querySelectorAll('a').length).toBe(0)
})

it('keeps a late response for the previous layer separate from current links', async () => {
  const old = deferred()
  const next = deferred()
  const readOld = vi.fn(() => old.promise)
  selection.value = [node(readOld)]
  const host = mount(MetaSection)
  await expect.poll(() => readOld.mock.calls.length).toBe(1)
  const readNext = vi.fn(() => next.promise)
  selection.value = [node(readNext)]
  await expect.poll(() => readNext.mock.calls.length).toBe(1)
  next.resolve([link('Current')])
  await expect.element(page.getByRole('link', { name: 'Current' })).toBeVisible()
  old.resolve([link('Stale')])
  await old.promise
  await nextTick()
  expect(Array.from(host.querySelectorAll('a'), (anchor) => anchor.textContent)).toEqual([
    'Current'
  ])
})
