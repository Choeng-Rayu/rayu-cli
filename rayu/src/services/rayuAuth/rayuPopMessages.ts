import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'fs'
import { dirname, join } from 'path'
import { getRayuAuthConfigDir } from '../../utils/envUtils.js'
import {
  getRayuApiBaseUrl,
  getRayuWebBaseUrl,
  getValidRayuAccessToken,
} from './rayuSession.js'

export const POP_MESSAGE_TONES = ['info', 'success', 'warning', 'danger'] as const
export type PopMessageTone = (typeof POP_MESSAGE_TONES)[number]

export interface RayuPopMessage {
  id: number
  title: string | null
  body: string
  tone: PopMessageTone
  ctaLabel: string | null
  ctaUrl: string | null
  imageUrl: string | null
  updatedAt: string | null
}

const SEEN_FILE = 'pop-messages-seen-cli.json'
const MAX_SEEN_IDS = 200
const REQUEST_TIMEOUT_MS = 4000

function toPositiveSafeInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    return null
  }
  return value
}

function isSafeBaseUrl(base: string): boolean {
  try {
    const url = new URL(base)
    if (url.username || url.password) return false
    if (url.protocol === 'https:') return Boolean(url.hostname)
    if (url.protocol === 'http:') {
      const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
      return host === 'localhost' || host === '127.0.0.1' || host === '::1'
    }
    return false
  } catch {
    return false
  }
}

