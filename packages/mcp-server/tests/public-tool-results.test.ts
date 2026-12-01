import type { Result } from '@modelcontextprotocol/sdk/types.js'

import { CANVAS_READBACK_NOTICE, MCP_TOOL_INLINE_BUDGET_BYTES } from '@tempad-dev/shared'
import { expect, it } from 'vitest'

import { publicToolReply } from '../src/public-tool-results'

const reply = (result: Result) => publicToolReply({ jsonrpc: '2.0', id: 0, result })
it('projects the public catalog without mutating the Hub contract', () => {
  const tool = { name: 'read', inputSchema: { type: 'object' }, outputSchema: { type: 'object' } }
  expect(reply({ tools: [tool], nextCursor: 'page' })).toMatchObject({
    result: { tools: [{ name: 'read', inputSchema: tool.inputSchema }], nextCursor: 'page' }
  })
  expect(reply({ tools: [tool] })).not.toHaveProperty('result.tools.0.outputSchema')
  expect(tool.outputSchema).toBeDefined()
})
it('returns one complete payload and keeps notices, links and recovery metadata', () => {
  const payload = { code: '"\\n', values: [0, null] }
  const text = JSON.stringify(payload)
  const notice = { type: 'text', text: CANVAS_READBACK_NOTICE }
  const link = { type: 'resource_link', uri: 'https://example.org/a.png', name: 'PNG' }
  const _meta = { code: 'RECOVER' }
  expect(
    reply({
      isError: true,
      _meta,
      structuredContent: payload,
      content: [notice, { type: 'text', text: 'Legacy summary' }, link, { type: 'text', text }]
    })
  ).toEqual({
    jsonrpc: '2.0',
    id: 0,
    result: { isError: true, _meta, content: [{ type: 'text', text }, notice, link] }
  })
  expect(reply({ structuredContent: payload, content: [] })).toMatchObject({
    result: { content: [{ type: 'text', text }] }
  })
})
it('keeps SDK errors readable and bounds escaped text from an older Hub', () => {
  expect(
    reply({ isError: true, content: [{ type: 'text', text: 'Invalid input' }] })
  ).toMatchObject({
    result: {
      isError: true,
      content: [{ type: 'text', text: JSON.stringify({ message: 'Invalid input' }) }]
    }
  })
  const notice = { type: 'text', text: CANVAS_READBACK_NOTICE }
  const result = reply({ structuredContent: { code: '"'.repeat(25000) }, content: [notice] })
  expect(result).toMatchObject({
    result: { isError: true, content: [{ text: expect.stringContaining('do not replay') }, notice] }
  })
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(MCP_TOOL_INLINE_BUDGET_BYTES)
})
it('passes through protocol errors, notifications and non-tool results', () => {
  const notification = { jsonrpc: '2.0' as const, method: 'notifications/progress' }
  expect(publicToolReply(notification)).toBe(notification)
  const error = { jsonrpc: '2.0' as const, id: 0, error: { code: -32000, message: 'Unavailable' } }
  expect(publicToolReply(error)).toBe(error)
  expect(reply({ resources: [] })).toMatchObject({ result: { resources: [] } })
})
