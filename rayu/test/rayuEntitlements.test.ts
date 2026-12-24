import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'rayu-ent-'))
  process.env.RAYU_CONFIG_DIR = dir
  delete process.env.USE_RAYU_OAUTH
})
afterEach(async () => {
  rmSync(dir, { recursive: true, force: true })
  delete process.env.RAYU_CONFIG_DIR
  delete process.env.USE_RAYU_OAUTH
  const m = await import('../src/services/rayuAuth/rayuEntitlements.ts')
  m._resetRayuEntitlementsForTesting()
})

const ent = (features: Record<string, { enabled: boolean; limit?: number | null }>) => ({
  plan: { code: 'free', name: 'Free', priceCents: 0, availability: 'active' },
  maxDailyTurns: 50,
  features,
})

describe('rayuFeatureAllowed', () => {
  test('flag OFF -> always allowed even if cache disables it', async () => {
    const m = await import('../src/services/rayuAuth/rayuEntitlements.ts')
    m._setRayuEntitlementsForTesting(ent({ telegram: { enabled: false } }))
    expect(m.rayuFeatureAllowed('telegram')).toBe(true)
  })

  test('flag ON + signed out + no entitlements -> allowed (login gate governs)', async () => {
    process.env.USE_RAYU_OAUTH = 'true'
    const m = await import('../src/services/rayuAuth/rayuEntitlements.ts')
    m._resetRayuEntitlementsForTesting()
    // no session in temp dir -> not signed in -> gating doesn't double-block
    expect(m.rayuFeatureAllowed('telegram')).toBe(true)
  })

  test('flag ON + signed in + NO entitlements -> DENIED (closes cold-start hole)', async () => {
    process.env.USE_RAYU_OAUTH = 'true'
    const sess = await import('../src/services/rayuAuth/rayuSession.ts')
    const m = await import('../src/services/rayuAuth/rayuEntitlements.ts')
    sess.writeRayuSession({
      accessToken: 'at',
      refreshToken: 'rt',
      expiresAt: Date.now() + 3600_000,
      user: { id: 1, email: 'a@b.c', displayName: null, avatarUrl: null, role: 'user' },
    })
    m._resetRayuEntitlementsForTesting()
    // Signed in but entitlements not yet known: a free user must NOT slip
    // through before the first fetch. Gated features are denied.
    expect(m.rayuFeatureAllowed('telegram')).toBe(false)
    expect(m.rayuFeatureAllowed('image_generation')).toBe(false)
  })

  test('flag ON + feature disabled by admin -> blocked', async () => {
    process.env.USE_RAYU_OAUTH = 'true'
    const m = await import('../src/services/rayuAuth/rayuEntitlements.ts')
    m._setRayuEntitlementsForTesting(
      ent({ telegram: { enabled: false }, image_generation: { enabled: true } }),
    )
    expect(m.rayuFeatureAllowed('telegram')).toBe(false)
    expect(m.rayuFeatureAllowed('image_generation')).toBe(true)
  })

  test('flag ON + unknown feature key -> allowed', async () => {
    process.env.USE_RAYU_OAUTH = 'true'
    const m = await import('../src/services/rayuAuth/rayuEntitlements.ts')
    m._setRayuEntitlementsForTesting(ent({ telegram: { enabled: false } }))
    expect(m.rayuFeatureAllowed('not_a_feature')).toBe(true)
  })

  test('clearRayuEntitlements empties the cache', async () => {
    process.env.USE_RAYU_OAUTH = 'true'
    const m = await import('../src/services/rayuAuth/rayuEntitlements.ts')
    m._setRayuEntitlementsForTesting(ent({ telegram: { enabled: false } }))
    expect(m.getCachedEntitlements()).not.toBeNull()
    m.clearRayuEntitlements()
    expect(m.getCachedEntitlements()).toBeNull()
  })

  test('discards a cache minted for a different signed-in user', async () => {
    process.env.USE_RAYU_OAUTH = 'true'
    const sess = await import('../src/services/rayuAuth/rayuSession.ts')
    const m = await import('../src/services/rayuAuth/rayuEntitlements.ts')
    // Current session is user #1.
    sess.writeRayuSession({
      accessToken: 'at',
      refreshToken: 'rt',
      expiresAt: Date.now() + 3600_000,
      user: { id: 1, email: 'a@b.c', displayName: null, avatarUrl: null, role: 'user' },
    })
    // Cache claims to belong to user #999 -> must be discarded, not trusted.
    m._setRayuEntitlementsForTesting({ ...ent({ telegram: { enabled: true } }), userId: 999 })
    expect(m.getCachedEntitlements()).toBeNull()
  })
})

