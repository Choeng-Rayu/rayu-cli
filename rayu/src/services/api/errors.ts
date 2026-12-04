import {
  APIConnectionError,
  APIConnectionTimeoutError,
  APIError,
} from '@anthropic-ai/sdk/index.js'
import type {
  BetaMessage,
  BetaStopReason,
} from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import { AFK_MODE_BETA_HEADER } from 'src/constants/betas.js'
import type { SDKAssistantMessageError } from 'src/entrypoints/agentSdkTypes.js'
import type {
  AssistantMessage,
  Message,
  UserMessage,
} from 'src/types/message.js'
import {
  getAnthropicApiKeyWithSource,
  getClaudeAIOAuthTokens,
  getOauthAccountInfo,
  isClaudeAISubscriber,
  isUsing3PServices,
} from 'src/utils/auth.js'
import {
  createAssistantAPIErrorMessage,
  NO_RESPONSE_REQUESTED,
} from 'src/utils/messages.js'
import {
  getDefaultMainLoopModelSetting,
} from 'src/utils/model/model.js'
import { getModelStrings } from 'src/utils/model/modelStrings.js'
import { getAPIProvider, isRayuNonAnthropicActive } from 'src/utils/model/providers.js'
import { getActiveProvider } from 'src/utils/rayuConfig.js'
import {
  getRayuDashboardUrl,
  getRayuPlansUrl,
  getRayuWebBaseUrl,
} from 'src/services/rayuAuth/rayuSession.js'
import { getIsNonInteractiveSession } from '../../bootstrap/state.js'
import {
  API_PDF_MAX_PAGES,
  PDF_TARGET_RAW_SIZE,
} from '../../constants/apiLimits.js'
import { isEnvTruthy } from '../../utils/envUtils.js'
import { formatFileSize } from '../../utils/format.js'
import { ImageResizeError } from '../../utils/imageResizer.js'
import { ImageSizeError } from '../../utils/imageValidation.js'
import stripAnsi from 'strip-ansi'
import { estimateMediaBytes } from '../../utils/mediaBytes.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../analytics/index.js'
import {
  type ClaudeAILimits,
  getRateLimitErrorMessage,
  type OverageDisabledReason,
} from '../claudeAiLimits.js'
import { shouldProcessRateLimits } from '../rateLimitMocking.js' // Used for /mock-limits command
import { extractConnectionErrorDetails, formatAPIError } from './errorUtils.js'

export const API_ERROR_MESSAGE_PREFIX = 'API Error'

export function startsWithApiErrorPrefix(text: string): boolean {
  return text.startsWith(API_ERROR_MESSAGE_PREFIX)
}
export const PROMPT_TOO_LONG_ERROR_MESSAGE = 'Prompt is too long'

export function isPromptTooLongMessage(msg: AssistantMessage): boolean {
  if (!msg.isApiErrorMessage) {
    return false
  }
  const content = msg.message.content
  if (!Array.isArray(content)) {
    return false
  }
  return content.some(
    block =>
      block.type === 'text' &&
      block.text.startsWith(PROMPT_TOO_LONG_ERROR_MESSAGE),
  )
}

/**
 * Parse actual/limit token counts from a raw prompt-too-long API error
 * message like "prompt is too long: 137500 tokens > 135000 maximum".
 * The raw string may be wrapped in SDK prefixes or JSON envelopes, or
 * have different casing (Vertex), so this is intentionally lenient.
 */
export function parsePromptTooLongTokenCounts(rawMessage: string): {
  actualTokens: number | undefined
  limitTokens: number | undefined
} {
  const match = rawMessage.match(
    /prompt is too long[^0-9]*(\d+)\s*tokens?\s*>\s*(\d+)/i,
  )
  return {
    actualTokens: match ? parseInt(match[1]!, 10) : undefined,
    limitTokens: match ? parseInt(match[2]!, 10) : undefined,
  }
}

/**
 * Returns how many tokens over the limit a prompt-too-long error reports,
 * or undefined if the message isn't PTL or its errorDetails are unparseable.
 * Reactive compact uses this gap to jump past multiple groups in one retry
 * instead of peeling one-at-a-time.
 */
export function getPromptTooLongTokenGap(
  msg: AssistantMessage,
): number | undefined {
  if (!isPromptTooLongMessage(msg) || !msg.errorDetails) {
    return undefined
  }
  const { actualTokens, limitTokens } = parsePromptTooLongTokenCounts(
    msg.errorDetails,
  )
  if (actualTokens === undefined || limitTokens === undefined) {
    return undefined
  }
  const gap = actualTokens - limitTokens
  return gap > 0 ? gap : undefined
}

/**
 * Is this raw API error text a media-size rejection that stripImagesFromMessages
 * can fix? Reactive compact's summarize retry uses this to decide whether to
 * strip and retry (media error) or bail (anything else).
 *
 * Patterns MUST stay in sync with the getAssistantMessageFromError branches
 * that populate errorDetails (~L523 PDF, ~L560 image, ~L573 many-image) and
 * the classifyAPIError branches (~L929-946). The closed loop: errorDetails is
 * only set after those branches already matched these same substrings, so
 * isMediaSizeError(errorDetails) is tautologically true for that path. API
 * wording drift causes graceful degradation (errorDetails stays undefined,
 * caller short-circuits), not a false negative.
 */
export function isMediaSizeError(raw: string): boolean {
  return (
    (raw.includes('image exceeds') && raw.includes('maximum')) ||
    (raw.includes('image dimensions exceed') && raw.includes('many-image')) ||
    /maximum of \d+ PDF pages/.test(raw)
  )
}

/**
 * True when the provider rejected the request because the SELECTED MODEL has no
 * vision capability at all — as opposed to the image being too large, too many,
 * or malformed (those are `isMediaSizeError`).
 *
 * This is a PROVIDER capability limit, not a Rayu bug: text-only models such as
 * DeepSeek's chat models, most Llama/Qwen text checkpoints and many local
 * endpoints reject any request whose content carries an image block. Each wire
 * format words it differently, so match on the stable phrase fragments rather
 * than one provider's exact sentence:
 *
 *   Anthropic Messages (DeepSeek's compatible API, rayu-hosted):
 *     400 {"type":"error","error":{"type":"invalid_request_error",
 *          "message":"this model does not support image input (ref: …)"}}
 *   OpenAI Chat (NVIDIA / OpenRouter / local):
 *     400 "… does not support image input" / "model does not support images"
 *     400 "Invalid content type. image_url is only supported by certain models"
 *     400 "This model does not support vision" / "vision is not supported"
 *
 * Status is deliberately NOT constrained to 400: some OpenAI-compatible
 * endpoints answer 422, and the adapters translate upstream errors into an
 * APIError whose status is whatever the upstream sent.
 */
export function isModelImageUnsupportedError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const raw = error.message ?? ''
  if (!raw) return false
  const msg = raw.toLowerCase()
  // "image input" / "images" / "vision" declared unsupported.
  if (
    /(does not|doesn't|don't|not) support(?:ed|s)? (?:any )?(?:image|images|image input|image_url|vision|multimodal)/.test(
      msg,
    ) ||
    /(?:image|images|image_url|vision|multimodal)(?: input)? (?:is |are )?not supported/.test(
      msg,
    ) ||
    // OpenAI-style: the content type itself is rejected for this model.
    (msg.includes('image_url') && msg.includes('only supported by')) ||
    (msg.includes('invalid content type') && msg.includes('image'))
  ) {
    return true
  }
  return false
}

/**
 * Message-level predicate: is this assistant message a media-size rejection?
 * Parallel to isPromptTooLongMessage. Checks errorDetails (the raw API error
 * string populated by the getAssistantMessageFromError branches at ~L523/560/573)
 * rather than content text, since media errors have per-variant content strings.
 */
export function isMediaSizeErrorMessage(msg: AssistantMessage): boolean {
  return (
    msg.isApiErrorMessage === true &&
    msg.errorDetails !== undefined &&
    isMediaSizeError(msg.errorDetails)
  )
}
export const CREDIT_BALANCE_TOO_LOW_ERROR_MESSAGE = 'Credit balance is too low'
export const INVALID_API_KEY_ERROR_MESSAGE =
  'No valid provider API key · Configure Rayu with /connect or ~/.rayu/providers.json'
export const INVALID_API_KEY_ERROR_MESSAGE_EXTERNAL =
  'Invalid provider API key · Update your Rayu provider configuration'
export const ORG_DISABLED_ERROR_MESSAGE_ENV_KEY_WITH_OAUTH =
  'Your RAYU_ANTHROPIC_API_KEY belongs to a disabled organization · Unset the environment variable to use your configured Rayu provider instead'
export const ORG_DISABLED_ERROR_MESSAGE_ENV_KEY =
  'Your RAYU_ANTHROPIC_API_KEY belongs to a disabled organization · Update or unset the environment variable'
export const TOKEN_REVOKED_ERROR_MESSAGE =
  'Provider token revoked · Update your Rayu provider configuration'
export const CCR_AUTH_ERROR_MESSAGE =
  'Authentication error · This may be a temporary network issue, please try again'
export const REPEATED_529_ERROR_MESSAGE = 'Repeated 529 Overloaded errors'
export const CUSTOM_OFF_SWITCH_MESSAGE =
  'Opus is experiencing high load, please use /model to switch to Sonnet'
export const API_TIMEOUT_ERROR_MESSAGE = 'Request timed out'

/**
 * True for @anthropic-ai/sdk's LOCAL "Streaming is required for operations that
 * may take longer than 10 minutes" guard (thrown by
 * `Anthropic.calculateNonstreamingTimeout`, see SDK_NONSTREAMING_MAX_TOKENS in
 * claude.ts). It never reaches the network, so it carries no status and is NOT
 * an APIError — matched on the message.
 */
