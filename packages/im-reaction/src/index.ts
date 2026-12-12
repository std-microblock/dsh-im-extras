/**
 * `dsh-im-reaction` — marks triggering IM messages with a working emoji reaction while a turn runs.
 *
 * @module dsh-im-reaction
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-im'
import Schema from '@deepseek-ai/schemastery'
import { TriggerReactions, type ReactionOptions } from './reaction.ts'
import type { ImActivityChange, ImActivityLike, ImServiceLike } from './types.ts'

export { TriggerReactions, type ReactionOptions }
export type * from './types.ts'

export interface Config {
  /** Whether to place a working reaction on triggering messages. */
  enabled: boolean
  /** Platform emoji catalogue id (e.g. Feishu `Typing`, `OnIt`, `THINKING`). */
  emoji: string
}

export const Config: Schema<Config> = Schema.object({
  enabled: Schema.boolean().default(true)
    .description('Add a working emoji reaction to each triggering message while its turn runs.'),
  emoji: Schema.string().default('Typing')
    .description('Emoji id in the platform catalogue (e.g. Feishu `Typing`, `OnIt`, `THINKING`).'),
})

export const name = 'im-reaction'
export const inject = ['im'] as const

export function apply(ctx: Context, config: Partial<Config> = {}): void {
  const enabled = config.enabled ?? true
  const emoji = config.emoji?.trim() || 'Typing'
  if (!enabled) return
  const logger = ctx.logger('im-reaction')
  const reactions = new TriggerReactions(ctx.im as unknown as ImServiceLike, { emoji, logger })
  ctx.effect(() => () => { reactions.dispose() }, 'im-reaction: trigger reactions')
  ctx.on('im/activity', (activity, change) => {
    reactions.consider(activity as unknown as ImActivityLike, change as ImActivityChange)
  })
}
