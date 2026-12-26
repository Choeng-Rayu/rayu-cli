// Searchable, cross-provider model picker for Rayu-CLI. Type to filter models
// across ALL configured OpenAI-compatible providers (matches model id +
// provider), then arrow keys + Enter to select (handled by Select).
//
// The list is rendered by the proven Select component (handles overlay focus,
// navigation, and match highlighting). A lightweight useInput only builds the
// search query from printable characters — Select ignores those, so there is
// no input conflict.
import * as React from 'react'
import { Box, Text, useInput } from '../ink.js'
import { Select } from './CustomSelect/index.js'
import { useSetAppState } from '../state/AppState.js'
import {
  RAYU_MODEL_SEP,
  getAllProviderModelOptions,
  setActiveProviderModel,
  type RayuModelChoice,
} from '../utils/rayuConfig.js'
import { refreshModelPickerCatalog } from '../utils/model/refreshModelPickerCatalog.js'
import {
  getSettingsForSource,
  updateSettingsForSource,
} from '../utils/settings/settings.js'
import { openBrowser } from '../utils/browser.js'
import {
  getRayuApiBaseUrl,
  getRayuWebBaseUrl,
  getValidRayuAccessToken,
} from '../services/rayuAuth/rayuSession.js'
import { formatDiscountBadge } from '../services/rayuAuth/rayuModelCatalog.js'

type OnDone = (result?: string, options?: { display?: string }) => void

const LOCKED_ACCESS_STATUSES = new Set([
  'request_required',
  'request_pending',
  'request_rejected',
  'policy_acceptance_required',
  'identity_verification_required',
  'permission_required',
  'denied',
])

export function isLockedModelAccessStatus(status?: string): boolean {
  return Boolean(status && LOCKED_ACCESS_STATUSES.has(status))
}

export function resolveModelRequestUrl(choice: Pick<RayuModelChoice, 'model' | 'requestUrl'>): string {
  const raw = choice.requestUrl?.trim()
  if (raw) {
    try {
      const parsed = new URL(raw)
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        return parsed.toString()
      }
    } catch {
      // Fall through to safe web-base fallback.
    }
  }
  return `${getRayuWebBaseUrl()}/dashboard/models/request/${encodeURIComponent(choice.model)}`
}

export function formatLockedModelNotice(choice: RayuModelChoice): string {
  const display = choice.label ? `${choice.label} (${choice.model})` : choice.model
  const url = resolveModelRequestUrl(choice)
  const recordingNotice = choice.recordPrompts
    ? ' Note: Prompts and outputs are recorded for this model.'
    : ''
  switch (choice.accessStatus) {
    case 'request_pending':
      return `Your access request for "${display}" is pending RayuCode team review. Track status or review the policy here: ${url}${recordingNotice}`
    case 'policy_acceptance_required':
      return `You have permission to use "${display}", but you must accept the current usage policy before using it: ${url}${recordingNotice}`
    case 'identity_verification_required':
      return `You have an assignment for "${display}", but identity verification is required before use. Upload your ID document here: ${url}${recordingNotice}`
    case 'request_rejected':
      return `Your previous access request for "${display}" was declined by the RayuCode team. Submit a new request and accept the usage policy here: ${url}${recordingNotice}`
    case 'denied':
      return `Your access to "${display}" was revoked by an administrator. Contact the RayuCode team if you believe this is an error.${recordingNotice}`
    default:
      return `You don't have permission to use "${display}". Please request access from the RayuCode team and accept the usage policy here: ${url}${recordingNotice}`
  }
}