describe('command-level gating (wiring)', () => {
  test('telegram-bot command soft-gates via paidFeature (stays visible, dispatcher enforces)', async () => {
    const ents = await import('../src/services/rayuAuth/rayuEntitlements.ts')
    const gate = await import('../src/services/rayuAuth/paidFeatureGate.ts')
    const { isCommandEnabled } = await import('../src/types/command.ts')
    const telegram = (await import('../src/commands/telegram-bot/index.ts')).default

    // The command is ALWAYS visible now (no entitlement-based isEnabled) — it
    // declares the paid feature and the slash dispatcher soft-gates execution.
    expect(telegram.paidFeature).toBe('telegram')
    expect(isCommandEnabled(telegram)).toBe(true)

    // Flag off (BYOK/OSS) -> not locked, runs as usual.
    delete process.env.USE_RAYU_OAUTH
    ents._resetRayuEntitlementsForTesting()
    expect(gate.isPaidFeatureLocked('telegram')).toBe(false)

    // Flag on + admin disabled telegram (Free plan) -> locked -> upgrade notice.
    process.env.USE_RAYU_OAUTH = 'true'
    ents._setRayuEntitlementsForTesting(ent({ telegram: { enabled: false } }))
    expect(gate.isPaidFeatureLocked('telegram')).toBe(true)

    // Flag on + admin enabled telegram (paid plan) -> not locked -> runs.
    ents._setRayuEntitlementsForTesting(ent({ telegram: { enabled: true } }))
    expect(gate.isPaidFeatureLocked('telegram')).toBe(false)
  })
})

describe('stale cache refresh (plan upgrade)', () => {
  test('a persisted Free cache refreshes to the upgraded plan (telegram unlocks)', async () => {
    process.env.USE_RAYU_OAUTH = 'true'
    const sess = await import('../src/services/rayuAuth/rayuSession.ts')
    const m = await import('../src/services/rayuAuth/rayuEntitlements.ts')

    // Signed in as user #1.
    sess.writeRayuSession({
      accessToken: 'at',
      refreshToken: 'rt',
      expiresAt: Date.now() + 3600_000,
      user: { id: 1, email: 'a@b.c', displayName: null, avatarUrl: null, role: 'user' },
    })

    // Stale FREE cache (telegram disabled) belonging to user #1 — the state of a
    // user who logged in before upgrading.
    m._resetRayuEntitlementsForTesting()
    m._setRayuEntitlementsForTesting({
      ...ent({ telegram: { enabled: false } }),
      userId: 1,
    })
    expect(m.rayuFeatureAllowed('telegram')).toBe(false) // before refresh

    // Backend now returns the upgraded Basic plan (telegram enabled).
    const origFetch = globalThis.fetch
    globalThis.fetch = (async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        plan: { code: 'basic', name: 'Basic', priceCents: 300, availability: 'active' },
        maxDailyTurns: null,
        features: { telegram: { enabled: true } },
      }),
    })) as unknown as typeof fetch

    try {
      // Reading the cache must kick a background refresh even though the cache
      // is non-null (the bug: it only refreshed when empty).
      m.getCachedEntitlements()
      await new Promise((r) => setTimeout(r, 50))
      const updated = m.getCachedEntitlements()
      expect(updated?.plan.code).toBe('basic')
      expect(m.rayuFeatureAllowed('telegram')).toBe(true)
    } finally {
      globalThis.fetch = origFetch
    }
  })
})

