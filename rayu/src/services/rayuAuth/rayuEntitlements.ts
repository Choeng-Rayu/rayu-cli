// Rayu plan entitlements for the CLI.
//
// When USE_RAYU_OAUTH is enabled and the user is signed in, the CLI fetches the
// signed-in user's entitlements from the backend (GET /me/entitlements) — the
// plan + per-feature toggles/limits + usage caps that the SUPER-ADMIN configures
// in the dashboard. Feature gating (telegram, swarm, image/video gen, etc.) is
// then driven entirely by that admin configuration; nothing is hardcoded.
//
// SCOPE / THREAT MODEL (read this): this is CLIENT-SIDE gating. It hides and
// disables gated features in the UX, but it is NOT a hard security boundary —
// a user who controls their own machine can bypass it (toggle USE_RAYU_OAUTH,
// edit the cache file, point RAYU_API_URL at a fake server, or patch the
// binary). True, tamper-proof enforcement must be SERVER-SIDE (the backend
// refusing the action), which only applies to capabilities that flow through
// Rayu's backend (e.g. the future Rayu-hosted model gateway / usage authorize).
// We still harden the client where cheap: bind the cache to the signed-in user
// and avoid trusting a foreign/stale cache.
//
// Design notes:
// - Cached in memory + persisted in the active authentication profile so gating is
//   correct immediately at startup (sync reads), with a background refresh that
//   is rate-limited (cooldown) so a down backend can't cause a request storm.
// - `rayuFeatureAllowed()` is SYNCHRONOUS and FAILS OPEN (a backend hiccup
//   never blocks the CLI).
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { getRayuAuthConfigDir } from '../../utils/envUtils.js'
import { syncRayuHostedProvider } from './rayuHostedProvider.js'
import {
  getRayuApiBaseUrl,
  getRayuWebBaseUrl,
  getValidRayuAccessToken,
  hasRayuSession,
  isUseRayuOAuthEnabled,
  readRayuSession,
} from './rayuSession.js'

export interface FeatureEntitlement {
  enabled: boolean
  limit?: number | null
}

export interface AllowedModel {
  code: string
  label: string
  description?: string | null
  /**
   * @deprecated New backend responses omit upstream provider identity. Optional
   * only so an older on-disk entitlement cache remains readable during rollout.
   */
  provider?: string
  creditMultiplier: number
  creditPricePer1M?: {
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
  }
  /**
   * Context window in TOKENS as configured by the Rayu admin, or null/undefined
   * when they haven't set one (the CLI then falls back to its own default for the
   * model). This is the authoritative window for a Rayu-HOSTED model — it drives
   * auto-compaction and context warnings — so raising it in the dashboard takes
   * effect on the next entitlements refresh, with no CLI release.
   */
  contextWindow?: number | null
  /** Integer discount percentage (0..100) already reflected in effective prices/multipliers. */
  discountPercent?: number | null
  /** Model accepts a thinking/reasoning parameter (admin-declared). */
  supportsReasoning?: boolean
  /** Model accepts image content blocks (admin-declared). */
  supportsImage?: boolean
  /** Model accepts tool calls when declared by the catalog. */
  supportsTools?: boolean
  /** Model access governance metadata from /me/entitlements. */
  accessMode?: 'public' | 'restricted'
  accessStatus?:
    | 'allowed'
    | 'request_required'
    | 'request_pending'
    | 'request_rejected'
    | 'policy_acceptance_required'
    | 'identity_verification_required'
    | 'plan_required'
    | 'restricted'
    | 'denied'
    | 'disabled'
  requiresPolicy?: boolean
  recordPrompts?: boolean
  policyVersion?: number | null
  policyTitle?: string | null
  requestUrl?: string | null
}

