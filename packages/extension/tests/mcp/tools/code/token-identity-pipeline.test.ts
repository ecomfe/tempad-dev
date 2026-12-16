import { afterEach, expect, it, vi } from 'vitest'

import { MCP_TOOL_HANDLERS } from '@/mcp/runtime'
import { handleGetCode } from '@/mcp/tools/code'

vi.mock('@/ui/state', () => ({
  activePlugin: { value: undefined },
  options: { value: { cssUnit: 'px', rootFontSize: 16, scale: 1 } }
}))
vi.mock('@/mcp/assets', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/mcp/assets')>()),
  ensureAssetUploaded: async (bytes: Uint8Array, mimeType: string) => ({
    hash: 'image',
    url:
      mimeType === 'image/svg+xml'
        ? 'https://assets.test/glyph.svg'
        : 'https://assets.test/image.png',
    mimeType,
    size: bytes.length
  })
}))

afterEach(() => vi.unstubAllGlobals())

function fixture(syntax: string, type: Variable['resolvedType'] = 'COLOR') {
  const value = type === 'COLOR' ? { r: 0, g: 0, b: 1, a: 1 } : 16
  const variable = {
    id: 'token',
    name: 'Brand',
    codeSyntax: { WEB: syntax },
    variableCollectionId: 'collection',
    resolvedType: type,
    valuesByMode: { mode: value },
    resolveForConsumer: () => ({ value, resolvedType: type })
  }
  vi.stubGlobal('__DEV__', false)
  vi.stubGlobal('figma', {
    mixed: Symbol('mixed'),
    getStyleById: () => null,
    variables: {
      getVariableById: () => variable,
      getVariableCollectionById: (id: string) => ({
        id,
        name: id === 'collection' ? 'Theme' : id,
        defaultModeId: 'mode',
        modes: [
          { modeId: 'mode', name: 'Default' },
          ...(id === 'ink' ? [{ modeId: 'night', name: 'Night' }] : [])
        ]
      })
    },
    getImageByHash: () => ({
      getBytesAsync: async () => Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    })
  })
}

function frame(id: string, css: Record<string, string>, properties: Record<string, unknown> = {}) {
  return {
    id,
    type: 'FRAME',
    name: id,
    visible: true,
    x: 0,
    y: 0,
    width: 100,
    height: 40,
    children: [],
    fills: [],
    strokes: [],
    effects: [],
    getCSSAsync: async () => css,
    ...properties
  } as unknown as SceneNode
}

