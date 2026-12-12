/**
 * Fenced block helpers for `dsh-im-output-summary`.
 *
 * The primary extension point is `ctx.im.fences` (provided by `@deepseek-ai/dsh-im`), so any plugin-registered fenced
 * language (`satori-tsx`, `mermaid`, `typst`, …) works uniformly across both `ctx.im.send` and streamed summary turns.
 * {@link TurnCardService}, {@link TurnCards}, {@link CARD_FENCE} and {@link segmentsOf} remain exported for backward
 * compatibility with legacy callers and tests.
 *
 * @module dsh-im-output-summary/cards
 */
import { h, type Child, type Element, type MessageHandle } from '@deepseek-ai/cordis-plugin-im-core'
import {
  splitFences,
  type ImActivity, type ImChatKey, type ImFenceBatch, type ImFenceSegment,
} from '@deepseek-ai/dsh-im'

/** The fence language that marks an interactive card block (`dsh-im-card`). */
export const CARD_FENCE = 'satori-tsx'

/** One piece of the answer: markdown, or a card block (complete once its closing fence arrived). */
export type AnswerSegment =
  | { kind: 'markdown'; text: string }
  | { kind: 'card'; index: number; source: string; complete: boolean }

/** Legacy structural contract of one turn's inline cards (`ctx.imCards.turn()`). */
export interface TurnCards {
  render(index: number, source: string, complete: boolean): Element[]
  slot(index: number): Element
  attach(update: () => void): void
  adopt(handle: MessageHandle, slotted: Element<'message'>): Promise<void>
  readonly count: number
  settle(): Promise<void>
  dispose(options?: { readonly adopted?: boolean }): void
}

/** Legacy card service contract (`ctx.imCards`). */
export interface TurnCardService {
  turn(activity: ImActivity, chat: ImChatKey): TurnCards
}

/**
 * Split an answer into markdown and `satori-tsx` card blocks. An unclosed ```` ```satori-tsx ```` block at the end is
 * a card that is still being written.
 * @param answer - the answer text.
 * @returns the segments in order; markdown segments are never empty.
 */
export function segmentsOf(answer: string): AnswerSegment[] {
  return splitFences(answer, lang => (lang === CARD_FENCE ? CARD_FENCE : undefined), { allowUnclosed: true })
    .map((segment): AnswerSegment => (
      segment.kind === 'markdown'
        ? { kind: 'markdown', text: segment.text }
        : { kind: 'card', index: segment.langIndex, source: segment.source, complete: segment.complete }
    ))
}

/**
 * Adapt a legacy {@link TurnCards} instance into a generic {@link ImFenceBatch} handling `satori-tsx`.
 */
export function adaptLegacyTurnCards(cards: TurnCards): ImFenceBatch {
  const split = (markdown: string, options?: { readonly allowUnclosed?: boolean }): ImFenceSegment[] =>
    splitFences(markdown, lang => (lang === CARD_FENCE ? CARD_FENCE : undefined), options)
  return {
    hasRenderers: true,
    expressive: false,
    get adoptCount() { return cards.count },
    split,
    render(markdown, options) {
      const segments = split(markdown, options)
      if (!segments.some(segment => segment.kind === 'fence')) return [h.markdown(markdown)]
      return segments.flatMap((segment): Child[] => (
        segment.kind === 'markdown'
          ? [h.markdown(segment.text)]
          : cards.render(segment.langIndex, segment.source, segment.complete)
      ))
    },
    slotted(markdown, targetLang, options) {
      const segments = split(markdown, options)
      return segments.flatMap((segment): Child[] => {
        if (segment.kind === 'markdown') return [h.markdown(segment.text)]
        if (targetLang === CARD_FENCE) return [cards.slot(segment.langIndex)]
        return cards.render(segment.langIndex, segment.source, segment.complete)
      })
    },
    attach: update => cards.attach(update),
    settle: () => cards.settle(),
    adopt: async (handle, buildSlotted) => {
      if (cards.count > 0) await cards.adopt(handle, buildSlotted(CARD_FENCE))
    },
    dispose: options => cards.dispose(options),
  }
}