export function SearchableModelPicker({
  onDone,
  onSelectModel,
  title,
  headerTip,
}: {
  onDone: OnDone
  /**
   * Optional selection handler. When provided, the picker calls this instead of
   * setting the MAIN active provider/model — used by /subagent_models to persist
   * an agent selection (possibly on a different provider) without touching the
   * main agent. Receives the decoded providerId + model.
   */
  onSelectModel?: (providerId: string, model: string) => void
  /** Optional heading (defaults to "Select a model"). */
  title?: string
  /** Optional dim tip line shown under the heading (e.g. a cost note). */
  headerTip?: string
}): React.ReactNode {
  const setAppState = useSetAppState()
  const [all, setAll] = React.useState(() => getAllProviderModelOptions())
  const [query, setQuery] = React.useState('')
  const [lockedChoice, setLockedChoice] = React.useState<RayuModelChoice | null>(null)
  const [acceptingTerms, setAcceptingTerms] = React.useState(false)
  const [acceptError, setAcceptError] = React.useState<string | null>(null)

  async function acceptPolicyInTerminal(choice: RayuModelChoice): Promise<void> {
    setAcceptingTerms(true)
    setAcceptError(null)
    try {
      const token = await getValidRayuAccessToken()
      if (!token) {
        setAcceptError(
          'In-terminal acceptance requires a Rayu account login. Open the Web link below instead.',
        )
        return
      }
      const apiBase = getRayuApiBaseUrl().replace(/\/+$/, '')
      const detailRes = await fetch(
        `${apiBase}/me/model-access/${encodeURIComponent(choice.model)}`,
        {
          headers: {
            Authorization: `Bearer ${token}`,
            'x-rayu-client': 'cli',
          },
        },
      )
      if (!detailRes.ok) {
        setAcceptError(`Could not load policy terms (HTTP ${detailRes.status}). Open Web link instead.`)
        return
      }
      const detail = (await detailRes.json()) as {
        accessStatus?: string
        policy?: { version?: number; recordPrompts?: boolean } | null
      }
      if (detail.accessStatus === 'allowed') {
        await refreshModelPickerCatalog().catch(() => {})
        if (onSelectModel) {
          onSelectModel(choice.providerId, choice.model)
          onDone(`Set subagent model to ${choice.model}`)
        } else {
          if (choice.providerId) setActiveProviderModel(choice.providerId, choice.model)
          setAppState(prev => ({
            ...prev,
            mainLoopModel: choice.model,
            mainLoopModelForSession: null,
          }))
          const cur = getSettingsForSource('userSettings') ?? {}
          updateSettingsForSource('userSettings', { ...cur, model: choice.model })
          onDone(`Switched model to ${choice.model}`)
        }
        return
      }
      if (
        detail.accessStatus &&
        detail.accessStatus !== 'policy_acceptance_required'
      ) {
        setAcceptError(
          `Model status is "${detail.accessStatus}". Request access from the RayuCode team or open the Web link below.`,
        )
        return
      }
      const version = detail.policy?.version
      if (!version || !Number.isInteger(version)) {
        setAcceptError('Active policy version unavailable. Open Web link instead.')
        return
      }
      const acceptRes = await fetch(
        `${apiBase}/me/model-access/${encodeURIComponent(choice.model)}/accept-policy`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            'x-rayu-client': 'cli',
          },
          body: JSON.stringify({
            acceptedPolicyVersion: version,
            agreeToPolicy: true,
            acknowledgeRecording: Boolean(detail.policy?.recordPrompts ?? choice.recordPrompts),
            source: 'in_app_acceptance',
          }),
        },
      )
      if (!acceptRes.ok) {
        const body = (await acceptRes.json().catch(() => ({}))) as { message?: string }
        if (acceptRes.status === 409) {
          setAcceptError(
            'Policy terms were updated to a newer version. Review them on the Web link or select Accept again to load the latest version.',
          )
          return
        }
        setAcceptError(
          body.message || `Could not accept policy (HTTP ${acceptRes.status}). Open Web link instead.`,
        )
        return
      }
      await refreshModelPickerCatalog().catch(() => {})
      if (onSelectModel) {
        onSelectModel(choice.providerId, choice.model)
        onDone(`Accepted usage terms and set subagent model to ${choice.model}`)
      } else {
        if (choice.providerId) setActiveProviderModel(choice.providerId, choice.model)
        setAppState(prev => ({
          ...prev,
          mainLoopModel: choice.model,
          mainLoopModelForSession: null,
        }))
        const cur = getSettingsForSource('userSettings') ?? {}
        updateSettingsForSource('userSettings', { ...cur, model: choice.model })
        onDone(`Accepted usage terms (v${version}) and switched model to ${choice.model}`)
      }
    } catch (err) {
      setAcceptError(err instanceof Error ? err.message : 'Failed to accept usage policy.')
    } finally {
      setAcceptingTerms(false)
    }
  }

  // Both Rayu catalogs are server-driven, so a model the admin added (or renamed)
  // seconds ago may not be in the config this component just read — the launch
  // refresh is asynchronous. Refresh once on open and re-read only if the list
  // actually changed, so the picker never shows a stale catalog and never
  // re-renders for nothing.
  React.useEffect(() => {
    let alive = true
    // Refresh both Rayu providers in parallel: the OAuth hosted catalog and the
    // API-key catalog. Either may be absent (no session / no key), in which case
    // it returns false immediately.
    void refreshModelPickerCatalog().then(changed => {
      if (alive && changed) {
        const updated = getAllProviderModelOptions()
        setAll(updated)
        setLockedChoice(prev => {
          if (!prev) return null
          const next = updated.find(o => o.value === prev.value)
          return next && isLockedModelAccessStatus(next.accessStatus) ? next : null
        })
      }
    })
    return () => {
      alive = false
    }
  }, [])

  const filtered = React.useMemo(() => {
    const q = query.toLowerCase().trim()
    const list = !q
      ? all
      : all.filter(o => {
          // The admin's display name is searchable too: a user who knows the
          // model as "DeepSeek V4 Pro" should not have to know its id first.
          const hay = `${o.providerId} ${o.model} ${o.label ?? ''} ${o.description ?? ''}`.toLowerCase()
          return q.split(/\s+/).every(t => hay.includes(t))
        })
    return list.map(o => ({
      value: o.value,
      // The ID stays the primary label: it is what the request carries and what
      // /model reports, so the list must never make it ambiguous.
      label: o.model,
      description: describeModelChoice(o),
    }))
  }, [query, all])

  // Build the search query from printable keys. Select ignores printable
  // characters (it only acts on navigation keys), so the two coexist.
  useInput((input: string, key: { [k: string]: boolean }) => {
    if (lockedChoice) return
    if (key.backspace || key.delete) {
      setQuery(q => q.slice(0, -1))
      return
    }
    if (input && !key.ctrl && !key.meta && !key.return && !key.escape) {
      // Ignore arrow escape sequences and control chars.
      if (/^[\x20-\x7e]+$/.test(input)) setQuery(q => q + input)
    }
  })

  function onChange(value: string): void {
    const sep = value.indexOf(RAYU_MODEL_SEP)
    const providerId = sep < 0 ? '' : value.slice(0, sep)
    const model = sep < 0 ? value : value.slice(sep + 1)
    // Confirm with the admin's name when there is one, so the user sees the model
    // they recognise — but always alongside the id, which is what actually runs.
    const chosen = all.find(o => o.value === value)
    if (chosen && isLockedModelAccessStatus(chosen.accessStatus)) {
      setLockedChoice(chosen)
      return
    }
    const detail = [chosen?.label, providerId].filter(Boolean).join(' · ')
    // Subagent (or other) target: delegate instead of changing the main model.
    if (onSelectModel) {
      onSelectModel(providerId, model)
      onDone(`Subagent model set to ${model}${detail ? ` (${detail})` : ''}`)
      return
    }
    if (providerId) setActiveProviderModel(providerId, model)
    setAppState(prev => ({
      ...prev,
      mainLoopModel: model,
      mainLoopModelForSession: null,
    }))
    const cur = getSettingsForSource('userSettings') ?? {}
    updateSettingsForSource('userSettings', { ...cur, model })
    onDone(`Model set to ${model}${detail ? ` (${detail})` : ''}`)
  }

  if (lockedChoice) {
    const requestUrl = resolveModelRequestUrl(lockedChoice)
    const notice = formatLockedModelNotice(lockedChoice)
    const isPolicyMode = lockedChoice.accessStatus === 'policy_acceptance_required'
    const heading = isPolicyMode
      ? 'First-time Terms & Conditions required'
      : lockedChoice.accessStatus === 'identity_verification_required'
        ? 'Identity verification required'
        : lockedChoice.accessStatus === 'request_pending'
          ? 'Access request pending review'
          : lockedChoice.accessStatus === 'denied'
            ? 'Model access revoked'
            : 'Permission required'
    const lockedOptions = [
      ...(isPolicyMode
        ? [
            {
              value: 'accept_in_app',
              label: acceptingTerms
                ? 'Saving terms acceptance…'
                : 'Accept Terms & Continue',
              description:
                'Accept the active policy in-terminal and switch to this model immediately',
            },
          ]
        : []),
      ...(lockedChoice.accessStatus !== 'denied'
        ? [
            {
              value: 'open',
              label: isPolicyMode
                ? 'Open policy terms page in browser'
                : lockedChoice.accessStatus === 'identity_verification_required'
                  ? 'Upload ID card for verification (browser)'
                  : 'Request access from the RayuCode team (browser)',
              description: requestUrl,
            },
          ]
        : []),
      {
        value: 'back',
        label: 'Back to model list',
        description: 'Keep your current model unchanged',
      },
      {
        value: 'close',
        label: 'Close and print link',
        description: 'Copy or open the link from terminal output',
      },
    ]
    return (
      <Box flexDirection="column" paddingLeft={1}>
        <Text bold color="warning">
          {heading}: {lockedChoice.label ? `${lockedChoice.label} (${lockedChoice.model})` : lockedChoice.model}
        </Text>
        <Box marginTop={1} flexDirection="column">
          <Text>
            {isPolicyMode
              ? 'You have permission to use this model, but before first use you must accept its Terms & Conditions. RayuCode provides technical access only — you are solely responsible for all prompts and outputs.'
              : lockedChoice.accessStatus === 'request_pending'
                ? 'Your access request has already been submitted and is pending RayuCode team review.'
                : lockedChoice.accessStatus === 'identity_verification_required'
                  ? 'You have an assignment for this model, but identity verification is required before use.'
                  : lockedChoice.accessStatus === 'denied'
                    ? 'Your access to this model was revoked by an administrator. Contact the RayuCode team if you believe this is in error.'
                    : "You don't have permission to use this model. Please request access from the RayuCode team before using it."}
          </Text>
          {lockedChoice.recordPrompts ? (
            <Text color="warning">
              Note: Prompts and outputs are recorded for this model.
            </Text>
          ) : null}
          {acceptError ? (
            <Text color="error">{acceptError}</Text>
          ) : null}
          {lockedChoice.accessStatus !== 'denied' ? (
            <Text>
              Request &amp; policy link: <Text color="brand">{requestUrl}</Text>
            </Text>
          ) : null}
        </Box>
        <Box marginTop={1}>
          <Select
            options={lockedOptions}
            onChange={(action: string) => {
              if (action === 'accept_in_app') {
                if (!acceptingTerms) {
                  void acceptPolicyInTerminal(lockedChoice)
                }
                return
              }
              if (action === 'back') {
                setAcceptError(null)
                setLockedChoice(null)
                return
              }
              if (action === 'open') {
                void openBrowser(requestUrl)
              }
              onDone(notice, { display: 'system' })
            }}
            onCancel={() => {
              setAcceptError(null)
              setLockedChoice(null)
            }}
            visibleOptionCount={lockedOptions.length}
          />
        </Box>
      </Box>
    )
  }

  return (
    <Box flexDirection="column" paddingLeft={1}>
      <Text bold>{title ?? 'Select a model (/connect to add more models)'}</Text>
      {headerTip ? <Text dimColor>{headerTip}</Text> : null}
      <Text>
        Search: <Text color="brand">{query}</Text>
        <Text dimColor>
          {query
            ? `  (${filtered.length} match${filtered.length === 1 ? '' : 'es'})`
            : '  (type to filter by model or provider · ↑↓ + Enter to select)'}
        </Text>
      </Text>
      <Box marginTop={1}>
        {filtered.length === 0 ? (
          <Text dimColor>No models match “{query}”.</Text>
        ) : (
          <Select
            options={filtered}
            onChange={onChange}
            onCancel={() => onDone('Model unchanged.', { display: 'system' })}
            highlightText={query}
            visibleOptionCount={10}
          />
        )}
      </Box>
    </Box>
  )
}

