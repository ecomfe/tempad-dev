import '@/entrypoints/ui/style.css'
import Prism from 'prismjs'
import { afterEach, expect, it, vi } from 'vitest'
import { defineComponent, h, nextTick, ref } from 'vue'

vi.mock('@/composables/toast', () => ({ useToast: () => ({ show: vi.fn() }) }))

import Code from '@/components/Code.vue'

import { mount, unmountAll } from './mount'

afterEach(() => {
  unmountAll()
  vi.unstubAllGlobals()
})

it('loads packaged grammars once when Prism becomes available to displayed code', async () => {
  vi.stubGlobal('Prism', undefined)
  vi.stubGlobal('__TEMPAD_PLUGIN_SANDBOX_URL__', 'chrome-extension://fixture/plugin-sandbox.html')
  const append = vi.spyOn(document.head, 'append').mockImplementation((...items) => {
    for (const item of items) {
      if (item instanceof HTMLScriptElement)
        queueMicrotask(() => item.dispatchEvent(new Event('load')))
    }
  })
  const props = { title: 'CSS', code: 'color: red;', lang: 'css' }
  mount(defineComponent(() => () => [h(Code, props), h(Code, props)]))
  expect(append).not.toHaveBeenCalled()
  vi.stubGlobal('Prism', Prism)
  await expect.poll(() => append.mock.calls.length).toBe(1)
  expect((append.mock.calls[0]![0] as HTMLScriptElement).src).toBe(
    'chrome-extension://fixture/prism.js'
  )
  append.mockRestore()
})

it('preserves dimension spacing and supports keyboard and pointer copy on nested tokens', async () => {
  vi.stubGlobal('Prism', {
    languages: { css: {} },
    highlight: () =>
      '<span class="token number">1</span> <span class="token unit">px</span> ' +
      '<span class="token number">2</span><span class="token unit">em</span> ' +
      '<span class="token variable"><span class="token punctuation">--</span>ink</span> ' +
      '<span class="token color">#ff0000</span>'
  })
  const clipboard = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue()
  const code = '1 px 2em --ink #ff0000'
  const host = mount(defineComponent(() => () => h(Code, { title: 'CSS', lang: 'css', code })))
  await nextTick()
  expect(host.querySelector('code')!.textContent).toBe(code)
  expect(Array.from(host.querySelectorAll('.unit'), (el) => el.textContent)).toEqual(['px', 'em'])
  expect(host.querySelector<HTMLElement>('.chit')!.style.backgroundColor).toBe('rgb(255, 0, 0)')
  const token = host.querySelector<HTMLElement>('.variable[role="button"]')!
  expect(token.tabIndex).toBe(0)
  token.querySelector<HTMLElement>('.punctuation')!.click()
  expect(clipboard).toHaveBeenLastCalledWith('--ink')
  clipboard.mockClear()
  token.focus()
  token.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  expect(clipboard).toHaveBeenCalledWith('--ink')
})

it('aligns the first code line with its number at the default panel width', () => {
  const host = mount(
    defineComponent(() => () => h(Code, { title: 'CSS', lang: 'css', code: 'a\nb' })),
    { tag: 'tempad' }
  )
  host.style.width = '240px'
  const firstLine = (selector: string) => {
    const range = document.createRange()
    range.selectNodeContents(host.querySelector(selector)!)
    return range.getClientRects()[0]!.top
  }
  expect(firstLine('code')).toBeCloseTo(firstLine('.tp-code-line-numbers'), 0)
})

it('replaces stale highlighting with copyable plain text if a grammar throws', async () => {
  vi.stubGlobal('Prism', {
    languages: { css: {} },
    highlight: vi
      .fn()
      .mockReturnValueOnce('<span>old</span>')
      .mockImplementation(() => {
        throw new Error('invalid grammar')
      })
  })
  const clipboard = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue()
  const source = ref('old')
  const host = mount(
    defineComponent(() => () => h(Code, { title: 'CSS', lang: 'css', code: source.value }))
  )
  expect(host.querySelector('code')!.textContent).toBe('old')
  source.value = '<span>literal</span>'
  await nextTick()
  expect(host.querySelector('code span')).toBeNull()
  expect(host.querySelector('code')!.textContent).toBe(source.value)
  host.querySelector<HTMLButtonElement>('[aria-label="Copy"]')!.click()
  expect(clipboard).toHaveBeenCalledWith(source.value)
})

it.each([false, true])(
  'preserves code whitespace when displaying and copying (highlighted: %s)',
  async (highlighted) => {
    vi.stubGlobal('Prism', highlighted ? Prism : undefined)
    const clipboard = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue()
    const source = ref('const text = `hello \t\n\nworld\n`\n')
    const host = mount(
      defineComponent(
        () => () =>
          h(Code, {
            title: 'JavaScript',
            lang: 'javascript',
            code: source.value
          })
      )
    )
    for (const text of [source.value, 'const text = `updated \n\n`\n']) {
      source.value = text
      await nextTick()
      expect(host.querySelector('code')!.textContent).toBe(text)
      const numbers = host.querySelector('.tp-code-line-numbers')!
      expect(numbers.textContent).toBe(
        text
          .split('\n')
          .map((_, i) => i + 1)
          .join('\n')
      )
      expect(numbers.getAttribute('aria-hidden')).toBe('true')
      expect(getComputedStyle(numbers).userSelect).toBe('none')
      host.querySelector<HTMLButtonElement>('[aria-label="Copy"]')!.click()
      await expect.poll(() => clipboard.mock.lastCall?.[0]).toBe(text)
    }
  }
)
