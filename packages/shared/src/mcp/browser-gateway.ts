import type { ZodObject, ZodRawShape, ZodType } from 'zod'

import { z } from 'zod'

import { MCP_FULL_HASH_PATTERN, MCP_HASH_PATTERN, MCP_MAX_ASSET_BYTES } from './constants'
import {
  DesignTaskSchema,
  DesignToolRouteSchema,
  FigmaSessionSchema,
  DesignActionSchema,
  DesignActionResultSchema,
  FeedbackDraftScopeSchema,
  FeedbackDraftSnapshotSchema,
  FeedbackDraftRequestSchema
} from './design-task'
import { TempadMcpErrorPayloadSchema } from './errors'
import { hasToolResultOutcome, TOOL_RESULT_OUTCOME_ERROR } from './tool-result'

export const TEMPAD_MCP_BROWSER_SOURCE = 'tempad-dev:mcp'
export const TEMPAD_MCP_BROWSER_PROTOCOL_VERSION = 13
export const TEMPAD_MCP_SESSION_PORT_NAME = 'tempad-mcp-session'
export const TEMPAD_MCP_FIGMA_ORIGIN = 'https://www.figma.com'

const MCP_MAX_ASSET_BASE64_LENGTH = 4 * Math.ceil(MCP_MAX_ASSET_BYTES / 3)

const MessageBaseSchema = z
  .object({
    source: z.literal(TEMPAD_MCP_BROWSER_SOURCE),
    version: z.literal(TEMPAD_MCP_BROWSER_PROTOCOL_VERSION)
  })
  .strict()

const PageMessageBaseSchema = MessageBaseSchema.extend({
  sessionId: z.string().min(1)
}).strict()

function messageSchema<
  BaseShape extends ZodRawShape,
  const Type extends string,
  Shape extends ZodRawShape
>(base: ZodObject<BaseShape>, type: Type, shape: Shape) {
  return base
    .extend({
      type: z.literal(type),
      ...shape
    })
    .strict()
}

const AssetMetadataSchema = z
  .object({
    height: z.number().int().positive().optional(),
    themeable: z.boolean().optional(),
    width: z.number().int().positive().optional()
  })
  .strict()

const AssetUploadPayloadSchema = z
  .object({
    base64: z.string().min(1).max(MCP_MAX_ASSET_BASE64_LENGTH),
    hash: z.string().regex(MCP_FULL_HASH_PATTERN),
    metadata: AssetMetadataSchema.optional(),
    mimeType: z.string().min(1)
  })
  .strict()

const AssetDownloadPayloadSchema = z
  .object({
    hash: z.string().regex(MCP_HASH_PATTERN)
  })
  .strict()

const AssetDownloadResultPayloadSchema = z
  .object({
    base64: z.string().min(1).max(MCP_MAX_ASSET_BASE64_LENGTH),
    mimeType: z.string().min(1),
    size: z.number().int().nonnegative().max(MCP_MAX_ASSET_BYTES)
  })
  .strict()

const PageEnableMessageSchema = messageSchema(PageMessageBaseSchema, 'mcp.enable', {
  reviewTask: DesignTaskSchema.optional(),
  reviewTasks: z.array(DesignTaskSchema).optional(),
  document: FigmaSessionSchema.omit({ sessionId: true, tabId: true, documentId: true }).optional()
})

const PageSessionInfoMessageSchema = messageSchema(PageMessageBaseSchema, 'mcp.sessionInfo', {
  document: FigmaSessionSchema.omit({ sessionId: true, tabId: true, documentId: true })
})

const PageDesignActionMessageSchema = messageSchema(PageMessageBaseSchema, 'mcp.designAction', {
  action: DesignActionSchema,
  draftScope: FeedbackDraftScopeSchema.optional()
})

const PageFeedbackDraftsMessageSchema = messageSchema(PageMessageBaseSchema, 'mcp.feedbackDrafts', {
  requestId: z.string().uuid(),
  request: FeedbackDraftRequestSchema
})

const PageDisableMessageSchema = messageSchema(PageMessageBaseSchema, 'mcp.disable', {})
const PageActivateSessionMessageSchema = messageSchema(
  PageMessageBaseSchema,
  'mcp.activateSession',
  {}
)

const PageToolResultMessageSchema = messageSchema(PageMessageBaseSchema, 'mcp.toolResult', {
  callId: z.string().min(1),
  error: TempadMcpErrorPayloadSchema.optional(),
  payload: z.unknown().optional()
})

const PageAssetUploadMessageSchema = messageSchema(PageMessageBaseSchema, 'mcp.uploadAsset', {
  payload: AssetUploadPayloadSchema,
  requestId: z.string().min(1)
})

const PageAssetDownloadMessageSchema = messageSchema(PageMessageBaseSchema, 'mcp.downloadAsset', {
  payload: AssetDownloadPayloadSchema,
  requestId: z.string().min(1)
})