/**
 * Secondary line for one picker row: the admin's customer-facing model summary,
 * the Rayu provider, display name, and context window. All of it comes from the
 * provider config (for rayu-hosted, straight from /me/entitlements), so a dashboard
 * edit is reflected as-is without a CLI release.
 */
export function describeModelChoice(choice: RayuModelChoice): string {
  const parts = [choice.description, choice.providerId].filter(
    (part): part is string => Boolean(part),
  )
  if (choice.label) parts.push(choice.label)
  if (choice.contextWindow && choice.contextWindow > 0) {
    parts.push(`${formatContextTokens(choice.contextWindow)} ctx`)
  }
  const discount = formatDiscountBadge(choice.discountPercent)
  if (discount) parts.push(discount)
  if (
    choice.accessStatus === 'request_required' ||
    choice.accessStatus === 'request_rejected' ||
    choice.accessStatus === 'permission_required'
  ) {
    parts.push('[Request Access]')
  } else if (choice.accessStatus === 'request_pending') {
    parts.push('[Pending Approval]')
  } else if (choice.accessStatus === 'policy_acceptance_required') {
    parts.push('[Accept Policy]')
  } else if (choice.accessStatus === 'identity_verification_required') {
    parts.push('[Verify ID]')
  } else if (choice.accessStatus === 'denied') {
    parts.push('[Revoked]')
  }
  if (choice.recordPrompts) {
    parts.push('[Prompts Recorded]')
  }
  return parts.join(' · ')
}

/** Compact token count for a one-line description: 128000 → "128K". */
export function formatContextTokens(tokens: number): string {
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`
  }
  if (tokens >= 1_000) {
    const k = tokens / 1_000
    return `${Number.isInteger(k) ? k : k.toFixed(1)}K`
  }
  return String(tokens)
}

// Decode a picker value back into { providerId, model } (for callers/tests).
export function decodeModelChoice(value: string): {
  providerId: string
  model: string
} {
  const i = value.indexOf(RAYU_MODEL_SEP)
  return i < 0
    ? { providerId: '', model: value }
    : { providerId: value.slice(0, i), model: value.slice(i + 1) }
}
