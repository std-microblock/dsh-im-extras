/**
 * Working emoji reaction on each turn's triggering message.
 *
 * Marks the message that triggered a turn with a platform emoji (e.g. Feishu's
 * `Typing` / `OnIt` / `THINKING`) when `im/activity` emits `start`, and removes
 * it when the same turn emits `end` — including turns that finish while the
 * platform confirmation is still in flight.
 *
 * @module dsh-im-reaction/reaction
 */

import {
  messageRef,
  type BotLike, type ImActivityChange, type ImActivityLike, type ImServiceLike, type Logger, type MessageRefLike,
} from './types.ts'

export interface ReactionOptions {
  /** Catalogue identity of the emoji a working trigger carries. */
  emoji: string
  logger: Logger
}

interface BotNeed {
  usable(bot: BotLike): boolean
  capability: string
  consequence: string
}

const ADD_REACTION: BotNeed = {
  usable: bot => typeof bot.createReaction === 'function',
  capability: 'can add a reaction to a message',
  consequence: 'the trigger message stays unmarked',
}

const REMOVE_REACTION: BotNeed = {
  usable: bot => typeof bot.deleteReaction === 'function',
  capability: 'can remove a reaction from a message',
  consequence: 'the working reaction stays on its message',
}

function botOf(im: ImServiceLike, chat: string, logger: Logger, need: BotNeed): BotLike | undefined {
  let bot: BotLike | undefined
  try {
    bot = im.bot(chat)
  } catch (error: unknown) {
    logger.warn('im-reaction: no platform bot serves chat %s, so %s: %s', chat, need.consequence, error)
    return undefined
  }
  if (bot === undefined) {
    logger.warn('im-reaction: no platform bot serves chat %s, so %s', chat, need.consequence)
    return undefined
  }
  if (need.usable(bot)) return bot
  logger.warn('im-reaction: the platform bot of chat %s %s, so %s', chat, need.capability, need.consequence)
  return undefined
}

interface Mark {
  sessionId: string
  chat: string
  message: MessageRefLike
  turn: number
  ended: boolean
  added: boolean
}

/** Marks each trigger message for as long as the turn it started runs. */
export class TriggerReactions {
  private readonly marked = new Map<string, Mark>()
  private readonly controller = new AbortController()
  private readonly im: ImServiceLike
  private readonly emoji: string
  private readonly logger: Logger

  constructor(im: ImServiceLike, options: ReactionOptions) {
    this.im = im
    this.emoji = options.emoji
    this.logger = options.logger
  }

  /** Stop marking; a mark already dispatched keeps its own outcome. */
  dispose(): void {
    this.controller.abort()
    this.marked.clear()
  }

  /** Follow one `im/activity` change: mark on `start`, clear on `end`. */
  consider(activity: ImActivityLike, change: ImActivityChange): void {
    if (change === 'end') {
      this.finish(activity)
      return
    }
    if (change !== 'start') return
    if (activity.trigger === undefined) return
    const chat = activity.trigger.chat.key || (activity.session.chat ?? activity.trigger.chat.key)
    const running = this.marked.get(activity.session.sessionId)
    if (running !== undefined && running.turn === activity.turn) return
    const mark: Mark = {
      sessionId: activity.session.sessionId,
      chat,
      message: messageRef(activity.trigger),
      turn: activity.turn,
      ended: false,
      added: false,
    }
    this.marked.set(mark.sessionId, mark)
    void this.mark(mark)
  }

  private finish(activity: ImActivityLike): void {
    const mark = this.marked.get(activity.session.sessionId)
    if (mark === undefined) return
    if (mark.turn !== activity.turn) return
    mark.ended = true
    if (mark.added) void this.clear(mark)
  }

  private async mark(mark: Mark): Promise<void> {
    const bot = botOf(this.im, mark.chat, this.logger, ADD_REACTION)
    if (bot?.createReaction === undefined) {
      this.forget(mark)
      return
    }
    try {
      await bot.createReaction(mark.message, this.emoji)
    } catch (error: unknown) {
      this.forget(mark)
      if (this.controller.signal.aborted) return
      this.logger.warn('im-reaction: the working reaction %s on message %s could not be added: %s',
        this.emoji, mark.message.id, error)
      return
    }
    mark.added = true
    this.logger.info('im-reaction: message %s of chat %s carries the working reaction %s',
      mark.message.id, mark.chat, this.emoji)
    if (mark.ended) await this.clear(mark)
  }

  private async clear(mark: Mark): Promise<void> {
    const bot = botOf(this.im, mark.chat, this.logger, REMOVE_REACTION)
    if (bot?.deleteReaction === undefined) {
      this.forget(mark)
      return
    }
    try {
      await bot.deleteReaction(mark.message, this.emoji)
    } catch (error: unknown) {
      this.forget(mark)
      this.logger.warn('im-reaction: the working reaction %s on message %s could not be removed, '
        + 'so it stays in chat %s: %s', this.emoji, mark.message.id, mark.chat, error)
      return
    }
    this.forget(mark)
    this.logger.info('im-reaction: message %s of chat %s lost its working reaction %s with its turn',
      mark.message.id, mark.chat, this.emoji)
  }

  private forget(mark: Mark): void {
    if (this.marked.get(mark.sessionId) === mark) this.marked.delete(mark.sessionId)
  }
}
