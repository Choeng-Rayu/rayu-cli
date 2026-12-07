import * as React from 'react'
import { useEffect, useMemo, useState } from 'react'
import { Box, Text, useInput } from '../../ink.js'
import {
  fetchActiveCliPopMessages,
  filterUnseenPopMessages,
  markPopMessageIdsSeen,
  readSeenPopMessageIds,
  truncateCalloutLine,
  wrapCalloutLines,
  type PopMessageTone,
  type RayuPopMessage,
} from '../../services/rayuAuth/rayuPopMessages.js'
import { onRayuSessionChanged } from '../../services/rayuAuth/rayuSession.js'

const POLL_INTERVAL_MS = 15 * 60 * 1000

function toneColor(tone: PopMessageTone): 'success' | 'warning' | 'error' {
  switch (tone) {
    case 'warning':
      return 'warning'
    case 'danger':
      return 'error'
    case 'info':
    case 'success':
    default:
      return 'success'
  }
}

export interface AdminPopMessageBannerProps {
  columns: number
  isLoading: boolean
  suppressEsc: boolean
  disabled?: boolean
}

export function AdminPopMessageBanner({
  columns,
  isLoading,
  suppressEsc,
  disabled = false,
}: AdminPopMessageBannerProps): React.ReactNode {
  const [unseen, setUnseen] = useState<RayuPopMessage[]>([])

  const envDisabled =
    disabled ||
    process.env.NODE_ENV === 'test' ||
    process.env.RAYU_DISABLE_POP_MESSAGES === '1' ||
    process.env.RAYU_DISABLE_POP_MESSAGES === 'true'

  useEffect(() => {
    if (envDisabled) return
    let cancelled = false
    let fetchGen = 0

    const poll = async () => {
      const gen = ++fetchGen
      const fetched = await fetchActiveCliPopMessages()
      if (cancelled || gen !== fetchGen || !fetched) return
      const seen = readSeenPopMessageIds()
      setUnseen(filterUnseenPopMessages(fetched, seen))
    }

    void poll()
    const unsubscribeAuth = onRayuSessionChanged(() => {
      void poll()
    })
    const timer = setInterval(() => {
      void poll()
    }, POLL_INTERVAL_MS)

    return () => {
      cancelled = true
      unsubscribeAuth()
      clearInterval(timer)
    }
  }, [envDisabled])

  const current = unseen[0] ?? null
  const canRender = Boolean(current) && !envDisabled && columns >= 16
  const escActive = canRender && !isLoading && !suppressEsc

  useInput(
    (_char, key) => {
      if (!key.escape || !current) return
      markPopMessageIdsSeen([current.id])
      setUnseen((prev) => prev.filter((item) => item.id !== current.id))
    },
    { isActive: escActive },
  )

  const contentWidth = Math.max(12, columns - 4)
  const wrapped = useMemo(
    () => (current ? wrapCalloutLines(current.body, contentWidth, 4) : null),
    [current, contentWidth],
  )

  if (!current || !wrapped || envDisabled || columns < 16) return null

  const barColor = toneColor(current.tone)
  const total = unseen.length
  const counter = total > 1 ? `  (1/${total})` : ''
  const displayTitle = current.title
    ? truncateCalloutLine(
        current.title,
        Math.max(4, contentWidth - counter.length),
      )
    : null
  const hasCta = Boolean(current.ctaLabel && current.ctaUrl)
  const ctaLabelDisplay = hasCta
    ? truncateCalloutLine(`${current.ctaLabel}:`, Math.max(6, contentWidth))
    : ''
  const ctaUrlBudget = Math.max(0, contentWidth - ctaLabelDisplay.length - 1)
  const ctaUrlDisplay =
    hasCta && ctaUrlBudget >= 4 && current.ctaUrl
      ? truncateCalloutLine(current.ctaUrl, ctaUrlBudget)
      : ''
  const rawHint =
    total > 1 || wrapped.truncated || hasCta
      ? 'esc to dismiss · /notifications for all'
      : 'esc to dismiss'
  const hint = truncateCalloutLine(rawHint, contentWidth)

  return (
    <Box flexDirection="column" marginBottom={0}>
      {displayTitle ? (
        <Box>
          <Text color={barColor}> ┃ </Text>
          <Text bold>{displayTitle}</Text>
          {counter ? <Text dimColor>{counter}</Text> : null}
        </Box>
      ) : null}
      {wrapped.lines.map((line, idx) => (
        <Box key={idx}>
          <Text color={barColor}> ┃ </Text>
          <Text bold={!displayTitle && idx === 0}>{line}</Text>
        </Box>
      ))}
      {hasCta ? (
        <Box>
          <Text color={barColor}> ┃ </Text>
          <Text color={barColor}>{ctaLabelDisplay}</Text>
          {ctaUrlDisplay ? <Text dimColor>{` ${ctaUrlDisplay}`}</Text> : null}
        </Box>
      ) : null}
      <Box>
        <Text color={barColor}> ┃ </Text>
        <Text dimColor>{hint}</Text>
      </Box>
    </Box>
  )
}
