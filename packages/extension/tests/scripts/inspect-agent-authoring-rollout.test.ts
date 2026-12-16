import { describe, expect, it } from 'vitest'

import { inspectAuthoringRollout } from '@/scripts/inspect-agent-authoring-rollout'

function row(value: unknown): string {
  return `${JSON.stringify(value)}\n`
}

function customCall(input: string, timestamp?: string): string {
  return row({
    ...(timestamp ? { timestamp } : {}),
    type: 'response_item',
    payload: { type: 'custom_tool_call', name: 'exec', input }
  })
}

function functionCall(name: string, argumentsValue: unknown, timestamp?: string): string {
  return row({
    ...(timestamp ? { timestamp } : {}),
    type: 'response_item',
    payload: {
      type: 'function_call',
      name,
      arguments: JSON.stringify(argumentsValue)
    }
  })
}

function message(role: string, text: string): string {
  return row({
    type: 'response_item',
    payload: { type: 'message', role, content: [{ type: 'input_text', text }] }
  })
}

function createThreadOutput(text: string): string {
  return row({
    type: 'response_item',
    payload: {
      type: 'function_call_output',
      namespace: 'codex_app',
      name: 'create_thread',
      output: `<codex_delegation><input>${text}</input></codex_delegation>`
    }
  })
}

function toolOutput(output: unknown): string {
  return row({ type: 'response_item', payload: { type: 'custom_tool_call_output', output } })
}

function applyCall(
  argumentsValue: unknown,
  result: unknown,
  status: 'completed' | 'failed' = 'completed',
  timing?: { timestamp: string; startedAtMs: number; completedAtMs: number }
): string {
  return row({
    ...(timing ? { timestamp: timing.timestamp } : {}),
    type: 'event_msg',
    payload: {
      type: 'item_completed',
      ...(timing
        ? { started_at_ms: timing.startedAtMs, completed_at_ms: timing.completedAtMs }
        : {}),
      item: {
        type: 'McpToolCall',
        server: 'tempad-dev-dev',
        tool: 'apply_canvas',
        arguments: argumentsValue,
        result,
        status
      }
    }
  })
}

function imageView(path: string): string {
  return row({
    type: 'event_msg',
    payload: {
      type: 'item_completed',
      item: { type: 'ImageView', path }
    }
  })
}

function timedItem(
  timestamp: string,
  item: unknown,
  startedAtMs?: number,
  completedAtMs?: number
): string {
  return row({
    timestamp,
    type: 'event_msg',
    payload: {
      type: 'item_completed',
      ...(startedAtMs === undefined || completedAtMs === undefined
        ? {}
        : { started_at_ms: startedAtMs, completed_at_ms: completedAtMs }),
      item
    }
  })
}

function commandExecution(command: string): string {
  return timedItem('2026-08-26T00:00:03.000Z', {
    type: 'CommandExecution',
    command: ['/bin/zsh', '-lc', command],
    status: 'completed'
  })
}

