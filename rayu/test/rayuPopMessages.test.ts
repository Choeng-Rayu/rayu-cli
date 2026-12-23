import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  fetchActiveCliPopMessages,
  filterUnseenPopMessages,
  isSafePopMessageUrl,
  markPopMessageIdsSeen,
  readSeenPopMessageIds,
  resolvePopMessageUrl,
  truncateCalloutLine,
  wrapCalloutLines,
} from '../src/services/rayuAuth/rayuPopMessages.js'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'rayu-cli-pop-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('rayuPopMessages', () => {
  test('validates and resolves safe URLs while rejecting unsafe schemes', () => {
    expect(isSafePopMessageUrl('https://rayucode.com/docs')).toBe(true)
    expect(isSafePopMessageUrl('/changelog')).toBe(true)
    expect(isSafePopMessageUrl('javascript:alert(1)')).toBe(false)
    expect(isSafePopMessageUrl('http://evil.example')).toBe(false)
    expect(isSafePopMessageUrl('//evil.example')).toBe(false)
    expect(isSafePopMessageUrl('/\\evil.example')).toBe(false)
    expect(isSafePopMessageUrl('https://user:pass@evil.example/docs')).toBe(false)

    expect(resolvePopMessageUrl('/docs', 'https://rayucode.com')).toBe(
      'https://rayucode.com/docs',
    )
    expect(resolvePopMessageUrl('javascript:alert(1)', 'https://rayucode.com')).toBeNull()
  })

  test('persists seen IDs independently, dedupes, and caps at 200', () => {
    const dir = makeTempDir()
    expect(readSeenPopMessageIds(dir)).toEqual([])
    expect(markPopMessageIdsSeen([3, 8, 3], dir)).toEqual([8, 3])
    expect(readSeenPopMessageIds(dir)).toEqual([8, 3])

    const many = Array.from({ length: 240 }, (_, i) => i + 1)
    const capped = markPopMessageIdsSeen(many, dir)
    expect(capped).toHaveLength(200)
    expect(capped[0]).toBe(41)
    expect(capped[199]).toBe(240)
  })

  test('fetches ?product=cli and falls back to anonymous on 401', async () => {
    const seenAuths: Array<string | undefined> = []
    const fetchMock = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>
      expect(String(input)).toBe(
        'https://api.rayucode.com/api/pop-messages/active?product=cli',
      )
      expect(headers['x-rayu-client']).toBe('cli')
      seenAuths.push(headers.Authorization)
      if (headers.Authorization) {
        return new Response('Unauthorized', { status: 401 })
      }
      return new Response(
        JSON.stringify([
          {
            id: 55,
            title: 'Auto is now the default agent mode',
            body: 'Press **Shift+Tab** to switch agent modes, or change Agent Mode in `/config`.',
            tone: 'info',
            ctaLabel: 'Docs',
            ctaUrl: '/docs',
            imageUrl: null,
          },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }) as typeof fetch

    const items = await fetchActiveCliPopMessages({
      apiBase: 'https://api.rayucode.com/api',
      webBase: 'https://rayucode.com',
      token: 'stale-jwt',
      fetchImpl: fetchMock,
    })

    expect(seenAuths).toEqual(['Bearer stale-jwt', undefined])
    expect(items).toHaveLength(1)
    expect(items![0]!.ctaUrl).toBe('https://rayucode.com/docs')
    expect(filterUnseenPopMessages(items!, [55])).toEqual([])
  })

  test('strips markdown and wraps cleanly to maxLines', () => {
    const { lines, truncated } = wrapCalloutLines(
      'Press **Shift+Tab** to switch agent modes, or change Agent Mode in `/config`.',
      45,
      4,
    )
    expect(truncated).toBe(false)
    expect(lines.join(' ')).toBe(
      'Press Shift+Tab to switch agent modes, or change Agent Mode in /config.',
    )
    expect(lines.every((l) => l.length <= 45)).toBe(true)
  })

  test('normalizes unordered bullet lists and appends single ellipsis on truncation', () => {
    const { lines, truncated } = wrapCalloutLines(
      '* **First** bullet\n- Second bullet\nLine three\nLine four\nLine five overflows',
      60,
      4,
    )
    expect(truncated).toBe(true)
    expect(lines).toEqual([
      '• First bullet',
      '• Second bullet',
      'Line three',
      'Line four…',
    ])
    expect(truncateCalloutLine('A very long announcement headline', 16)).toBe(
      'A very long ann…',
    )
  })
})
