// Rayu account session for the CLI.
//
// This is the CLI half of the "Rayu login" feature. It is entirely OPT-IN via
// the USE_RAYU_OAUTH env flag: when the flag is unset/false the CLI behaves
// exactly as before and none of this code changes the user experience.
//
// It mirrors the storage pattern of googleOAuth.ts: the session (access +
// refresh token issued by rayu-backend after a Google OAuth login) is persisted to
// the active authentication profile's rayu-auth.json with 0600 permissions and
// never logged. The CLI profile defaults to ~/.rayu.
//
// NOTE: This is the Rayu *account* session — distinct from the Anthropic
// "Claude AI" provider OAuth (src/utils/auth.ts), which remains untouched and
// continues to power the Anthropic provider login.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs'
import { join } from 'path'
import { getRayuAuthConfigDir, isEnvTruthy } from '../../utils/envUtils.js'

const SESSION_FILE = 'rayu-auth.json'
const REFRESH_SKEW_MS = 60 * 1000

export interface RayuSessionUser {
  id: number
  email: string | null
  displayName: string | null
  avatarUrl: string | null
  role: string
}

export interface RayuSessionStore {
  accessToken: string
  refreshToken: string
  /** Absolute expiry of accessToken (epoch ms). */
  expiresAt: number
  user: RayuSessionUser
}

/**
 * True when the user has opted into Rayu account login.
 *
 * Resolution order: runtime env var USE_RAYU_OAUTH (dev override) → baked
 * build-time default (MACRO.RAYU_OAUTH_DEFAULT, set when publishing) → true.
 * The default is ON: a published binary with no .env still requires login and
 * shows the hosted provider, because RAYU_OAUTH_DEFAULT is baked into
 * dist/rayu.js at build time ('true' unless the operator sets
 * RAYU_BUILD_OAUTH=false). Set USE_RAYU_OAUTH=false at runtime to opt out.
 * (Tests force the baked default to 'false' via scripts/preload.test.ts so they
 * depend only on what each test sets explicitly.)
 */
export function isUseRayuOAuthEnabled(): boolean {
  const env = process.env.USE_RAYU_OAUTH
  if (env !== undefined && env !== '') return isEnvTruthy(env)
  return isEnvTruthy(MACRO.RAYU_OAUTH_DEFAULT || 'true')
}

/** Base URL of the rayu-backend API (no trailing slash). */
export function getRayuApiBaseUrl(): string {
  const base =
    process.env.RAYU_API_URL ||
    MACRO.RAYU_API_URL ||
    'http://localhost:4000/api'
  return base.replace(/\/$/, '')
}

/** Base URL of the rayu-web site (no trailing slash). */
export function getRayuWebBaseUrl(): string {
  const base =
    process.env.RAYU_WEB_URL || MACRO.RAYU_WEB_URL || 'http://localhost:3000'
  return base.replace(/\/$/, '')
}

/** Standalone Studio origin, where the Web Bridge remote-control page lives. */
export function getRayuStudioBaseUrl(): string {
  const configured = process.env.RAYU_STUDIO_URL?.trim()
  if (configured) return configured.replace(/\/+$/, '')

  // From-source development uses the local Studio alongside the local web app.
  // Published builds use the production web URL and therefore the production Studio.
  try {
    const web = new URL(getRayuWebBaseUrl())
    if (web.hostname === 'localhost' || web.hostname === '127.0.0.1') {
      return `${web.protocol}//${web.hostname}:5173`
    }
  } catch {
    // A malformed web URL must not produce a malformed Studio link.
  }

  return 'https://studio.rayucode.com'
}

export function getRayuStudioRemoteUrl(): string {
  return `${getRayuStudioBaseUrl()}/remote`
}

/** A page of the signed-in account on rayu-web, by name. */
export type RayuAccountPage =
  | 'dashboard'
  | 'plan'
  | 'usage'
  | 'credits'
  | 'apiKeys'
  | 'billing'
  | 'plans'

