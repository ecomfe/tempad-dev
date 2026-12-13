import type { ToolResultMap } from '@tempad-dev/shared'

import { TEMPAD_MCP_ERROR_CODES } from '@tempad-dev/shared'
import { describe, expect, it } from 'vitest'

import {
  TOOL_DEFS,
  createApplyCanvasToolResponse,
  createCodeToolResponse,
  createDesignSystemToolResponse,
  createDesignTaskToolResponse,
  createDesignAnchorToolResponse,
  createInlineBudgetExceededToolResponse,
  createScreenshotToolResponse,
  createStructureToolResponse,
  createToolErrorResponse,
  createUploadAssetToolResponse,
  presentClientToolResult
} from '../src/tools'

const codePayload: ToolResultMap['get_code'] = {
  code: '<div>Hello</div>',
  lang: 'jsx',
  codegen: {
    plugin: 'builtin',
    config: {
      cssUnit: 'px',
      rootFontSize: 16,
      scale: 1
    }
  }
}
const ASSET_HASH = 'a'.repeat(64)
const SCREENSHOT_HASH = 'd'.repeat(64)

function textContent(block: unknown): string {
  expect(block).toMatchObject({ type: 'text' })
  return (block as { type: 'text'; text: string }).text
}

describe('tools response helpers', () => {
  it('delivers code to the text adapter and plugins in released OpenCode clients', () => {
    const modern = { name: 'opencode', version: '1.19.6' }
    const older = { name: 'opencode', version: '1.1.51' }
    const result = createCodeToolResponse(codePayload)
    const current = presentClientToolResult('get_code', modern, result)
    expect(current.content).toEqual([])
    expect(current.structuredContent).toEqual(codePayload)
    const legacy = presentClientToolResult('get_code', older, result)
    expect(JSON.parse(textContent(legacy.content.at(-1)))).toEqual(codePayload)
    expect(legacy.structuredContent).toEqual(codePayload)
    expect(presentClientToolResult('get_code', { ...modern, name: 'other' }, result)).toBe(result)
  })

  it('preserves readback notices, resources, errors and the final UTF-8 budget', () => {
    const client = { name: 'opencode', version: '1.17.12' }
    const result = createCodeToolResponse(codePayload)
    const notice = { type: 'text' as const, text: 'Read the original target before writing.' }
    const provisional = { ...result, content: [notice, ...result.content] }
    expect(presentClientToolResult('get_code', client, provisional, true).content[0]).toEqual(
      notice
    )
    const large = createCodeToolResponse({ ...codePayload, code: '设'.repeat(16_000) })
    for (const version of ['dev', '2.0.0']) {
      const limited = presentClientToolResult('get_code', { ...client, version }, large)
      expect(limited.structuredContent).toEqual(large.structuredContent)
      expect(textContent(limited.content.at(-1))).toContain('smaller nodeId')
    }
    expect(presentClientToolResult('get_code', client, large).structuredContent).toEqual(
      large.structuredContent
    )
    for (const name of ['get_screenshot', 'apply_canvas'] as const) {
      expect(presentClientToolResult(name, client, result)).toBe(result)
    }
    const failed = { ...result, isError: true }
    expect(presentClientToolResult('get_structure', client, failed)).toBe(failed)
  })

  it('shows committed canvas identities in OpenCode text without hiding warnings or replaying writes', () => {
    const base: ToolResultMap['apply_canvas'] = {
      rootNodeId: '2:1',
      nodeIdsByKey: { root: '2:1', caption: '2:2' },
      createdNodeIds: ['2:2'],
      updatedNodeIds: [],
      removedNodeIds: [],
      mutationCount: 1,
      verification: {
        status: 'warning',
        nodesChecked: 2,
        referencesChecked: 0,
        warnings: [
          { code: 'layout-affecting-visibility-property', key: 'caption', message: 'Check layout.' }
        ]
      }
    }
    const result = createApplyCanvasToolResponse(base)
    const notice = { type: 'text' as const, text: 'Read the original target before writing.' }
    result.content.unshift(notice)
    for (const version of ['1.1.51', '1.19.6']) {
      const presented = presentClientToolResult(
        'apply_canvas',
        { name: 'opencode', version },
        result,
        true
      )
      expect(presented.content.slice(0, -1)).toEqual(result.content)
      expect(JSON.parse(textContent(presented.content.at(-1)))).toEqual({
        nodeIdsByKey: base.nodeIdsByKey
      })
      expect(presented.structuredContent).toBe(result.structuredContent)
    }
    const large = createApplyCanvasToolResponse({
      ...base,
      nodeIdsByKey: { ['设'.repeat(14500)]: '2:2' }
    })
    const fallback = presentClientToolResult(
      'apply_canvas',
      { name: 'opencode', version: '1.19.6' },
      large
    )
    expect(textContent(fallback.content.at(-1))).toContain('Do not replay')
    expect(fallback.structuredContent).toBe(large.structuredContent)
  })

  it('formats independent code results, failures, and exact continuation', () => {
    const payload: ToolResultMap['get_code'] = {
      results: [
        { nodeId: 'a', result: codePayload },
        { nodeId: 'b', error: { code: 'NODE_NOT_VISIBLE', message: 'Hidden node' } }
      ],
      remainingNodeIds: ['c']
    }
    const result = createCodeToolResponse(payload)
    expect(result.structuredContent).toEqual(payload)
    expect(result.isError).toBeUndefined()
    expect(textContent(result.content[0])).toContain('remainingNodeIds')
    expect(JSON.stringify(result.content)).toContain('NODE_NOT_VISIBLE')
    const failed = createCodeToolResponse({
      results: [{ nodeId: 'a', error: { message: 'Failed' } }]
    })
    expect(failed.isError).toBe(true)
  })

  it('links each batch screenshot to its own exact root', () => {
    const screenshot = {
      format: 'png' as const,
      width: 10,
      height: 20,
      scale: 1,
      bytes: 8,
      asset: {
        hash: ASSET_HASH,
        url: 'http://localhost/image.png',
        localPath: '/tmp/image.png',
        mimeType: 'image/png',
        size: 8
      }
    }
    const payload = {
      results: [
        { nodeId: 'a', result: screenshot },
        { nodeId: 'b', result: { ...screenshot, width: 30 } }
      ]
    }
    const result = createScreenshotToolResponse(payload)
    expect(result.structuredContent).toEqual(payload)
    expect(result.content.filter(({ type }) => type === 'resource_link')).toHaveLength(2)
    expect(JSON.stringify(result.content)).toContain('Node b')
    expect(JSON.stringify(result.content)).toContain('/tmp/image.png')
  })

  it.each([
    { results: null },
    { results: [{}] },
    { results: [{ nodeId: 'a', result: {}, error: { message: 'Both' } }] },
    { results: [{ nodeId: 'a', error: {} }] },
    { results: [{ nodeId: 'a', error: { message: 'Bad', code: 'INVALID' } }] },
    { results: [{ nodeId: 'a', result: {} }] },
    { results: [], remainingNodeIds: 'a' },
    { results: [], remainingNodeIds: [''] }
  ])('rejects malformed batch results %#', (payload) => {
    expect(() => createCodeToolResponse(payload as ToolResultMap['get_code'])).toThrow(
      'Invalid get_code'
    )
  })
  it('returns structured lifecycle results matching the advertised output schema', () => {
    const task = {
      taskId: 'task-a',
      title: 'Settings',
      status: 'active' as const,
      operation: null,
      target: { sessionId: 'tab-a', fileKey: 'file-a', fileName: 'Design', pageId: 'page-a' },
      expiresAt: 1000,
      revision: 1
    }
    const response = createDesignTaskToolResponse(task)
    expect(response.structuredContent).toEqual(task)
    expect(JSON.parse(textContent(response.content[0]))).toEqual(task)
    for (const name of ['manage_design_task', 'get_design_task']) {
      const definition = TOOL_DEFS.find((tool) => tool.name === name)!
      expect(definition.outputSchema?.safeParse(response.structuredContent).success).toBe(true)
    }
  })
  it('exposes result-oriented canvas authoring tools', () => {
    expect(new Set(TOOL_DEFS.map((tool) => tool.name))).toEqual(
      new Set([
        'get_design_task',
        'list_design_sessions',
        'manage_design_task',
        'set_design_anchor',
        'get_code',
        'get_design_system',
        'apply_canvas',
        'get_screenshot',
        'get_structure',
        'upload_asset'
      ])
    )
  })

  it('exposes explicit anchor binding as task-scoped metadata with a validated result', () => {
    const tool = TOOL_DEFS.find((tool) => tool.name === 'set_design_anchor')!
    expect(tool.target).toBe('extension')
    expect(tool.parameters.safeParse({ taskId: 'task-a', nodeId: '1:2' }).success).toBe(true)
    expect(tool.parameters.safeParse({ nodeId: '1:2' }).success).toBe(false)
    const anchor = { nodeId: '1:2', pageId: 'page-a' }
    const response = createDesignAnchorToolResponse(anchor)
    expect(response.structuredContent).toEqual(anchor)
    expect(tool.outputSchema?.safeParse(response.structuredContent).success).toBe(true)
    expect(() => createDesignAnchorToolResponse({ nodeId: '1:2' } as never)).toThrow()
    expect(createInlineBudgetExceededToolResponse('set_design_anchor', 70000).isError).toBe(true)
  })

  it('keeps canvas authoring outcome-focused and catalog-optional', () => {
    const designSystem = TOOL_DEFS.find((tool) => tool.name === 'get_design_system')
    const applyCanvas = TOOL_DEFS.find((tool) => tool.name === 'apply_canvas')
    const getStructure = TOOL_DEFS.find((tool) => tool.name === 'get_structure')

    expect(designSystem?.description).toContain('reuse is permitted and relevant')
    expect(designSystem?.description).toContain('limits design evidence to the current page')
    expect(applyCanvas?.description).toContain('Create, update, remove, or activate')
    expect(applyCanvas?.description).toContain(
      'Markup is optional for page-only operations and native-only updates'
    )
    expect(applyCanvas?.description).toContain('Exact off-current-page writes')
    expect(applyCanvas?.description).toContain('preserves omitted live state')
    expect(getStructure?.description).toContain('exact page id/key')
    expect(getStructure?.description).toContain('page-query roots are page-relative')
    expect(designSystem?.parameters.parse({})).toEqual({})
    const input = {
      mode: 'create',
      markup: '<div data-key="root" class="w-[100px] h-[100px]"></div>',
      native: {
        root: {
          figma: {
            effects: [
              {
                type: 'NOISE',
                noiseType: 'MONOTONE',
                color: { r: 0, g: 0, b: 0, a: 1 },
                noiseSize: 2,
                noiseSizeVector: { x: 2, y: 3 },
                density: 0.5
              },
              {
                type: 'TEXTURE',
                noiseSize: 1,
                noiseSizeVector: { x: 1, y: 2 },
                radius: 4,
                clipToShape: true
              }
            ]
          }
        }
      }
    }
    expect(applyCanvas?.parameters.parse(input)).toEqual(input)
  })

  it('declares read and write behavior for every tool', () => {
    const applyCanvas = TOOL_DEFS.find((tool) => tool.name === 'apply_canvas')
    expect(applyCanvas?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true
    })

    const uploadAsset = TOOL_DEFS.find((tool) => tool.name === 'upload_asset')
    expect(uploadAsset?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    })

    for (const tool of TOOL_DEFS.filter(
      (definition) =>
        !['apply_canvas', 'upload_asset', 'manage_design_task', 'set_design_anchor'].includes(
          definition.name
        )
    )) {
      expect(tool.annotations).toEqual({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      })
    }
  })

  it('formats generated asset imports without returning encoded bytes', () => {
    const payload: ToolResultMap['upload_asset'] = {
      assetHash: ASSET_HASH,
      mimeType: 'image/png',
      size: 2048
    }
    const result = createUploadAssetToolResponse(payload)
    expect(result.structuredContent).toEqual(payload)
    expect(textContent(result.content[0])).toContain(ASSET_HASH)
    expect(textContent(result.content[0])).toContain('apply_canvas IMAGE asset declaration')
    expect(JSON.stringify(result)).not.toContain('data:image')
  })

  it('formats code tool responses with summaries, warnings, assets and tokens', () => {
    const payload: ToolResultMap['get_code'] = {
      ...codePayload,
      warnings: [
        { type: 'depth-cap', message: 'Depth capped.' },
        {
          type: 'literal-cluster',
          message: 'Repeated unbound color literals are listed in literalClusters.'
        }
      ],
      literalClusters: [
        {
          kind: 'color',
          value: '#6699CC',
          occurrences: 2,
          consumers: [
            { nodeId: 'a', nodeName: 'A', properties: ['color'] },
            { nodeId: 'b', nodeName: 'B', properties: ['color'] }
          ]
        }
      ],
      tokens: {
        '--color-primary': {
          kind: 'color',
          value: '#6699CC'
        }
      },
      assets: [
        {
          hash: ASSET_HASH,
          url: 'https://assets.example.com/a1b2c3d4.png',
          mimeType: 'image/png',
          size: 2048,
          width: 20,
          height: 10
        }
      ]
    }

    const result = createCodeToolResponse(payload)
    expect(result.structuredContent).toEqual(payload)
    const summaryText = textContent(result.content[0])
    expect(summaryText).toContain('Generated `jsx` snippet')
    expect(summaryText).toContain('Depth capped.')
    expect(summaryText).toContain('Repeated unbound color literals')
    expect(summaryText).toContain('Assets attached: 1')
    expect(summaryText).toContain('Token definitions included: 1')
    expect(result.content).toHaveLength(1)
  })

  it('surfaces shell warnings in code tool summaries', () => {
    const payload: ToolResultMap['get_code'] = {
      ...codePayload,
      warnings: [
        {
          type: 'shell',
          message:
            'Shell response: omitted direct children ids are listed in the inline comment. Call get_code for each id in that order, then fill the results back into this shell without re-guessing parent layout.'
        }
      ]
    }

    const result = createCodeToolResponse(payload)
    const summaryText = textContent(result.content[0])

    expect(summaryText).toContain('Shell response')
    expect(summaryText).toContain('inline comment')
  })

  it('formats code tool responses with no assets', () => {
    const result = createCodeToolResponse(codePayload)
    expect(result.content).toHaveLength(1)
    expect(textContent(result.content[0])).toContain('No binary assets were attached')
  })

  it('formats structure tool responses with structured content summaries', () => {
    const structurePayload: ToolResultMap['get_structure'] = {
      roots: [{ id: '1', name: 'Root', type: 'FRAME', x: 0, y: 0, width: 10, height: 10 }]
    }
    const structureResult = createStructureToolResponse(structurePayload)
    expect(structureResult.structuredContent).toEqual(structurePayload)
    expect(textContent(structureResult.content[0])).toContain('Returned structure outline')
  })

  it('preserves sparse native 3D readback without filling ordinary nodes through the Hub formatter', () => {
    const payload: ToolResultMap['get_structure'] = {
      roots: [
        {
          id: 'scene',
          name: 'Scene',
          type: 'FRAME',
          x: 0,
          y: 0,
          width: 160,
          height: 80,
          native: {
            transform3d: { type: 'FREEFORM', backfaceVisible: false, visible: false },
            transformOrigin: { x: { unit: 'PERCENT', value: 0 }, y: { unit: 'PIXELS', value: 20 } },
            scene3d: { perspective: 800, preserve3d: true, visible: false }
          }
        },
        { id: 'plain', name: 'Plain', type: 'FRAME', x: 180, y: 0, width: 160, height: 80 }
      ]
    }
    const result = createStructureToolResponse(payload)
    expect(result.structuredContent).toEqual(payload)
    expect(result.structuredContent).not.toHaveProperty('roots.1.native')
  })

  it('formats design-system discovery and canvas apply responses', () => {
    const designSystemPayload: ToolResultMap['get_design_system'] = {
      catalogId: 'ds_1',
      components: [
        {
          ref: 'c1',
          tag: 'Button',
          name: 'Button',
          props: {}
        }
      ],
      variables: [],
      collections: [],
      styles: [
        {
          ref: 's1',
          name: 'Heading',
          type: 'paint',
          signature: 'solid'
        }
      ],
      shaders: [{ ref: 'h1', name: 'Aurora', type: 'effect' }]
    }
    const designSystemResult = createDesignSystemToolResponse(designSystemPayload)
    expect(designSystemResult.structuredContent).toEqual(designSystemPayload)
    expect(textContent(designSystemResult.content[0])).toContain('1 component')
    expect(textContent(designSystemResult.content[0])).toContain('1 style')
    expect(textContent(designSystemResult.content[0])).toContain('1 shader')

    const applyPayload: ToolResultMap['apply_canvas'] = {
      rootNodeId: '2:1',
      nodeIdsByKey: { root: '2:1' },
      createdNodeIds: [],
      updatedNodeIds: ['2:1'],
      removedNodeIds: [],
      mutationCount: 1,
      verification: {
        status: 'passed',
        nodesChecked: 1,
        referencesChecked: 0,
        warnings: []
      }
    }
    const applyResult = createApplyCanvasToolResponse(applyPayload)
    expect(applyResult.structuredContent).toEqual({
      rootNodeId: '2:1',
      nodeIdsByKey: { root: '2:1' },
      mutationCount: 1,
      nodeChanges: { created: 0, updated: 1, removed: 0 },
      verification: applyPayload.verification
    })
    expect(textContent(applyResult.content[0])).toContain('Applied 1 canvas mutation')
    expect(textContent(applyResult.content[0])).toContain('structuredContent.nodeIdsByKey')

    const warningResult = createApplyCanvasToolResponse({
      ...applyPayload,
      verification: {
        status: 'warning',
        nodesChecked: 1,
        referencesChecked: 1,
        warnings: [
          {
            code: 'layout-affecting-visibility-property',
            key: 'nav/indicator',
            message: 'Hiding it can move siblings.'
          }
        ]
      }
    })
    expect(textContent(warningResult.content[0])).toContain(
      'layout-affecting-visibility-property (nav/indicator): Hiding it can move siblings.'
    )

    const removalResult = createApplyCanvasToolResponse({
      rootNodeId: '2:1',
      rootRemoved: true,
      nodeIdsByKey: {},
      createdNodeIds: [],
      updatedNodeIds: [],
      removedNodeIds: ['2:1'],
      mutationCount: 1,
      verification: {
        status: 'passed',
        nodesChecked: 0,
        referencesChecked: 0,
        warnings: []
      }
    })
    expect(textContent(removalResult.content[0])).toContain('Root node is absent')
    expect(textContent(removalResult.content[0])).not.toContain('Reuse nodeIdsByKey')
  })

  it('accepts environment font results without a resource catalog', () => {
    const payload: ToolResultMap['get_design_system'] = {
      scope: 'fonts',
      fonts: [{ family: 'Noto Sans SC', style: 'SemiBold' }],
      missingFamilies: ['Missing']
    }
    const result = createDesignSystemToolResponse(payload)
    expect(result.structuredContent).toEqual(payload)
    expect(textContent(result.content[0])).toContain('1 available font faces')
  })

  it('formats screenshot tool responses with a bounded image resource link', () => {
    const payload: ToolResultMap['get_screenshot'] = {
      format: 'png',
      width: 100,
      height: 80,
      scale: 2,
      bytes: 2 * 1024 * 1024,
      asset: {
        hash: SCREENSHOT_HASH,
        url: 'https://assets.example.com/d4c3b2a1.png',
        localPath: '/tmp/tempad-dev/assets/d4c3b2a1.png',
        mimeType: 'image/png',
        size: 2 * 1024 * 1024
      }
    }

    const result = createScreenshotToolResponse(payload)
    expect(result.structuredContent).toEqual(payload)
    expect(textContent(result.content[0])).toBe(
      'Screenshot 100x80 @2x (2.0 MB). Open the local PNG directly with an image viewer: /tmp/tempad-dev/assets/d4c3b2a1.png. Receiving the asset reference alone is not visual verification. If this is a representative-screen check, inspect it before applying dependent screens.'
    )
    expect(result.content[1]).toEqual({
      type: 'resource_link',
      uri: 'https://assets.example.com/d4c3b2a1.png',
      name: `Figma screenshot ${SCREENSHOT_HASH}.png`,
      description: '100x80 rendered Figma node',
      mimeType: 'image/png',
      size: 2 * 1024 * 1024
    })
    expect(result.content).toHaveLength(2)
  })

  it.each([
    ['get_structure', 'Page key "review" does not exist.'],
    ['get_code', 'Node "4:2" is hidden.']
  ])('does not suggest a different selection for a missing %s target', (tool, message) => {
    const error = createToolErrorResponse(tool, {
      code: TEMPAD_MCP_ERROR_CODES.NODE_NOT_VISIBLE,
      message
    })
    const text = textContent(error.content[0])
    expect(text).toContain(message)
    expect(text).not.toContain('Tip: Select')
  })

  it('formats inline budget errors with recovery guidance', () => {
    const result = createInlineBudgetExceededToolResponse('get_structure', 70000)
    expect(result.isError).toBe(true)
    expect(textContent(result.content[0])).toContain('64 KiB inline budget')
    expect(textContent(result.content[0])).toContain('smaller depth')

    const writeError = textContent(
      createInlineBudgetExceededToolResponse('apply_canvas', 70000).content[0]
    )
    expect(writeError).toContain('Read the original target')
    expect(writeError).toContain('do not replay the write')
    expect(
      textContent(createInlineBudgetExceededToolResponse('get_design_system', 70000).content[0])
    ).toContain('catalog cursor')
  })

  it('formats tool errors with troubleshooting hints', () => {
    const connectivityError = createToolErrorResponse('get_code', {
      code: TEMPAD_MCP_ERROR_CODES.NO_ACTIVE_EXTENSION,
      message: 'No active TemPad Dev extension.'
    })

    expect(connectivityError.isError).toBe(true)
    expect(textContent(connectivityError.content[0])).toContain('Tool "get_code" failed')
    expect(textContent(connectivityError.content[0])).toContain('[NO_ACTIVE_EXTENSION]')
    expect(textContent(connectivityError.content[0])).toContain('Troubleshooting:')
    expect(textContent(connectivityError.content[0])).toContain('enable the MCP server')
    expect(textContent(connectivityError.content[0])).toContain(
      'Enabled permits connection; it does not prove that an extension is active'
    )
    expect(textContent(connectivityError.content[0])).toContain('Badge-default reads')
    expect(textContent(connectivityError.content[0])).toContain('Exact sessionId reads')
    expect(textContent(connectivityError.content[0])).toContain('reports a protocol mismatch')
    expect(textContent(connectivityError.content[0])).toContain(
      'update to TemPad Dev extension 1.0 or later and update its agent plugin'
    )
    expect(textContent(connectivityError.content[0])).toContain('confirm the intended session')

    const selectionError = createToolErrorResponse('get_code', {
      cause: { code: TEMPAD_MCP_ERROR_CODES.INVALID_SELECTION },
      message: 'Select exactly one visible node.'
    })
    expect(selectionError.isError).toBe(true)
    expect(textContent(selectionError.content[0])).toContain('[INVALID_SELECTION]')
    expect(textContent(selectionError.content[0])).toContain(
      'Tip: Select one or more visible nodes'
    )

    const structureSelectionError = createToolErrorResponse('get_structure', {
      code: TEMPAD_MCP_ERROR_CODES.INVALID_SELECTION,
      message: 'Select one or more visible nodes.'
    })
    expect(textContent(structureSelectionError.content[0])).toContain(
      'Tip: Select one or more visible nodes'
    )
    expect(textContent(structureSelectionError.content[0])).not.toContain(
      'Tip: Select exactly one visible node'
    )

    const uncodedStructureSelectionError = createToolErrorResponse(
      'get_structure',
      new Error('Select one or more visible nodes.')
    )
    expect(textContent(uncodedStructureSelectionError.content[0])).toContain(
      'Tip: Select one or more visible nodes'
    )

    const verificationError = createToolErrorResponse('apply_canvas', {
      code: TEMPAD_MCP_ERROR_CODES.INVALID_CANVAS_SPEC,
      message: 'Verification failed for "root": direct effect 0 does not match.'
    })
    expect(textContent(verificationError.content[0])).toContain(
      'TemPad attempts to roll verification failures back'
    )
    expect(textContent(verificationError.content[0])).toContain('preserves unrelated design intent')
    expect(textContent(verificationError.content[0])).toContain(
      'Do not repeat the failed write unchanged'
    )
    expect(textContent(verificationError.content[0])).not.toContain('before retrying')
    for (const code of [
      TEMPAD_MCP_ERROR_CODES.CANVAS_APPLY_ABORTED,
      TEMPAD_MCP_ERROR_CODES.CANVAS_APPLY_FAILED
    ]) {
      expect(
        textContent(
          createToolErrorResponse('apply_canvas', {
            code,
            message: 'Verification failed: geometry does not match.'
          }).content[0]
        )
      ).toContain('Check the reported rollback outcome')
    }

    const unknownError = createToolErrorResponse('upload_asset', 42)
    expect(unknownError.isError).toBe(true)
    expect(textContent(unknownError.content[0])).toBe(
      'Tool "upload_asset" failed: Unknown error occurred.'
    )

    const missingCode = createToolErrorResponse('upload_asset', { cause: { code: 123 } })
    expect(textContent(missingCode.content[0])).toBe(
      'Tool "upload_asset" failed: Unknown error occurred.'
    )

    const unknownCode = createToolErrorResponse('upload_asset', {
      code: 'NOT_A_TEMPAD_ERROR',
      message: 'failed'
    })
    expect(textContent(unknownCode.content[0])).toBe('Tool "upload_asset" failed: failed')

    const nonObjectCause = createToolErrorResponse('upload_asset', {
      cause: 'timeout',
      message: 'websocket connection failed'
    })
    expect(textContent(nonObjectCause.content[0])).toContain('websocket connection failed')
    expect(textContent(nonObjectCause.content[0])).toContain('Troubleshooting:')

    const stableKeyError = createToolErrorResponse('apply_canvas', {
      code: TEMPAD_MCP_ERROR_CODES.INVALID_CANVAS_SPEC,
      message: 'Canvas key "websocket" is duplicated inside the update scope.'
    })
    expect(textContent(stableKeyError.content[0])).toContain('Canvas key "websocket"')
    expect(textContent(stableKeyError.content[0])).not.toContain('Troubleshooting:')

    const emptyErrorMessage = createToolErrorResponse('upload_asset', new Error(''))
    expect(textContent(emptyErrorMessage.content[0])).toBe(
      'Tool "upload_asset" failed: Unknown error occurred.'
    )

    const stringError = createToolErrorResponse(
      'upload_asset',
      'asset server url is not configured'
    )
    expect(textContent(stringError.content[0])).toContain('asset server url is not configured')
    expect(textContent(stringError.content[0])).toContain('Troubleshooting:')
  })

  it('exposes only valid recovery generation metadata on task recovery errors', () => {
    const recoveryGeneration = '00000000-0000-4000-8000-000000000001'
    const error = {
      code: TEMPAD_MCP_ERROR_CODES.DESIGN_TASK_INACTIVE,
      message: 'Task storage was recovered.',
      recoveryGeneration
    }
    expect(createToolErrorResponse('manage_design_task', error)).toMatchObject({
      isError: true,
      _meta: error
    })
    expect(createToolErrorResponse('manage_design_task', error).structuredContent).toBeUndefined()
    for (const value of [undefined, 'not-a-uuid', 42]) {
      expect(
        createToolErrorResponse('manage_design_task', { ...error, recoveryGeneration: value })._meta
      ).toBeUndefined()
    }
    expect(createToolErrorResponse('get_code', error)._meta).toBeUndefined()
    expect(
      createToolErrorResponse('manage_design_task', {
        ...error,
        code: TEMPAD_MCP_ERROR_CODES.DESIGN_TASK_BUSY
      })._meta
    ).toBeUndefined()
  })

  it('throws when payload shape is invalid', () => {
    expect(() => createCodeToolResponse({} as ToolResultMap['get_code'])).toThrow(
      /Invalid get_code payload/
    )
    expect(() => createCodeToolResponse(null as unknown as ToolResultMap['get_code'])).toThrow(
      /Invalid get_code payload/
    )
    expect(() =>
      createScreenshotToolResponse({ format: 'png' } as ToolResultMap['get_screenshot'])
    ).toThrow(/Invalid get_screenshot payload/)
    expect(() =>
      createScreenshotToolResponse(null as unknown as ToolResultMap['get_screenshot'])
    ).toThrow(/Invalid get_screenshot payload/)
    expect(() =>
      createStructureToolResponse({ roots: null } as unknown as ToolResultMap['get_structure'])
    ).toThrow(/Invalid get_structure payload/)
    expect(() =>
      createDesignSystemToolResponse({
        catalogId: null
      } as unknown as ToolResultMap['get_design_system'])
    ).toThrow(/Invalid get_design_system payload/)
    expect(() =>
      createDesignSystemToolResponse({
        catalogId: 'ds_1',
        components: [{ ref: 'c1' }],
        variables: [],
        collections: [],
        styles: []
      } as unknown as ToolResultMap['get_design_system'])
    ).toThrow(/Invalid get_design_system payload/)
    expect(() =>
      createDesignSystemToolResponse({
        catalogId: 'ds_1',
        components: [],
        variables: [],
        collections: [],
        styles: {}
      } as unknown as ToolResultMap['get_design_system'])
    ).toThrow(/Invalid get_design_system payload/)
    expect(() =>
      createDesignSystemToolResponse({
        catalogId: 'ds_1',
        components: [],
        variables: [],
        collections: [],
        styles: [],
        shaders: {}
      } as unknown as ToolResultMap['get_design_system'])
    ).toThrow(/Invalid get_design_system payload/)
    expect(() =>
      createDesignSystemToolResponse(null as unknown as ToolResultMap['get_design_system'])
    ).toThrow(/Invalid get_design_system payload/)
    expect(() =>
      createApplyCanvasToolResponse({
        rootNodeId: '1:1',
        nodeIdsByKey: {},
        createdNodeIds: [],
        updatedNodeIds: [],
        mutationCount: 0
      } as unknown as ToolResultMap['apply_canvas'])
    ).toThrow(/Invalid apply_canvas payload/)
    expect(() =>
      createApplyCanvasToolResponse(null as unknown as ToolResultMap['apply_canvas'])
    ).toThrow(/Invalid apply_canvas payload/)
    expect(() =>
      createApplyCanvasToolResponse({
        rootNodeId: '1:1',
        nodeIdsByKey: { root: 1 },
        createdNodeIds: [],
        updatedNodeIds: [],
        removedNodeIds: [],
        mutationCount: 0,
        verification: {
          status: 'passed',
          nodesChecked: 1,
          referencesChecked: 0,
          warnings: []
        }
      } as unknown as ToolResultMap['apply_canvas'])
    ).toThrow(/Invalid apply_canvas payload/)
    expect(() =>
      createApplyCanvasToolResponse({
        rootNodeId: '1:1',
        rootRemoved: false,
        nodeIdsByKey: {},
        createdNodeIds: [],
        updatedNodeIds: [],
        removedNodeIds: [],
        mutationCount: 0
      } as unknown as ToolResultMap['apply_canvas'])
    ).toThrow(/Invalid apply_canvas payload/)
    expect(() =>
      createApplyCanvasToolResponse(
        Object.assign([], {
          rootNodeId: '1:1',
          nodeIdsByKey: {},
          createdNodeIds: [],
          updatedNodeIds: [],
          removedNodeIds: [],
          mutationCount: 0
        }) as unknown as ToolResultMap['apply_canvas']
      )
    ).toThrow(/Invalid apply_canvas payload/)
  })
})