export function isNonStreamingTokenGuardError(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message.includes('Streaming is required for operations that may take')
  )
}
export function getPdfTooLargeErrorMessage(): string {
  const limits = `max ${API_PDF_MAX_PAGES} pages, ${formatFileSize(PDF_TARGET_RAW_SIZE)}`
  return getIsNonInteractiveSession()
    ? `PDF too large (${limits}). Try reading the file a different way (e.g., extract text with pdftotext).`
    : `PDF too large (${limits}). Double press esc to go back and try again, or use pdftotext to convert to text first.`
}
export function getPdfPasswordProtectedErrorMessage(): string {
  return getIsNonInteractiveSession()
    ? 'PDF is password protected. Try using a CLI tool to extract or convert the PDF.'
    : 'PDF is password protected. Please double press esc to edit your message and try again.'
}
export function getPdfInvalidErrorMessage(): string {
  return getIsNonInteractiveSession()
    ? 'The PDF file was not valid. Try converting it to text first (e.g., pdftotext).'
    : 'The PDF file was not valid. Double press esc to go back and try again with a different file.'
}
export function getImageTooLargeErrorMessage(): string {
  return getIsNonInteractiveSession()
    ? 'Image was too large. Try resizing the image or using a different approach.'
    : 'Image was too large. Double press esc to go back and try again with a smaller image.'
}
export function getRequestTooLargeErrorMessage(): string {
  const limits = `max ${formatFileSize(PDF_TARGET_RAW_SIZE)}`
  return getIsNonInteractiveSession()
    ? `Request too large (${limits}). Try with a smaller file.`
    : `Request too large (${limits}). Double press esc to go back and try with a smaller file.`
}

/**
 * User-facing text for a 413 caused by ACCUMULATED conversation media rather
 * than a single oversized upload.
 *
 * The generic getRequestTooLargeErrorMessage tells the user to "try with a
 * smaller file" — the PDF-upload copy. But a long session heavy in pasted
 * images 413s with no file in the failing turn at all (the images are spread
 * through prior history), so that advice is actively misleading: the user sent
 * no file to shrink. Say what actually happened and point at the real levers.
 * MEDIA_COMPACT_BUDGET_BYTES normally sheds this proactively; this message is
 * the fallback for when the body still crosses the server cap (e.g. auto-compact
 * disabled, or a gateway cap below the budget).
 */
export function getRequestTooLargeContextMessage(): string {
  return getIsNonInteractiveSession()
    ? 'Request too large: this conversation\u2019s accumulated images and attachments exceed the request size limit. Start a new session, or remove earlier images.'
    : 'Request too large: this conversation\u2019s accumulated images and attachments exceed the request size limit. Run /compact to summarize and drop old images from context, or /clear to start fresh.'
}

/**
 * User-facing text for a 413 whose body is mostly TEXT (long history, large
 * tool outputs) rather than media. Media-shedding cannot fix this; only
 * summarizing or starting fresh can.
 */
export function getConversationTooLargeMessage(): string {
  return getIsNonInteractiveSession()
    ? 'Request too large: this conversation\u2019s history exceeds the request size limit. Start a new session.'
    : 'Request too large: this conversation\u2019s history exceeds the request size limit. Run /compact to summarize it, or /clear to start fresh.'
}

/**
 * User-facing text for "this model has no vision capability".
 *
 * Two things the user MUST be told, because neither is obvious from the raw
 * upstream 400:
 *   1. It is the MODEL's limitation, not a Rayu failure — switching models fixes
 *      it. (DeepSeek's chat models are the common case.)
 *   2. The image is now IN the conversation history, so every following request
 *      to the same model fails the same way until it is removed. Without a
 *      recovery hint the session looks permanently broken.
 */
export function getModelImageUnsupportedErrorMessage(model: string): string {
  const switchCmd = getIsNonInteractiveSession() ? '--model' : '/model'
  const recovery = getIsNonInteractiveSession()
    ? 'Re-run without the image, or pick a vision-capable model.'
    : 'Double press esc to remove the image from your message, run /compact to drop older images from context, or switch models.'
  return `🖼️ The model "${model}" cannot accept images — it is a text-only model, so the provider rejected the request. This is a limitation of the model, not of Rayu. Run ${switchCmd} to switch to a vision-capable model, or send text only. ${recovery}`
}
export const OAUTH_ORG_NOT_ALLOWED_ERROR_MESSAGE =
  'Your configured provider account does not have access to Rayu.'

export function getTokenRevokedErrorMessage(): string {
  return getIsNonInteractiveSession()
    ? 'Your provider credentials are not valid. Update your Rayu provider configuration or contact your administrator.'
    : TOKEN_REVOKED_ERROR_MESSAGE
}

export function getOauthOrgNotAllowedErrorMessage(): string {
  return getIsNonInteractiveSession()
    ? 'Your organization does not have access to Claude. Please login again or contact your administrator.'
    : OAUTH_ORG_NOT_ALLOWED_ERROR_MESSAGE
}

/**
 * Check if we're in CCR (RAYU Remote) mode.
 * In CCR mode, auth is handled via JWTs provided by the infrastructure,
 * not via /login. Transient auth errors should suggest retrying, not logging in.
 */
function isCCRMode(): boolean {
  return isEnvTruthy(process.env.CLAUDE_CODE_REMOTE)
}

// Temp helper to log tool_use/tool_result mismatch errors
function logToolUseToolResultMismatch(
  toolUseId: string,
  messages: Message[],
  messagesForAPI: (UserMessage | AssistantMessage)[],
): void {
  try {
    // Find tool_use in normalized messages
    let normalizedIndex = -1
    for (let i = 0; i < messagesForAPI.length; i++) {
      const msg = messagesForAPI[i]
      if (!msg) continue
      const content = msg.message.content
      if (Array.isArray(content)) {
        for (const block of content) {
          if (
            block.type === 'tool_use' &&
            'id' in block &&
            block.id === toolUseId
          ) {
            normalizedIndex = i
            break
          }
        }
      }
      if (normalizedIndex !== -1) break
    }

    // Find tool_use in original messages
    let originalIndex = -1
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i]
      if (!msg) continue
      if (msg.type === 'assistant' && 'message' in msg) {
        const content = msg.message.content
        if (Array.isArray(content)) {
          for (const block of content) {
            if (
              block.type === 'tool_use' &&
              'id' in block &&
              block.id === toolUseId
            ) {
              originalIndex = i
              break
            }
          }
        }
      }
      if (originalIndex !== -1) break
    }

    // Build normalized sequence
    const normalizedSeq: string[] = []
    for (let i = normalizedIndex + 1; i < messagesForAPI.length; i++) {
      const msg = messagesForAPI[i]
      if (!msg) continue
      const content = msg.message.content
      if (Array.isArray(content)) {
        for (const block of content) {
          const role = msg.message.role
          if (block.type === 'tool_use' && 'id' in block) {
            normalizedSeq.push(`${role}:tool_use:${block.id}`)
          } else if (block.type === 'tool_result' && 'tool_use_id' in block) {
            normalizedSeq.push(`${role}:tool_result:${block.tool_use_id}`)
          } else if (block.type === 'text') {
            normalizedSeq.push(`${role}:text`)
          } else if (block.type === 'thinking') {
            normalizedSeq.push(`${role}:thinking`)
          } else if (block.type === 'image') {
            normalizedSeq.push(`${role}:image`)
          } else {
            normalizedSeq.push(`${role}:${block.type}`)
          }
        }
      } else if (typeof content === 'string') {
        normalizedSeq.push(`${msg.message.role}:string_content`)
      }
    }

    // Build pre-normalized sequence
    const preNormalizedSeq: string[] = []
    for (let i = originalIndex + 1; i < messages.length; i++) {
      const msg = messages[i]
      if (!msg) continue

      switch (msg.type) {
        case 'user':
        case 'assistant': {
          if ('message' in msg) {
            const content = msg.message.content
            if (Array.isArray(content)) {
              for (const block of content) {
                const role = msg.message.role
                if (block.type === 'tool_use' && 'id' in block) {
                  preNormalizedSeq.push(`${role}:tool_use:${block.id}`)
                } else if (
                  block.type === 'tool_result' &&
                  'tool_use_id' in block
                ) {
                  preNormalizedSeq.push(
                    `${role}:tool_result:${block.tool_use_id}`,
                  )
                } else if (block.type === 'text') {
                  preNormalizedSeq.push(`${role}:text`)
                } else if (block.type === 'thinking') {
                  preNormalizedSeq.push(`${role}:thinking`)
                } else if (block.type === 'image') {
                  preNormalizedSeq.push(`${role}:image`)
                } else {
                  preNormalizedSeq.push(`${role}:${block.type}`)
                }
              }
            } else if (typeof content === 'string') {
              preNormalizedSeq.push(`${msg.message.role}:string_content`)
            }
          }
          break
        }
        case 'attachment':
          if ('attachment' in msg) {
            preNormalizedSeq.push(`attachment:${msg.attachment.type}`)
          }
          break
        case 'system':
          if ('subtype' in msg) {
            preNormalizedSeq.push(`system:${msg.subtype}`)
          }
          break
        case 'progress':
          if (
            'progress' in msg &&
            msg.progress &&
            typeof msg.progress === 'object' &&
            'type' in msg.progress
          ) {
            preNormalizedSeq.push(`progress:${msg.progress.type ?? 'unknown'}`)
          } else {
            preNormalizedSeq.push('progress:unknown')
          }
          break
      }
    }

    // Log to Statsig
    logEvent('tengu_tool_use_tool_result_mismatch_error', {
      toolUseId:
        toolUseId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      normalizedSequence: normalizedSeq.join(
        ', ',
      ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      preNormalizedSequence: preNormalizedSeq.join(
        ', ',
      ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      normalizedMessageCount: messagesForAPI.length,
      originalMessageCount: messages.length,
      normalizedToolUseIndex: normalizedIndex,
      originalToolUseIndex: originalIndex,
    })
  } catch (_) {
    // Ignore errors in debug logging
  }
}

/**
 * Type guard to check if a value is a valid Message response from the API
 */
export function isValidAPIMessage(value: unknown): value is BetaMessage {
  return (
    typeof value === 'object' &&
    value !== null &&
    'content' in value &&
    'model' in value &&
    'usage' in value &&
    Array.isArray((value as BetaMessage).content) &&
    typeof (value as BetaMessage).model === 'string' &&
    typeof (value as BetaMessage).usage === 'object'
  )
}