describe('credit allowance shape', () => {
  test('creditAllowance round-trips with creditsPerPeriod (no legacy weekly fields)', async () => {
    const m = await import('../src/services/rayuAuth/rayuEntitlements.ts')
    m._setRayuEntitlementsForTesting({
      ...ent({ telegram: { enabled: true } }),
      creditAllowance: { creditsPerPeriod: 50, topUpEnabled: true },
      creditConfig: { baselineCreditsPer1M: 1000, tokensPerCredit: 1000 },
    })
    const cached = m.getCachedEntitlements()
    expect(cached?.creditAllowance?.creditsPerPeriod).toBe(50)
    expect(cached?.creditAllowance?.topUpEnabled).toBe(true)
    expect(cached?.creditConfig?.tokensPerCredit).toBe(1000)
    // Legacy windowed fields must not exist on the typed shape.
    expect((cached?.creditAllowance as Record<string, unknown>)?.creditsPerWeek).toBeUndefined()
  })
})

describe('hosted model entitlement', () => {
  const hostedEnt = (allowedCodes: string[]) => ({
    plan: { code: allowedCodes.length ? 'pro' : 'free', name: 'P', priceCents: 0, availability: 'active' },
    maxDailyTurns: null,
    features: {},
    allowedModels: allowedCodes.map((c) => ({ code: c, label: c, provider: 'deepseek', creditMultiplier: 1 })),
    hostedModels: [
      { code: 'deepseek-v4-flash', label: 'f', provider: 'deepseek', creditMultiplier: 0.33 },
      { code: 'deepseek-v4-pro', label: 'p', provider: 'deepseek', creditMultiplier: 1 },
    ],
  })

  test('flag OFF -> entitled (gating off)', async () => {
    const m = await import('../src/services/rayuAuth/rayuEntitlements.ts')
    m._setRayuEntitlementsForTesting(hostedEnt([]))
    expect(m.isHostedModelEntitled('deepseek-v4-pro')).toBe(true)
  })

  test('flag ON + free (no allowed models) -> NOT entitled', async () => {
    process.env.USE_RAYU_OAUTH = 'true'
    const m = await import('../src/services/rayuAuth/rayuEntitlements.ts')
    m._setRayuEntitlementsForTesting(hostedEnt([]))
    expect(m.isHostedModelEntitled('deepseek-v4-pro')).toBe(false)
  })

  test('flag ON + paid (model in allowed) -> entitled; other model -> not', async () => {
    process.env.USE_RAYU_OAUTH = 'true'
    const m = await import('../src/services/rayuAuth/rayuEntitlements.ts')
    m._setRayuEntitlementsForTesting(hostedEnt(['deepseek-v4-pro']))
    expect(m.isHostedModelEntitled('deepseek-v4-pro')).toBe(true)
    expect(m.isHostedModelEntitled('deepseek-v4-flash')).toBe(false)
  })

  test('flag ON + no entitlements cached -> fail open (entitled)', async () => {
    process.env.USE_RAYU_OAUTH = 'true'
    const m = await import('../src/services/rayuAuth/rayuEntitlements.ts')
    m._resetRayuEntitlementsForTesting()
    expect(m.isHostedModelEntitled('deepseek-v4-pro')).toBe(true)
  })

  test('PAYG: hasHostedModelAccess true with a funded top-up on a feature-less plan', async () => {
    process.env.USE_RAYU_OAUTH = 'true'
    const m = await import('../src/services/rayuAuth/rayuEntitlements.ts')
    // Free plan whose allowedModels is EXPLICITLY empty — normally denied
    // client-side. A positive topupBalance buys gateway usage (the Rust
    // gateway's payg_available bypass), so access must be true.
    m._setRayuEntitlementsForTesting({ ...hostedEnt([]), topupBalance: 42 })
    expect(m.hasHostedModelAccess()).toBe(true)
    expect(m.hasPositiveTopupBalance()).toBe(true)
  })

  test('PAYG: zero / unknown topupBalance does not unlock access', async () => {
    process.env.USE_RAYU_OAUTH = 'true'
    const m = await import('../src/services/rayuAuth/rayuEntitlements.ts')
    m._setRayuEntitlementsForTesting({ ...hostedEnt([]), topupBalance: 0 })
    expect(m.hasHostedModelAccess()).toBe(false)
    expect(m.hasPositiveTopupBalance()).toBe(false)
    // Field absent = unknown -> no unlock; existing empty-list denial holds.
    m._setRayuEntitlementsForTesting(hostedEnt([]))
    expect(m.hasHostedModelAccess()).toBe(false)
    expect(m.hasPositiveTopupBalance()).toBe(false)
  })

  test('hasPositiveTopupBalance is false when OAuth is off (no gating effect)', async () => {
    const m = await import('../src/services/rayuAuth/rayuEntitlements.ts')
    m._setRayuEntitlementsForTesting({ ...hostedEnt([]), topupBalance: 999 })
    expect(m.hasPositiveTopupBalance()).toBe(false)
  })

  test('PAYG: no entitlements cached -> hasHostedModelAccess fails open', async () => {
    process.env.USE_RAYU_OAUTH = 'true'
    const m = await import('../src/services/rayuAuth/rayuEntitlements.ts')
    m._resetRayuEntitlementsForTesting()
    expect(m.hasHostedModelAccess()).toBe(true)
    // ...while the top-up predicate itself never fabricates access.
    expect(m.hasPositiveTopupBalance()).toBe(false)
  })

  test('upgrade message includes the /plans link', async () => {
    process.env.RAYU_WEB_URL = 'https://web.example.test'
    const m = await import('../src/services/rayuAuth/rayuEntitlements.ts')
    const msg = m.hostedModelUpgradeMessage()
    expect(msg).toContain('https://web.example.test/plans')
    delete process.env.RAYU_WEB_URL
  })

  test('PAYG: an awaited refresh picks up topupBalance and unlocks the gate (the /topup paid path)', async () => {
    // WHY: the PAYG unlock reads topupBalance from the ENTITLEMENTS cache, and
    // /topup used to only re-read the balance from /v1/credits — leaving the
    // stale pre-purchase cache in place for up to 30s, so the first hosted
    // generation after paying was still refused with "upgrade your plan". The
    // fix awaits refreshRayuEntitlements() when the poll reports `paid`; this
    // proves that an awaited refresh flips the gate synchronously.
    process.env.USE_RAYU_OAUTH = 'true'
    const sess = await import('../src/services/rayuAuth/rayuSession.ts')
    const m = await import('../src/services/rayuAuth/rayuEntitlements.ts')
    const savedAuthDir = process.env.RAYU_AUTH_CONFIG_DIR
    // The refresh persists AND syncs the rayu-hosted provider — keep every
    // write inside the temp dir.
    process.env.RAYU_AUTH_CONFIG_DIR = dir
    try {
      sess.writeRayuSession({
        accessToken: 'at',
        refreshToken: 'rt',
        expiresAt: Date.now() + 3600_000,
        user: { id: 1, email: 'a@b.c', displayName: null, avatarUrl: null, role: 'user' },
      })
      // Pre-purchase cache: Free, feature off, no balance.
      m._setRayuEntitlementsForTesting({
        ...ent({ image_generation: { enabled: false } }),
        allowedModels: [],
        topupBalance: 0,
        userId: 1,
      })
      const gate = await import('../src/services/rayuAuth/paidFeatureGate.ts')
      expect(gate.isPaidFeatureLocked('image_generation')).toBe(true)

      // The backend answer AFTER the payment landed (what /topup triggers).
      const real = globalThis.fetch
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            ...ent({ image_generation: { enabled: false } }),
            allowedModels: [],
            topupBalance: 5000,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )) as unknown as typeof fetch
      try {
        const refreshed = await m.refreshRayuEntitlements()
        expect(refreshed?.topupBalance).toBe(5000)
      } finally {
        globalThis.fetch = real
      }
      expect(m.hasPositiveTopupBalance()).toBe(true)
      expect(gate.isPaidFeatureLocked('image_generation')).toBe(false)
      expect(m.hasHostedModelAccess()).toBe(true)
    } finally {
      if (savedAuthDir === undefined) delete process.env.RAYU_AUTH_CONFIG_DIR
      else process.env.RAYU_AUTH_CONFIG_DIR = savedAuthDir
    }
  })

  test('accepts and preserves additive discountPercent on entitlements models', async () => {
    const m = await import('../src/services/rayuAuth/rayuEntitlements.ts')
    const payload = {
      ...hostedEnt(['free-promo']),
      allowedModels: [
        { code: 'free-promo', label: 'Free Promo', creditMultiplier: 0, discountPercent: 100 },
      ],
      hostedModels: [
        { code: 'free-promo', label: 'Free Promo', creditMultiplier: 0, discountPercent: 100 },
        { code: 'sale-model', label: 'Sale', creditMultiplier: 0.8, discountPercent: 20 },
        { code: 'regular', label: 'Regular', creditMultiplier: 1, discountPercent: 0 },
        { code: 'legacy', label: 'Legacy', creditMultiplier: 1 },
      ],
    }
    expect(m.isEntitlementsPayload(payload)).toBe(true)
    m._setRayuEntitlementsForTesting(payload)
    expect(m.getCachedEntitlements()?.hostedModels?.map((x) => x.discountPercent)).toEqual([
      100,
      20,
      0,
      undefined,
    ])
  })
})