/** Paths on rayu-web: `/dashboard` holds the pacing switch, `/dashboard/credits` top-ups. */
const ACCOUNT_PAGE_PATHS: Record<RayuAccountPage, string> = {
  dashboard: '/dashboard',
  plan: '/dashboard/plan',
  usage: '/dashboard/usage',
  credits: '/dashboard/credits',
  apiKeys: '/dashboard/api-keys',
  billing: '/billing',
  plans: '/plans',
}

/** The URL of an account page, from the one table every surface links through. */
export function getRayuAccountPageUrl(page: RayuAccountPage): string {
  return `${getRayuWebBaseUrl()}${ACCOUNT_PAGE_PATHS[page]}`
}

/**
 * The dashboard, where account settings live — including the credit-pacing
 * switch ("use all credits") that the rate-limit UI directs users to.
 *
 * One builder rather than `${getRayuWebBaseUrl()}/dashboard` per call site: this
 * URL is shown in a terminal error message, a browser hand-off AND the VS Code
 * status bar, and three inlined copies is how one of them ends up with a double
 * slash. `getRayuWebBaseUrl` already trims the trailing slash.
 */
export function getRayuDashboardUrl(): string {
  return getRayuAccountPageUrl('dashboard')
}

/**
 * The plans/pricing page, offered alongside the dashboard wherever a limit is
 * hit ("upgrade", "see plans with a larger allowance").
 *
 * Sibling of [`getRayuDashboardUrl`] and for the same reason: the URL is already
 * built at several call sites in the rate-limit copy, and one builder keeps them
 * identical.
 */
export function getRayuPlansUrl(): string {
  return getRayuAccountPageUrl('plans')
}

/**
 * Base URL of the rayu-gateway (no trailing slash, no /v1 suffix). Resolution:
 * runtime RAYU_GATEWAY_URL → baked MACRO.RAYU_GATEWAY_URL → localhost:8080.
 */
export function getRayuGatewayBaseUrl(): string {
  const base =
    process.env.RAYU_GATEWAY_URL ||
    MACRO.RAYU_GATEWAY_URL ||
    'http://localhost:8080'
  // Strip ALL trailing slashes, not just one. Every consumer appends
  // `/v1/...` or `/anthropic`, so a leftover slash becomes a DOUBLE slash in the
  // request path (`http://localhost:8080//v1/models`), which Axum's router does not
  // match — the catalog read, `/billing`, and hosted image/video generation all 404
  // and read to the user as "the gateway is down". A `RAYU_GATEWAY_URL` copied from
  // a browser bar or a Caddy config file routinely carries two.
  return base.replace(/\/+$/, '')
}

/**
 * The gateway base URL for requests that attach the Rayu JWT directly
 * (the hosted image/video generation clients).
 *
 * Same security rule {@link validateCustomBaseURL} applies to a user-supplied
 * provider endpoint, because the same secret rides on it: **https to any real
 * host, plain http only to loopback** (the baked `http://localhost:8080` dev
 * default is the legitimate http case), and no embedded credentials. A
 * misconfigured or hostile `RAYU_GATEWAY_URL=http://attacker.example` must
 * fail here, before the bearer token is sent anywhere — the JWT is a live
 * account credential, not a bearer-less hint.
 *
 * Throws with the offending scheme instead of returning a partial value; the
 * callers surface it verbatim to the user.
 */
export function getSecureRayuGatewayBaseUrl(): string {
  const base = getRayuGatewayBaseUrl()
  let url: URL
  try {
    url = new URL(base)
  } catch {
    throw new Error(
      `Rayu gateway URL ${base ? `"${base}"` : 'is empty'} is not a valid URL. ` +
        'Check RAYU_GATEWAY_URL.',
    )
  }
  if (url.username || url.password) {
    throw new Error(
      'RAYU_GATEWAY_URL must not embed credentials — the Rayu JWT is sent as the Authorization header.',
    )
  }
  if (url.protocol === 'http:') {
    const host = url.hostname.toLowerCase()
    const loopback =
      host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]'
    if (!loopback) {
      throw new Error(
        `Refusing to send the Rayu account token over plaintext http:// to ${host}. ` +
          'Set RAYU_GATEWAY_URL to an https:// URL.',
      )
    }
  } else if (url.protocol !== 'https:') {
    throw new Error(
      `RAYU_GATEWAY_URL must use https (got ${url.protocol}).`,
    )
  }
  return base
}

