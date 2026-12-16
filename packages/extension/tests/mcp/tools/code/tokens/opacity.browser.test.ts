import { describe, expect, it, vi } from 'vitest'

import {
  createStyleVarResolver,
  createTokenConsumerResolver
} from '@/mcp/tools/code/tokens/resolve'
import { serializeVariableValue } from '@/mcp/tools/token/value'
import { normalizeStyleValues } from '@/utils/css'

describe('native unitless consumer token CSS units', () => {
  it.each([
    { cssUnit: 'px', rootFontSize: 16, scale: 1 },
    { cssUnit: 'px', rootFontSize: 16, scale: 2 },
    { cssUnit: 'rem', rootFontSize: 16, scale: 1 },
    { cssUnit: 'rem', rootFontSize: 16, scale: 2 }
  ] as const)('keeps shared length tokens usable in opacity and gap: %s', (config) => {
    const element = document.createElement('div')
    const originalFontSize = document.documentElement.style.fontSize
    document.documentElement.style.fontSize = `${config.rootFontSize}px`
    document.body.append(element)
    try {
      const light = serializeVariableValue(50, 'FLOAT', config, '--shared', undefined, true)!
      const dark = serializeVariableValue(0, 'FLOAT', config, '--shared', undefined, true)!
      const weight = serializeVariableValue(600, 'FLOAT', config, '--weight', undefined, true)!
      const report = vi.fn()
      const resolver = createTokenConsumerResolver(
        {
          '--shared': { kind: 'number', value: { Light: light, Dark: dark } },
          '--weight': { kind: 'number', value: weight }
        },
        new Map([
          ['--shared', 'v'],
          ['--weight', 'w']
        ]),
        undefined,
        report
      )
      const normalized = normalizeStyleValues(
        resolver({
          opacity: 'var(--shared)',
          gap: 'var(--shared)',
          'font-weight': 'var(--weight)'
        }),
        config
      )
      element.style.opacity = normalized.opacity!
      element.style.gap = normalized.gap!
      element.style.fontWeight = normalized['font-weight']!
      element.style.setProperty('--weight', weight)
      const typedDivision = CSS.supports('opacity', 'calc(1px / 1px)')
      if (typedDivision) expect(getComputedStyle(element).fontWeight).toBe('600')
      else {
        for (const property of ['opacity', 'font-weight']) {
          expect(report).toHaveBeenCalledWith(
            'token-resolution',
            expect.stringMatching(new RegExp(`^${property} .*resolveTokens:true`))
          )
        }
      }
      element.style.setProperty('--shared', light)
      if (typedDivision) expect(getComputedStyle(element).opacity).toBe('0.5')
      expect(getComputedStyle(element).gap).toBe(`${50 * config.scale}px`)
      element.style.setProperty('--shared', dark)
      if (typedDivision) expect(getComputedStyle(element).opacity).toBe('0')
      expect(getComputedStyle(element).gap).toBe('0px')

      const sharedNumber = serializeVariableValue(
        50,
        'FLOAT',
        config,
        '--Opacity',
        undefined,
        true
      )!
      expect(sharedNumber).toBe('50')
      const tokens = { '--Opacity': { kind: 'number' as const, value: sharedNumber } }
      const source = new Map([['--Opacity', 'o']])
      const consumer = { id: 'consumer' } as SceneNode
      const variable = {
        id: 'o',
        name: 'Opacity',
        scopes: ['ALL_SCOPES'],
        resolveForConsumer: () => ({ value: 50, resolvedType: 'FLOAT' })
      } as unknown as Variable
      for (const resolveTokens of [false, true]) {
        const resolve = resolveTokens
          ? createStyleVarResolver(source, new Map([['o', variable]]), config)
          : createTokenConsumerResolver(tokens, source, undefined)
        const consumed = normalizeStyleValues(
          resolve(
            {
              opacity: 'var(--Opacity)',
              gap: 'var(--Opacity)',
              width: 'var(--Opacity)'
            },
            consumer
          ),
          config
        )
        element.style.setProperty('--Opacity', sharedNumber)
        element.style.opacity = consumed.opacity!
        element.style.gap = consumed.gap!
        element.style.width = consumed.width!
        expect(getComputedStyle(element).opacity).toBe('0.5')
        expect(getComputedStyle(element).gap).toBe(`${50 * config.scale}px`)
        expect(getComputedStyle(element).width).toBe(`${50 * config.scale}px`)
      }
      expect(tokens['--Opacity'].value).toBe('50')
    } finally {
      element.remove()
      document.documentElement.style.fontSize = originalFontSize
    }
  })

  it('renders resolved opacity and weight without CSS length division', () => {
    const element = document.createElement('div')
    document.body.append(element)
    try {
      const variable = (name: string, value: number) =>
        ({
          id: name,
          name,
          resolveForConsumer: () => ({ value, resolvedType: 'FLOAT' })
        }) as unknown as Variable
      const resolve = createStyleVarResolver(
        new Map([
          ['--shared', 'v'],
          ['--weight', 'w']
        ]),
        new Map([
          ['v', variable('shared', 50)],
          ['w', variable('weight', 600)]
        ]),
        { cssUnit: 'px', rootFontSize: 16, scale: 1 }
      )
      const style = resolve(
        { opacity: 'var(--shared)', gap: 'var(--shared)', 'font-weight': 'var(--weight)' },
        { id: 'consumer' } as SceneNode
      )
      Object.assign(element.style, style)
      const computed = getComputedStyle(element)
      expect(computed.opacity).toBe('0.5')
      expect(computed.fontWeight).toBe('600')
      expect(computed.gap).toBe('50px')
    } finally {
      element.remove()
    }
  })

  it('normalizes unitless alias values without replacing their canonical reference', () => {
    const element = document.createElement('div')
    document.body.append(element)
    try {
      const resolve = createTokenConsumerResolver(
        {
          '--alpha': { kind: 'number', value: '--base' },
          '--base': { kind: 'number', value: '50' }
        },
        new Map([['--alpha', 'v']]),
        undefined
      )
      element.style.opacity = resolve({ opacity: 'var(--alpha)' }).opacity!
      element.style.setProperty('--alpha', 'var(--base)')
      element.style.setProperty('--base', '50')
      expect(getComputedStyle(element).opacity).toBe('0.5')
      element.style.setProperty('--base', '0.5')
      expect(getComputedStyle(element).opacity).toBe('0.005')
    } finally {
      element.remove()
    }
  })
})