export const PageToBridgeMessageSchema = z
  .discriminatedUnion('type', [
    PageDesignActionMessageSchema,
    PageFeedbackDraftsMessageSchema,
    PageEnableMessageSchema,
    PageDisableMessageSchema,
    PageActivateSessionMessageSchema,
    PageSessionInfoMessageSchema,
    PageToolResultMessageSchema,
    PageAssetUploadMessageSchema,
    PageAssetDownloadMessageSchema
  ])
  .refine((message) => message.type !== 'mcp.toolResult' || hasToolResultOutcome(message), {
    message: TOOL_RESULT_OUTCOME_ERROR
  })

const McpBrowserStateStatusSchema = z.enum(['disabled', 'connecting', 'connected', 'error'])

export const McpBrowserStatePayloadSchema = z
  .object({
    activeSessionId: z.string().nullable(),
    gatewayId: z.string().nullable().optional(),
    assetServerUrl: z.string().nullable().optional(),
    errorMessage: z.string().nullable(),
    sessionCount: z.number().nonnegative(),
    sessionId: z.string(),
    status: McpBrowserStateStatusSchema
  })
  .strict()

const BridgeStateMessageSchema = messageSchema(MessageBaseSchema, 'mcp.state', {
  payload: McpBrowserStatePayloadSchema
})

const BridgeToolCallMessageSchema = messageSchema(MessageBaseSchema, 'mcp.toolCall', {
  callId: z.string().min(1),
  route: DesignToolRouteSchema.optional(),
  payload: z
    .object({
      args: z.unknown().optional(),
      name: z.string()
    })
    .strict()
})

const BridgeDesignActionResultMessageSchema = messageSchema(
  MessageBaseSchema,
  'mcp.designActionResult',
  {
    result: DesignActionResultSchema
  }
)

const BridgeReviewClosedMessageSchema = messageSchema(MessageBaseSchema, 'mcp.designReviewClosed', {
  taskId: z.string().min(1),
  fileKey: z.string().min(1)
})

const BridgeDesignTaskMessageSchema = messageSchema(MessageBaseSchema, 'mcp.designTaskState', {
  gatewayId: z.string().min(1),
  peerIds: z.array(z.string().min(1)).optional(),
  task: DesignTaskSchema
})

const BridgeFeedbackDraftsResultMessageSchema = messageSchema(
  MessageBaseSchema,
  'mcp.feedbackDraftsResult',
  {
    requestId: z.string().uuid(),
    sessionId: z.string().min(1),
    payload: FeedbackDraftSnapshotSchema.optional(),
    error: TempadMcpErrorPayloadSchema.optional()
  }
)

const BridgeAssetUploadResultMessageSchema = messageSchema(
  MessageBaseSchema,
  'mcp.assetUploadResult',
  {
    error: TempadMcpErrorPayloadSchema.optional(),
    requestId: z.string().min(1),
    sessionId: z.string().min(1)
  }
)

const BridgeAssetDownloadResultMessageSchema = messageSchema(
  MessageBaseSchema,
  'mcp.assetDownloadResult',
  {
    error: TempadMcpErrorPayloadSchema.optional(),
    payload: AssetDownloadResultPayloadSchema.optional(),
    requestId: z.string().min(1),
    sessionId: z.string().min(1)
  }
)

export const BridgeToPageMessageSchema = z
  .discriminatedUnion('type', [
    BridgeDesignActionResultMessageSchema,
    BridgeReviewClosedMessageSchema,
    BridgeFeedbackDraftsResultMessageSchema,
    BridgeStateMessageSchema,
    BridgeToolCallMessageSchema,
    BridgeDesignTaskMessageSchema,
    BridgeAssetUploadResultMessageSchema,
    BridgeAssetDownloadResultMessageSchema
  ])
  .refine(
    (message) =>
      (message.type !== 'mcp.assetDownloadResult' && message.type !== 'mcp.feedbackDraftsResult') ||
      hasToolResultOutcome(message),
    {
      message: 'Asset download or feedback draft result requires exactly one of payload or error.'
    }
  )

export type PageToBridgeMessage = z.infer<typeof PageToBridgeMessageSchema>
export type McpBrowserStatePayload = z.infer<typeof McpBrowserStatePayloadSchema>
export type BridgeToPageMessage = z.infer<typeof BridgeToPageMessageSchema>

function createParser<T>(schema: ZodType<T>): (data: unknown) => T | null {
  return (data) => {
    const result = schema.safeParse(data)
    return result.success ? result.data : null
  }
}

export const parsePageToBridgeMessage = createParser(PageToBridgeMessageSchema)

export const parseBridgeToPageMessage = createParser(BridgeToPageMessageSchema)
