import { describe, expect, it } from 'vitest'

import {
  cssToClassNames,
  cssToTailwind,
  joinClassNames,
  nestedCssToClassNames
} from '@/utils/tailwind'

describe('utils/tailwind cssToTailwind', () => {
  it.each([
    [
      'background-image',
      String.raw`url("https://example.test/front\ image.png")`,
      String.raw`bg-[url("https://example.test/front\000020image.png")]`
    ],
    [
      'background-image',
      String.raw`url(https://example.test/front\ image.png)`,
      String.raw`bg-[url(https://example.test/front\000020image.png)]`
    ],
    [
      'background-image',
      String.raw`url("https://example.test/front\20 image.png")`,
      String.raw`bg-[url("https://example.test/front\000020image.png")]`
    ],
    [
      'background-image',
      String.raw`url( https://example.test/front\  )`,
      String.raw`bg-[url(https://example.test/front\000020)]`
    ],
    [
      'background-image',
      'url( "https://example.test/front_image.png" )',
      'bg-[url("https://example.test/front_image.png")]'
    ],
    ['content', String.raw`"a\ b"`, String.raw`content-["a\000020b"]`],
    ['content', String.raw`"a\20 b"`, String.raw`content-["a\000020b"]`],
    ['content', '"a\\\nb"', 'content-["ab"]'],
    [
      'font-family',
      String.raw`Brand\,  One, serif`,
      String.raw`font-[family-name:Brand\00002c__One,_serif]`
    ]
  ])('preserves CSS escapes and URL syntax in %s: %s', (property, value, expected) => {
    expect(nestedCssToClassNames({ [property]: value })).toEqual([expected])
  })

  it('escapes literal underscores once while preserving spaces, URLs and variable shorthand', () => {
    expect(
      nestedCssToClassNames({
        'animation-name': 'fade_in',
        'font-variation-settings': '"A_BC" 400',
        'font-family': '"Brand_One", serif',
        width: 'calc(var(--size_small) * 2)',
        height: 'var(--size_small)',
        'background-image': 'url("front_image.png")',
        '&::before': { content: '"a_  b"' }
      })
    ).toEqual(
      expect.arrayContaining([
        String.raw`[animation-name:fade\_in]`,
        String.raw`[font-variation-settings:"A\_BC"_400]`,
        String.raw`font-[family-name:"Brand\_One",_serif]`,
        String.raw`w-[calc(var(--size\_small)_*_2)]`,
        'h-(--size_small)',
        'bg-[url("front_image.png")]',
        String.raw`before:content-["a\___b"]`
      ])
    )
  })

  it.each(['round', 'space'])('emits a valid background repeat utility for %s', (repeat) => {
    expect(cssToClassNames({ 'background-repeat': repeat })).toEqual([`bg-repeat-${repeat}`])
  })

  it.each(['repeat no-repeat', 'no-repeat repeat', 'round space'])(
    'preserves both background repeat axes for %s',
    (repeat) => {
      expect(cssToClassNames({ 'background-repeat': repeat })).toEqual([
        `[background-repeat:${repeat.replace(' ', '_')}]`
      ])
    }
  )

  it('maps direct keyword families to classes', () => {
    expect(
      cssToTailwind({
        display: 'flex',
        position: 'absolute',
        overflow: 'hidden',
        'font-style': 'italic'
      })
    ).toBe('flex absolute overflow-hidden italic')
  })

  it.each([
    ['display', '-webkit-box', '[display:-webkit-box]'],
    ['display', 'inline flow-root', '[display:inline_flow-root]'],
    ['font-weight', 'lighter', '[font-weight:lighter]'],
    ['font-weight', 'bolder', '[font-weight:bolder]'],
    ['text-align', 'match-parent', '[text-align:match-parent]'],
    ['object-position', 'left bottom', 'object-left-bottom'],
    ['object-position', 'right top', 'object-right-top'],
    ['resize', 'both', 'resize'],
    ['order', '-9999', 'order-first'],
    ['order', '9999', 'order-last']
  ])('keeps %s: %s in a single Tailwind utility', (property, value, expected) => {
    expect(cssToClassNames({ [property]: value })).toEqual([expected])
  })

  it('collapses side/corner/axis/composite families', () => {
    const allEqual = cssToTailwind({
      'margin-top': '8px',
      'margin-right': '8px',
      'margin-bottom': '8px',
      'margin-left': '8px',
      'border-top-left-radius': '4px',
      'border-top-right-radius': '4px',
      'border-bottom-right-radius': '4px',
      'border-bottom-left-radius': '4px',
      'column-gap': '6px',
      'row-gap': '6px',
      'flex-grow': '1',
      'flex-shrink': '1',
      'flex-basis': '0%'
    })

    expect(allEqual.split(/\s+/)).toEqual(
      expect.arrayContaining([
        'm-[8px]',
        'rounded-[4px]',
        'gap-[6px]',
        'grow-[1]',
        'shrink-[1]',
        'basis-[0]'
      ])
    )

    const partial = cssToTailwind({
      'padding-top': '8px',
      'padding-bottom': '8px',
      'padding-left': '4px',
      'padding-right': '4px',
      'column-gap': '12px',
      'row-gap': '4px',
      'flex-grow': '2',
      'flex-shrink': '0',
      'flex-basis': 'auto'
    }).split(/\s+/)

    expect(partial).toEqual(
      expect.arrayContaining(['px-[4px]', 'py-[8px]', 'gap-x-[12px]', 'gap-y-[4px]'])
    )
    expect(partial).toEqual(expect.arrayContaining(['grow-[2]', 'shrink-[0]', 'basis-[auto]']))
  })

  it('handles negative values, numeric coercion and calc formatting', () => {
    const result = cssToTailwind({
      'margin-left': '-4px',
      'font-weight': '500px',
      width: 'calc(100% - 24px)',
      'background-position': 'var(--pos)'
    }).split(/\s+/)

    expect(result).toEqual(
      expect.arrayContaining([
        '-ml-[4px]',
        'font-medium',
        'w-[calc(100%_-_24px)]',
        'bg-(position:--pos)'
      ])
    )
  })

  it('uses Tailwind 4 variable shorthand across utility families and keeps type hints', () => {
    expect(
      cssToClassNames({
        width: 'var(--size)',
        color: 'var(--text-color)',
        'font-size': 'var(--font-size)',
        'background-color': 'var(--surface)',
        'background-position': 'var(--position)',
        'padding-left': 'var(--spacing_2)',
        'padding-right': 'var(--spacing_2)',
        'border-radius': 'var(--radius)',
        'row-gap': 'var(--gap)',
        'column-gap': 'var(--gap)',
        'flex-grow': 'var(--grow)'
      })
    ).toEqual([
      'w-(--size)',
      'text-(color:--text-color)',
      'text-(length:--font-size)',
      'bg-(--surface)',
      'bg-(position:--position)',
      'px-(--spacing_2)',
      'rounded-(--radius)',
      'gap-(--gap)',
      'grow-(--grow)'
    ])
  })

  it('keeps expressions and mixed values in arbitrary-value syntax', () => {
    expect(
      cssToClassNames({
        width: 'calc(var(--size) * 2)',
        'background-image': 'linear-gradient(var(--start), var(--end))',
        'font-family': 'var(--font), sans-serif',
        height: '12px'
      })
    ).toEqual([
      'w-[calc(var(--size)_*_2)]',
      'bg-[linear-gradient(var(--start),_var(--end))]',
      'font-[family-name:var(--font),_sans-serif]',
      'h-[12px]'
    ])
  })

  it('preserves background shorthands as explicit properties instead of image utilities', () => {
    expect(
      cssToClassNames({
        background:
          'url("front_image.png") left / cover no-repeat, url("rear.png") right / contain repeat, #FF0'
      })
    ).toEqual([
      '[background:url("front_image.png")_left_/_cover_no-repeat,_url("rear.png")_right_/_contain_repeat,_#FF0]'
    ])
    expect(cssToClassNames({ background: 'var(--surface)' })).toEqual([
      '[background:var(--surface)]'
    ])
    expect(
      nestedCssToClassNames({
        '&:hover': { background: 'linear-gradient(red, blue) center / cover no-repeat' }
      })
    ).toEqual(['hover:[background:linear-gradient(red,_blue)_center_/_cover_no-repeat]'])
  })

  it.each(['104.167% 145.833%', '20px 20px', '16px auto'])(
    'emits an arbitrary background-size utility for %s',
    (size) => {
      expect(
        cssToClassNames({
          'background-size': size,
          'background-position': '-2.08px -14.75px'
        })
      ).toEqual([`bg-[length:${size.replaceAll(' ', '_')}]`, 'bg-[position:-2.08px_-14.75px]'])
    }
  )

  it('retains keyword and variable background sizes', () => {
    expect(cssToClassNames({ 'background-size': 'cover' })).toEqual(['bg-cover'])
    expect(cssToClassNames({ 'background-size': 'contain' })).toEqual(['bg-contain'])
    expect(cssToClassNames({ 'background-size': 'auto' })).toEqual(['bg-auto'])
    expect(cssToClassNames({ 'background-size': 'var(--image-size)' })).toEqual([
      'bg-(length:--image-size)'
    ])
  })

  it('maps shorthand and pseudo-related properties to canonical utilities', () => {
    const result = cssToTailwind({
      content: '""',
      inset: '-1px',
      padding: '1px',
      'border-radius': 'inherit'
    }).split(/\s+/)

    expect(result).toEqual(
      expect.arrayContaining(["content-['']", 'inset-[-1px]', 'p-[1px]', 'rounded-[inherit]'])
    )
  })

  it('keeps non-empty content values through formatter fallback', () => {
    expect(cssToTailwind({ content: '"Label"' })).toBe('content-["Label"]')
  })

  it('handles formatter-based families and grid line edge cases', () => {
    const result = cssToTailwind({
      'font-family': '"Fira Sans", serif',
      'grid-template-columns': 'repeat(3, minmax(0, 1fr))',
      'grid-template-rows': 'repeat(auto-fit, minmax(0, 1fr))',
      'grid-column': '2 / 4',
      'grid-column-start': '0',
      'grid-row-start': 'span 0'
    }).split(/\s+/)

    expect(result).toEqual(
      expect.arrayContaining([
        'font-[family-name:"Fira_Sans",_serif]',
        'grid-cols-3',
        'grid-rows-[repeat(auto-fit,_minmax(0,_1fr))]',
        'col-[2_/_4]',
        'col-start-auto',
        'row-start-auto'
      ])
    )
  })

  it('handles composite shortcuts, corner collapse branches, and empty values', () => {
    const flexComposite = cssToTailwind({
      'flex-grow': '1',
      'flex-shrink': '1',
      'flex-basis': 'auto'
    })
    expect(flexComposite).toContain('flex-auto')

    const cornerTopBottom = cssToTailwind({
      'border-top-left-radius': '4px',
      'border-top-right-radius': '4px',
      'border-bottom-left-radius': '2px',
      'border-bottom-right-radius': '2px'
    }).split(/\s+/)
    expect(cornerTopBottom).toEqual(expect.arrayContaining(['rounded-t-[4px]', 'rounded-b-[2px]']))

    const cornerLeftRight = cssToTailwind({
      'border-top-left-radius': '4px',
      'border-bottom-left-radius': '4px',
      'border-top-right-radius': '6px',
      'border-bottom-right-radius': '6px'
    }).split(/\s+/)
    expect(cornerLeftRight).toEqual(expect.arrayContaining(['rounded-l-[4px]', 'rounded-r-[6px]']))

    const cornerUnique = cssToTailwind({
      'border-top-left-radius': '1px',
      'border-top-right-radius': '2px',
      'border-bottom-right-radius': '3px',
      'border-bottom-left-radius': '4px',
      'font-size': '16px'
    }).split(/\s+/)
    expect(cornerUnique).toEqual(
      expect.arrayContaining([
        'rounded-tl-[1px]',
        'rounded-tr-[2px]',
        'rounded-br-[3px]',
        'rounded-bl-[4px]',
        'text-[16px]'
      ])
    )

    expect(cssToTailwind({ 'margin-top': '', 'margin-right': '   ' })).toBe('')
    expect(cssToTailwind({ 'font-style': 'normal' })).toBe('')
  })

  it('covers axis/composite fallback branches with partial values', () => {
    const onlyX = cssToTailwind({
      'column-gap': '10px'
    }).split(/\s+/)
    expect(onlyX).toEqual(expect.arrayContaining(['gap-x-[10px]']))
    expect(onlyX).not.toEqual(expect.arrayContaining(['gap-y-[10px]']))

    const onlyY = cssToTailwind({
      'row-gap': '6px'
    }).split(/\s+/)
    expect(onlyY).toEqual(expect.arrayContaining(['gap-y-[6px]']))
    expect(onlyY).not.toEqual(expect.arrayContaining(['gap-x-[6px]']))

    const partialFlex = cssToTailwind({
      'flex-grow': '3'
    }).split(/\s+/)
    expect(partialFlex).toEqual(expect.arrayContaining(['grow-[3]']))
    expect(partialFlex).not.toEqual(expect.arrayContaining(['shrink-[3]', 'basis-[3]']))
  })

  it('returns empty string for empty style map', () => {
    expect(cssToTailwind({})).toBe('')
  })
})

