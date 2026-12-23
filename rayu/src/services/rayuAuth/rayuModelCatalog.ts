// Pure mappers from a Rayu model catalog to the per-model maps stored on a
// provider config (`modelLabels`, `modelContextWindows`).
//
// Shared by BOTH Rayu providers, which receive the same catalog shape from two
// different endpoints:
//   • 'rayu-hosted' (JWT)     — allowedModels/hostedModels from /me/entitlements
//   • 'rayu'        (API key) — the data[] array from GET {gateway}/v1/models
// Keeping them here means a rename or a context-window change in the admin
// dashboard is interpreted identically no matter which credential fetched it.
//
// This module is deliberately DEPENDENCY-FREE: it is imported by
// rayuHostedProvider (login path) and by the API-key catalog fetcher, and
// neither should pay for the other's imports. Pure functions only — no I/O, no
// config reads — so the whole contract is directly testable.

/**
 * The minimum a catalog entry must provide to be mapped. Both the entitlements
 * `AllowedModel` and the gateway's `/v1/models` item satisfy it structurally, so
 * neither caller has to fabricate fields it doesn't have.
 */
export type CatalogModelEntry = {
  /** Model id as it goes on the wire. */
  code: string
  /** Admin-typed display name, if any. */
  label?: string | null
  /** Admin-authored customer-facing plain-text summary, if published. */
  description?: string | null
  /** Admin-configured context window in tokens, if any. */
  contextWindow?: number | null
  /** Admin-configured integer discount percent (0..100). Missing or 0 means no discount. */
  discountPercent?: number | null
  supportsReasoning?: boolean
  supportsImage?: boolean
  supportsTools?: boolean
  accessMode?: 'public' | 'restricted'
  accessStatus?: string | null
  requiresPolicy?: boolean
  recordPrompts?: boolean
  policyVersion?: number | null
  policyTitle?: string | null
  requestUrl?: string | null
}

/**
 * Build the per-model display-name map from a catalog.
 *
 * A name is only recorded when it ADDS something: a blank label, or one that just
 * repeats the model id, is left out so the picker shows the id once instead of
 * "deepseek-v4-pro — deepseek-v4-pro". Names are trimmed but never rewritten —
 * what the admin typed is what the user sees.
 */
export function hostedModelLabels(
  catalog: ReadonlyArray<CatalogModelEntry>,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const m of catalog) {
    const label = typeof m.label === 'string' ? m.label.trim() : ''
    if (!label || label === m.code) continue
    out[m.code] = label
  }
  return out
}

/**
 * Build the per-model customer-description map from a catalog.
 *
 * Blank descriptions deliberately disappear rather than becoming a blank picker
 * row. The backend normalizes them too, but this keeps an old or malformed
 * cached response from degrading the UI.
 */
export function hostedModelDescriptions(
  catalog: ReadonlyArray<CatalogModelEntry>,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const m of catalog) {
    const description = typeof m.description === 'string' ? m.description.trim() : ''
    if (description) out[m.code] = description
  }
  return out
}

/**
 * Build the per-model context-window map from a catalog.
 *
 * Only models the admin gave a usable window are included: a missing, null, or
 * non-positive value must leave the model ABSENT from the map so the CLI keeps
 * its own default instead of budgeting against a bogus window (a 0 would make
 * every request look over-budget). Values are floored to whole tokens.
 */
export function hostedContextWindows(
  catalog: ReadonlyArray<CatalogModelEntry>,
): Record<string, number> {
  const out: Record<string, number> = {}
  for (const m of catalog) {
    const raw = m.contextWindow
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) continue
    out[m.code] = Math.floor(raw)
  }
  return out
}

/**
 * Normalize a catalog discount percentage to an integer in `1..100`, or `0`
 * when missing, disabled, or invalid.
 */
export function normalizeDiscountPercent(raw: unknown): number {
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 1 && raw <= 100
    ? raw
    : 0
}

/**
 * Format a Rayu discount percentage for UI display (e.g. `"20% off"`), or
 * `undefined` when missing, zero, or invalid.
 */
export function formatDiscountBadge(discountPercent: unknown): string | undefined {
  const pct = normalizeDiscountPercent(discountPercent)
  return pct > 0 ? `${pct}% off` : undefined
}

/**
 * Build the per-model discount-percent map from a catalog.
 *
 * Only active integer discounts (`1..100`) are recorded; missing, `0`, or
 * invalid values stay absent so clients hide zero discounts and never invent one.
 */
export function hostedModelDiscounts(
  catalog: ReadonlyArray<CatalogModelEntry>,
): Record<string, number> {
  const out: Record<string, number> = {}
  for (const m of catalog) {
    const pct = normalizeDiscountPercent(m.discountPercent)
    if (pct > 0) out[m.code] = pct
  }
  return out
}

/**
 * A comparable summary of what the model picker would render for a catalog:
 * ids + names + descriptions + windows + discounts, so a rename, description,
 * context-window, or discount change counts as a change too (not just an added
 * or removed model).
 *
 * Used to decide whether a refresh actually moved anything and the picker needs
 * to re-render.
 */