export interface RayuEntitlements {
  plan: {
    code: string
    name: string
    priceCents: number
    availability: string
    currentPeriodEnd?: string | null
  }
  maxDailyTurns: number | null
  features: Record<string, FeatureEntitlement>
  /** Hosted models the user's plan can USE (drives entitlement/gating). */
  allowedModels?: AllowedModel[]
  /**
   * Full enabled hosted catalog — shown to EVERY signed-in user so the
   * rayu-hosted provider is always visible. A model is usable iff it also
   * appears in allowedModels. Falls back to allowedModels when absent (older
   * backend).
   */
  hostedModels?: AllowedModel[]
  /**
   * The hosted model behind each subagent tier word ("fast" / "balanced" /
   * "capable"), already filtered by the backend to models this user can use.
   * Absent on an older backend. Parsed by `parseSubagentTiers`.
   */
  subagentTiers?: unknown
  /**
   * Paid-plan credit allowance from the backend (`/me/entitlements`). This is a
   * per-billing-period balance consumed by the gateway — 1 credit =
   * (1e6 / baselineCreditsPer1M) tokens.
   *
   * The PACING windows (`plans.limits.creditsPerWeek`/`creditsPer5h`) are NOT
   * mirrored here, deliberately: the gateway owns them and reports both the caps
   * and the live per-window usage on `GET /v1/credits`, which is what
   * `rayuCredits.ts` reads. Adding them to this cache would create a second,
   * staler copy of numbers the gateway already owns.
   */
  creditAllowance?: {
    creditsPerPeriod: number | null
    topUpEnabled: boolean
  }
  /** Credit model config (mirrors the admin Credit Settings). */
  creditConfig?: {
    baselineCreditsPer1M: number
    tokensPerCredit: number
  }
  topupBalance?: number
  /** Bound to the session user this cache belongs to (anti cross-user reuse). */
  userId?: number | null
}

const FILE = 'rayu-entitlements.json'
const REFRESH_COOLDOWN_MS = 30_000
const NEGATIVE_REVALIDATE_COOLDOWN_MS = 5_000
const NEGATIVE_REVALIDATE_TIMEOUT_MS = 5_000

interface InFlightRefresh {
  promise: Promise<RayuEntitlements | null>
  epoch: number
  userId: number | null
}

let cache: RayuEntitlements | null = null
let loadedFromDisk = false
/**
 * Active refresh metadata. Normal callers share the in-flight request for the
 * same session epoch/user; `{ force: true }` callers start a fresh request with
 * a higher `seq` so a pre-purchase in-flight response can never win.
 */
let inFlight: InFlightRefresh | null = null
let negativeRevalidation: {
  promise: Promise<RayuEntitlements | null>
  epoch: number
  userId: number | null
} | null = null
let lastAttempt = 0
let lastAttemptUserId: number | null = null
let lastNegativeRevalidateAttempt = 0
let lastNegativeRevalidateUserId: number | null = null
let sessionEpoch = 0
let latestRefreshSeq = 0

function entitlementsPath(): string {
  return join(getRayuAuthConfigDir(), FILE)
}

function currentUserId(): number | null {
  return readRayuSession()?.user?.id ?? null
}

function evictMismatchedCache(uid: number | null): void {
  if (cache && cache.userId != null && uid != null && uid !== cache.userId) {
    cache = null
  }
}

function loadFromDiskOnce(): void {
  if (loadedFromDisk) return
  loadedFromDisk = true
  try {
    const p = entitlementsPath()
    if (existsSync(p)) {
      const parsed: unknown = JSON.parse(readFileSync(p, 'utf8'))
      // A hand-edited or half-written file must not become the authority for
      // gating: an object without `features`/`allowedModels` reads as "this user
      // has nothing", which denies paid features to a paying customer.
      cache = isEntitlementsPayload(parsed) ? parsed : null
    }
  } catch {
    cache = null
  }
}

/**
 * Structural check that a value really is a `/me/entitlements` body.
 *
 * WHY THIS EXISTS: refreshRayuEntitlements() used to cast ANY 2xx JSON body to
 * RayuEntitlements and both cache AND persist it. Any 200 that is not the
 * backend's payload — a proxy/captive-portal JSON page, an enveloped
 * `{data:{…}}` shape, a partial body from a backend mid-deploy — therefore
 * became the authoritative entitlement state, where:
 *   • `allowedModels` missing → hasHostedModelAccess() false → the CLI
 *     short-circuits every hosted request with "🔒 Rayu-hosted models are a paid
 *     feature. Please upgrade your plan" — to a PAID user;
 *   • `features` missing → rayuFeatureAllowed() denies EVERY gated feature; and
 *   • syncRayuHostedProvider() sees an empty catalog and DELETES the
 *     rayu-hosted provider from providers.json, switching the active provider.
 * Because the bad value was persisted at 0600 it survived restarts, which is why
 * the failure looked random and self-healing (the next good refresh fixed it).
 *
 * Deliberately MINIMAL: only the fields gating actually reads are required, so a
 * backend that adds fields keeps working. Arrays and null are rejected (typeof
 * null === 'object', and an array would pass a naive object check).
 */