/** Lower-level error that AWS can return. */
type AmazonError = {
  Output?: {
    __type?: string
  }
  Version?: string
}

/**
 * Given a response that doesn't look quite right, see if it contains any known error types we can extract.
 */
export function extractUnknownErrorFormat(value: unknown): string | undefined {
  // Check if value is a valid object first
  if (!value || typeof value !== 'object') {
    return undefined
  }

  // Amazon Bedrock routing errors
  if ((value as AmazonError).Output?.__type) {
    return (value as AmazonError).Output!.__type
  }

  return undefined
}

/**
 * Reserve-denial reasons the Rayu gateway reports that are TRANSIENT — they
 * clear on their own in seconds/minutes and say nothing about the user's credit
 * balance.
 *
 * The gateway prefixes EVERY reserve denial with "credit limit reached: " (see
 * its reserveScript reasons: "concurrency" | "requests" | "period_limit"), so a
 * user who merely had too many requests in flight — trivially reached, since one
 * turn can fan out to subagents, side queries and quota checks concurrently, and
 * maxConcurrentStreams defaults to 3 — was shown "💳 You've reached your plan's
 * credit limit for this billing period" with a reset ETA taken from the BILLING
 * period ("in about 26 days"), while /usage showed 50% of credits unused.
 */
const RAYU_TRANSIENT_LIMIT_REASONS = new Set(['concurrency', 'requests'])

/**
 * Gateway 503 reasons for its OWN momentary capacity (ingress, priority slots,
 * body/audio slots, limiter outage, global in-flight valve).
 */
const RAYU_GATEWAY_CAPACITY_REASONS = new Set([
  'gateway_capacity',
  'ingress_capacity',
  'priority_capacity',
  'control_capacity',
  'body_capacity',
  'audio_capacity',
  'limiter_unavailable',
])

/**
 * True when the gateway refused the request because of ITS OWN capacity
 * (`error.type: "gateway_capacity"`, or a 503 with one of the capacity reasons),
 * as opposed to a provider outage or the customer's plan limit. Nothing was
 * charged and a retry shortly succeeds.
 */
export function isRayuGatewayCapacityError(error: unknown): boolean {
  if (!(error instanceof APIError)) return false
  const body = (error as { error?: unknown }).error
  if (!body || typeof body !== 'object') return false
  const nested = (body as { error?: unknown }).error
  const nestedType =
    nested && typeof nested === 'object' ? (nested as { type?: unknown }).type : undefined
  if ((body as { type?: unknown }).type === 'gateway_capacity' || nestedType === 'gateway_capacity') {
    return true
  }
  if (error.status !== 503) return false
  const reason = rayuLimitReason(error)
  return reason !== undefined && RAYU_GATEWAY_CAPACITY_REASONS.has(reason)
}

/**
 * The gateway's machine-readable denial reason, from the most reliable source
 * available: the X-Rayu-Limit header, then the parsed body's `reason`, then the
 * "credit limit reached: <reason>" suffix in the composed message.
 *
 * Exported because the rate-limit UI needs to name WHICH window was hit
 * (`weekly_limit` vs `session_window_limit`), and re-deriving that from the
 * message here would be a second, divergent parser.
 */
export function rayuLimitReason(error: APIError): string | undefined {
  const header = error.headers?.get?.('x-rayu-limit')
  if (header) return String(header)
  const body = (error as { error?: unknown }).error
  if (body && typeof body === 'object' && 'reason' in body) {
    const reason = String((body as { reason?: unknown }).reason ?? '')
    if (reason) return reason
  }
  const suffix = (error.message ?? '').match(
    /credit limit reached:\s*([a-z_]+)/i,
  )
  return suffix?.[1]
}

/**
 * True when the request was refused because too many of this user's requests
 * were already in flight (or they tripped the short-window request cap). NOT a
 * billing state: waiting a moment and retrying succeeds.
 */
export function isRayuConcurrencyLimitError(error: unknown): boolean {
  if (!(error instanceof APIError) || error.status !== 429) return false
  const reason = rayuLimitReason(error)
  return reason !== undefined && RAYU_TRANSIENT_LIMIT_REASONS.has(reason)
}

/**
 * True for a Rayu-hosted credit / period limit denial (gateway 429 with
 * reason:"period_limit"). This is a TERMINAL billing state for the current
 * billing period: the credit balance does not refill by retrying — the user
 * must renew/upgrade their plan or buy more credits, or wait for the period to
 * reset. The gateway sets Retry-After to seconds-until-period-reset (which can
 * be weeks away), so the generic 429 retry path would otherwise sleep for that
 * whole duration up to maxRetries times ("Retrying in 2452241 seconds…").
 *
 * Detected structurally via the parsed body `reason` (survives the OpenAI→
 * Anthropic error translation as APIError.error), with a message-string
 * fallback so a wording/shape change still classifies correctly.
 */
export function isRayuCreditLimitError(error: unknown): boolean {
  if (!(error instanceof APIError) || error.status !== 429) {
    return false
  }
  // A transient reason is never a credit limit, whatever the message says. This
  // check must come FIRST: the gateway's message for those reasons still starts
  // with "credit limit reached", which the fallbacks below would match.
  const reason = rayuLimitReason(error)
  if (reason !== undefined) {
    if (RAYU_TRANSIENT_LIMIT_REASONS.has(reason)) return false
    if (reason === 'period_limit') return true
  }
  const body = (error as { error?: unknown }).error
  if (body && typeof body === 'object') {
    // Fallback: the nested provider error body { error: { message } }.
    const nested = (body as { error?: unknown }).error
    if (nested && typeof nested === 'object' && 'message' in nested) {
      const nestedMsg = String((nested as { message?: unknown }).message ?? '')
      if (/credit limit reached|period_limit/i.test(nestedMsg)) return true
    }
  }
  // Last resort: the composed error message (SDK embeds the JSON body here).
  return /credit limit reached|period_limit/i.test(error.message ?? '')
}

/**
 * True for the gateway's per-day TURN cap block (429) — distinct from the
 * credit/period limit above. The gateway marks it with `X-Rayu-Limit:
 * daily_turn_limit` and a body `reason: "daily_turn_limit"`. This is TERMINAL
 * for the rest of the UTC day: retrying it cannot succeed and only amplifies
 * load, so withRetry bails immediately instead of the up-to-10× retry loop.
 */
export function isRayuDailyTurnLimitError(error: unknown): boolean {
  if (!(error instanceof APIError) || error.status !== 429) {
    return false
  }
  // Primary: the gateway's intentional-limit header.
  const limitHeader = error.headers?.get?.('x-rayu-limit')
  if (String(limitHeader ?? '') === 'daily_turn_limit') {
    return true
  }
  // Secondary: the machine-readable body discriminator.
  const body = (error as { error?: unknown }).error
  if (body && typeof body === 'object') {
    if (
      'reason' in body &&
      String((body as { reason?: unknown }).reason ?? '') === 'daily_turn_limit'
    ) {
      return true
    }
  }
  // Last resort: the composed error message.
  return /daily[ _]turn[ _]limit/i.test(error.message ?? '')
}

/**
 * The gateway's PACING-window denials: `weekly_limit` and `session_window_limit`.
 *
 * A distinct state from BOTH of its neighbours, and the difference drives entirely
 * different advice:
 *
 *  - NOT `period_limit` (see `isRayuCreditLimitError`): the customer has credit
 *    left. Telling them to buy more would be the same misdirection that file was
 *    written to prevent.
 *  - NOT the daily TURN cap: this counts CREDITS and its window rolls on a clock
 *    measured in hours (session) or days (week), not at 00:00 UTC.
 *
 * Like the turn cap it is terminal for the current window, so `withRetry` bails
 * rather than sleeping out an ETA that can be hours long.
 */
export const RAYU_WINDOW_LIMIT_REASONS = new Set([
  'weekly_limit',
  'session_window_limit',
])

/**
 * True when the request was refused by a pacing window.
 *
 * Detected structurally (header, then body `reason`) with a message fallback, the
 * same three-tier shape as the neighbouring predicates, so a wording change does
 * not silently reclassify it.
 */
export function isRayuWindowLimitError(error: unknown): boolean {
  if (!(error instanceof APIError) || error.status !== 429) {
    return false
  }
  const reason = rayuLimitReason(error)
  if (reason !== undefined) {
    return RAYU_WINDOW_LIMIT_REASONS.has(reason)
  }
  return /weekly_limit|session_window_limit/i.test(error.message ?? '')
}

/**
 * Whose limit a denial is: the caller's own, or their TEAM's.
 *
 * The gateway echoes `scope: "team"` on a team denial (and `"team"` on the team
 * credits view), because on a team the escape hatch is different: the pacing
 * switch is org-admin-only, so "turn on use all credits" is advice a member
 * cannot act on. Reading it here lets the UI say "ask your admin" instead.
 *
 * Defaults to `personal` when absent — the personal path is the one that has no
 * marker, so an unmarked denial is a personal one.
 */
export function getRayuLimitScope(error: unknown): 'personal' | 'team' {
  if (!(error instanceof APIError)) return 'personal'
  const body = (error as { error?: unknown }).error
  if (body && typeof body === 'object' && 'scope' in body) {
    if (String((body as { scope?: unknown }).scope ?? '') === 'team') return 'team'
  }
  return 'personal'
}

/**
 * Seconds until the credit period resets, from the gateway body (`resetSeconds`)
 * or the Retry-After header, whichever is present and positive. null if unknown.
 *
 * ONE reader serves all three intentional denials — `period_limit`, the daily
 * TURN cap, and the pacing windows — because the gateway puts the reset that is
 * correct for THAT denial into the same field. Only the meaning of "reset"
 * differs (period end / next UTC midnight / window roll), and phrasing it is the
 * caller's job. Keeping a single reader is what stops the three messages from
 * disagreeing about an ETA.
 */
