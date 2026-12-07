import {
  fetchActiveCliPopMessages,
  stripPopMessageMarkdown,
} from '../../services/rayuAuth/rayuPopMessages.js'
import type { LocalCommandCall } from '../../types/command.js'

export const call: LocalCommandCall = async () => {
  const items = await fetchActiveCliPopMessages()
  if (items === null) {
    return {
      type: 'text',
      value: 'Could not reach RayuCode announcements right now. Please try again later.',
    }
  }
  if (items.length === 0) {
    return {
      type: 'text',
      value: 'No active announcements right now.',
    }
  }

  const blocks = items.map((item, idx) => {
    const title = item.title?.trim() || 'Announcement'
    const header =
      items.length > 1
        ? ` ┃ [${idx + 1}/${items.length}] ${title} (${item.tone})`
        : ` ┃ ${title} (${item.tone})`
    const bodyLines = stripPopMessageMarkdown(item.body).map((line) => ` ┃ ${line}`)
    const ctaLine =
      item.ctaLabel && item.ctaUrl ? [` ┃ ${item.ctaLabel}: ${item.ctaUrl}`] : []
    return [header, ...bodyLines, ...ctaLine].join('\n')
  })

  return {
    type: 'text',
    value: blocks.join('\n\n'),
  }
}
