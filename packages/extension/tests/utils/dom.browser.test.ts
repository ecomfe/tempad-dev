import { describe, expect, it } from 'vitest'

import { transformHTML } from '@/utils/dom'

describe('utils/dom transformHTML (browser)', () => {
  it('returns the transformed nodes ready for insertion', () => {
    const input = '<section><p data-id="a">A</p><p data-id="b">B</p></section>'

    const output = transformHTML(input, (frag) => {
      const p = frag.querySelector('p[data-id="b"]')
      if (p) {
        p.textContent = 'Renamed'
        p.setAttribute('data-checked', '1')
      }
    })

    const target = document.createElement('div')
    target.replaceChildren(output)
    expect(target.querySelector('[data-checked="1"]')?.textContent).toBe('Renamed')
    expect(target.textContent).toBe('ARenamed')
  })
})