function sessionPath(): string {
  return join(getRayuAuthConfigDir(), SESSION_FILE)
}

export function readRayuSession(): RayuSessionStore | null {
  try {
    const p = sessionPath()
    if (!existsSync(p)) return null
    return JSON.parse(readFileSync(p, 'utf8')) as RayuSessionStore
  } catch {
    return null
  }
}

const sessionChangeListeners = new Set<() => void>()

/** Subscribe to Rayu OAuth session writes/clears (login/logout/refresh). */
export function onRayuSessionChanged(listener: () => void): () => void {
  sessionChangeListeners.add(listener)
  return () => {
    sessionChangeListeners.delete(listener)
  }
}

function notifyRayuSessionChanged(): void {
  for (const listener of sessionChangeListeners) {
    try {
      listener()
    } catch {
      // Never break session writes due to a subscriber.
    }
  }
}

export function writeRayuSession(store: RayuSessionStore): void {
  const prev = readRayuSession()
  const identityChanged =
    !prev?.accessToken || prev.user?.id !== store.user?.id
  const dir = getRayuAuthConfigDir()
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const p = sessionPath()
  writeFileSync(p, JSON.stringify(store, null, 2), { mode: 0o600 })
  try {
    chmodSync(p, 0o600)
  } catch {
    // best-effort on non-POSIX
  }
  if (identityChanged) {
    notifyRayuSessionChanged()
  }
}

/** True when a Rayu session token has been stored (user has logged in). */
export function hasRayuSession(): boolean {
  return !!readRayuSession()?.accessToken
}

/**
 * True when the stored session can authenticate now, or can renew itself.
 *
 * `hasRayuSession()` only answers "is there a token on disk". That is not the
 * same question the login gate and /login need: a file whose access token has
 * expired and whose refresh token is missing will never work again, yet the old
 * check still called it signed in. That is what trapped users in an auth error
 * they could only escape with /logout before /login — /login short-circuited on
 * the dead file and told them to switch accounts.
 *
 * An expired access token WITH a refresh token is usable: the next call renews
 * it. If that renewal is refused, the session is cleared (see doRefresh), so the
 * dead state is not left behind.
 */
export function hasUsableRayuSession(now: number = Date.now()): boolean {
  const store = readRayuSession()
  if (!store?.accessToken) return false
  if (!isRayuAccessTokenExpired(store, now)) return true
  return typeof store.refreshToken === 'string' && store.refreshToken.length > 0
}

/**
 * Statuses that mean the refresh token itself is dead, not that the call failed.
 *
 * `POST /cli/refresh` answers 401 for every refusal — expired, revoked, an
 * advanced session epoch, a suspended account (all `UnauthorizedException`).
 * 400 is kept as a defensive case for a malformed payload. A 403 is deliberately
 * NOT here: that controller never returns one, so a 403 more likely came from a
 * proxy/WAF in front of the API, and signing the user out over that would be a
 * false logout.
 */
const DEAD_REFRESH_STATUSES: ReadonlySet<number> = new Set([400, 401])

function isRayuAccessTokenExpired(
  store: RayuSessionStore,
  now: number = Date.now(),
): boolean {
  return !Number.isFinite(store.expiresAt) || now >= store.expiresAt - REFRESH_SKEW_MS
}

/** Forget the stored Rayu session. */
export function clearRayuSession(): void {
  const hadSession = existsSync(sessionPath())
  try {
    rmSync(sessionPath(), { force: true })
  } catch {
    // ignore
  }
  if (hadSession) {
    notifyRayuSessionChanged()
  }
}