export function isEntitlementsPayload(v: unknown): v is RayuEntitlements {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false
  const o = v as Record<string, unknown>
  const plan = o.plan
  if (typeof plan !== 'object' || plan === null || Array.isArray(plan)) {
    return false
  }
  const code = (plan as Record<string, unknown>).code
  if (typeof code !== 'string' || code === '') return false
  const features = o.features
  if (
    typeof features !== 'object' ||
    features === null ||
    Array.isArray(features)
  ) {
    return false
  }
  // Optional, but when present must be arrays — an object here would make
  // `.some(...)` / `.length` throw or silently read as empty.
  for (const key of ['allowedModels', 'hostedModels'] as const) {
    if (o[key] !== undefined && !Array.isArray(o[key])) return false
  }
  return true
}

/**
 * True when the cached plan is a PAID one. A paying customer must never be shown
 * "upgrade your plan" by the client: if their plan grants no usable model the
 * cause is a catalog/config gap on Rayu's side (or a stale cache), and the
 * gateway — the authoritative gate — returns the accurate error.
 */
function isPaidPlan(ent: RayuEntitlements): boolean {
  const cents = ent.plan?.priceCents
  return typeof cents === 'number' && cents > 0
}

function persist(ent: RayuEntitlements | null): void {
  try {
    const dir = getRayuAuthConfigDir()
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    const p = entitlementsPath()
    if (ent) writeFileSync(p, JSON.stringify(ent, null, 2), { mode: 0o600 })
    else rmSync(p, { force: true })
  } catch {
    // best-effort
  }
}

/**
 * Return the cached entitlements (sync). Loads the persisted copy on first
 * call, discards a cache that belongs to a different user, and kicks a
 * rate-limited background refresh when the cache is empty.
 */
export function getCachedEntitlements(): RayuEntitlements | null {
  loadFromDiskOnce()

  // Never trust a cache that was minted for a different signed-in user.
  const uid = currentUserId()
  evictMismatchedCache(uid)

  // Kick a rate-limited background refresh whenever the cooldown has elapsed —
  // NOT only when the cache is empty. Otherwise a cache minted while the user
  // was on Free (and persisted to disk) would never refresh after they upgrade,
  // leaving paid features (e.g. telegram) hidden until the cache is cleared.
  // The cooldown + `inFlight` guard keep this from storming the backend.
  const activeForUser =
    inFlight !== null && inFlight.epoch === sessionEpoch && inFlight.userId === uid
  if (
    isUseRayuOAuthEnabled() &&
    hasRayuSession() &&
    !activeForUser &&
    (uid !== lastAttemptUserId || Date.now() - lastAttempt > REFRESH_COOLDOWN_MS)
  ) {
    void refreshRayuEntitlements()
  }
  return cache
}

/**
 * Fetch entitlements from the backend and update the cache. Never throws.
 * Pass `{ force: true }` when a caller needs post-purchase/post-change state
 * that must not reuse or lose to an older in-flight refresh.
 */
export async function refreshRayuEntitlements(opts?: {
  force?: boolean
  timeoutMs?: number
}): Promise<RayuEntitlements | null> {
  if (!isUseRayuOAuthEnabled() || !hasRayuSession()) return null
  const requestEpoch = sessionEpoch
  const requestUserId = currentUserId()
  evictMismatchedCache(requestUserId)
  const force = opts?.force === true
  if (
    !force &&
    inFlight !== null &&
    inFlight.epoch === requestEpoch &&
    inFlight.userId === requestUserId
  ) {
    return inFlight.promise
  }
  const seq = ++latestRefreshSeq
  lastAttempt = Date.now()
  lastAttemptUserId = requestUserId
  let entry!: InFlightRefresh
  const isStaleSession = () =>
    requestEpoch !== sessionEpoch ||
    !hasRayuSession() ||
    currentUserId() !== requestUserId
  const run = (async (): Promise<RayuEntitlements | null> => {
    try {
      const token = await getValidRayuAccessToken()
      if (isStaleSession()) return null
      if (seq < latestRefreshSeq) return cache
      if (!token) return cache
      const res = await (globalThis.fetch as typeof fetch)(
        `${getRayuApiBaseUrl()}/me/entitlements`,
        {
          headers: { Authorization: `Bearer ${token}` },
          ...(opts?.timeoutMs && opts.timeoutMs > 0
            ? { signal: AbortSignal.timeout(opts.timeoutMs) }
            : {}),
        },
      )
      if (isStaleSession()) return null
      if (seq < latestRefreshSeq) return cache
      if (!res.ok) return cache
      const parsed: unknown = await res.json()
      if (isStaleSession()) return null
      if (seq < latestRefreshSeq) return cache
      // Only a recognisable entitlements body may replace the cache. Anything else
      // (proxy JSON page, enveloped/partial shape) leaves the LAST GOOD cache in
      // place and is neither persisted nor fed to syncRayuHostedProvider — see
      // isEntitlementsPayload for what the old blind cast did to paid users.
      if (!isEntitlementsPayload(parsed)) {
        return cache
      }
      const data = parsed
      // Bind to the session user that initiated this fetch so a late response
      // can never be stamped onto a different signed-in account.
      data.userId = requestUserId
      cache = data
      loadedFromDisk = true
      persist(data)
      // Keep the rayu-hosted provider config in sync with entitlements. No
      // activation here (background refresh must not hijack the user's choice).
      syncRayuHostedProvider(data)
      return data
    } catch {
      return isStaleSession() ? null : cache
    }
  })()
  entry = { promise: run, epoch: requestEpoch, userId: requestUserId }
  inFlight = entry
  try {
    return await run
  } finally {
    if (inFlight === entry) inFlight = null
  }
}

