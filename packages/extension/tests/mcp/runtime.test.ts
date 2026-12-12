import { TEMPAD_MCP_ERROR_CODES } from '@tempad-dev/shared'
import { afterEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  selection: {
    value: [] as Array<{ visible: boolean }>
  },
  runApplyCanvas: vi.fn(),
  runGetCode: vi.fn(),
  runGetDesignSystem: vi.fn(),
  runGetScreenshot: vi.fn(),
  runGetStructure: vi.fn()
}))

vi.mock('@/ui/state', () => ({
  selection: mocks.selection
}))

vi.mock('@/mcp/tools/code', () => ({
  handleGetCode: mocks.runGetCode
}))

vi.mock('@/mcp/tools/canvas', () => ({
  handleApplyCanvas: mocks.runApplyCanvas
}))

vi.mock('@/mcp/tools/design-system', () => ({
  handleGetDesignSystem: mocks.runGetDesignSystem
}))

vi.mock('@/mcp/tools/screenshot', () => ({
  handleGetScreenshot: mocks.runGetScreenshot
}))

vi.mock('@/mcp/tools/structure', () => ({
  handleGetStructure: mocks.runGetStructure
}))

function createSceneNode(id: string, visible = true): SceneNode {
  return {
    id,
    name: id,
    type: 'FRAME',
    visible
  } as unknown as SceneNode
}

function setFigmaGetNodeById(returnValue: BaseNode | null, currentSelection: SceneNode[] = []) {
  vi.stubGlobal('figma', {
    getNodeById: vi.fn().mockReturnValue(returnValue),
    currentPage: { selection: currentSelection }
  } as unknown as PluginAPI)
}

async function importRuntime() {
  vi.resetModules()
  return import('@/mcp/runtime')
}