/**
 * Best-effort per-tool usage ping. Records which tool the signed-in user
 * invoked (with the active provider/model) so Rayu can track tool usage per
 * user. Never throws, never blocks, and no-ops when not signed in / flag off.
 */
export async function recordRayuToolUsageBestEffort(tool: string): Promise<void> {
  try {
    if (!isUseRayuOAuthEnabled()) return
    const token = await getValidRayuAccessToken()
    if (!token) return
    let provider = 'unknown'
    let model: string | null = null
    try {
      const { getActiveProvider } = await import('../../utils/rayuConfig.js')
      const p = getActiveProvider()
      if (p) {
        provider = p.id
        model = p.defaultModel ?? null
      }
    } catch {
      // active provider unavailable — still record the tool with 'unknown'
    }
    await getFetch()(`${getRayuApiBaseUrl()}/usage`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ provider, model, tool, source: 'cli' }),
    })
  } catch {
    // swallow — usage tracking must never affect the CLI session
  }
}

/**
 * Login gate used before the first model query. Returns a user-facing message
 * when the request should be blocked (Rayu OAuth enabled but no usable Rayu
 * credential), or null when the request may proceed.
 *
 * A Rayu API KEY satisfies this gate as well as an account session. The two are
 * alternative credentials for the same product — rayucode serves its hosted
 * models to any caller with a `rayu_sk_live_…` key — so a user who connected via
 * /connect → Rayu is fully entitled to send a prompt and must not be told to run
 * /login. Only INFERENCE is unlocked this way: /usage, /billing, /topup and the
 * other account surfaces still require a real session, because they talk to the
 * backend with a JWT.
 *
 * Pure/synchronous and cheap so it is safe to call on the prompt hot path — the
 * key's verdict is read from the cached record written by the launch-time check,
 * never fetched here. When USE_RAYU_OAUTH is off this always returns null (no
 * behavior change).
 */
export function rayuLoginGateMessage(): string | null {
  if (!isUseRayuOAuthEnabled()) return null
  if (hasUsableRayuSession()) return null
  if (hasUsableRayuApiKey()) return null
  return 'You need to sign in to use Rayu. Run /login to sign in, or /connect → Rayu to use a Rayu API key, then send your message again.'
}

/**
 * Whether a validated Rayu API key is available, read without importing the
 * API-key module at load time.
 *
 * rayuApiKeyAuth imports rayuConfig (to find the provider) and this module (for
 * hasRayuSession), so a static import here would close a cycle. `require` keeps
 * the gate synchronous — it is called per prompt and cannot await — and any
 * failure degrades to "no key", i.e. the previous behaviour.
 */
function hasUsableRayuApiKey(): boolean {
  try {
    const { hasValidatedRayuApiKey } = require('./rayuApiKeyAuth.js') as typeof import('./rayuApiKeyAuth.js')
    return hasValidatedRayuApiKey()
  } catch {
    return false
  }
}

// --- HTTP (injectable for tests) -------------------------------------------