/** Forget cached entitlements (call on logout). */
export function clearRayuEntitlements(): void {
  sessionEpoch += 1
  cache = null
  loadedFromDisk = true
  inFlight = null
  negativeRevalidation = null
  lastAttempt = 0
  lastAttemptUserId = null
  lastNegativeRevalidateAttempt = 0
  lastNegativeRevalidateUserId = null
  persist(null)
  // Drop the rayu-hosted provider so a logged-out user has no hosted models.
  syncRayuHostedProvider(null)
}

/**
 * Whether a gated feature is allowed for the current user.
 *
 * Resolution:
 * - Rayu OAuth OFF              -> allowed (feature gating not in effect).
 * - Entitlements present        -> the admin-configured `enabled` flag decides;
 *                                  an unknown/missing feature key stays allowed.
 * - No entitlements + signed in -> DENY gated features. We have a session, so we
 *                                  should know the plan; failing open here is
 *                                  what let free users use paid features before
 *                                  the first fetch. getCachedEntitlements() also
 *                                  schedules a rate-limited background refresh.
 * - No entitlements + signed out -> allowed (the login gate governs access;
 *                                  don't double-block pre-login).
 *
 * Still resilient: a transient refresh failure leaves the LAST good cache in
 * place, so we only deny when there is genuinely no cache for a signed-in user.
 */
export function rayuFeatureAllowed(featureKey: string): boolean {
  if (!isUseRayuOAuthEnabled()) return true
  const ent = getCachedEntitlements()
  if (ent && ent.features) {
    const f = ent.features[featureKey]
    if (!f) return true
    return f.enabled !== false
  }
  // No entitlements cached. If the user is signed in we should know their plan,
  // so DENY gated features to close the cold-start window that previously let
  // free users through. If not signed in, the login gate governs access.
  return !hasRayuSession()
}

/**
 * Whether the signed-in user may USE a given Rayu-hosted model. Visibility (the
 * provider/model list) is decoupled from usability: every signed-in user sees
 * the hosted catalog, but only models in `allowedModels` are usable.
 *
 * Fails OPEN: when OAuth is off or entitlements aren't loaded yet, returns true
 * so the gateway stays the authoritative gate and a backend hiccup never blocks
 * a paid user.
 */
export function isHostedModelEntitled(modelCode: string): boolean {
  if (!isUseRayuOAuthEnabled()) return true
  const ent = getCachedEntitlements()
  if (!ent) return true // unknown → let the gateway decide
  // Field ABSENT is "unknown", not "nothing allowed" — an older backend, or a
  // cache written before allowedModels existed, must not read as no access.
  if (ent.allowedModels === undefined) return true
  return ent.allowedModels.some((m) => m.code === modelCode)
}

/**
 * True when the cached entitlements show a POSITIVE top-up balance.
 *
 * WHY THIS EXISTS: the gateway (rayu-gateway-rust) serves PAYG usage from a
 * funded top-up even when the plan does not grant the feature — see
 * `image_feature_allowed` / `video_feature_allowed` (plan feature OR
 * payg_available) in `crates/gateway/src/image/reserve.rs`. The client gate
 * must match, or a user with money in the account is blocked locally from what
 * the gateway would happily serve and bill.
 *
 * Deliberately POSITIVE-only: no cache / missing / non-positive balance returns
 * false. This predicate never DENIES anything by itself — it only unlocks — so
 * the surrounding fail-open logic (unknown → let the gateway decide) is
 * untouched.
 */
export function hasPositiveTopupBalance(): boolean {
  if (!isUseRayuOAuthEnabled()) return false
  const ent = getCachedEntitlements()
  if (!ent) return false
  return typeof ent.topupBalance === 'number' && ent.topupBalance > 0
}