describe('agent authoring rollout inspection', () => {
  it('separates recorded text and inline-image traffic from host token usage', () => {
    const imageDataUrl = 'data:image/png;base64,AAAA'
    const inspection = inspectAuthoringRollout(
      [
        toolOutput('hello🚀'),
        toolOutput([
          { type: 'input_text', text: '中' },
          { type: 'input_image', image_url: imageDataUrl },
          { type: 'input_image', image_url: 'https://example.test/image.png' },
          { type: 'resource_link', uri: 'mcp://artifact' }
        ]),
        toolOutput('x'.repeat(10 * 1024)),
        toolOutput({ unsupported: true })
      ].join('')
    )

    expect(inspection.recordedToolOutputTraffic).toEqual({
      observations: 4,
      textBytes: 10 * 1024 + 12,
      largestTextOutputBytes: 10 * 1024,
      textOutputsOver10KiB: 1,
      largestTextOutputs: [
        { callId: null, toolName: null, textBytes: 10 * 1024 },
        { callId: null, toolName: null, textBytes: 9 },
        { callId: null, toolName: null, textBytes: 3 }
      ],
      textByTool: { '<unattributed>': { textBytes: 10 * 1024 + 12, observations: 3 } },
      largestTextTools: [{ toolName: null, textBytes: 10 * 1024 + 12, observations: 3 }],
      imageItems: 2,
      imageDataUrlBytes: new TextEncoder().encode(imageDataUrl).length,
      imageDataUrlBytesByTool: {
        '<unattributed>': new TextEncoder().encode(imageDataUrl).length
      },
      largestImageDataUrls: [
        { callId: null, toolName: null, bytes: new TextEncoder().encode(imageDataUrl).length }
      ],
      unrecognizedOutputs: 2
    })
    expect(inspection.modelUsage.latestReportedTotal).toBeNull()
  })

  it('identifies the call that produced an unusually large recorded text output', () => {
    const inspection = inspectAuthoringRollout(
      [
        row({
          type: 'response_item',
          payload: {
            type: 'custom_tool_call',
            name: 'js',
            call_id: 'call-large',
            input: 'await cua.getState()'
          }
        }),
        row({
          type: 'response_item',
          payload: {
            type: 'custom_tool_call_output',
            call_id: 'call-large',
            output: [
              { type: 'text', text: 'x'.repeat(12 * 1024) },
              { type: 'image', image_url: 'data:image/png;base64,AAAA' }
            ]
          }
        })
      ].join('')
    )

    expect(inspection.recordedToolOutputTraffic.largestTextOutputs).toEqual([
      { callId: 'call-large', toolName: 'js', textBytes: 12 * 1024 }
    ])
    expect(inspection.recordedToolOutputTraffic.largestTextTools).toEqual([
      { toolName: 'js', textBytes: 12 * 1024, observations: 1 }
    ])
    expect(inspection.recordedToolOutputTraffic.textByTool).toEqual({
      js: { textBytes: 12 * 1024, observations: 1 }
    })
    expect(inspection.recordedToolOutputTraffic.imageDataUrlBytesByTool).toEqual({ js: 26 })
    expect(inspection.recordedToolOutputTraffic.largestImageDataUrls).toEqual([
      { callId: 'call-large', toolName: 'js', bytes: 26 }
    ])
  })

  it('reports host usage without treating cumulative and last-turn counters as additive', () => {
    const counts = (input: number, cached: number, output: number) => ({
      input_tokens: input,
      cached_input_tokens: cached,
      cache_write_input_tokens: 0,
      output_tokens: output,
      reasoning_output_tokens: 4,
      total_tokens: input + output
    })
    const usageRow = (total: unknown, last: unknown) =>
      row({
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: total,
            last_token_usage: last,
            model_context_window: 258_400
          }
        }
      })
    const inspection = inspectAuthoringRollout(
      [
        usageRow(counts(100, 80, 5), counts(100, 80, 5)),
        usageRow(counts(250, 200, 12), {
          ...counts(150, 120, 7),
          cache_write_input_tokens: 'unavailable'
        })
      ].join('')
    )

    expect(inspection.modelUsage).toEqual({
      observations: 2,
      contextWindow: 258_400,
      latestReportedTotal: {
        inputTokens: 250,
        cachedInputTokens: 200,
        cacheWriteInputTokens: 0,
        outputTokens: 12,
        reasoningOutputTokens: 4,
        totalTokens: 262
      },
      lastTurn: {
        inputTokens: 150,
        cachedInputTokens: 120,
        cacheWriteInputTokens: null,
        outputTokens: 7,
        reasoningOutputTokens: 4,
        totalTokens: 157
      }
    })
    expect(inspectAuthoringRollout('').modelUsage).toEqual({
      observations: 0,
      contextWindow: null,
      latestReportedTotal: null,
      lastTurn: null
    })
  })

  it('summarizes research, acquisition, icon, component, and apply evidence', () => {
    const rollout = [
      customCall('await tools.web__run({ image_query: [{ q: "editorial travel" }] })'),
      customCall('await browser.goto("https://example.com/reference")'),
      customCall('await browser.screenshot()'),
      customCall('await tools.image_gen__imagegen({ prompt: "bespoke fictional object" })'),
      imageView('file:///tmp/work/references/category-reference.png'),
      imageView('file:///tmp/work/research/product-screenshot.png'),
      imageView('file:///tmp/tempad-dev/assets/final-screen.png'),
      imageView('file:///tmp/unclassified.png'),
      applyCall(
        {
          markup:
            '<div data-key="root"><div data-key="photo"></div><div data-key="card"></div></div>',
          assets: {
            icon: {
              type: 'SVG',
              svg: '<!-- @license lucide-static v0.468.0 - ISC --><svg xmlns="http://www.w3.org/2000/svg"></svg>'
            }
          },
          native: {
            photo: {
              figma: {
                fills: [
                  {
                    type: 'IMAGE',
                    imageUrl: 'https://images.unsplash.com/photo-1',
                    scaleMode: 'FILL'
                  }
                ]
              }
            },
            card: { figma: { type: 'COMPONENT' } }
          }
        },
        { isError: false },
        'completed'
      ),
      applyCall(
        {
          markup: '<div data-key="root"><div data-key="instance"></div></div>',
          native: { instance: { component: { id: '1:2' } } }
        },
        { isError: false },
        'completed'
      )
    ].join('')

    expect(inspectAuthoringRollout(rollout)).toMatchObject({
      applyCanvas: {
        calls: 2,
        failures: 0,
        failureCodes: {},
        nodeLimitAttempts: [],
        maxMarkupCharacters: 82,
        maxDataKeyCount: 3
      },
      research: {
        webCalls: 1,
        imageQueryCalls: 1,
        openedSourceCalls: 1,
        browserScreenshotCalls: 1
      },
      imageViews: { total: 4, references: 2, tempadScreenshots: 1, other: 1 },
      assets: {
        imageGenerationCalls: 1,
        appliedRemoteImageDomains: ['images.unsplash.com'],
        iconLibraries: ['Lucide']
      },
      components: { authoredComponentCalls: 1, instanceBindingCalls: 1 }
    })
  })

  it('counts browser research performed through native computer-use calls', () => {
    const rollout = [
      functionCall('js', { code: 'const state = await cua.getState();' }),
      functionCall('js', {
        code: "const figmaTab = await cua.getTab('123', { browser: 'chrome' });"
      }),
      functionCall('js', {
        code: "const researchTab = await cua.createBrowserTab('iab', 'https://example.com');"
      }),
      functionCall('js', {
        code: "await researchTab.goto('https://example.com/product');"
      }),
      functionCall('js', {
        code: 'const screenshot = await researchTab.getScreenshot();'
      }),
      functionCall('js', {
        code: 'await researchTab.getAXStateAndScreenshot();'
      })
    ].join('')

    expect(inspectAuthoringRollout(rollout).research).toEqual({
      webCalls: 0,
      imageQueryCalls: 0,
      openedSourceCalls: 2,
      browserScreenshotCalls: 2
    })
  })

  it('records failure codes and measured node-limit attempts', () => {
    const markup = `<div data-key="root">${Array.from(
      { length: 160 },
      (_, index) => `<div data-key="child-${index}"></div>`
    ).join('')}</div>`
    const rollout = applyCall(
      { markup },
      {
        isError: true,
        content: [
          {
            type: 'text',
            text: 'Tool "apply_canvas" failed [INVALID_CANVAS_SPEC]: Canvas markup contains more than 160 elements.'
          }
        ]
      },
      'failed'
    )

    expect(inspectAuthoringRollout(rollout).applyCanvas).toEqual({
      calls: 1,
      failures: 1,
      failureCodes: { INVALID_CANVAS_SPEC: 1 },
      nodeLimitAttempts: [{ limit: 160, dataKeyCount: 161, markupCharacters: markup.length }],
      maxMarkupCharacters: markup.length,
      maxDataKeyCount: 161
    })
  })

  it('reports wall-clock milestones without treating a screenshot as usable-design proof', () => {
    const rollout = [
      row({ timestamp: '2026-08-26T00:00:00.000Z', type: 'session_meta', payload: {} }),
      applyCall({ markup: '<div data-key="root"></div>' }, { isError: false }, 'completed', {
        timestamp: '2026-08-26T00:00:05.000Z',
        startedAtMs: Date.parse('2026-08-26T00:00:04.000Z'),
        completedAtMs: Date.parse('2026-08-26T00:00:05.000Z')
      }),
      timedItem(
        '2026-08-26T00:00:06.000Z',
        { type: 'CommandExecution' },
        Date.parse('2026-08-26T00:00:04.500Z'),
        Date.parse('2026-08-26T00:00:06.000Z')
      ),
      timedItem(
        '2026-08-26T00:00:08.000Z',
        { type: 'ImageView', path: '/tmp/tempad-dev/assets/screen.png' },
        Date.parse('2026-08-26T00:00:07.500Z'),
        Date.parse('2026-08-26T00:00:08.000Z')
      ),
      applyCall(
        { markup: '<div data-key="root"><div data-key="section"></div></div>' },
        { isError: false },
        'completed',
        {
          timestamp: '2026-08-26T00:00:12.000Z',
          startedAtMs: Date.parse('2026-08-26T00:00:11.000Z'),
          completedAtMs: Date.parse('2026-08-26T00:00:12.000Z')
        }
      ),
      timedItem('2026-08-26T00:00:15.000Z', { type: 'AgentMessage' })
    ].join('')

    const inspection = inspectAuthoringRollout(rollout)

    expect(inspection.timing).toEqual({
      rolloutStartedAt: '2026-08-26T00:00:00.000Z',
      finalResponseAt: '2026-08-26T00:00:15.000Z',
      totalWallClockMs: 15_000,
      firstToolCallMs: 5_000,
      firstApplyAttemptMs: 5_000,
      firstSuccessfulApplyMs: 5_000,
      firstResearchCallMs: null,
      lastResearchCallMs: null,
      firstOpenedTempadScreenshotMs: 8_000,
      lastOpenedTempadScreenshotMs: 8_000,
      firstApplyToOpenedScreenshotMs: 3_000,
      lastSuccessfulApplyMs: 12_000,
      lastApplyToOpenedScreenshotMs: null,
      finalizationAfterLastApplyMs: 3_000,
      observedToolBusyMs: 3_500,
      nonToolWallClockMs: 11_500
    })
    expect(inspection.limitations).toContain(
      'Timing milestones identify trace events, not the first usable design: an apply may be scaffolding and a screenshot may show a component or partial screen. Inspect the opened pixels and record usability separately.'
    )
  })

  it('matches image views to earlier screenshot results outside the release cache', () => {
    const path = '/tmp/checkout assets/screen.png'
    const screenshot = (result: unknown) =>
      timedItem('2026-08-26T00:00:02.000Z', {
        type: 'McpToolCall',
        server: 'tempad-dev-dev',
        tool: 'get_screenshot',
        status: 'completed',
        result
      })
    const rollout = [
      row({ timestamp: '2026-08-26T00:00:00.000Z', type: 'session_meta', payload: {} }),
      timedItem('2026-08-26T00:00:01.000Z', { type: 'ImageView', path }),
      screenshot({
        content: [{ type: 'text', text: JSON.stringify({ asset: { localPath: path } }) }]
      }),
      screenshot({
        isError: true,
        structuredContent: { asset: { localPath: '/custom/error.png' } }
      }),
      screenshot({
        structuredContent: { results: [{ result: { asset: { localPath: '/custom/detail.png' } } }] }
      }),
      imageView('/tmp/tempad-dev/assets/screen.png'),
      imageView('/custom/error.png'),
      imageView('/custom/detail.png'),
      timedItem('2026-08-26T00:00:03.000Z', {
        type: 'ImageView',
        path: 'file:///tmp/checkout%20assets/screen.png'
      })
    ].join('')

    const { imageViews, timing } = inspectAuthoringRollout(rollout)
    expect(imageViews).toEqual({ total: 5, references: 0, tempadScreenshots: 2, other: 3 })
    expect(timing.firstOpenedTempadScreenshotMs).toBe(3000)
  })

  it('reports the first opened TemPad screenshot after the final successful apply', () => {
    const rollout = [
      row({ timestamp: '2026-08-26T00:00:00.000Z', type: 'session_meta', payload: {} }),
      applyCall({ markup: '<div data-key="root"></div>' }, { isError: false }, 'completed', {
        timestamp: '2026-08-26T00:00:05.000Z',
        startedAtMs: Date.parse('2026-08-26T00:00:04.000Z'),
        completedAtMs: Date.parse('2026-08-26T00:00:05.000Z')
      }),
      timedItem('2026-08-26T00:00:08.000Z', {
        type: 'ImageView',
        path: '/tmp/tempad-dev/assets/final.png'
      }),
      timedItem('2026-08-26T00:00:10.000Z', { type: 'AgentMessage' })
    ].join('')

    expect(inspectAuthoringRollout(rollout).timing).toMatchObject({
      lastOpenedTempadScreenshotMs: 8_000,
      lastSuccessfulApplyMs: 5_000,
      lastApplyToOpenedScreenshotMs: 3_000
    })
  })

  it('records the exact delegated brief, effective skill reads, tools, and runtime identity', () => {
    const extensionFingerprint = 'a'.repeat(64)
    const hubFingerprint = 'b'.repeat(64)
    const rollout = [
      row({ timestamp: '2026-08-26T00:00:00.000Z', type: 'session_meta', payload: {} }),
      message(
        'developer',
        '<codex_delegation><input>Design a focused control room.</input></codex_delegation>'
      ),
      customCall(
        'await tools.exec_command({ cmd: "sed -n 1,220p /plugins/tempad/skills/figma-canvas-authoring/SKILL.md /plugins/tempad/skills/figma-canvas-authoring/references/component-authoring.md" })',
        '2026-08-26T00:00:01.000Z'
      ),
      customCall(
        'await tools.web__run({ image_query: [{ q: "control room" }] })',
        '2026-08-26T00:00:02.000Z'
      ),
      applyCall(
        { markup: '<div data-key="root"></div>' },
        {
          isError: false,
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                runtime: {
                  locked: true,
                  valid: true,
                  issues: [],
                  hub: { runtimeFingerprint: hubFingerprint },
                  extension: { runtimeFingerprint: extensionFingerprint }
                }
              })
            }
          ]
        },
        'completed',
        {
          timestamp: '2026-08-26T00:00:04.000Z',
          startedAtMs: Date.parse('2026-08-26T00:00:03.000Z'),
          completedAtMs: Date.parse('2026-08-26T00:00:04.000Z')
        }
      ),
      timedItem('2026-08-26T00:00:05.000Z', { type: 'AgentMessage' })
    ].join('')

    const inspection = inspectAuthoringRollout(rollout)
    expect(inspection.prompt).toMatchObject({
      text: 'Design a focused control room.',
      wordCount: 5,
      characterCount: 30
    })
    expect(inspection.prompt.sha256).toMatch(/^[a-f0-9]{64}$/)
    expect(inspection.skillContext).toEqual({
      readCalls: 1,
      uniqueResources: [
        'figma-canvas-authoring/SKILL.md',
        'figma-canvas-authoring/references/component-authoring.md'
      ]
    })
    expect(inspection.tools).toEqual({
      completedCalls: 1,
      failures: 0,
      byName: { 'tempad-dev-dev.apply_canvas': 1 }
    })
    expect(inspection.runtime).toEqual({
      observations: 1,
      locked: true,
      valid: true,
      hubFingerprints: [hubFingerprint],
      extensionFingerprints: [extensionFingerprint],
      issues: []
    })
    expect(inspection.timing).toMatchObject({
      firstResearchCallMs: 2_000,
      lastResearchCallMs: 2_000,
      firstApplyAttemptMs: 4_000
    })
  })

  it('uses completed shell commands to resolve skill paths assembled inside an exec call', () => {
    const rollout = [
      customCall(
        'const base = "/plugins/tempad/skills/figma-canvas-authoring/references"; for (const file of ["visual-composition.md", "variables.md"]) await tools.exec_command({ cmd: `sed -n 1,260p "${base}/${file}"` })'
      ),
      commandExecution(
        'sed -n 1,260p /plugins/tempad/skills/figma-canvas-authoring/references/visual-composition.md'
      ),
      commandExecution(
        'sed -n 1,260p /plugins/tempad/skills/figma-canvas-authoring/references/variables.md'
      )
    ].join('')

    expect(inspectAuthoringRollout(rollout).skillContext).toEqual({
      readCalls: 2,
      uniqueResources: [
        'figma-canvas-authoring/references/variables.md',
        'figma-canvas-authoring/references/visual-composition.md'
      ]
    })
  })

  it('expands skill reference paths grouped by a shell brace expression', () => {
    const rollout = commandExecution(
      'wc -l /plugins/tempad/skills/figma-canvas-authoring/references/{visual-composition.md,style-grounding.md,visual-assets.md,canvas-html.md}'
    )

    expect(inspectAuthoringRollout(rollout).skillContext).toEqual({
      readCalls: 1,
      uniqueResources: [
        'figma-canvas-authoring/references/canvas-html.md',
        'figma-canvas-authoring/references/style-grounding.md',
        'figma-canvas-authoring/references/visual-assets.md',
        'figma-canvas-authoring/references/visual-composition.md'
      ]
    })
  })

  it('decodes XML entities in the delegated brief before fingerprinting it', () => {
    const rollout = [
      row({ timestamp: '2026-08-26T00:00:00.000Z', type: 'session_meta', payload: {} }),
      message(
        'developer',
        '<codex_delegation><input>Book Shape &amp; finish &lt;review&gt; &quot;now&quot; &apos;today&apos;.</input></codex_delegation>'
      )
    ].join('')

    expect(inspectAuthoringRollout(rollout).prompt.text).toBe(
      'Book Shape & finish <review> "now" \'today\'.'
    )
  })

  it('reads a delegated brief from the native create-thread output', () => {
    const rollout = createThreadOutput(
      'Design a four-state transfer flow &amp; preserve safe retry behavior.'
    )

    expect(inspectAuthoringRollout(rollout).prompt.text).toBe(
      'Design a four-state transfer flow & preserve safe retry behavior.'
    )
  })

  it('uses the original user prompt after host metadata, ignoring assistant delegation claims', () => {
    const inspection = inspectAuthoringRollout(
      message('user', '<environment_context>cwd</environment_context>Design a player.') +
        message('assistant', '<codex_delegation><input>Invented task</input></codex_delegation>')
    )

    expect(inspection.prompt.text).toBe('Design a player.')
    expect(inspection.prompt.sha256).toBe(inspection.execution.promptSha256)
  })

  it('decodes delegated XML entities once so literal entity text remains literal', () => {
    const inspection = inspectAuthoringRollout(
      createThreadOutput('Write &#38;lt; and &#x26;amp; as literal text.')
    )

    expect(inspection.prompt.text).toBe('Write &lt; and &amp; as literal text.')
    expect(inspection.prompt.sha256).toBe(inspection.execution.promptSha256)
  })
})