export function getRayuResetSeconds(error: unknown): number | null {
  if (!(error instanceof APIError)) return null
  const body = (error as { error?: unknown }).error
  if (body && typeof body === 'object' && 'resetSeconds' in body) {
    const n = Number((body as { resetSeconds?: unknown }).resetSeconds)
    if (Number.isFinite(n) && n > 0) return n
  }
  const ra = error.headers?.get?.('retry-after')
  if (ra) {
    const n = parseInt(ra, 10)
    if (!isNaN(n) && n > 0) return n
  }
  return null
}

/** Human phrase like "in about 28 days" / "in about 5 hours" for a reset ETA. */
function formatCreditResetHint(seconds: number): string {
  const days = Math.round(seconds / 86400)
  if (days >= 1) return `in about ${days} day${days === 1 ? '' : 's'}`
  const hours = Math.round(seconds / 3600)
  if (hours >= 1) return `in about ${hours} hour${hours === 1 ? '' : 's'}`
  const mins = Math.max(1, Math.round(seconds / 60))
  return `in about ${mins} minute${mins === 1 ? '' : 's'}`
}

/** True when the active provider is Rayu-hosted, so branded/friendly errors
 * apply. BYO-key providers are intentionally EXCLUDED — they must keep seeing
 * their real upstream errors (a user's own key/quota problem is theirs to fix). */
function isRayuHostedActive(): boolean {
  try {
    return getActiveProvider()?.kind === 'rayu-hosted'
  } catch {
    return false
  }
}

/**
 * Case 1 — RAYU's OWN upstream LLM provider is unavailable / rate-limited /
 * subscription-gated. This is NOT the customer's fault and NOT their plan limit:
 * it's Rayu's provider account. The gateway sanitizes ANY hosted upstream failure
 * to a 5xx carrying error.type "provider_unavailable" (see
 * httpx.WriteProviderUnavailable) so the upstream's raw body — e.g. an Ollama
 * "this model requires a subscription … ollama.com/upgrade" 403 — NEVER reaches
 * the customer. Only meaningful on the rayu-hosted provider.
 */
export function isRayuHostedProviderUnavailable(error: unknown): boolean {
  if (!(error instanceof APIError) || !isRayuHostedActive()) return false
  // Do NOT match every 5xx: the gateway also uses 5xx for non-model failures
  // (entitlement lookup failed, gateway busy, billing config unavailable) whose
  // real message must reach the user instead of "The model is under high
  // volume." Only a provider_unavailable marker classifies as this family.
  // Belt-and-suspenders: match the stable marker wherever it survives the
  // OpenAI/Anthropic error translation (parsed body or composed message).
  const body = (error as { error?: unknown }).error
  // Cloudflare 5xx: when the gateway origin is down Cloudflare answers with its
  // own JSON (`cloudflare_error: true`). That raw body must never reach the
  // user — treat it the same as provider_unavailable.
  if (
    body &&
    typeof body === 'object' &&
    (body as { cloudflare_error?: unknown }).cloudflare_error === true
  ) {
    return true
  }
  if (body && typeof body === 'object') {
    if (String((body as { type?: unknown }).type ?? '') === 'provider_unavailable') return true
    const nested = (body as { error?: unknown }).error
    const nestedType =
      nested && typeof nested === 'object'
        ? String((nested as { type?: unknown }).type ?? '')
        : ''
    if (nestedType === 'provider_unavailable') return true
    // A failure AFTER the stream started arrives as an SSE `error` event, which
    // the SDK throws with NO status. The gateway types provider-side failures
    // `api_error`/`overloaded_error`; client-fixable ones (invalid_request_error)
    // keep their real message.
    if (
      error.status === undefined &&
      (nestedType === 'api_error' || nestedType === 'overloaded_error')
    ) {
      return true
    }
  }
  return /provider_unavailable/i.test(error.message ?? '')
}

/**
 * Upper bound on an admin-written hosted error message rendered to the customer.
 * Mirrors the backend's `hosted_models.error_message` cap; applied here too so a
 * malformed/hostile body can never blow up the terminal or the VS Code panel.
 */
const RAYU_CUSTOM_ERROR_MESSAGE_MAX = 300

/**
 * Make an admin-written hosted error message safe to render.
 *
 * The text is server-authored, but it still crosses the network into a terminal
 * (and into the VS Code panel's markdown renderer), so treat it as untrusted:
 * strip ANSI/ESC sequences (a stray cursor-movement escape would garble the TUI),
 * drop C0/C1 control characters, collapse all whitespace runs to one space, trim,
 * and cap the length at the backend's 300-character limit.
 */
function sanitizeRayuCustomErrorMessage(raw: string): string {
  return stripAnsi(raw)
    // C0 (except \t \n \r, handled by the whitespace collapse below) and C1.
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, RAYU_CUSTOM_ERROR_MESSAGE_MAX)
    .trim()
}

/**
 * Read the ADMIN-written customer message the gateway attaches to a hosted
 * model failure once every route has failed (`rayu_custom: true`). Returns the
 * raw message string, or null when the flag is absent.
 *
 * The SDK sets `APIError.error` to the WHOLE parsed response body, so the two
 * wire shapes surface as:
 *   Anthropic: { type: "error", error: { type, message, rayu_custom: true } }
 *              -> flag at `error.error.error.rayu_custom`
 *   OpenAI:    { error: { message, type, rayu_custom: true } }
 *              -> the adapter re-wraps the OpenAI body as an Anthropic APIError,
 *                 so the flag sits at `error.error.rayu_custom`
 */
function readRayuCustomErrorMessage(error: unknown): string | null {
  if (!(error instanceof APIError)) return null
  const body = (error as { error?: unknown }).error
  if (!body || typeof body !== 'object') return null
  // Candidates, most-specific first: the SDK body itself, its nested `error`
  // (both wire shapes), and one level deeper for a doubly-wrapped body.
  const candidates: unknown[] = [body]
  const nested = (body as { error?: unknown }).error
  if (nested && typeof nested === 'object') {
    candidates.push(nested)
    const nestedNested = (nested as { error?: unknown }).error
    if (nestedNested && typeof nestedNested === 'object') {
      candidates.push(nestedNested)
    }
  }
  for (const candidate of candidates) {
    const record = candidate as { rayu_custom?: unknown; message?: unknown }
    if (record.rayu_custom !== true) continue
    if (typeof record.message === 'string' && record.message.trim()) {
      return record.message
    }
  }
  return null
}