describe('dynamic add-on refresh, race safety, and bounded revalidation', () => {
  const origFetch = globalThis.fetch
  let savedAuthDir: string | undefined

  const addonModel = (code: string, accessStatus: string) => ({
    code,
    label: code,
    creditMultiplier: 1,
    accessStatus,
  })
  const freeEnt = (
    allowedModels: ReturnType<typeof addonModel>[],
    hostedModels = [addonModel('addon-model', allowedModels.length ? 'allowed' : 'request_required')],
  ) => ({
    plan: { code: 'free', name: 'Free', priceCents: 0, availability: 'active' },
    maxDailyTurns: null,
    features: {},
    allowedModels,
    hostedModels,
    topupBalance: 0,
  })
  const jsonRes = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    })

  beforeEach(async () => {
    savedAuthDir = process.env.RAYU_AUTH_CONFIG_DIR
    process.env.USE_RAYU_OAUTH = 'true'
    process.env.RAYU_AUTH_CONFIG_DIR = dir
    const sess = await import('../src/services/rayuAuth/rayuSession.ts')
    sess.writeRayuSession({
      accessToken: 'at-1',
      refreshToken: 'rt-1',
      expiresAt: Date.now() + 3600_000,
      user: { id: 1, email: 'u1@b.c', displayName: null, avatarUrl: null, role: 'user' },
    })
  })

  afterEach(async () => {
    globalThis.fetch = origFetch
    if (savedAuthDir === undefined) delete process.env.RAYU_AUTH_CONFIG_DIR
    else process.env.RAYU_AUTH_CONFIG_DIR = savedAuthDir
    const { invalidateRayuConfigCache } = await import('../src/utils/rayuConfig.ts')
    invalidateRayuConfigCache()
  })

  test('refreshHostedCatalog beats a stale pre-purchase in-flight refresh without changing activeProvider', async () => {
    const m = await import('../src/services/rayuAuth/rayuEntitlements.ts')
    const { refreshHostedCatalog, syncRayuHostedProvider } = await import(
      '../src/services/rayuAuth/rayuHostedProvider.ts'
    )
    const { getAllProviderModelOptions, invalidateRayuConfigCache, loadRayuConfig, upsertProvider } =
      await import('../src/utils/rayuConfig.ts')

    invalidateRayuConfigCache()
    upsertProvider(
      { id: 'custom-byok', kind: 'openai-compatible', baseURL: 'https://example.test/v1', models: ['m1'] },
      true,
    )
    const stale = freeEnt([])
    const unlocked = freeEnt([addonModel('addon-model', 'allowed')])
    m._setRayuEntitlementsForTesting({ ...stale, userId: 1 } as never)
    syncRayuHostedProvider(stale as never)

    let resolveStale!: (res: Response) => void
    let calls = 0
    globalThis.fetch = (async () =>
      ++calls === 1 ? new Promise<Response>((r) => { resolveStale = r }) : jsonRes(unlocked)) as unknown as typeof fetch

    const prePurchase = m.refreshRayuEntitlements()
    try {
      expect(await refreshHostedCatalog()).toBe(true)
      expect(calls).toBe(2)
    } finally {
      resolveStale?.(jsonRes(stale))
      await prePurchase
    }

    expect(m.hasHostedModelAccess()).toBe(true)
    expect(m.isHostedModelEntitled('addon-model')).toBe(true)
    expect(getAllProviderModelOptions().find((o) => o.model === 'addon-model')?.accessStatus).toBeUndefined()
    expect(loadRayuConfig().activeProvider).toBe('custom-byok')
  })

  test('revalidateHostedModelAccess coalesces, bounds genuine denial, keeps failures denied, and unlocks after purchase', async () => {
    const m = await import('../src/services/rayuAuth/rayuEntitlements.ts')
    const empty = freeEnt([])
    const unlocked = freeEnt([addonModel('addon-model', 'allowed')])

    m._setRayuEntitlementsForTesting({ ...empty, userId: 1 } as never)
    let calls = 0
    globalThis.fetch = (async () => {
      calls += 1
      await new Promise((r) => setTimeout(r, 10))
      return jsonRes(empty)
    }) as unknown as typeof fetch

    expect(await Promise.all([
      m.revalidateHostedModelAccess(),
      m.revalidateHostedModelAccess(),
      m.revalidateHostedModelAccess(),
    ])).toEqual([false, false, false])
    expect(calls).toBe(1)
    expect(await m.revalidateHostedModelAccess()).toBe(false)
    expect(calls).toBe(1)

    m._resetRayuEntitlementsForTesting()
    m._setRayuEntitlementsForTesting({ ...empty, userId: 1 } as never)
    globalThis.fetch = (async () => new Response('down', { status: 503 })) as unknown as typeof fetch
    expect(await m.revalidateHostedModelAccess()).toBe(false)

    m._resetRayuEntitlementsForTesting()
    m._setRayuEntitlementsForTesting({ ...empty, userId: 1 } as never)
    globalThis.fetch = (async () => jsonRes(unlocked)) as unknown as typeof fetch
    expect(await m.revalidateHostedModelAccess()).toBe(true)
    expect(m.isHostedModelEntitled('addon-model')).toBe(true)
  })

  test('in-flight refresh for previous user cannot commit after logout or account switch', async () => {
    const sess = await import('../src/services/rayuAuth/rayuSession.ts')
    const m = await import('../src/services/rayuAuth/rayuEntitlements.ts')

    let resolveUser1!: (res: Response) => void
    globalThis.fetch = (async () =>
      new Promise<Response>((r) => { resolveUser1 = r })) as unknown as typeof fetch

    const user1Refresh = m.refreshRayuEntitlements()
    await new Promise((r) => setTimeout(r, 10))

    m.clearRayuEntitlements()
    sess.writeRayuSession({
      accessToken: 'at-2',
      refreshToken: 'rt-2',
      expiresAt: Date.now() + 3600_000,
      user: { id: 2, email: 'u2@b.c', displayName: null, avatarUrl: null, role: 'user' },
    })

    resolveUser1(jsonRes(freeEnt([addonModel('user1-addon', 'allowed')])))
    await user1Refresh
    expect(m.getCachedEntitlements()).toBeNull()
  })
})
