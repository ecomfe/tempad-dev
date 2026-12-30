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

it('keeps the count and whole-selection zoom without showing the first layer’s links or library', async () => {
  const zoom = vi.fn()
  vi.stubGlobal('figma', { viewport: { scrollAndZoomIntoView: zoom } })
  const read = vi.fn(async () => [link('Guide')])
  const component = Object.assign(node(read), {
    name: '🧩 Card',
    getSharedPluginData: (_namespace: string, key: string) => {
      if (key === 'source') return JSON.stringify({ name: 'Card', libName: 'UI Kit' })
      if (key === 'code') return '<Card />'
      return ''
    },
    findChild: () => null
  })
  const both = [
    component,
    Object.assign(
      node(async () => []),
      { id: 'other' }
    )
  ]
  selection.value = both
  const host = mount(MetaSection)
  await nextTick()
  expect(host.textContent?.trim()).toBe('2 Selected')
  expect(read).not.toHaveBeenCalled()
  expect(host.querySelectorAll('button')).toHaveLength(1)
  host.querySelector<HTMLButtonElement>('[aria-label="Scroll into view"]')!.click()
  expect(zoom).toHaveBeenCalledWith(both)

  selection.value = [component]
  await expect.element(page.getByRole('link', { name: 'Guide' })).toBeVisible()
  expect(host.querySelector('.tp-badge')?.textContent).toBe('UI Kit')
  selection.value = both
  await nextTick()
  expect(host.textContent?.trim()).toBe('2 Selected')
  expect(host.querySelector('a, .tp-badge')).toBeNull()
})

it('shows a link icon for an undecodable favicon and preserves valid images', async () => {
  const png =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  const bytes = Array.from(atob(png), (char) => char.charCodeAt(0))
  const fetchMock = vi.fn(async (url: string) =>
    Response.json({ meta: url.includes('Broken') ? [1, 2] : bytes })
  )
  vi.stubGlobal('fetch', fetchMock)
  selection.value = [node(async () => [link('Broken'), link('Valid')])]
  const host = mount(MetaSection, { tokens: { '--color-icondesignfilesecondary': '#80caff' } })
  await expect.poll(() => host.querySelectorAll('a')).toHaveLength(2)
  const links = host.querySelectorAll('a')
  await expect.poll(() => links.item(1).querySelector('img')?.naturalWidth).toBe(1)
  const broken = links.item(0)
  await expect.poll(() => broken.querySelector('svg')).not.toBeNull()
  const icon = broken.querySelector('svg')!
  expect(icon.getBoundingClientRect()).toMatchObject({ width: 16, height: 16 })
  expect(getComputedStyle(icon).color).toBe('rgb(128, 202, 255)')
  expect(broken.querySelector('img')).toBeNull()
  expect(fetchMock).toHaveBeenCalledTimes(2)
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

it('refreshes links for edits on the same layer and ignores an older response', async () => {
  const old = deferred()
  const read = vi
    .fn<() => Promise<Resource[]>>()
    .mockReturnValueOnce(old.promise)
    .mockResolvedValue([link('Current')])
  selection.value = [node(read)]
  const host = mount(MetaSection)
  await expect.poll(() => read.mock.calls.length).toBe(1)
  selectionRevision.value++
  await expect.element(page.getByRole('link', { name: 'Current' })).toBeVisible()
  old.resolve([link('Stale')])
  await old.promise
  await nextTick()
  expect(host.querySelector('a')?.href).toBe(link('Current').url)
  read.mockResolvedValue([])
  selectionRevision.value++
  await expect.poll(() => host.querySelector('a')).toBeNull()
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