afterEach(() => {
  vi.useRealTimers()
  mocks.selection.value = []
  vi.clearAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('mcp/runtime', () => {
  it('loads in node runtime without window global', async () => {
    setFigmaGetNodeById(null)
    const runtime = await importRuntime()

    expect(new Set(Object.keys(runtime.MCP_TOOL_HANDLERS))).toEqual(
      new Set(['apply_canvas', 'get_code', 'get_design_system', 'get_screenshot', 'get_structure'])
    )
    expect(typeof (globalThis as { window?: unknown }).window).toBe('undefined')
  }, 15000)

  it('merges tool handlers onto existing window.tempadTools when window exists', async () => {
    const existing = vi.fn()
    vi.stubGlobal('window', { tempadTools: { existing } } as unknown as Window)
    setFigmaGetNodeById(null)

    const runtime = await importRuntime()
    const tools = (window as Window & { tempadTools: Record<string, unknown> }).tempadTools

    expect(tools).toEqual({ existing, ...runtime.WINDOW_TEMPAD_TOOL_HANDLERS })
  }, 15000)

  it('initializes window.tempadTools when window exists without existing tools', async () => {
    vi.stubGlobal('window', {} as Window)
    setFigmaGetNodeById(null)

    const runtime = await importRuntime()
    const tools = (window as Window & { tempadTools: Record<string, unknown> }).tempadTools

    expect(tools).toEqual(runtime.WINDOW_TEMPAD_TOOL_HANDLERS)
  })

  it.each([undefined, { existing: true }])(
    'does not expose or alter window debug tools in production',
    async (existing) => {
      vi.stubEnv('DEV', false)
      const page = existing ? { tempadTools: existing } : {}
      vi.stubGlobal('window', page)
      setFigmaGetNodeById(null)

      await importRuntime()

      expect(page).toEqual(existing ? { tempadTools: existing } : {})
      expect((page as { tempadTools?: unknown }).tempadTools).toBe(existing)
    }
  )

  it('routes get_code to tool implementation with resolved node and options', async () => {
    const node = createSceneNode('node-1')
    setFigmaGetNodeById(node)
    mocks.runGetCode.mockResolvedValue({ blocks: [] })

    const runtime = await importRuntime()
    const result = await runtime.MCP_TOOL_HANDLERS.get_code({
      nodeId: 'node-1',
      preferredLang: 'jsx',
      resolveTokens: true,
      vectorMode: 'snapshot'
    })

    expect(mocks.runGetCode).toHaveBeenCalledWith([node], 'jsx', true, 'snapshot', undefined)
    expect(result).toEqual({ blocks: [] })
  })

  it('routes browser bridge calls through the runtime dispatcher', async () => {
    const node = createSceneNode('node-1')
    setFigmaGetNodeById(node)
    mocks.runGetCode.mockResolvedValue({ blocks: [] })

    const runtime = await importRuntime()
    const result = await runtime.runMcpTool('get_code', {
      nodeId: 'node-1',
      preferredLang: 'jsx'
    })

    expect(mocks.runGetCode).toHaveBeenCalledWith([node], 'jsx', undefined, undefined, undefined)
    expect(result).toEqual({ blocks: [] })
  })

  it('distinguishes rejected canvas arguments from a handler failure', async () => {
    const runtime = await importRuntime()
    await expect(runtime.runMcpTool('apply_canvas', { mode: 'invalid' })).rejects.toMatchObject({
      code: 'CANVAS_APPLY_ABORTED'
    })
    expect(mocks.runApplyCanvas).not.toHaveBeenCalled()

    const error = Object.assign(new Error('A native operation failed'), {
      code: 'INVALID_CANVAS_SPEC'
    })
    mocks.runApplyCanvas.mockRejectedValueOnce(error)
    await expect(
      runtime.runMcpTool('apply_canvas', { mode: 'create', markup: '<div/>' })
    ).rejects.toBe(error)
  })

  it.each(['missing', 'toString'])(
    'rejects unknown bridge tool name "%s" at the runtime boundary',
    async (name) => {
      setFigmaGetNodeById(null)
      const runtime = await importRuntime()

      await expect(runtime.runMcpTool(name, {})).rejects.toThrow(
        `No handler registered for tool "${name}".`
      )
    }
  )

  it('routes window get_code debug overrides only through tempadTools exposure', async () => {
    const node = createSceneNode('node-1')
    vi.stubGlobal('window', {} as Window)
    setFigmaGetNodeById(node)
    mocks.runGetCode.mockResolvedValue({ blocks: [] })

    await importRuntime()
    const tools = (
      window as Window & {
        tempadTools: Record<string, (args?: unknown) => Promise<unknown>>
      }
    ).tempadTools

    expect(tools.get_code).toBeDefined()
    await tools.get_code?.({
      nodeId: 'node-1',
      preferredLang: 'jsx',
      _unbounded: true
    })

    expect(mocks.runGetCode).toHaveBeenCalledWith([node], 'jsx', undefined, undefined, {
      unbounded: true
    })
  })

  it('validates page-boundary arguments before calling a tool implementation', async () => {
    const runtime = await importRuntime()
    await expect(runtime.runMcpTool('get_code', { nodeIds: 'wrong' })).rejects.toThrow()
    expect(mocks.runGetCode).not.toHaveBeenCalled()
  })

  it('distinguishes missing, unsupported, and hidden node ids', async () => {
    setFigmaGetNodeById(null)
    const runtime = await importRuntime()

    await expect(runtime.MCP_TOOL_HANDLERS.get_code({ nodeId: 'missing' })).rejects.toMatchObject({
      code: TEMPAD_MCP_ERROR_CODES.NODE_NOT_VISIBLE,
      message: expect.stringContaining('does not exist')
    })

    setFigmaGetNodeById({ id: 'document', type: 'DOCUMENT' } as unknown as BaseNode)
    await expect(runtime.MCP_TOOL_HANDLERS.get_code({ nodeId: 'document' })).rejects.toMatchObject({
      code: TEMPAD_MCP_ERROR_CODES.NODE_NOT_VISIBLE,
      message: expect.stringContaining('not a supported scene node')
    })

    setFigmaGetNodeById(createSceneNode('hidden', false))
    await expect(runtime.MCP_TOOL_HANDLERS.get_code({ nodeId: 'hidden' })).rejects.toMatchObject({
      code: TEMPAD_MCP_ERROR_CODES.NODE_NOT_VISIBLE,
      message: expect.stringContaining('is hidden')
    })
  })

  it('throws coded error for an empty or invisible single get_code selection', async () => {
    setFigmaGetNodeById(null)
    const runtime = await importRuntime()

    await expect(runtime.MCP_TOOL_HANDLERS.get_code()).rejects.toMatchObject({
      code: TEMPAD_MCP_ERROR_CODES.INVALID_SELECTION
    })

    setFigmaGetNodeById(null, [createSceneNode('hidden', false)])
    await expect(runtime.MCP_TOOL_HANDLERS.get_code()).rejects.toMatchObject({
      code: TEMPAD_MCP_ERROR_CODES.INVALID_SELECTION
    })
  })

  it('returns the original implicit target even if the selection changes during the read', async () => {
    const roots = [createSceneNode('original')]
    setFigmaGetNodeById(null, roots)
    mocks.runGetCode.mockResolvedValue({ code: '<div />', lang: 'jsx' })
    mocks.runGetScreenshot.mockResolvedValue({ format: 'png' })
    const runtime = await importRuntime()
    const code = runtime.runMcpTool('get_code', {})
    const image = runtime.runMcpTool('get_screenshot', {})
    roots[0] = createSceneNode('replacement')
    await expect(code).resolves.toEqual({ nodeId: 'original', code: '<div />', lang: 'jsx' })
    await expect(image).resolves.toEqual({ nodeId: 'original', format: 'png' })
    const format = mocks.runGetCode.mock.calls[0]![4].formatResult
    expect(format({ code: 'test', lang: 'jsx' }).structuredContent).toMatchObject({
      nodeId: 'original'
    })
  })

  it('uses current visible selection when nodeId is omitted', async () => {
    const selected = createSceneNode('selected')
    setFigmaGetNodeById(null, [selected])
    mocks.runGetCode.mockResolvedValue({ blocks: [{ lang: 'jsx', code: '<div />' }] })

    const runtime = await importRuntime()
    await runtime.MCP_TOOL_HANDLERS.get_code({ preferredLang: 'jsx' })
    await runtime.MCP_TOOL_HANDLERS.get_code()

    expect(mocks.runGetCode).toHaveBeenCalledWith([selected], 'jsx', undefined, undefined, {
      formatResult: expect.any(Function)
    })
    expect(mocks.runGetCode).toHaveBeenLastCalledWith([selected], undefined, undefined, undefined, {
      formatResult: expect.any(Function)
    })
  })

  it('reads the live current-page selection instead of stale UI selection state', async () => {
    const stale = createSceneNode('stale-from-previous-page')
    const current = createSceneNode('current-page-node')
    mocks.selection.value = [stale]
    setFigmaGetNodeById(null, [current])
    mocks.runGetCode.mockResolvedValue({ blocks: [] })

    const runtime = await importRuntime()
    await runtime.MCP_TOOL_HANDLERS.get_code()

    expect(mocks.runGetCode).toHaveBeenCalledWith([current], undefined, undefined, undefined, {
      formatResult: expect.any(Function)
    })

    setFigmaGetNodeById(null)
    await expect(runtime.MCP_TOOL_HANDLERS.get_structure()).rejects.toMatchObject({
      code: TEMPAD_MCP_ERROR_CODES.INVALID_SELECTION
    })
  })

  it('rejects the retired standalone token tool', async () => {
    const runtime = await importRuntime()
    await expect(
      runtime.runMcpTool('get_token_defs', { names: ['--color-primary'] })
    ).rejects.toThrow('No handler registered for tool "get_token_defs".')
  })

  it('routes screenshot and structure calls with node resolution and depth options', async () => {
    const node = createSceneNode('node-2')
    setFigmaGetNodeById(node, [node])
    mocks.runGetScreenshot.mockResolvedValue({ imageData: 'data:image/png;base64,AA==' })
    mocks.runGetStructure.mockResolvedValue({ nodes: [] })

    const runtime = await importRuntime()

    await runtime.MCP_TOOL_HANDLERS.get_screenshot({ nodeId: 'node-2' })
    expect(mocks.runGetScreenshot).toHaveBeenCalledWith(node)

    await runtime.MCP_TOOL_HANDLERS.get_structure({
      nodeId: 'node-2',
      options: { depth: 3, native: true }
    })
    expect(mocks.runGetStructure).toHaveBeenCalledWith([node], 3, true)

    await runtime.MCP_TOOL_HANDLERS.get_structure()
    expect(mocks.runGetStructure).toHaveBeenLastCalledWith([node], undefined, undefined)
  })

  it('reads all live selected nodes for structure after the current page changes', async () => {
    const first = createSceneNode('first')
    const second = createSceneNode('second')
    const stale = createSceneNode('stale-from-previous-page')
    mocks.selection.value = [stale]
    setFigmaGetNodeById(null, [stale])
    mocks.runGetStructure.mockResolvedValue({ roots: [] })
    const runtime = await importRuntime()

    setFigmaGetNodeById(null, [first, second])
    await runtime.MCP_TOOL_HANDLERS.get_structure({ options: { depth: 1, native: true } })

    expect(mocks.runGetStructure).toHaveBeenCalledWith([first, second], 1, true, undefined, [])
  })

  it('uses an explicit structure node id instead of the current multi-selection', async () => {
    const target = createSceneNode('target')
    setFigmaGetNodeById(target, [createSceneNode('first'), createSceneNode('second')])
    mocks.runGetStructure.mockResolvedValue({ roots: [] })
    const runtime = await importRuntime()

    await runtime.MCP_TOOL_HANDLERS.get_structure({ nodeId: target.id })

    expect(mocks.runGetStructure).toHaveBeenCalledWith([target], undefined, undefined)
  })

  it('rejects empty structure selection and reports hidden peers without dropping visible roots', async () => {
    setFigmaGetNodeById(null)
    const runtime = await importRuntime()

    await expect(runtime.MCP_TOOL_HANDLERS.get_structure()).rejects.toMatchObject({
      code: TEMPAD_MCP_ERROR_CODES.INVALID_SELECTION
    })

    setFigmaGetNodeById(null, [createSceneNode('visible'), createSceneNode('hidden', false)])
    await runtime.MCP_TOOL_HANDLERS.get_structure()
    expect(mocks.runGetStructure).toHaveBeenCalledWith(
      [createSceneNode('visible')],
      undefined,
      undefined,
      undefined,
      [
        {
          nodeId: 'hidden',
          error: {
            code: TEMPAD_MCP_ERROR_CODES.NODE_NOT_VISIBLE,
            message: expect.stringContaining('hidden')
          }
        }
      ]
    )
  })

  it('reads code for multiple roots independently with shared lookup cache and forwarded options', async () => {
    const roots = [createSceneNode('first'), createSceneNode('second')]
    setFigmaGetNodeById(null, roots)
    mocks.runGetCode.mockImplementation(async ([node]) => ({
      code: node.id,
      lang: node.id === 'first' ? 'jsx' : 'vue'
    }))
    const runtime = await importRuntime()
    const result = await runtime.MCP_TOOL_HANDLERS.get_code({
      resolveTokens: true,
      vectorMode: 'snapshot'
    })
    expect(result).toEqual({
      results: [
        { nodeId: 'first', result: { code: 'first', lang: 'jsx' } },
        { nodeId: 'second', result: { code: 'second', lang: 'vue' } }
      ]
    })
    expect(mocks.runGetCode).toHaveBeenNthCalledWith(
      1,
      [roots[0]],
      undefined,
      true,
      'snapshot',
      expect.objectContaining({ formatResult: expect.any(Function) })
    )
    expect(mocks.runGetCode.mock.calls[0]![4].cache).toBe(mocks.runGetCode.mock.calls[1]![4].cache)
  })

  it('captures separate screenshots for selected nodes and supports explicit one-item batches', async () => {
    const roots = [createSceneNode('first'), createSceneNode('second')]
    setFigmaGetNodeById(roots[0]!, roots)
    const screenshot = {
      format: 'png',
      width: 1,
      height: 1,
      scale: 1,
      bytes: 1,
      asset: {
        hash: 'a'.repeat(64),
        url: 'http://localhost/image.png',
        mimeType: 'image/png',
        size: 1
      }
    }
    mocks.runGetScreenshot.mockResolvedValue(screenshot)
    const runtime = await importRuntime()
    expect(await runtime.MCP_TOOL_HANDLERS.get_screenshot()).toEqual({
      results: roots.map(({ id }) => ({ nodeId: id, result: screenshot }))
    })
    expect(await runtime.MCP_TOOL_HANDLERS.get_screenshot({ nodeIds: ['first'] })).toEqual({
      results: [{ nodeId: 'first', result: screenshot }]
    })
    expect(mocks.runGetScreenshot).toHaveBeenNthCalledWith(2, roots[1])
  })

  it('releases a cold page load before the Hub deadline and ignores its late completion', async () => {
    const runtime = await importRuntime()
    vi.useFakeTimers()
    const pending = Promise.withResolvers<void>()
    const page = {
      id: '0:2',
      children: [],
      selection: [],
      getSharedPluginData: vi.fn(() => ''),
      loadAsync: vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue(undefined)
    }
    vi.stubGlobal('figma', { root: { children: [page] }, currentPage: { id: '0:1' } })
    const read = () => runtime.MCP_TOOL_HANDLERS.get_structure({ pageId: page.id })
    const failed = vi.fn()
    const original = read().catch(failed)
    await vi.advanceTimersByTimeAsync(42_000)
    expect(failed).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining('timed out') })
    )
    await original
    await read()
    pending.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(page.loadAsync).toHaveBeenCalledTimes(2)
    expect(mocks.runGetStructure).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('reads an exact page by managed key without changing the active page', async () => {
    const root = createSceneNode('page-root')
    const page = {
      id: '0:2',
      name: 'Evaluation',
      type: 'PAGE',
      children: [root],
      selection: [],
      loadAsync: vi.fn().mockResolvedValue(undefined),
      getSharedPluginData: vi.fn((_namespace: string, key: string) =>
        key === 'page-key' ? 'eval/fresh' : ''
      )
    } as unknown as PageNode
    const currentPage = {
      id: '0:1',
      name: 'Current',
      type: 'PAGE',
      children: [],
      selection: [],
      getSharedPluginData: vi.fn(() => '')
    } as unknown as PageNode
    vi.stubGlobal('figma', {
      root: { children: [currentPage, page] },
      currentPage,
      getNodeById: vi.fn()
    } as unknown as PluginAPI)
    mocks.runGetStructure.mockImplementation((_roots, _depth, _native, page) => ({
      roots: [{ id: root.id }],
      page
    }))

    const runtime = await importRuntime()
    const result = await runtime.MCP_TOOL_HANDLERS.get_structure({
      pageKey: 'eval/fresh',
      options: { depth: 2 }
    })

    expect(page.loadAsync).toHaveBeenCalledOnce()
    expect(mocks.runGetStructure).toHaveBeenCalledWith([root], 2, undefined, {
      id: page.id,
      pageKey: 'eval/fresh',
      name: 'Evaluation',
      index: 1,
      active: false,
      childCount: 1,
      selectionCount: 0
    })
    expect(result).toMatchObject({
      page: {
        id: page.id,
        pageKey: 'eval/fresh',
        name: 'Evaluation',
        active: false,
        childCount: 1,
        selectionCount: 0
      }
    })
    expect(figma.currentPage).toBe(currentPage)
  })
})