export function isSafePopMessageUrl(url: string | null | undefined): boolean {
  if (typeof url !== 'string') return false
  const candidate = url.trim()
  if (candidate.length === 0) return false
  if (candidate.includes('\\')) return false
  if (/[\u0000-\u0020\u007f]/.test(candidate)) return false
  if (candidate.startsWith('//')) return false
  if (candidate.startsWith('/')) return true
  if (!/^https:\/\/[^/?#]+(?:[/?#].*)?$/i.test(candidate)) return false
  try {
    const parsed = new URL(candidate)
    return (
      parsed.protocol === 'https:' &&
      Boolean(parsed.hostname) &&
      !parsed.username &&
      !parsed.password
    )
  } catch {
    return false
  }
}

export function resolvePopMessageUrl(
  raw: string | null | undefined,
  webBase = getRayuWebBaseUrl(),
): string | null {
  if (!isSafePopMessageUrl(raw)) return null
  const candidate = (raw as string).trim()
  if (candidate.startsWith('/')) {
    const cleanBase = webBase.trim().replace(/\/+$/, '')
    if (!isSafeBaseUrl(cleanBase)) return null
    try {
      const resolved = new URL(candidate, `${cleanBase}/`).toString()
      return isSafeBaseUrl(resolved) ? resolved : null
    } catch {
      return null
    }
  }
  return candidate
}

export function normalizeSeenIds(ids: Iterable<unknown>): number[] {
  const seen = new Set<number>()
  for (const raw of ids) {
    const id = toPositiveSafeInt(raw)
    if (id === null) continue
    seen.delete(id)
    seen.add(id)
  }
  return Array.from(seen).slice(-MAX_SEEN_IDS)
}

export function getSeenPopMessagesPath(authDir = getRayuAuthConfigDir()): string {
  return join(authDir, SEEN_FILE)
}

export function readSeenPopMessageIds(authDir = getRayuAuthConfigDir()): number[] {
  const filePath = getSeenPopMessagesPath(authDir)
  try {
    const raw = readFileSync(filePath, 'utf8')
    const parsed = JSON.parse(raw) as unknown
    if (Array.isArray(parsed)) return normalizeSeenIds(parsed)
    if (
      parsed &&
      typeof parsed === 'object' &&
      Array.isArray((parsed as { seenIds?: unknown }).seenIds)
    ) {
      return normalizeSeenIds((parsed as { seenIds: unknown[] }).seenIds)
    }
    return []
  } catch {
    return []
  }
}

export function markPopMessageIdsSeen(
  ids: readonly number[],
  authDir = getRayuAuthConfigDir(),
): number[] {
  const merged = normalizeSeenIds([...readSeenPopMessageIds(authDir), ...ids])
  const filePath = getSeenPopMessagesPath(authDir)
  try {
    const dir = dirname(filePath)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`
    const payload = JSON.stringify(
      { seenIds: merged, updatedAt: new Date().toISOString() },
      null,
      2,
    )
    writeFileSync(tmp, `${payload}\n`, { mode: 0o600 })
    try {
      chmodSync(tmp, 0o600)
    } catch {
      // ignore chmod failures on non-POSIX filesystems
    }
    try {
      renameSync(tmp, filePath)
      try {
        chmodSync(filePath, 0o600)
      } catch {
        // ignore
      }
    } catch {
      try {
        unlinkSync(tmp)
      } catch {
        // ignore
      }
    }
  } catch {
    // Best-effort persistence: never disturb the CLI.
  }
  return merged
}

export function parsePopMessageItem(
  raw: unknown,
  webBase = getRayuWebBaseUrl(),
): RayuPopMessage | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const id = toPositiveSafeInt(r.id)
  if (id === null) return null
  if (typeof r.body !== 'string' || r.body.trim().length === 0) return null
  const tone = (POP_MESSAGE_TONES as readonly string[]).includes(r.tone as string)
    ? (r.tone as PopMessageTone)
    : 'info'
  const title =
    typeof r.title === 'string' && r.title.trim().length > 0 ? r.title.trim() : null
  const rawCtaLabel =
    typeof r.ctaLabel === 'string' && r.ctaLabel.trim().length > 0
      ? r.ctaLabel.trim()
      : null
  const resolvedCtaUrl = resolvePopMessageUrl(
    typeof r.ctaUrl === 'string' ? r.ctaUrl : null,
    webBase,
  )
  const ctaLabel = rawCtaLabel && resolvedCtaUrl ? rawCtaLabel : null
  const ctaUrl = ctaLabel ? resolvedCtaUrl : null
  const imageUrl = resolvePopMessageUrl(
    typeof r.imageUrl === 'string' ? r.imageUrl : null,
    webBase,
  )
  const updatedAt =
    typeof r.updatedAt === 'string' && r.updatedAt.trim().length > 0
      ? r.updatedAt.trim()
      : null

  return {
    id,
    title,
    body: r.body.trim(),
    tone,
    ctaLabel,
    ctaUrl,
    imageUrl,
    updatedAt,
  }
}

export function stripPopMessageMarkdown(body: string): string[] {
  const out: string[] = []
  let inFence = false
  for (const rawLine of body.replace(/\r\n?/g, '\n').split('\n')) {
    const trimmed = rawLine.trim()
    if (trimmed.startsWith('```')) {
      inFence = !inFence
      continue
    }
    if (!trimmed) continue
    const cleaned = inFence
      ? trimmed
      : (() => {
          const withoutPrefix = trimmed
            .replace(/^#{1,6}\s+/, '')
            .replace(/^>\s?/, '')
          const bulletMatch = withoutPrefix.match(/^[-*+]\s+(.*)$/)
          const textPart = bulletMatch ? bulletMatch[1]! : withoutPrefix
          const stripped = textPart
            .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
            .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
            .replace(/[*`~]/g, '')
            .replace(/\s+/g, ' ')
            .trim()
          if (!stripped) return ''
          return bulletMatch ? `• ${stripped}` : stripped
        })()
    if (cleaned) out.push(cleaned)
  }
  return out
}

export function truncateCalloutLine(text: string, maxWidth: number): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (maxWidth <= 0) return ''
  if (clean.length <= maxWidth) return clean
  if (maxWidth === 1) return '…'
  return `${clean.slice(0, maxWidth - 1).trimEnd()}…`
}

export function wrapCalloutLines(body: string, maxWidth: number, maxLines = 4): {
  lines: string[]
  truncated: boolean
} {
  const budget = Math.max(12, maxWidth)
  const wrapped: string[] = []
  for (const para of stripPopMessageMarkdown(body)) {
    let cur = ''
    for (const word of para.split(/\s+/)) {
      if (!cur) {
        cur = word.length > budget ? `${word.slice(0, budget - 1)}…` : word
      } else if (cur.length + 1 + word.length <= budget) {
        cur = `${cur} ${word}`
      } else {
        wrapped.push(cur)
        cur = word.length > budget ? `${word.slice(0, budget - 1)}…` : word
      }
    }
    if (cur) wrapped.push(cur)
  }
  const truncated = wrapped.length > maxLines
  const lines = wrapped.slice(0, maxLines)
  if (truncated && lines.length > 0) {
    const last = lines[lines.length - 1]!
    if (!last.endsWith('…')) {
      lines[lines.length - 1] =
        last.length >= budget ? `${last.slice(0, budget - 1).trimEnd()}…` : `${last}…`
    }
  }
  return { lines, truncated }
}

async function resolveCliBearerToken(): Promise<string | null> {
  try {
    const jwt = await getValidRayuAccessToken()
    if (jwt) return jwt
  } catch {
    // ignore session errors
  }
  const apiKey = process.env.RAYU_API_KEY?.trim()
  if (apiKey && apiKey.startsWith('rayu_sk_')) {
    return apiKey
  }
  return null
}

export interface FetchPopMessagesOptions {
  apiBase?: string
  webBase?: string
  token?: string | null
  timeoutMs?: number
  fetchImpl?: typeof fetch
}

export async function fetchActiveCliPopMessages(
  opts: FetchPopMessagesOptions = {},
): Promise<RayuPopMessage[] | null> {
  const apiBase = (opts.apiBase ?? getRayuApiBaseUrl()).trim().replace(/\/+$/, '')
  const webBase = opts.webBase ?? getRayuWebBaseUrl()
  if (!isSafeBaseUrl(apiBase)) return null

  const token =
    opts.token !== undefined ? opts.token : await resolveCliBearerToken()
  const fetchImpl = opts.fetchImpl ?? fetch
  const timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS
  const endpoint = `${apiBase}/pop-messages/active?product=cli`

  const send = async (bearer: string | null): Promise<Response> => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const headers: Record<string, string> = {
        Accept: 'application/json',
        'x-rayu-client': 'cli',
      }
      if (bearer) headers.Authorization = `Bearer ${bearer}`
      return await fetchImpl(endpoint, {
        method: 'GET',
        headers,
        redirect: 'manual',
        signal: controller.signal,
      })
    } finally {
      clearTimeout(timer)
    }
  }

  try {
    let res = await send(token)
    if (res.status === 401 && token) {
      res = await send(null)
    }
    if (!res.ok) return null
    const data: unknown = await res.json()
    if (!Array.isArray(data)) return null
    return data
      .map((item) => parsePopMessageItem(item, webBase))
      .filter((item): item is RayuPopMessage => item !== null)
  } catch {
    return null
  }
}

export function filterUnseenPopMessages(
  active: readonly RayuPopMessage[],
  seenIds: readonly number[],
): RayuPopMessage[] {
  const seen = new Set(seenIds)
  return active.filter((m) => !seen.has(m.id))
}
