/**
 * Temporary link message for turns whose output renderer does not stream its own message.
 *
 * Publishes one clickable link (`⌨️ 正在工作中`) opening the read-only session page when a turn
 * starts, and withdraws it automatically when that turn ends. Turns handled by a streaming
 * renderer (`streamsMessage === true`, such as `dsh-im-output-summary`) skip this fallback so
 * the chat never gets duplicate "working" messages.
 *
 * @module dsh-im-session-pages/link
 */

import {
  homeBinding, pageUrl,
  type BotLike, type ChatRefLike, type EphemeralMarker, type ImActivityChange, type ImActivityLike,
  type ImMessageLike, type ImSendResultLike, type ImServiceLike, type Logger,
} from './types.ts'

const LINK_LABEL = '⌨️ 正在工作中'

export interface LinkOptions {
  /** Public origin of the read-only session pages. */
  baseUrl: string
  logger: Logger
  /** Optional tracker marking temporary link messages so Chronicle excludes them. */
  ephemeral?: EphemeralMarker
}

interface Trigger {
  message?: ImMessageLike
  chat: string
  thread?: string
}

function triggerOf(activity: Pick<ImActivityLike, 'session' | 'trigger'>): Trigger | undefined {
  const home = homeBinding(activity.session)
  if (home === undefined) return undefined
  const where: Trigger = { chat: home.chat, ...home.thread === undefined ? {} : { thread: home.thread } }
  if (activity.trigger !== undefined) return { ...where, message: activity.trigger }
  if (activity.session.parent === undefined) return undefined
  return where
}

function failureOf(result: ImSendResultLike): string {
  return result.error ?? result.status
}

function linkContent(url: string): unknown {
  return {
    type: 'a',
    attrs: { href: url },
    children: [{ type: 'text', attrs: { content: LINK_LABEL }, children: [] }],
  }
}

interface Link {
  sessionId: string
  chat: string
  ref?: ChatRefLike
  turn: number
  handle?: unknown
  ended: boolean
}

function withdrawableBot(im: ImServiceLike, chat: string, logger: Logger): BotLike | undefined {
  let bot: BotLike | undefined
  try {
    bot = im.bot(chat)
  } catch (error: unknown) {
    logger.warn('im-session-pages: no platform bot serves chat %s, so the streaming link stays in its chat: %s', chat, error)
    return undefined
  }
  if (bot === undefined) {
    logger.warn('im-session-pages: no platform bot serves chat %s, so the streaming link stays in its chat', chat)
    return undefined
  }
  if (typeof bot.delete === 'function') return bot
  logger.warn('im-session-pages: the platform bot of chat %s cannot withdraw a message, so the streaming link stays in its chat', chat)
  return undefined
}

/** Publishes the streaming-page link for each announced non-streaming turn, and withdraws it on turn end. */
export class TriggerLinks {
  private readonly live = new Map<string, Link>()
  private readonly controller = new AbortController()
  private readonly im: ImServiceLike
  private readonly options: LinkOptions

  constructor(im: ImServiceLike, options: LinkOptions) {
    this.im = im
    this.options = options
  }

  url(sessionId: string): string {
    return pageUrl(this.options.baseUrl, sessionId)
  }

  dispose(): void {
    this.controller.abort()
    this.live.clear()
  }

  consider(activity: ImActivityLike, change: ImActivityChange): void {
    if (change === 'end') {
      this.close(activity)
      return
    }
    if (change !== 'start') return
    if (this.rendered(activity)) return
    if (this.live.has(activity.session.sessionId)) return
    const trigger = triggerOf(activity)
    if (trigger === undefined) return
    const link: Link = {
      sessionId: activity.session.sessionId,
      chat: trigger.chat,
      ...trigger.message === undefined ? {} : { ref: trigger.message.chat.ref },
      turn: activity.turn,
      ended: false,
    }
    this.live.set(link.sessionId, link)
    void this.publish(link, trigger)
  }

  private rendered(activity: ImActivityLike): boolean {
    const output = activity.session.output
    if (output === undefined || output === 'none') return false
    return this.im.outputs?.get(output)?.streamsMessage === true
  }

  private close(activity: ImActivityLike): void {
    const link = this.live.get(activity.session.sessionId)
    if (link === undefined) return
    if (link.turn !== activity.turn) return
    link.ended = true
    if (link.handle !== undefined) void this.withdraw(link)
  }

  private async publish(link: Link, trigger: Trigger): Promise<void> {
    const url = this.url(link.sessionId)
    const subject = trigger.message?.key ?? 'the task brief'
    const operationId = `im-session-pages-link:${link.sessionId}:${String(link.turn)}`
    try {
      const receipt = await this.im.send(link.chat, linkContent(url), {
        session: link.sessionId,
        ...trigger.message === undefined ? {} : { quote: trigger.message.key },
        ...trigger.thread === undefined ? {} : { thread: trigger.thread },
        operationId,
        signal: this.controller.signal,
      })
      if (receipt.handle === undefined) {
        this.release(link)
        if (this.controller.signal.aborted) return
        this.options.logger.warn('im-session-pages: the streaming link for %s published nothing: %s',
          subject, failureOf(receipt))
        return
      }
      this.options.ephemeral?.mark(receipt.message?.key)
      link.handle = receipt.handle
      this.options.logger.info('im-session-pages: the streaming link for %s went to chat %s: %s',
        subject, link.chat, url)
      if (link.ended) await this.withdraw(link)
    } catch (error: unknown) {
      this.release(link)
      if (this.controller.signal.aborted) return
      this.options.logger.warn('im-session-pages: the streaming link for %s could not be published: %s', subject, error)
    }
  }

  private async withdraw(link: Link): Promise<void> {
    const bot = withdrawableBot(this.im, link.chat, this.options.logger)
    if (bot === undefined) return
    const ref = this.im.chat?.(link.chat)?.ref ?? link.ref
    if (bot.supports !== undefined && ref !== undefined && !bot.supports('message.delete', { chat: ref })) {
      this.options.logger.warn('im-session-pages: chat %s cannot withdraw a message, so the streaming link keeps the '
        + 'session\'s link', link.chat)
      return
    }
    await bot.delete(link.handle)
    this.release(link)
    this.options.logger.info('im-session-pages: the streaming link of chat %s was withdrawn with its turn', link.chat)
  }

  private release(link: Link): void {
    if (this.live.get(link.sessionId) === link) this.live.delete(link.sessionId)
  }
}