/**
 * Whether the signed-in user's plan can use ANY Rayu-hosted model — i.e. their
 * `allowedModels` is non-empty. Used by the client-side block-on-use gate to
 * decide whether to short-circuit with the upgrade message.
 *
 * IMPORTANT: this is deliberately COARSE (plan has hosted access at all), NOT a
 * per-model exact-code match. A paid user's request can legitimately carry a
 * model string that isn't an exact allowedModels code — subagent/side-query
 * models, provider-prefixed or variant ids, etc. Blocking those client-side with
 * "upgrade your plan" is both wrong (they ARE a paid user) and misleading. The
 * gateway is the authoritative per-model + billing gate and returns accurate
 * errors ("model not available on your plan", credit limits, upstream 403/404),
 * so the client only needs to catch the clear case: a user with NO hosted access
 * (e.g. Free) trying to use hosted models. Fails OPEN (unknown → allow).
 */
export function hasHostedModelAccess(): boolean {
  if (!isUseRayuOAuthEnabled()) return true
  const ent = getCachedEntitlements()
  if (!ent) return true // unknown → let the gateway decide
  // PAYG: a funded top-up balance buys gateway usage even on a plan that
  // grants no hosted models — mirrors the gateway's payg_available bypass
  // (see hasPositiveTopupBalance). Checking this BEFORE the empty-allowedModels
  // denial is what keeps a top-up-funded user from being blocked locally.
  if (typeof ent.topupBalance === 'number' && ent.topupBalance > 0) return true
  // A PAID plan is never told "upgrade your plan" by the client. If a paying
  // user's allowedModels is empty the cause is on Rayu's side (no model↔plan
  // rows configured for that plan, or a cache written from a partial payload),
  // and the gateway returns the accurate error. Emitting "this is a paid
  // feature" to someone who already paid is the worst possible outcome.
  if (isPaidPlan(ent)) return true
  // Field ABSENT is "unknown" (fail open, per this function's contract); only an
  // EXPLICIT empty list means the plan grants no hosted models.
  if (ent.allowedModels === undefined) return true
  return ent.allowedModels.length > 0
}

/**
 * Check hosted model access, revalidating once against `/me/entitlements` when
 * the cached state is an explicit negative. Coalesced across concurrent
 * callers and bounded by timeout + per-user cooldown so genuine Free users do
 * not storm the backend, and never grants access locally on failure.
 */
export async function revalidateHostedModelAccess(): Promise<boolean> {
  if (hasHostedModelAccess()) return true
  if (!isUseRayuOAuthEnabled() || !hasRayuSession()) return false

  const uid = currentUserId()
  if (
    negativeRevalidation !== null &&
    negativeRevalidation.epoch === sessionEpoch &&
    negativeRevalidation.userId === uid
  ) {
    await negativeRevalidation.promise
    return hasHostedModelAccess()
  }

  const now = Date.now()
  if (
    lastNegativeRevalidateUserId === uid &&
    lastNegativeRevalidateAttempt > 0 &&
    now - lastNegativeRevalidateAttempt < NEGATIVE_REVALIDATE_COOLDOWN_MS
  ) {
    return hasHostedModelAccess()
  }

  const epoch = sessionEpoch
  lastNegativeRevalidateAttempt = now
  lastNegativeRevalidateUserId = uid
  const promise = refreshRayuEntitlements({
    force: true,
    timeoutMs: NEGATIVE_REVALIDATE_TIMEOUT_MS,
  })
  const entry = { promise, epoch, userId: uid }
  negativeRevalidation = entry
  try {
    await promise
  } finally {
    if (negativeRevalidation === entry) negativeRevalidation = null
  }
  return hasHostedModelAccess()
}

/**
 * Friendly message shown to a Free user who tries to USE a hosted model,
 * including the upgrade link. Self-contained (no plan-catalog import).
 */
export function hostedModelUpgradeMessage(): string {
  const url = `${getRayuWebBaseUrl()}/plans`
  return `🔒 Rayu-hosted models are a paid feature. Please upgrade your plan to use them: ${url}`
}

// --- Test hooks -------------------------------------------------------------

export function _setRayuEntitlementsForTesting(
  ent: RayuEntitlements | null,
): void {
  cache = ent
  loadedFromDisk = true
}

export function _resetRayuEntitlementsForTesting(): void {
  sessionEpoch += 1
  cache = null
  loadedFromDisk = false
  inFlight = null
  negativeRevalidation = null
  lastAttempt = 0
  lastAttemptUserId = null
  lastNegativeRevalidateAttempt = 0
  lastNegativeRevalidateUserId = null
  latestRefreshSeq = 0
}
