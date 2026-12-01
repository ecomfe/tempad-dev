import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js'

import {
  CANVAS_READBACK_NOTICE,
  PENDING_CANVAS_NOTICE,
  jsonTextToolResult,
  measureCallToolResultBytes,
  MCP_TOOL_INLINE_BUDGET_BYTES
} from '@tempad-dev/shared'

/** Only the host-facing CLI projects the Hub's verified, frozen tool contract. */
export function publicToolReply(message: JSONRPCMessage): JSONRPCMessage {
  if (!('result' in message)) return message
  const { result } = message
  if (Array.isArray(result.tools)) {
    return {
      ...message,
      result: { ...result, tools: result.tools.map(({ outputSchema: _schema, ...tool }) => tool) }
    }
  }
  if (!Array.isArray(result.content)) return message
  const projected = jsonTextToolResult(result)
  if (measureCallToolResultBytes(projected) <= MCP_TOOL_INLINE_BUDGET_BYTES)
    return { ...message, result: projected }
  // An old Hub budgeted its original envelope. JSON string escaping may cost more.
  const notices = [CANVAS_READBACK_NOTICE, PENDING_CANVAS_NOTICE]
    .filter((text) =>
      projected.content.some((block) => block.type === 'text' && block.text === text)
    )
    .map((text) => ({ type: 'text', text }))
  return {
    ...message,
    result: {
      isError: true,
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            message:
              'Tool result exceeds the inline JSON budget. Narrow the read. If this was a write, read back the original target before continuing; do not replay it.'
          })
        },
        ...notices
      ]
    }
  }
}