export function getAssistantMessageFromError(
  error: unknown,
  model: string,
  options?: {
    messages?: Message[]
    messagesForAPI?: (UserMessage | AssistantMessage)[]
  },
): AssistantMessage {
  // Check for SDK timeout errors
  if (
    error instanceof APIConnectionTimeoutError ||
    (error instanceof APIConnectionError &&
      error.message.toLowerCase().includes('timeout'))
  ) {
    return createAssistantAPIErrorMessage({
      content: API_TIMEOUT_ERROR_MESSAGE,
      error: 'unknown',
    })
  }

  // The Anthropic SDK's LOCAL non-streaming guard, not an upstream response:
  // `beta.messages.create` throws this before sending when the request is
  // non-streaming, `max_tokens` implies >10min of generation, and the client
  // carries no client-level `timeout`. Rayu only ever sends non-streaming as the
  // FALLBACK after a streaming attempt failed, so the raw SDK sentence
  // ("Streaming is required…") points the user at the wrong thing entirely — the
  // real problem is whatever broke the stream. claude.ts now caps max_tokens per
  // client so this cannot fire, but an out-of-date install (or a
  // caller-constructed SDK client) still can; say what actually happened.
  if (isNonStreamingTokenGuardError(error)) {
    return createAssistantAPIErrorMessage({
      content: `${API_ERROR_MESSAGE_PREFIX}: the streaming connection dropped and the non-streaming retry could not be sent (the SDK requires streaming for long responses). Please retry. If this keeps happening, run \`rayu update\` — and check \`which -a rayu\` for a second, older install shadowing the current one.`,
      error: 'unknown',
      errorDetails: error instanceof Error ? error.message : undefined,
    })
  }

  // --- Rayu-hosted: Rayu's own SERVICE/provider is unavailable ---------------  // Scoped via isRayuHostedActive() so BYO-key providers keep their real upstream
  // errors. Covers the whole "it's Rayu's side, not the customer's" family — NOT
  // the customer's plan limit (that's the credit-limit branch below). Two shapes:
  //   (a) we couldn't even reach Rayu (gateway/origin down, a Cloudflare 5xx
  //       before the origin, or a dropped connection) → an APIConnectionError
  //       with no HTTP status;
  //   (b) we reached Rayu and the body carries an admin-written customer message
  //       (`rayu_custom: true`, set once every route for the model failed); and
  //   (c) we reached Rayu but got a server error (5xx), including a gateway-
  //       sanitized provider_unavailable → a smaller model may route to a
  //       healthier upstream.
  // In every case we NEVER surface the raw upstream / Cloudflare body.
  if (isRayuHostedActive()) {
    const switchCmd = getIsNonInteractiveSession() ? '--model' : '/model'
    // (a) Couldn't reach Rayu at all. Timeouts are already handled by the
    // dedicated branch above, so exclude them here.
    if (
      error instanceof APIConnectionError &&
      !(error instanceof APIConnectionTimeoutError)
    ) {
      return createAssistantAPIErrorMessage({
        error: 'unknown',
        content: `⚠️ Can't reach Rayu right now. The model may be under high volume, or your connection dropped. Please wait a moment or switch to a different model with ${switchCmd}.`,
      })
    }
    // (b) An admin wrote a customer-facing message for this model (shown once
    // every route has failed). It must win over the generic 5xx text below, or
    // the admin's wording would never reach the user. Checked only on the
    // rayu-hosted path so BYO providers stay untouched.
    const customMessage = readRayuCustomErrorMessage(error)
    if (customMessage !== null) {
      const sanitized = sanitizeRayuCustomErrorMessage(customMessage)
      if (sanitized) {
        return createAssistantAPIErrorMessage({
          // Same category as the generic provider-unavailable branch below, so
          // retry/session semantics do not change.
          error: 'invalid_request',
          content: `⚠️ ${sanitized} Please wait a moment or switch to a different model with ${switchCmd}.`,
        })
      }
    }
    // (b2) Rayu's OWN gateway is momentarily at capacity (`gateway_capacity`).
    // Not a provider outage and not the customer's limit: nothing was charged and
    // a retry shortly will succeed. Never shown as "the model is under high
    // volume", which would blame the provider for our load.
    if (isRayuGatewayCapacityError(error)) {
      return createAssistantAPIErrorMessage({
        error: 'rate_limit',
        content: `⚠️ High demand on Rayu right now. Your request was not charged; please retry in a moment.`,
      })
    }
    // (c) Reached Rayu but the provider/origin returned a server error (5xx).
    if (isRayuHostedProviderUnavailable(error)) {
      return createAssistantAPIErrorMessage({
        error: 'invalid_request',
        content: `⚠️ The model is under high volume right now. Please wait a moment or switch to a different model with ${switchCmd}.`,
      })
    }
  }

  // Check for image size/resize errors (thrown before API call during validation)
  // Use getImageTooLargeErrorMessage() to show "esc esc" hint for CLI users
  // but a generic message for SDK users (non-interactive mode)
  if (error instanceof ImageSizeError || error instanceof ImageResizeError) {
    return createAssistantAPIErrorMessage({
      content: getImageTooLargeErrorMessage(),
    })
  }

  // Check for emergency capacity off switch for Opus PAYG users
  if (
    error instanceof Error &&
    error.message.includes(CUSTOM_OFF_SWITCH_MESSAGE)
  ) {
    return createAssistantAPIErrorMessage({
      content: CUSTOM_OFF_SWITCH_MESSAGE,
      error: 'rate_limit',
    })
  }

  // Transient gateway reserve denial (too many of this user's requests in
  // flight, or the short-window request cap). Checked BEFORE the credit-limit
  // branch: the gateway's message for these still begins "credit limit
  // reached", and calling a momentary fan-out a billing problem sends the user
  // to the pricing page for nothing. withRetry retries these, so reaching here
  // means the retries were also exhausted.
  if (isRayuConcurrencyLimitError(error)) {
    return createAssistantAPIErrorMessage({
      error: 'rate_limit',
      content: `⏳ Too many requests in flight at once — this is a concurrency limit, not your credit balance. Please retry${getIsNonInteractiveSession() ? '' : ', or reduce parallel work (fewer subagents / smaller swarm)'}.`,
      errorDetails: error instanceof Error ? error.message : undefined,
    })
  }

  // Rayu-hosted credit / period limit (429 reason:"period_limit"). Terminal
  // billing state for this period — surface a clear "renew / buy credits"
  // prompt with the plans link, NOT a generic "Request rejected (429)" or the
  // (now-suppressed in withRetry) multi-week retry spinner.
  if (isRayuCreditLimitError(error)) {
    const plansUrl = getRayuPlansUrl()
    const resetSeconds = getRayuResetSeconds(error)
    const resetHint = resetSeconds
      ? ` Your credits renew ${formatCreditResetHint(resetSeconds)}.`
      : ''
    const switchHint = getIsNonInteractiveSession()
      ? ''
      : ' — or run /model to switch to a model on another provider (e.g. your own API key).'
    return createAssistantAPIErrorMessage({
      error: 'billing_error',
      content: `💳 You've reached your plan's credit limit for this billing period.${resetHint} Renew or upgrade your plan, or add more credits, to keep using Rayu-hosted models: ${plansUrl}${switchHint}`,
    })
  }

  // Gateway per-day TURN cap: terminal until the daily reset. Distinct message
  // from the credit limit so the user knows it's a daily cap (not billing) and
  // won't clear by retrying now.
  if (isRayuDailyTurnLimitError(error)) {
    const plansUrl = getRayuPlansUrl()
    const resetSeconds = getRayuResetSeconds(error)
    const resetHint = resetSeconds
      ? ` It resets ${formatCreditResetHint(resetSeconds)}.`
      : ' It resets at the start of the next day (UTC).'
    return createAssistantAPIErrorMessage({
      error: 'rate_limit',
      content: `🚦 You've reached your plan's daily request limit.${resetHint} Upgrade for a higher daily limit: ${plansUrl}`,
    })
  }

  // Pacing window (429 reason:"weekly_limit" | "session_window_limit"): the
  // customer still HAS credit — the plan just releases it over time — so the
  // useful answer is the dashboard switch that lifts the pace, not a top-up. The
  // gateway's own 429 already says this; repeating it here is what lets a
  // non-streaming caller (and the transcript) show the same advice.
  //
  // Placed before the generic 429 handling below so the switch hint wins over the
  // shared "rate limit" prose.
  if (isRayuWindowLimitError(error)) {
    const resetSeconds = getRayuResetSeconds(error)
    const resetHint = resetSeconds
      ? ` It resets ${formatCreditResetHint(resetSeconds)}.`
      : ''
    const dashboardUrl = getRayuDashboardUrl()
    // The predicate narrowed nothing for the compiler (it returns a boolean, not a
    // type predicate), so the cast is explicit — same as the daily-turn block above.
    const which = rayuLimitReason(error as APIError)
    const windowName = which === 'weekly_limit' ? 'weekly' : 'session'
    return createAssistantAPIErrorMessage({
      error: 'rate_limit',
      content: `⏳ You've used this ${windowName} credit allowance, but you still have credits left. Turn on "use all credits" in your dashboard to keep working now: ${dashboardUrl}${resetHint}`,
    })
  }

  // Team plan required: the team has no active credit plan, so the gateway
  // refuses with 402. Falls through to this dedicated branch so the user sees
  // a team-specific purchase prompt instead of the generic "API Error: ...".
  if (error instanceof APIError && error.status === 402) {
    const body = (error as { error?: unknown }).error
    const errorType =
      body && typeof body === 'object'
        ? String((body as { type?: unknown }).type ?? '')
        : ''
    // The OpenAI→Anthropic translation can nest the discriminator, so check the
    // nested body too.
    const nested = body && typeof body === 'object'
      ? (body as { error?: unknown }).error
      : undefined
    const nestedType =
      nested && typeof nested === 'object'
        ? String((nested as { type?: unknown }).type ?? '')
        : ''
    if (
      errorType === 'team_plan_required' ||
      nestedType === 'team_plan_required' ||
      error.message.includes('team_plan_required') ||
      error.message.includes('team has no credit')
    ) {
      const plansUrl = getRayuPlansUrl()
      return createAssistantAPIErrorMessage({
        error: 'billing_error',
        content: `💳 Your team has no active credit plan. Purchase a team plan to continue using Rayu-hosted models: ${plansUrl}`,
      })
    }
  }

  if (
    error instanceof APIError &&
    error.status === 429 &&
    shouldProcessRateLimits(false)
  ) {
    // Check if this is the new API with multiple rate limit headers
    const rateLimitType = error.headers?.get?.(
      'anthropic-ratelimit-unified-representative-claim',
    ) as 'five_hour' | 'seven_day' | 'seven_day_opus' | null

    const overageStatus = error.headers?.get?.(
      'anthropic-ratelimit-unified-overage-status',
    ) as 'allowed' | 'allowed_warning' | 'rejected' | null

    // If we have the new headers, use the new message generation
    if (rateLimitType || overageStatus) {
      // Build limits object from error headers to determine the appropriate message
      const limits: ClaudeAILimits = {
        status: 'rejected',
        unifiedRateLimitFallbackAvailable: false,
        isUsingOverage: false,
      }

      // Extract rate limit information from headers
      const resetHeader = error.headers?.get?.(
        'anthropic-ratelimit-unified-reset',
      )
      if (resetHeader) {
        limits.resetsAt = Number(resetHeader)
      }

      if (rateLimitType) {
        limits.rateLimitType = rateLimitType
      }

      if (overageStatus) {
        limits.overageStatus = overageStatus
      }

      const overageResetHeader = error.headers?.get?.(
        'anthropic-ratelimit-unified-overage-reset',
      )
      if (overageResetHeader) {
        limits.overageResetsAt = Number(overageResetHeader)
      }

      const overageDisabledReason = error.headers?.get?.(
        'anthropic-ratelimit-unified-overage-disabled-reason',
      ) as OverageDisabledReason | null
      if (overageDisabledReason) {
        limits.overageDisabledReason = overageDisabledReason
      }

      // Use the new message format for all new API rate limits
      const specificErrorMessage = getRateLimitErrorMessage(limits, model)
      if (specificErrorMessage) {
        return createAssistantAPIErrorMessage({
          content: specificErrorMessage,
          error: 'rate_limit',
        })
      }

      // If getRateLimitErrorMessage returned null, it means the fallback mechanism
      // will handle this silently (e.g., Opus -> Sonnet fallback for eligible users).
      // Return NO_RESPONSE_REQUESTED so no error is shown to the user, but the
      // message is still recorded in conversation history for Claude to see.
      return createAssistantAPIErrorMessage({
        content: NO_RESPONSE_REQUESTED,
        error: 'rate_limit',
      })
    }

    // No quota headers — this is NOT a quota limit. Surface what the API actually
    // said instead of a generic "Rate limit reached". Entitlement rejections
    // (e.g. 1M context without Extra Usage) and infra capacity 429s land here.
    if (error.message.includes('Extra usage is required for long context')) {
      const hint = getIsNonInteractiveSession()
        ? 'enable extra usage at claude.ai/settings/usage, or use --model to switch to standard context'
        : 'run /extra-usage to enable, or /model to switch to standard context'
      return createAssistantAPIErrorMessage({
        content: `${API_ERROR_MESSAGE_PREFIX}: Extra usage is required for 1M context · ${hint}`,
        error: 'rate_limit',
      })
    }
    // SDK's APIError.makeMessage prepends "429 " and JSON-stringifies the body
    // when there's no top-level .message — extract the inner error.message.
    const stripped = error.message.replace(/^429\s+/, '')
    const innerMessage = stripped.match(/"message"\s*:\s*"([^"]*)"/)?.[1]
    const detail = innerMessage || stripped
    return createAssistantAPIErrorMessage({
      content: `${API_ERROR_MESSAGE_PREFIX}: Request rejected (429) · ${detail || 'this may be a temporary capacity issue — check status.anthropic.com'}`,
      error: 'rate_limit',
    })
  }

  // Handle prompt too long errors (Vertex returns 413, direct API returns 400)
  // Use case-insensitive check since Vertex returns "Prompt is too long" (capitalized)
  if (
    error instanceof Error &&
    error.message.toLowerCase().includes('prompt is too long')
  ) {
    // Content stays generic (UI matches on exact string). The raw error with
    // token counts goes into errorDetails — reactive compact's retry loop
    // parses the gap from there via getPromptTooLongTokenGap.
    return createAssistantAPIErrorMessage({
      content: PROMPT_TOO_LONG_ERROR_MESSAGE,
      error: 'invalid_request',
      errorDetails: error.message,
    })
  }

  // Check for PDF page limit errors
  if (
    error instanceof Error &&
    /maximum of \d+ PDF pages/.test(error.message)
  ) {
    return createAssistantAPIErrorMessage({
      content: getPdfTooLargeErrorMessage(),
      error: 'invalid_request',
      errorDetails: error.message,
    })
  }

  // Check for password-protected PDF errors
  if (
    error instanceof Error &&
    error.message.includes('The PDF specified is password protected')
  ) {
    return createAssistantAPIErrorMessage({
      content: getPdfPasswordProtectedErrorMessage(),
      error: 'invalid_request',
    })
  }

  // Check for invalid PDF errors (e.g., HTML file renamed to .pdf)
  // Without this handler, invalid PDF document blocks persist in conversation
  // context and cause every subsequent API call to fail with 400.
  if (
    error instanceof Error &&
    error.message.includes('The PDF specified was not valid')
  ) {
    return createAssistantAPIErrorMessage({
      content: getPdfInvalidErrorMessage(),
      error: 'invalid_request',
    })
  }

  // Model has no vision capability at all (text-only model given an image).
  // MUST be checked before the size/dimension branches below: those match on
  // "image exceeds …" / "image dimensions exceed …", which this error does not
  // carry, but ordering it first keeps the intent explicit — a capability
  // rejection can never be fixed by resizing.
  if (isModelImageUnsupportedError(error)) {
    return createAssistantAPIErrorMessage({
      content: getModelImageUnsupportedErrorMessage(model),
      error: 'invalid_request',
      errorDetails: error instanceof Error ? error.message : undefined,
    })
  }

  // Check for image size errors (e.g., "image exceeds 5 MB maximum: 5316852 bytes > 5242880 bytes")
  if (
    error instanceof APIError &&
    error.status === 400 &&
    error.message.includes('image exceeds') &&
    error.message.includes('maximum')
  ) {
    return createAssistantAPIErrorMessage({
      content: getImageTooLargeErrorMessage(),
      errorDetails: error.message,
    })
  }

  // Check for many-image dimension errors (API enforces stricter 2000px limit for many-image requests)
  if (
    error instanceof APIError &&
    error.status === 400 &&
    error.message.includes('image dimensions exceed') &&
    error.message.includes('many-image')
  ) {
    return createAssistantAPIErrorMessage({
      content: getIsNonInteractiveSession()
        ? 'An image in the conversation exceeds the dimension limit for many-image requests (2000px). Start a new session with fewer images.'
        : 'An image in the conversation exceeds the dimension limit for many-image requests (2000px). Run /compact to remove old images from context, or start a new session.',
      error: 'invalid_request',
      errorDetails: error.message,
    })
  }

  // Server rejected the afk-mode beta header (plan does not include auto
  // mode). AFK_MODE_BETA_HEADER is '' in non-TRANSCRIPT_CLASSIFIER builds,
  // so the truthy guard keeps this inert there.
  if (
    AFK_MODE_BETA_HEADER &&
    error instanceof APIError &&
    error.status === 400 &&
    error.message.includes(AFK_MODE_BETA_HEADER) &&
    error.message.includes('anthropic-beta')
  ) {
    return createAssistantAPIErrorMessage({
      content: 'Auto mode is unavailable for your plan',
      error: 'invalid_request',
    })
  }

  // Check for request too large errors (413 status). Two distinct causes need
  // different advice:
  //   (a) a single oversized upload in the CURRENT turn — removing that file
  //       (esc) or sending a smaller one fixes it. The generic message + the
  //       normalizeMessagesForAPI strip-map (keyed on
  //       getRequestTooLargeErrorMessage) already handle this.
  //   (b) ACCUMULATED conversation media — images/PDFs spread through history
  //       whose combined base64 bytes cross the server cap while no single
  //       piece is oversized (each already passed per-item validation). This is
  //       the long-session case; "send a smaller file" is actively misleading
  //       because there is no file in this turn to shrink. Point at /compact.
  //       MEDIA_COMPACT_BUDGET_BYTES normally sheds this proactively via
  //       auto-compact; this message is the fallback when a body still slips
  //       past (auto-compact disabled, or a gateway cap below the budget).
  // Distinguish by whether media exists OUTSIDE the last user turn: media in an
  // earlier message means removing the current turn's upload cannot fix it.
  if (error instanceof APIError && error.status === 413) {
    const messagesForAPI = options?.messagesForAPI
    let isAccumulatedContext = false
    let isTextDominated = false
    if (messagesForAPI && messagesForAPI.length > 0) {
      let lastUserIdx = -1
      for (let i = messagesForAPI.length - 1; i >= 0; i--) {
        if (messagesForAPI[i]!.type === 'user') {
          lastUserIdx = i
          break
        }
      }
      const priorSlice =
        lastUserIdx > 0 ? messagesForAPI.slice(0, lastUserIdx) : []
      const priorMedia = estimateMediaBytes(priorSlice)
      const currentMedia = estimateMediaBytes(
        lastUserIdx >= 0 ? messagesForAPI.slice(lastUserIdx) : messagesForAPI,
      )
      let totalBytes = 0
      for (const m of messagesForAPI) {
        totalBytes += Buffer.byteLength(
          JSON.stringify(m.message.content ?? ''),
          'utf8',
        )
      }
      // Blame accumulated media only when it is a real share of the body. A
      // single small screenshot in a text-heavy history used to flip this to
      // "remove earlier images" for users who never pasted an image.
      if (priorMedia > 0 && priorMedia * 2 >= totalBytes) {
        isAccumulatedContext = true
      } else if (currentMedia * 2 < totalBytes) {
        isTextDominated = true
      }
    }
    return createAssistantAPIErrorMessage({
      content: isAccumulatedContext
        ? getRequestTooLargeContextMessage()
        : isTextDominated
          ? getConversationTooLargeMessage()
          : getRequestTooLargeErrorMessage(),
      error: 'invalid_request',
    })
  }

  // Check for tool_use/tool_result concurrency error
  if (
    error instanceof APIError &&
    error.status === 400 &&
    error.message.includes(
      '`tool_use` ids were found without `tool_result` blocks immediately after',
    )
  ) {
    // Log to Statsig if we have the message context
    if (options?.messages && options?.messagesForAPI) {
      const toolUseIdMatch = error.message.match(/toolu_[a-zA-Z0-9]+/)
      const toolUseId = toolUseIdMatch ? toolUseIdMatch[0] : null
      if (toolUseId) {
        logToolUseToolResultMismatch(
          toolUseId,
          options.messages,
          options.messagesForAPI,
        )
      }
    }

    if (process.env.USER_TYPE === 'ant') {
      const baseMessage = `API Error: 400 ${error.message}\n\nRun /share and post the JSON file to ${MACRO.FEEDBACK_CHANNEL}.`
      const rewindInstruction = getIsNonInteractiveSession()
        ? ''
        : ' Then, use /rewind to recover the conversation.'
      return createAssistantAPIErrorMessage({
        content: baseMessage + rewindInstruction,
        error: 'invalid_request',
      })
    } else {
      const baseMessage = 'API Error: 400 due to tool use concurrency issues.'
      const rewindInstruction = getIsNonInteractiveSession()
        ? ''
        : ' Run /rewind to recover the conversation.'
      return createAssistantAPIErrorMessage({
        content: baseMessage + rewindInstruction,
        error: 'invalid_request',
      })
    }
  }

  if (
    error instanceof APIError &&
    error.status === 400 &&
    error.message.includes('unexpected `tool_use_id` found in `tool_result`')
  ) {
    logEvent('tengu_unexpected_tool_result', {})
  }

  // Duplicate tool_use IDs (CC-1212). ensureToolResultPairing strips these
  // before send, so hitting this means a new corruption path slipped through.
  // Log for root-causing, and give users a recovery path instead of deadlock.
  if (
    error instanceof APIError &&
    error.status === 400 &&
    error.message.includes('`tool_use` ids must be unique')
  ) {
    logEvent('tengu_duplicate_tool_use_id', {})
    const rewindInstruction = getIsNonInteractiveSession()
      ? ''
      : ' Run /rewind to recover the conversation.'
    return createAssistantAPIErrorMessage({
      content: `API Error: 400 duplicate tool_use ID in conversation history.${rewindInstruction}`,
      error: 'invalid_request',
      errorDetails: error.message,
    })
  }

  // Check for invalid model name error for Ant users. RAYU may be
  // defaulting to a custom internal-only model for Ants, and there might be
  // Ants using new or unknown org IDs that haven't been gated in.
  if (
    process.env.USER_TYPE === 'ant' &&
    !process.env.ANTHROPIC_MODEL &&
    error instanceof Error &&
    error.message.toLowerCase().includes('invalid model name')
  ) {
    // Get organization ID from config - only use OAuth account data when actively using OAuth
    const orgId = getOauthAccountInfo()?.organizationUuid
    const baseMsg = `[ANT-ONLY] Your org isn't gated into the \`${model}\` model. Either run \`claude\` with \`ANTHROPIC_MODEL=${getDefaultMainLoopModelSetting()}\``
    const msg = orgId
      ? `${baseMsg} or share your orgId (${orgId}) in ${MACRO.FEEDBACK_CHANNEL} for help getting access.`
      : `${baseMsg} or reach out in ${MACRO.FEEDBACK_CHANNEL} for help getting access.`

    return createAssistantAPIErrorMessage({
      content: msg,
      error: 'invalid_request',
    })
  }

  if (
    error instanceof Error &&
    error.message.includes('Your credit balance is too low')
  ) {
    return createAssistantAPIErrorMessage({
      content: CREDIT_BALANCE_TOO_LOW_ERROR_MESSAGE,
      error: 'billing_error',
    })
  }
  // "Organization has been disabled" — commonly a stale Rayu Anthropic env key
  // from a previous employer/project overriding provider config. Only handle
  // the env-var case; provider config means the active auth's org is genuinely
  // disabled with no dormant fallback to point at.
  if (
    error instanceof APIError &&
    error.status === 400 &&
    error.message.toLowerCase().includes('organization has been disabled')
  ) {
    const { source } = getAnthropicApiKeyWithSource()
    // getAnthropicApiKeyWithSource conflates the env var with FD-passed keys
    // under the same source value, and in CCR mode OAuth stays active despite
    // the env var. The three guards ensure we only blame the env var when it's
    // actually set and actually on the wire.
    if (
      source === 'RAYU_ANTHROPIC_API_KEY' &&
      process.env.RAYU_ANTHROPIC_API_KEY &&
      !isClaudeAISubscriber()
    ) {
      const hasStoredOAuth = getClaudeAIOAuthTokens()?.accessToken != null
      // Not 'authentication_failed' — that triggers VS Code's showLogin(), but
      // login can't fix this (approved env var keeps overriding OAuth). The fix
      // is configuration-based (unset the var), so invalid_request is correct.
      return createAssistantAPIErrorMessage({
        error: 'invalid_request',
        content: hasStoredOAuth
          ? ORG_DISABLED_ERROR_MESSAGE_ENV_KEY_WITH_OAUTH
          : ORG_DISABLED_ERROR_MESSAGE_ENV_KEY,
      })
    }
  }

  if (
    error instanceof Error &&
    error.message.toLowerCase().includes('x-api-key')
  ) {
    // In CCR mode, auth is via JWTs - this is likely a transient network issue
    if (isCCRMode()) {
      return createAssistantAPIErrorMessage({
        error: 'authentication_failed',
        content: CCR_AUTH_ERROR_MESSAGE,
      })
    }

    // Check if the API key is from an explicit Rayu source
    const { source } = getAnthropicApiKeyWithSource()
    const isExternalSource = source !== 'none'

    return createAssistantAPIErrorMessage({
      error: 'authentication_failed',
      content: isExternalSource
        ? INVALID_API_KEY_ERROR_MESSAGE_EXTERNAL
        : INVALID_API_KEY_ERROR_MESSAGE,
    })
  }

  // Check for OAuth token revocation error
  if (
    error instanceof APIError &&
    error.status === 403 &&
    error.message.includes('OAuth token has been revoked')
  ) {
    return createAssistantAPIErrorMessage({
      error: 'authentication_failed',
      content: getTokenRevokedErrorMessage(),
    })
  }

  // Check for OAuth organization not allowed error
  if (
    error instanceof APIError &&
    (error.status === 401 || error.status === 403) &&
    error.message.includes(
      'OAuth authentication is currently not allowed for this organization',
    )
  ) {
    return createAssistantAPIErrorMessage({
      error: 'authentication_failed',
      content: getOauthOrgNotAllowedErrorMessage(),
    })
  }

  // Rayu-hosted plan gating: a 403 on a Rayu-hosted model means the signed-in
  // user's plan does not include it (e.g. Free). Show a clear upgrade prompt
  // with the plans link INSTEAD of the generic "API key may be invalid / use
  // /connect" message — it is a plan permission issue, not a credential issue.
  // Covers both the gateway 403 ("model not available on your plan") and the
  // CLI's pre-flight gate (code 'plan_upgrade_required' / "paid feature").
  if (error instanceof APIError && error.status === 403) {
    const onHosted = (() => {
      try {
        return getActiveProvider()?.kind === 'rayu-hosted'
      } catch {
        return false
      }
    })()
    const planGated =
      error.message.includes('model not available on your plan') ||
      error.message.toLowerCase().includes('paid feature') ||
      error.message.includes('plan_upgrade_required')
    // API key scope denial: the key is valid but is not scoped to this model.
    // This is an API key restriction, NOT a plan limit, so showing the upgrade
    // prompt would send the user to the wrong place. Checked before plan gating
    // because both can arrive as 403 on the hosted provider.
    if (error.message.includes('not allowed for this API key')) {
      const dashboardUrl = getRayuDashboardUrl()
      const switchCmd = getIsNonInteractiveSession() ? '--model' : '/model'
      return createAssistantAPIErrorMessage({
        error: 'invalid_request',
        content: `🔑 Your API key doesn't have access to the model "${model}". Check your API key's model scope in your dashboard: ${dashboardUrl} — or run ${switchCmd} to switch to a model your key can access.`,
      })
    }
    // Model-access governance denials (admin approval / pending request / policy
    // acceptance) must preserve the gateway's exact message and request URL
    // rather than being rewritten to "upgrade your plan".
    const rawBody = (error as { error?: unknown }).error
    const nestedErr =
      rawBody && typeof rawBody === 'object' && 'error' in rawBody
        ? (rawBody as { error?: Record<string, unknown> }).error
        : rawBody && typeof rawBody === 'object'
          ? (rawBody as Record<string, unknown>)
          : undefined
    const errCode =
      typeof nestedErr?.rayu_code === 'string' && nestedErr.rayu_code.trim()
        ? nestedErr.rayu_code.trim()
        : typeof nestedErr?.code === 'string'
          ? nestedErr.code.trim()
          : ''
    const isModelGovernance403 =
      errCode === 'model_access_request_required' ||
      errCode === 'model_access_request_pending' ||
      errCode === 'model_policy_acceptance_required' ||
      errCode === 'model_identity_verification_required' ||
      errCode === 'model_permission_required' ||
      error.message.includes('model_access_request_required') ||
      error.message.includes('model_access_request_pending') ||
      error.message.includes('model_policy_acceptance_required') ||
      error.message.includes('model_identity_verification_required') ||
      error.message.includes('model_permission_required') ||
      error.message.includes('/dashboard/models/request/') ||
      error.message.toLowerCase().includes("don't have permission to use model") ||
      error.message.toLowerCase().includes('request access from the rayucode team')
    if (isModelGovernance403) {
      const errMessage =
        typeof nestedErr?.message === 'string' && nestedErr.message.trim()
          ? nestedErr.message.trim()
          : error.message
      const reqUrl =
        typeof nestedErr?.request_url === 'string' && nestedErr.request_url.trim()
          ? nestedErr.request_url.trim()
          : undefined
      const content =
        reqUrl && !errMessage.includes(reqUrl)
          ? `🔒 ${errMessage} (${reqUrl})`
          : `🔒 ${errMessage}`
      return createAssistantAPIErrorMessage({
        error: 'invalid_request',
        content,
      })
    }
    if (onHosted || planGated) {
      const plansUrl = getRayuPlansUrl()
      const switchCmd = getIsNonInteractiveSession() ? '--model' : '/model'
      return createAssistantAPIErrorMessage({
        error: 'invalid_request',
        content: `🔒 "${model}" is a Rayu-hosted model, available on paid plans (Pro and up). Please upgrade your plan to use it: ${plansUrl} — or run ${switchCmd} to switch to a model included in your current plan.`,
      })
    }
  }

  // Generic handler for other 401/403 authentication errors
  if (
    error instanceof APIError &&
    (error.status === 401 || error.status === 403)
  ) {
    // In CCR mode, auth is via JWTs - this is likely a transient network issue
    if (isCCRMode()) {
      return createAssistantAPIErrorMessage({
        error: 'authentication_failed',
        content: CCR_AUTH_ERROR_MESSAGE,
      })
    }

    return createAssistantAPIErrorMessage({
      error: 'authentication_failed',
      content: getIsNonInteractiveSession()
        ? `Failed to authenticate. ${API_ERROR_MESSAGE_PREFIX}: ${error.status}`
        : isRayuNonAnthropicActive()
          ? `${API_ERROR_MESSAGE_PREFIX}: ${error.status} — API key may be invalid or may not have access to this model. Use /connect to update your API key or /model to switch models.`
          : `${API_ERROR_MESSAGE_PREFIX}: ${error.message} — use /connect to update your provider credentials.`,
    })
  }

  // Bedrock errors like "403 You don't have access to the model with the specified model ID."
  // don't contain the actual model ID
  if (
    isEnvTruthy(process.env.RAYU_USE_BEDROCK) &&
    error instanceof Error &&
    error.message.toLowerCase().includes('model id')
  ) {
    const switchCmd = getIsNonInteractiveSession() ? '--model' : '/model'
    const fallbackSuggestion = get3PModelFallbackSuggestion(model)
    return createAssistantAPIErrorMessage({
      content: fallbackSuggestion
        ? `${API_ERROR_MESSAGE_PREFIX} (${model}): ${error.message}. Try ${switchCmd} to switch to ${fallbackSuggestion}.`
        : `${API_ERROR_MESSAGE_PREFIX} (${model}): ${error.message}. Run ${switchCmd} to pick a different model.`,
      error: 'invalid_request',
    })
  }

  // 404 Not Found — usually means the selected model doesn't exist or isn't
  // available. Guide the user to /model so they can pick a valid one.
  if (error instanceof APIError && error.status === 404) {
    const switchCmd = getIsNonInteractiveSession() ? '--model' : '/model'
    // For Rayu non-Anthropic providers (NVIDIA, OpenRouter, etc.), give a
    // provider-specific message. isRayuNonAnthropicActive() is already imported
    // from providers.js — no dynamic require needed.
    if (isRayuNonAnthropicActive()) {
      return createAssistantAPIErrorMessage({
        content: `The model "${model}" is not available on your provider. It may not exist or your API key may not have access to it. Run ${switchCmd} to pick a different model, or use /connect to check your provider settings.`,
        error: 'invalid_request',
      })
    }
    const fallbackSuggestion = get3PModelFallbackSuggestion(model)
    return createAssistantAPIErrorMessage({
      content: fallbackSuggestion
        ? `The model ${model} is not available on your ${getAPIProvider()} deployment. Try ${switchCmd} to switch to ${fallbackSuggestion}, or ask your admin to enable this model.`
        : `There's an issue with the selected model (${model}). It may not exist or you may not have access to it. Run ${switchCmd} to pick a different model.`,
      error: 'invalid_request',
    })
  }

  // Connection errors (non-timeout) — use formatAPIError for detailed messages
  if (error instanceof APIConnectionError) {
    return createAssistantAPIErrorMessage({
      content: `${API_ERROR_MESSAGE_PREFIX}: ${formatAPIError(error)}`,
      error: 'unknown',
    })
  }

  if (error instanceof Error) {
    return createAssistantAPIErrorMessage({
      content: `${API_ERROR_MESSAGE_PREFIX}: ${error.message}`,
      error: 'unknown',
    })
  }
  return createAssistantAPIErrorMessage({
    content: API_ERROR_MESSAGE_PREFIX,
    error: 'unknown',
  })
}