it.each([false, true])(
  'does not turn an unbound sibling color into another node’s token (resolved=%s)',
  async (resolveTokens) => {
    fixture('#F00')
    const bound = frame(
      'bound',
      { background: 'var(--Brand)' },
      {
        fills: [
          { type: 'SOLID', color: { r: 0, g: 0, b: 1 }, boundVariables: { color: { id: 'token' } } }
        ]
      }
    )
    const literal = frame(
      'literal',
      { background: '#F00' },
      {
        fills: [{ type: 'SOLID', color: { r: 1, g: 0, b: 0 } }]
      }
    )
    const root = frame(
      'root',
      { display: 'flex' },
      {
        layoutMode: 'HORIZONTAL',
        children: [bound, literal]
      }
    )
    for (const child of [bound, literal]) Object.assign(child, { parent: root })

    const result = await handleGetCode([root], 'jsx', resolveTokens)

    expect(result.code).toContain('bg-[#F00]')
    expect(result.code.match(resolveTokens ? /bg-\[#00F\]/g : /bg-\(--Brand\)/g)).toHaveLength(1)
    expect(result.tokens).toEqual({ '--Brand': { kind: 'color', value: '#00F' } })
  }
)

it.each([false, true])(
  'keeps same-name bindings distinct across collections (reverse %s)',
  async (reverse) => {
    fixture('', 'FLOAT')
    vi.spyOn(figma.variables, 'getVariableById').mockImplementation((id) => {
      const value = id === 'layout' ? 120 : 24
      return {
        id,
        name: 'size/md',
        variableCollectionId: id,
        resolvedType: 'FLOAT',
        codeSyntax: { WEB: `var(--${id}-md)` },
        valuesByMode: { mode: value },
        resolveForConsumer: () => ({ value, resolvedType: 'FLOAT' })
      } as unknown as Variable
    })
    const width = { id: 'layout' }
    const height = { id: 'icon' }
    const root = frame(
      'root',
      { width: 'var(--layout-md)', height: 'var(--icon-md)' },
      {
        width: 120,
        height: 24,
        boundVariables: reverse ? { height, width } : { width, height }
      }
    )
    const result = await handleGetCode([root], 'jsx', false)
    expect(result.code).toContain('w-(--size-md-2)')
    expect(result.code).toContain('h-(--size-md-1)')
    expect(result.tokens).toMatchObject({
      '--size-md-1': { value: '24px' },
      '--size-md-2': { value: '120px' }
    })
    expect(result.warnings).toBeUndefined()
    const resolved = await handleGetCode([root], 'jsx', true)
    expect(resolved.code).toContain('w-[120px]')
    expect(resolved.code).toContain('h-[24px]')

    const children = [
      frame('wide', { width: '120px' }, { boundVariables: { width } }),
      frame('small', { height: '24px' }, { boundVariables: { height } })
    ]
    if (reverse) children.reverse()
    const parent = frame('parent', { display: 'flex' }, { children, layoutMode: 'HORIZONTAL' })
    for (const child of children) Object.assign(child, { parent })
    const siblings = await handleGetCode([parent])
    expect(siblings.code).toContain('w-(--size-md-2)')
    expect(siblings.code).toContain('h-(--size-md-1)')
    expect(siblings.tokens).toEqual(result.tokens)
  }
)

const inkValues = { 'ink:Default': '#00F', 'ink:Night': '#0F0' }

function accentFixture() {
  fixture('')
  const red = { r: 1, g: 0, b: 0, a: 1 }
  const blue = { r: 0, g: 0, b: 1, a: 1 }
  const green = { r: 0, g: 1, b: 0, a: 1 }
  vi.spyOn(figma.variables, 'getVariableById').mockImplementation((id) => {
    const valuesByMode = id === 'ink' ? { mode: blue, night: green } : { mode: red }
    return {
      id,
      name: 'Accent',
      variableCollectionId: id,
      resolvedType: 'COLOR',
      valuesByMode,
      resolveForConsumer: (node: SceneNode) => ({
        value:
          node.resolvedVariableModes?.[id] === 'night' ? valuesByMode.night : valuesByMode.mode,
        resolvedType: 'COLOR'
      })
    } as unknown as Variable
  })
  return {
    ink: { color: blue, boundVariables: { color: { type: 'VARIABLE_ALIAS', id: 'ink' } } },
    surface: { color: red, boundVariables: { color: { type: 'VARIABLE_ALIAS', id: 'surface' } } }
  }
}

it.each(['paint', 'style'])(
  'keeps an overlapping vector bound to its %s token in either batch order',
  async (source) => {
    const { ink, surface } = accentFixture()
    const fill = { type: 'SOLID', color: ink.color }
    if (source === 'style') {
      vi.spyOn(figma, 'getStyleById').mockReturnValue({
        type: 'PAINT',
        paints: [fill],
        boundVariables: { paints: [ink.boundVariables.color] }
      } as unknown as PaintStyle)
    }
    const glyph = frame(
      'glyph',
      {},
      {
        type: 'VECTOR',
        fills: [source === 'style' ? fill : { type: 'SOLID', ...ink }],
        fillStyleId: source === 'style' ? 'glyph-style' : '',
        exportAsync: async () =>
          new TextEncoder().encode('<svg viewBox="0 0 16 16"><path d="M0 0h16v16z"/></svg>')
      }
    )
    const parent = frame(
      'parent',
      { display: 'flex' },
      {
        layoutMode: 'HORIZONTAL',
        fills: [{ type: 'SOLID', ...surface }],
        children: [glyph]
      }
    )
    Object.assign(glyph, { parent })
    const roots = [parent, glyph]
    vi.stubGlobal('figma', {
      ...figma,
      getNodeById: (id: string) => roots.find((n) => n.id === id)
    })
    for (const resolveTokens of [false, true]) {
      const whole = await handleGetCode([parent], 'jsx', resolveTokens)
      const part = await handleGetCode([glyph], 'jsx', resolveTokens)
      expect(whole.code).toContain(resolveTokens ? 'text-[#00F]' : 'text-(color:--Accent-1)')
      expect(part.code).toContain(resolveTokens ? 'text-[#00F]' : 'text-(color:--Accent)')
      expect(whole.tokens).toMatchObject({
        '--Accent-1': { value: inkValues },
        '--Accent-2': { value: '#F00' }
      })
      expect(part.tokens).toMatchObject({ '--Accent': { value: inkValues } })
      const expected = [
        { nodeId: parent.id, result: whole },
        { nodeId: glyph.id, result: part }
      ]
      for (const results of [expected, expected.toReversed()]) {
        const batch = await MCP_TOOL_HANDLERS.get_code({
          nodeIds: results.map(({ nodeId }) => nodeId),
          preferredLang: 'jsx',
          resolveTokens
        })
        expect.soft(batch).toEqual({ results })
      }
    }
  }
)

it('re-reads the changed consumer mode without changing its peers or the definitions', async () => {
  const { ink, surface } = accentFixture()
  const children = [ink, ink, surface].map((paint, index) =>
    frame(
      `tile-${index}`,
      { background: 'var(--Accent)' },
      {
        fills: [{ type: 'SOLID', ...paint }],
        resolvedVariableModes: { ink: 'mode', surface: 'mode' }
      }
    )
  )
  const root = frame('group', { display: 'flex' }, { children, layoutMode: 'HORIZONTAL' })
  for (const child of children) Object.assign(child, { parent: root })
  const before = await handleGetCode([root], 'jsx', true)
  expect(before.code.match(/bg-\[#[A-F0-9]+\]/g)).toEqual(['bg-[#00F]', 'bg-[#00F]', 'bg-[#F00]'])
  Object.assign(children[0]!, { resolvedVariableModes: { ink: 'night', surface: 'mode' } })
  const after = await handleGetCode([root], 'jsx', true)
  expect(after.code.match(/bg-\[#[A-F0-9]+\]/g)).toEqual(['bg-[#0F0]', 'bg-[#00F]', 'bg-[#F00]'])
  expect(after.tokens).toEqual(before.tokens)
})

it.each([
  { opacity: 1, image: false },
  { opacity: 0.5, image: true },
  { opacity: 1, image: true }
])(
  'keeps same-name gradient stops independent (opacity=$opacity, image=$image)',
  async ({ opacity, image }) => {
    const { ink, surface } = accentFixture()
    const gradient = {
      type: 'GRADIENT_LINEAR',
      opacity,
      gradientTransform: [
        [1, 0, 0],
        [0, 1, 0]
      ],
      gradientStops: [
        { position: 0, ...ink },
        { position: 1, ...surface }
      ]
    }
    const root = frame(
      'gradient',
      {
        background: `${image ? 'url(image) lightgray center / cover no-repeat, ' : ''}linear-gradient(90deg, var(--Accent, #00F) 0%, var(--Accent, #F00) 100%)`
      },
      {
        fills: [
          gradient,
          ...(image ? [{ type: 'IMAGE', imageHash: 'image', scaleMode: 'FILL' }] : [])
        ]
      }
    )
    const refs = await handleGetCode([root], 'jsx', false)
    expect(refs.code).toMatch(/var\(--Accent-1\).*var\(--Accent-2\)/)
    expect(refs.tokens).toMatchObject({
      '--Accent-1': { value: inkValues },
      '--Accent-2': { value: '#F00' }
    })
    const resolved = await handleGetCode([root], 'jsx', true)
    expect(resolved.code).toContain(opacity === 1 ? '#00F' : 'rgba(0, 0, 255, 0.5)')
    expect(resolved.code).toContain(opacity === 1 ? '#F00' : 'rgba(255, 0, 0, 0.5)')
    if (image) expect(resolved.code).toContain('https://assets.test/image.png')
  }
)

it.each([false, true])(
  'distinguishes same-name fill and stroke bindings (node bindings=%s)',
  async (nodeBindings) => {
    const { ink, surface } = accentFixture()
    const root = frame(
      'box',
      { background: 'var(--Accent)', border: '1px solid var(--Accent)' },
      {
        fills: [{ type: 'SOLID', ...(nodeBindings ? { color: surface.color } : surface) }],
        strokes: [{ type: 'SOLID', ...(nodeBindings ? { color: ink.color } : ink) }],
        strokeWeight: 1,
        ...(nodeBindings
          ? {
              boundVariables: {
                fills: [surface.boundVariables.color],
                strokes: [ink.boundVariables.color]
              }
            }
          : {})
      }
    )
    const refs = await handleGetCode([root], 'jsx', false)
    expect(refs.code).toContain('bg-(--Accent-2)')
    expect(refs.code).toContain('var(--Accent-1)')
    const resolved = await handleGetCode([root], 'jsx', true)
    expect(resolved.code).toContain('bg-[#F00]')
    expect(resolved.code).toContain('[border:1px_solid_#00F]')
  }
)

it('does not assign a compact binding list to an unrelated paint', async () => {
  const { ink, surface } = accentFixture()
  const root = frame(
    'box',
    { background: '#F00' },
    {
      fills: [
        { type: 'SOLID', color: surface.color },
        { type: 'SOLID', ...ink, visible: false }
      ],
      boundVariables: { fills: [ink.boundVariables.color] }
    }
  )
  const result = await handleGetCode([root])
  expect(result.code).toContain('bg-[#F00]')
  expect(result.tokens).toBeUndefined()
})

it('keeps a token-like asset URL and quoted font family literal through final codegen', async () => {
  fixture('image', 'FLOAT')
  const root = frame(
    'root',
    {
      width: 'image',
      'font-family': '"image"',
      background: 'url(image.png) center / cover no-repeat'
    },
    {
      boundVariables: { width: { id: 'token' } },
      fills: [{ type: 'IMAGE', imageHash: 'native-image', scaleMode: 'FILL' }]
    }
  )

  const result = await handleGetCode([root])

  expect(result.code).toContain('https://assets.test/image.png')
  expect(result.code).toContain('font-[family-name:&quot;image&quot;]')
  expect(result.code).toContain('w-(--Brand)')
  expect(result.assets).toEqual([expect.objectContaining({ figmaImageHash: 'native-image' })])
})