export type FetchLike = (
  url: string,
  init?: {
    method?: string
    headers?: Record<string, string>
    body?: string
  },
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>

let fetchOverride: FetchLike | null = null

export function _setRayuFetchForTesting(f: FetchLike | null): void {
  fetchOverride = f
}

function getFetch(): FetchLike {
  if (fetchOverride) return fetchOverride
  return globalThis.fetch as unknown as FetchLike
}

/**
 * Return a non-expired access token, refreshing via /cli/refresh when needed.
 * Returns null when the user is not logged in or the session cannot be renewed.
 */
export async function getValidRayuAccessToken(): Promise<string | null> {
  const store = readRayuSession()
  if (!store?.accessToken) return null
  if (!isRayuAccessTokenExpired(store)) {
    return store.accessToken
  }
  // Access token expired (or about to) — refresh.
  return refreshRayuAccessToken(store.accessToken)
}

/** A refresh that is already in flight, shared by every caller in this process. */
let refreshInFlight: Promise<string | null> | null = null

/**
 * Exchange the stored refresh token for a new access token.
 *
 * `staleAccessToken` is the access token the caller found invalid. It lets a
 * 401-triggered refresh notice that another process (the VS Code engine, a
 * second terminal) has already renewed the session, in which case the new token
 * is returned without another network round trip.
 *
 * Never throws. A DEFINITIVE refusal (see DEAD_REFRESH_STATUSES — expired,
 * revoked, session epoch advanced, or signed by a rotated secret) clears the
 * stored session, so the login gate and /login both stop treating it as signed
 * in. A transient failure (offline, timeout, 5xx, a proxy 403) leaves it in
 * place: the token may still work on the next try, and logging the user out over
 * a network blip is worse.
 */
export function refreshRayuAccessToken(
  staleAccessToken?: string,
): Promise<string | null> {
  const store = readRayuSession()
  if (!store) return Promise.resolve(null)

  if (
    staleAccessToken &&
    store.accessToken &&
    store.accessToken !== staleAccessToken &&
    !isRayuAccessTokenExpired(store)
  ) {
    return Promise.resolve(store.accessToken)
  }

  if (refreshInFlight) return refreshInFlight

  const run = doRefresh(store)
  refreshInFlight = run
  const clearInFlight = (): void => {
    if (refreshInFlight === run) refreshInFlight = null
  }
  void run.then(clearInFlight, clearInFlight)
  return run
}

/**
 * Has the stored session moved on since `store` was read?
 *
 * A refresh is an async round trip, and the session file can be rewritten
 * meanwhile — the user runs /login, another terminal refreshes, or the VS Code
 * engine signs in to its own profile. In that case the file no longer describes
 * the request this refresh belongs to, so its result must NOT overwrite it.
 * Returns the file when it is still the one we started from, else null.
 */
function sessionStillCurrent(store: RayuSessionStore): RayuSessionStore | null {
  const latest = readRayuSession()
  if (!latest || latest.refreshToken !== store.refreshToken) return null
  return latest
}

async function doRefresh(store: RayuSessionStore): Promise<string | null> {
  if (typeof store.refreshToken !== 'string' || store.refreshToken.length === 0) {
    // Only drop the file we actually read — never a session another sign-in
    // wrote in the meantime.
    if (sessionStillCurrent(store)) clearRayuSession()
    return null
  }
  try {
    const res = await getFetch()(`${getRayuApiBaseUrl()}/cli/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: store.refreshToken }),
    })
    const current = sessionStillCurrent(store)
    if (!res.ok) {
      if (!current) {
        // Another sign-in landed while this request was in flight; its tokens
        // are newer than anything this refresh could produce.
        return readRayuSession()?.accessToken ?? null
      }
      // A refused refresh token is definitive — but only for the session it was
      // issued from, which `current` confirms is still the one on disk.
      if (DEAD_REFRESH_STATUSES.has(res.status)) clearRayuSession()
      return null
    }
    const data = (await res.json()) as {
      accessToken: string
      refreshToken: string
      expiresAt: number
    }
    if (typeof data?.accessToken !== 'string' || data.accessToken.length === 0) {
      return null
    }
    if (!current) {
      // Another sign-in landed while this refresh was in flight; its newer
      // tokens win over the ones this request just minted.
      return readRayuSession()?.accessToken ?? null
    }
    writeRayuSession({ ...current, ...data })
    return data.accessToken
  } catch {
    return null
  }
}

/**
 * Best-effort usage ping. Records the active provider/model so Rayu can track
 * which providers are used most. Never throws and never blocks the prompt.
 */
export async function recordRayuUsageBestEffort(
  provider: string,
  model: string | null,
): Promise<void> {
  try {
    const token = await getValidRayuAccessToken()
    if (!token) return
    await getFetch()(`${getRayuApiBaseUrl()}/usage`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ provider, model, source: 'cli' }),
    })
  } catch {
    // swallow — usage tracking must never affect the CLI session
  }
}