describe('utils/tailwind class extraction', () => {
  it('splits mapped class names into array', () => {
    expect(cssToClassNames({ display: 'grid', 'z-index': '10' })).toEqual(['grid', 'z-[10]'])
    expect(cssToClassNames({})).toEqual([])
  })

  it('handles nested selectors with variants, arbitrary fallback and dedupe', () => {
    const classes = nestedCssToClassNames({
      display: 'flex',
      unknown: ' value ;',
      '&::before': {
        content: '""',
        unknown: ' value ;'
      },
      '&:hover': {
        display: 'flex'
      },
      '&:focus': {
        display: 'flex'
      },
      '&:unsupported': {
        color: 'red'
      },
      ignored: { bad: 'shape' } as unknown as string
    })

    expect(classes).toEqual(
      expect.arrayContaining([
        'flex',
        '[unknown:value_]',
        "before:content-['']",
        'before:[unknown:value_]',
        'hover:flex',
        'focus:flex'
      ])
    )

    const unique = Array.from(new Set(classes))
    expect(classes).toEqual(unique)
  })

  it('uses variable shorthand within variants while keeping arbitrary properties intact', () => {
    expect(
      nestedCssToClassNames({
        '&:hover': { color: 'var(--hover-color)' },
        '&::before': { content: 'var(--label)', 'mask-image': 'var(--mask)' }
      })
    ).toEqual([
      'hover:text-(color:--hover-color)',
      'before:content-(--label)',
      'before:[mask-image:var(--mask)]'
    ])
  })

  it('skips empty arbitrary properties and invalid nested nodes', () => {
    const classes = nestedCssToClassNames({
      display: 'flex',
      unknown: '',
      weird: '   ',
      '&:hover': null as unknown as Record<string, string>,
      '&:focus-visible': ['bad'] as unknown as Record<string, string>
    })

    expect(classes).toEqual(['flex'])
  })

  it('joins class names with falsey filtering', () => {
    expect(joinClassNames(['a', '', 'b', ''])).toBe('a b')
    expect(joinClassNames([])).toBe('')
  })
})