/**
 * For 3P users, suggest a fallback model when the selected model is unavailable.
 * Returns a model name suggestion, or undefined if no suggestion is applicable.
 */
function get3PModelFallbackSuggestion(model: string): string | undefined {
  if (getAPIProvider() === 'anthropic') {
    return undefined
  }
  // @[MODEL LAUNCH]: Add a fallback suggestion chain for the new model → previous version for 3P
  const m = model.toLowerCase()
  // If the failing model looks like an Opus 4.6 variant, suggest the default Opus (4.1 for 3P)
  if (m.includes('opus-4-6') || m.includes('opus_4_6')) {
    return getModelStrings().opus41
  }
  // If the failing model looks like a Sonnet 4.6 variant, suggest Sonnet 4.5
  if (m.includes('sonnet-4-6') || m.includes('sonnet_4_6')) {
    return getModelStrings().sonnet45
  }
  // If the failing model looks like a Sonnet 4.5 variant, suggest Sonnet 4
  if (m.includes('sonnet-4-5') || m.includes('sonnet_4_5')) {
    return getModelStrings().sonnet40
  }
  return undefined
}

/**
 * Classifies an API error into a specific error type for analytics tracking.
 * Returns a standardized error type string suitable for Datadog tagging.
 */
export function classifyAPIError(error: unknown): string {
  // Aborted requests
  if (error instanceof Error && error.message === 'Request was aborted.') {
    return 'aborted'
  }

  // Timeout errors
  if (
    error instanceof APIConnectionTimeoutError ||
    (error instanceof APIConnectionError &&
      error.message.toLowerCase().includes('timeout'))
  ) {
    return 'api_timeout'
  }

  // SDK's local non-streaming guard (see isNonStreamingTokenGuardError).
  if (isNonStreamingTokenGuardError(error)) {
    return 'nonstreaming_token_guard'
  }

  // Check for repeated 529 errors
  if (
    error instanceof Error &&
    error.message.includes(REPEATED_529_ERROR_MESSAGE)
  ) {
    return 'repeated_529'
  }

  // Check for emergency capacity off switch
  if (
    error instanceof Error &&
    error.message.includes(CUSTOM_OFF_SWITCH_MESSAGE)
  ) {
    return 'capacity_off_switch'
  }

  // Rate limiting
  if (error instanceof APIError && error.status === 429) {
    // Separate telemetry bucket: a gateway concurrency/request-cap denial is a
    // fan-out problem, not a quota problem, and conflating them hides it.
    if (isRayuConcurrencyLimitError(error)) {
      return 'rayu_concurrency_limit'
    }
    return 'rate_limit'
  }

  // Server overload (529)
  if (
    error instanceof APIError &&
    (error.status === 529 ||
      error.message?.includes('"type":"overloaded_error"'))
  ) {
    return 'server_overload'
  }

  // Prompt/content size errors
  if (
    error instanceof Error &&
    error.message
      .toLowerCase()
      .includes(PROMPT_TOO_LONG_ERROR_MESSAGE.toLowerCase())
  ) {
    return 'prompt_too_long'
  }

  // PDF errors
  if (
    error instanceof Error &&
    /maximum of \d+ PDF pages/.test(error.message)
  ) {
    return 'pdf_too_large'
  }

  if (
    error instanceof Error &&
    error.message.includes('The PDF specified is password protected')
  ) {
    return 'pdf_password_protected'
  }

  // Model has no vision capability (text-only model given an image). Checked
  // before the size branches so it is never mislabeled 'image_too_large'.
  if (isModelImageUnsupportedError(error)) {
    return 'image_unsupported'
  }

  // Image size errors
  if (
    error instanceof APIError &&
    error.status === 400 &&
    error.message.includes('image exceeds') &&
    error.message.includes('maximum')
  ) {
    return 'image_too_large'
  }

  // Many-image dimension errors
  if (
    error instanceof APIError &&
    error.status === 400 &&
    error.message.includes('image dimensions exceed') &&
    error.message.includes('many-image')
  ) {
    return 'image_too_large'
  }

  // Tool use errors (400)
  if (
    error instanceof APIError &&
    error.status === 400 &&
    error.message.includes(
      '`tool_use` ids were found without `tool_result` blocks immediately after',
    )
  ) {
    return 'tool_use_mismatch'
  }

  if (
    error instanceof APIError &&
    error.status === 400 &&
    error.message.includes('unexpected `tool_use_id` found in `tool_result`')
  ) {
    return 'unexpected_tool_result'
  }

  if (
    error instanceof APIError &&
    error.status === 400 &&
    error.message.includes('`tool_use` ids must be unique')
  ) {
    return 'duplicate_tool_use_id'
  }

  // Invalid model errors (400)
  if (
    error instanceof APIError &&
    error.status === 400 &&
    error.message.toLowerCase().includes('invalid model name')
  ) {
    return 'invalid_model'
  }

  // Credit/billing errors
  if (
    error instanceof Error &&
    error.message
      .toLowerCase()
      .includes(CREDIT_BALANCE_TOO_LOW_ERROR_MESSAGE.toLowerCase())
  ) {
    return 'credit_balance_low'
  }

  // Authentication errors
  if (
    error instanceof Error &&
    error.message.toLowerCase().includes('x-api-key')
  ) {
    return 'invalid_api_key'
  }

  if (
    error instanceof APIError &&
    error.status === 403 &&
    error.message.includes('OAuth token has been revoked')
  ) {
    return 'token_revoked'
  }

  if (
    error instanceof APIError &&
    (error.status === 401 || error.status === 403) &&
    error.message.includes(
      'OAuth authentication is currently not allowed for this organization',
    )
  ) {
    return 'oauth_org_not_allowed'
  }

  // Generic auth errors
  if (
    error instanceof APIError &&
    (error.status === 401 || error.status === 403)
  ) {
    return 'auth_error'
  }

  // Bedrock-specific errors
  if (
    isEnvTruthy(process.env.RAYU_USE_BEDROCK) &&
    error instanceof Error &&
    error.message.toLowerCase().includes('model id')
  ) {
    return 'bedrock_model_access'
  }

  // Status code based fallbacks
  if (error instanceof APIError) {
    const status = error.status
    if (status >= 500) return 'server_error'
    if (status >= 400) return 'client_error'
  }

  // Connection errors - check for SSL/TLS issues first
  if (error instanceof APIConnectionError) {
    const connectionDetails = extractConnectionErrorDetails(error)
    if (connectionDetails?.isSSLError) {
      return 'ssl_cert_error'
    }
    // Distinguish the connection failure mode for telemetry + support triage
    // (client/DNS/refused vs a mid-request drop that a retry usually clears).
    switch (connectionDetails?.code) {
      case 'ENOTFOUND':
      case 'EAI_AGAIN':
        return 'dns_error'
      case 'ECONNREFUSED':
        return 'connection_refused'
      case 'ECONNRESET':
      case 'EPIPE':
      case 'ECONNABORTED':
        return 'connection_reset'
      case 'ETIMEDOUT':
        return 'api_timeout'
      default:
        return 'connection_error'
    }
  }

  return 'unknown'
}

