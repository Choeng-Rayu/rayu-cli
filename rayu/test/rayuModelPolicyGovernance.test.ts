import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { APIError } from '@anthropic-ai/sdk'
import { hostedModelGovernance } from '../src/services/rayuAuth/rayuModelCatalog.ts'
import { syncRayuHostedProvider } from '../src/services/rayuAuth/rayuHostedProvider.ts'
import { getAssistantMessageFromError } from '../src/services/api/errors.ts'
import {
  getAllProviderModelOptions,
  invalidateRayuConfigCache,
} from '../src/utils/rayuConfig.ts'
import {
  describeModelChoice,
  formatLockedModelNotice,
  isLockedModelAccessStatus,
  resolveModelRequestUrl,
} from '../src/components/SearchableModelPicker.tsx'

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'rayu-policy-gov-'))
  process.env.RAYU_CONFIG_DIR = dir
  invalidateRayuConfigCache()
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
  delete process.env.RAYU_CONFIG_DIR
  invalidateRayuConfigCache()
})

describe('rayu model access policy governance in CLI catalog & picker', () => {
  test('hostedModelGovernance extracts locked status, request URL, recordPrompts, and policy title', () => {
    const gov = hostedModelGovernance([
      {
        code: 'deepseek-v4',
        label: 'DeepSeek V4',
        accessStatus: 'allowed',
      },
      {
        code: 'uncensored-pro',
        label: 'Uncensored Pro',
        accessMode: 'restricted',
        accessStatus: 'request_required',
        requiresPolicy: true,
        recordPrompts: true,
        policyVersion: 2,
        policyTitle: 'Uncensored Model Usage Policy',
        requestUrl: 'https://rayucode.com/dashboard/models/request/uncensored-pro',
      },
    ])

    expect(gov.modelAccessStatuses).toEqual({
      'uncensored-pro': 'request_required',
    })
    expect(gov.modelRequestUrls).toEqual({
      'uncensored-pro': 'https://rayucode.com/dashboard/models/request/uncensored-pro',
    })
    expect(gov.modelRecordPrompts).toEqual({
      'uncensored-pro': true,
    })
    expect(gov.modelPolicyTitles).toEqual({
      'uncensored-pro': 'Uncensored Model Usage Policy',
    })
  })

  test('syncRayuHostedProvider propagates governance metadata into getAllProviderModelOptions', () => {
    syncRayuHostedProvider({
      plan: { code: 'pro', name: 'Pro', priceCents: 2000, availability: 'active' },
      maxDailyTurns: null,
      features: {},
      allowedModels: [
        { code: 'deepseek-v4', label: 'DeepSeek V4', creditMultiplier: 1, accessStatus: 'allowed' },
      ],
      hostedModels: [
        { code: 'deepseek-v4', label: 'DeepSeek V4', creditMultiplier: 1, accessStatus: 'allowed' },
        {
          code: 'uncensored-pro',
          label: 'Uncensored Pro',
          creditMultiplier: 1,
          accessMode: 'restricted',
          accessStatus: 'policy_acceptance_required',
          requiresPolicy: true,
          recordPrompts: true,
          requestUrl: 'https://rayucode.com/dashboard/models/request/uncensored-pro',
        },
      ],
    })

    const options = getAllProviderModelOptions()
    const allowed = options.find((o) => o.model === 'deepseek-v4')
    const gated = options.find((o) => o.model === 'uncensored-pro')

    expect(allowed?.accessStatus).toBeUndefined()
    expect(describeModelChoice(allowed!)).toBe('rayu-hosted · DeepSeek V4')

    expect(gated?.accessStatus).toBe('policy_acceptance_required')
    expect(gated?.requestUrl).toBe('https://rayucode.com/dashboard/models/request/uncensored-pro')
    expect(gated?.recordPrompts).toBe(true)
    expect(describeModelChoice(gated!)).toContain('[Accept Policy]')
    expect(describeModelChoice(gated!)).not.toContain('[Prompts Recorded]')
    expect(isLockedModelAccessStatus(gated?.accessStatus)).toBe(true)
    expect(isLockedModelAccessStatus('identity_verification_required')).toBe(true)
    expect(isLockedModelAccessStatus('allowed')).toBe(false)

    const notice = formatLockedModelNotice(gated!)
    expect(notice).toContain('https://rayucode.com/dashboard/models/request/uncensored-pro')
    expect(notice).not.toContain('recorded')
  })

  test('getAssistantMessageFromError preserves gateway 403 model governance messages and request URLs', () => {
    syncRayuHostedProvider(
      {
        plan: { code: 'pro', name: 'Pro', priceCents: 2000, availability: 'active' },
        maxDailyTurns: null,
        features: {},
        allowedModels: [
          { code: 'deepseek-v4', label: 'DeepSeek V4', creditMultiplier: 1, accessStatus: 'allowed' },
        ],
        hostedModels: [
          { code: 'deepseek-v4', label: 'DeepSeek V4', creditMultiplier: 1, accessStatus: 'allowed' },
        ],
      },
      { activate: true },
    )

    const reqUrl = 'https://rayucode.com/dashboard/models/request/uncensored-pro'
    const err = APIError.generate(
      403,
      {
        error: {
          type: 'permission_error',
          code: 'model_policy_acceptance_required',
          message: `You must accept the current usage policy before using "uncensored-pro": ${reqUrl}`,
          request_url: reqUrl,
        },
      },
      '403 policy acceptance required',
      new Headers(),
    )

    const msg = getAssistantMessageFromError(err, 'uncensored-pro')
    const content = Array.isArray(msg.message.content)
      ? msg.message.content
          .filter((b) => b.type === 'text')
          .map((b) => b.text)
          .join('')
      : String(msg.message.content)

    expect(content).toContain(reqUrl)
    expect(content).toContain('accept the current usage policy')
    expect(content.toLowerCase()).not.toContain('upgrade your plan')

    // Also recognizes gateway's `rayu_code` field even when URL path varies
    const rayuCodeErr = APIError.generate(
      403,
      {
        error: {
          type: 'permission_error',
          rayu_code: 'model_access_request_required',
          message: 'Admin approval required.',
          request_url: 'https://staging.rayucode.com/request/uncensored-pro',
        },
      },
      '403 permission_error',
      new Headers(),
    )
    const rayuCodeMsg = getAssistantMessageFromError(rayuCodeErr, 'uncensored-pro')
    const rayuCodeContent = Array.isArray(rayuCodeMsg.message.content)
      ? rayuCodeMsg.message.content
          .filter((b) => b.type === 'text')
          .map((b) => b.text)
          .join('')
      : String(rayuCodeMsg.message.content)
    expect(rayuCodeContent).toContain('https://staging.rayucode.com/request/uncensored-pro')
    expect(rayuCodeContent.toLowerCase()).not.toContain('upgrade your plan')
  })

  test('resolveModelRequestUrl rejects unsafe schemes and falls back to web base URL', () => {
    expect(
      resolveModelRequestUrl({
        model: 'uncensored-pro',
        requestUrl: 'javascript:alert(1)',
      }),
    ).toContain('/dashboard/models/request/uncensored-pro')
    expect(
      resolveModelRequestUrl({
        model: 'uncensored-pro',
        requestUrl: 'https://custom.rayucode.com/dashboard/models/request/uncensored-pro',
      }),
    ).toBe('https://custom.rayucode.com/dashboard/models/request/uncensored-pro')
  })

  test('model_permission_required 403 tells user to request access from RayuCode team and never suggests plan upgrade', () => {
    syncRayuHostedProvider(
      {
        plan: { code: 'pro', name: 'Pro', priceCents: 2000, availability: 'active' },
        maxDailyTurns: null,
        features: {},
        allowedModels: [
          { code: 'deepseek-v4', label: 'DeepSeek V4', creditMultiplier: 1, accessStatus: 'allowed' },
        ],
        hostedModels: [
          { code: 'deepseek-v4', label: 'DeepSeek V4', creditMultiplier: 1, accessStatus: 'allowed' },
        ],
      },
      { activate: true },
    )

    const permErr = APIError.generate(
      403,
      {
        error: {
          type: 'permission_error',
          rayu_code: 'model_permission_required',
          message:
            'You don\'t have permission to use model "deepseek-4.1-flash-1017-special". Please request access from the RayuCode team.',
        },
      },
      '403 permission_error',
      new Headers(),
    )

    const msg = getAssistantMessageFromError(permErr, 'deepseek-4.1-flash-1017-special')
    const content = Array.isArray(msg.message.content)
      ? msg.message.content
          .filter((b) => b.type === 'text')
          .map((b) => b.text)
          .join('')
      : String(msg.message.content)

    expect(content).toContain('RayuCode team')
    expect(content.toLowerCase()).not.toContain('upgrade')
    expect(content.toLowerCase()).not.toContain('/plans')
    expect(isLockedModelAccessStatus('permission_required')).toBe(true)
    expect(isLockedModelAccessStatus('denied')).toBe(true)
  })

  test('describeModelChoice and formatLockedModelNotice keep discount, policy, and recording labels together and stay silent when recordPrompts is missing or false', () => {
    syncRayuHostedProvider({
      plan: { code: 'pro', name: 'Pro', priceCents: 2000, availability: 'active' },
      maxDailyTurns: null,
      features: {},
      allowedModels: [
        { code: 'deepseek-v4', label: 'DeepSeek V4', creditMultiplier: 1, accessStatus: 'allowed' },
      ],
      hostedModels: [
        {
          code: 'promo-audited',
          label: 'Promo Audited',
          creditMultiplier: 0.8,
          discountPercent: 20,
          accessMode: 'restricted',
          accessStatus: 'policy_acceptance_required',
          requiresPolicy: true,
          recordPrompts: true,
          requestUrl: 'https://rayucode.com/dashboard/models/request/promo-audited',
        },
        {
          code: 'promo-private-false',
          label: 'Promo Private False',
          creditMultiplier: 0.8,
          discountPercent: 20,
          accessMode: 'restricted',
          accessStatus: 'policy_acceptance_required',
          requiresPolicy: true,
          recordPrompts: false,
          requestUrl: 'https://rayucode.com/dashboard/models/request/promo-private-false',
        },
        {
          code: 'promo-private-missing',
          label: 'Promo Private Missing',
          creditMultiplier: 0.8,
          discountPercent: 20,
          accessMode: 'restricted',
          accessStatus: 'policy_acceptance_required',
          requiresPolicy: true,
          requestUrl: 'https://rayucode.com/dashboard/models/request/promo-private-missing',
        },
      ],
    })

    const options = getAllProviderModelOptions()
    const recorded = options.find((o) => o.model === 'promo-audited')!
    const unrecordedFalse = options.find((o) => o.model === 'promo-private-false')!
    const unrecordedMissing = options.find((o) => o.model === 'promo-private-missing')!

    const recordedDesc = describeModelChoice(recorded)
    expect(recordedDesc).toContain('20% off')
    expect(recordedDesc).toContain('[Accept Policy]')
    expect(recordedDesc).toContain('[Prompts Recorded]')
    expect(formatLockedModelNotice(recorded)).toContain('recorded')

    for (const choice of [unrecordedFalse, unrecordedMissing]) {
      const desc = describeModelChoice(choice)
      expect(desc).toContain('20% off')
      expect(desc).toContain('[Accept Policy]')
      expect(desc).not.toContain('[Prompts Recorded]')
      expect(formatLockedModelNotice(choice).toLowerCase()).not.toContain('recorded')
    }
  })
})