export function catalogSignature(
  models: ReadonlyArray<string>,
  labels: Readonly<Record<string, string>> | undefined,
  windows: Readonly<Record<string, number>> | undefined,
  descriptions?: Readonly<Record<string, string>>,
  discounts?: Readonly<Record<string, number>>,
): string {
  return models
    .map(
      m =>
        `${m}|${labels?.[m] ?? ''}|${descriptions?.[m] ?? ''}|${windows?.[m] ?? ''}|${discounts?.[m] ?? ''}`,
    )
    .join(',')
}

/** Model ids that read as a cheap/fast tier, used to pick a small-fast default. */
const SMALL_FAST_PATTERN = /flash|mini|lite|small|haiku|air|nano/i

/**
 * Choose the default and small-fast models from an admin-controlled catalog.
 *
 * Nothing is keyed to a model NAME: the only assumption is the widely-used naming
 * convention that marks a cheap tier, and when nothing matches we reuse the
 * primary model rather than guessing. An admin can add, rename or remove models
 * freely and this still lands on something usable.
 *
 * Shared by the /connect wizard (which sets these when the key is first entered)
 * and the catalog refresh (which BACKFILLS them — the provider created from a
 * RAYU_API_KEY environment variable has no default model until a catalog is
 * known, and a provider with no default model cannot serve a request).
 */
export function pickRayuDefaultModels(models: ReadonlyArray<string>): {
  defaultModel?: string
  smallFastModel?: string
} {
  if (models.length === 0) return {}
  const primary = models.find(m => !SMALL_FAST_PATTERN.test(m)) ?? models[0]
  const small = models.find(m => SMALL_FAST_PATTERN.test(m)) ?? primary
  return { defaultModel: primary, smallFastModel: small }
}

/**
 * Parse the server's `subagentTiers` object (`/me/entitlements` for rayu-hosted,
 * `GET /v1/models` for the API-key provider) into the tier → model map stored on
 * the provider.
 *
 * The response is untrusted, so only the three known tier names are read, only
 * string values are kept, and a code is kept only when it is in `catalog`. The
 * server already filters tiers to what the account can use; the catalog check
 * also drops a tier that would point at a model this CLI has no record of.
 */
export function parseSubagentTiers(
  raw: unknown,
  catalog: ReadonlyArray<string>,
): Partial<Record<'fast' | 'balanced' | 'capable', string>> {
  const out: Partial<Record<'fast' | 'balanced' | 'capable', string>> = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  const known = new Set(catalog)
  for (const tier of ['fast', 'balanced', 'capable'] as const) {
    const code = (raw as Record<string, unknown>)[tier]
    if (typeof code === 'string' && known.has(code)) out[tier] = code
  }
  return out
}

/** Preserve explicit catalog capabilities; absent is unknown, never false. */
export function hostedModelCapabilities(catalog: ReadonlyArray<CatalogModelEntry>): {
  modelSupportsThinking: Record<string, boolean>
  modelSupportsImage: Record<string, boolean>
  modelSupportsTools: Record<string, boolean>
} {
  const map = (field: 'supportsReasoning' | 'supportsImage' | 'supportsTools') =>
    Object.fromEntries(catalog.filter(m => typeof m[field] === 'boolean').map(m => [m.code, m[field] as boolean]))
  return {
    modelSupportsThinking: map('supportsReasoning'),
    modelSupportsImage: map('supportsImage'),
    modelSupportsTools: map('supportsTools'),
  }
}

/**
 * Extract per-model access governance metadata (approval status, request URL,
 * prompt-recording flag, and policy title) from a Rayu catalog payload.
 */
export function hostedModelGovernance(catalog: ReadonlyArray<CatalogModelEntry>): {
  modelAccessStatuses: Record<string, string>
  modelRequestUrls: Record<string, string>
  modelRecordPrompts: Record<string, boolean>
  modelPolicyTitles: Record<string, string>
} {
  const modelAccessStatuses: Record<string, string> = {}
  const modelRequestUrls: Record<string, string> = {}
  const modelRecordPrompts: Record<string, boolean> = {}
  const modelPolicyTitles: Record<string, string> = {}

  for (const m of catalog) {
    if (typeof m.accessStatus === 'string' && m.accessStatus.trim() && m.accessStatus !== 'allowed') {
      modelAccessStatuses[m.code] = m.accessStatus.trim()
    }
    if (typeof m.requestUrl === 'string' && m.requestUrl.trim()) {
      modelRequestUrls[m.code] = m.requestUrl.trim()
    }
    if (m.recordPrompts === true) {
      modelRecordPrompts[m.code] = true
    }
    if (typeof m.policyTitle === 'string' && m.policyTitle.trim()) {
      modelPolicyTitles[m.code] = m.policyTitle.trim()
    }
  }

  return {
    modelAccessStatuses,
    modelRequestUrls,
    modelRecordPrompts,
    modelPolicyTitles,
  }
}