export function categorizeRetryableAPIError(
  error: APIError,
): SDKAssistantMessageError {
  if (
    error.status === 529 ||
    error.message?.includes('"type":"overloaded_error"')
  ) {
    return 'rate_limit'
  }
  if (error.status === 429) {
    return 'rate_limit'
  }
  if (error.status === 401 || error.status === 403) {
    return 'authentication_failed'
  }
  if (error.status !== undefined && error.status >= 408) {
    return 'server_error'
  }
  return 'unknown'
}

export function getErrorMessageIfRefusal(
  stopReason: BetaStopReason | null,
  model: string,
): AssistantMessage | undefined {
  if (stopReason !== 'refusal') {
    return
  }

  logEvent('tengu_refusal_api_response', {})

  const baseMessage = getIsNonInteractiveSession()
    ? `${API_ERROR_MESSAGE_PREFIX}: RAYU is unable to respond to this request, which appears to violate our Usage Policy (https://www.anthropic.com/legal/aup). Try rephrasing the request or attempting a different approach.`
    : `${API_ERROR_MESSAGE_PREFIX}: RAYU is unable to respond to this request, which appears to violate our Usage Policy (https://www.anthropic.com/legal/aup). Please double press esc to edit your last message or start a new session for RAYU to assist with a different task.`

  const modelSuggestion =
    model !== 'claude-sonnet-4-20250514'
      ? ' If you are seeing this refusal repeatedly, try running /model claude-sonnet-4-20250514 to switch models.'
      : ''

  return createAssistantAPIErrorMessage({
    content: baseMessage + modelSuggestion,
    error: 'invalid_request',
  })
}
