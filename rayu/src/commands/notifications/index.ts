import type { Command } from '../../commands.js'

const notifications = {
  type: 'local',
  name: 'notifications',
  description: 'Show active system announcements from RayuCode',
  aliases: ['announcements'],
  supportsNonInteractive: true,
  load: () => import('./notifications.js'),
} satisfies Command

export default notifications
