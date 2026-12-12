/**
 * Inline `satori-tsx` fence session: backs both `ctx.im.fences` (used by `ctx.im.send` and streamed output renderers
 * such as `dsh-im-output-summary`) and the legacy {@link TurnCards} contract.
 *
 * A ```` ```satori-tsx ```` block is compiled and mounted once its closing fence arrives; until then (and while the VM
 * starts) its place shows a placeholder line, and a block that fails shows the error. While streaming, state changes
 * ask the host to republish; once published, {@link TurnCardSet.adopt} hands the message handle over to
 * {@link CardService.adoptHost}. If the send fails or is dropped before adoption, {@link TurnCardSet.dispose} with
 * `{ adopted: false }` discards the un-adopted slot cards.
 *
 * @module dsh-im-card/turn
 */
import { randomBytes } from 'node:crypto'
import { h, type Element, type MessageHandle } from '@deepseek-ai/cordis-plugin-im-core'
import type { ImActivity, ImChatKey, ImFenceSession } from '@deepseek-ai/dsh-im'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { bundleCard, normalizePath, type CardFiles } from './bundle.ts'
import { CardService, requesterFrom } from './service.ts'

/** The fence language registered by `dsh-im-card`. */
export const CARD_FENCE = 'satori-tsx'

/** Legacy structural contract kept for backward compatibility with callers that invoke `ctx.imCards.turn()`. */
export interface TurnCards extends ImFenceSession {
  render(index: number, source: string, complete: boolean): Element[]
  slot(index: number): Element
  attach(update: () => void): void
  adopt(handle: MessageHandle, slotted: Element<'message'>): Promise<void>
  readonly count: number
  readonly adoptCount: number
  /** Resolves once every card block started so far has mounted or failed. */
  settle(): Promise<void>
  dispose(options?: { readonly adopted?: boolean }): void
}

/** Reads the files an inline card imports, relative to its session's working directory. */
export type FilesFor = (activity: ImActivity) => Promise<{ files: CardFiles; cwd: string } | undefined>

/** Target identity for one inline card session (either a streamed turn or a direct `ctx.im.send`). */
export interface InlineCardTarget {
  readonly session: SessionId
  readonly chat: ImChatKey
  readonly requester?: { readonly id: string; readonly name?: string }
}

type SlotState =
  | { kind: 'starting'; source: string }
  | { kind: 'live'; id: string }
  | { kind: 'failed'; error: string }

/** One message's or turn's inline `satori-tsx` cards. */
export class TurnCardSet implements TurnCards {
  private readonly slots = new Map<number, SlotState>()
  private readonly host = `turn-${randomBytes(6).toString('hex')}`
  private detach: (() => void) | undefined
  private update: (() => void) | undefined
  private readonly pending = new Set<Promise<void>>()
  private abandoned = false

  private readonly service: CardService
  private readonly target: InlineCardTarget
  private readonly loadFiles: () => Promise<{ files: CardFiles; cwd: string } | undefined>

  constructor(service: CardService, activity: ImActivity, chat: ImChatKey, filesFor: FilesFor)
  constructor(
    service: CardService,
    target: InlineCardTarget,
    loadFiles: () => Promise<{ files: CardFiles; cwd: string } | undefined>,
  )
  constructor(
    service: CardService,
    targetOrActivity: ImActivity | InlineCardTarget,
    chatOrLoadFiles: ImChatKey | (() => Promise<{ files: CardFiles; cwd: string } | undefined>),
    filesFor?: FilesFor,
  ) {
    this.service = service
    if (typeof chatOrLoadFiles === 'function') {
      this.target = targetOrActivity as InlineCardTarget
      this.loadFiles = chatOrLoadFiles
    } else {
      const activity = targetOrActivity as ImActivity
      const requester = requesterFrom(activity.trigger?.sender)
      this.target = {
        session: activity.session.sessionId,
        chat: chatOrLoadFiles,
        ...requester === undefined ? {} : { requester },
      }
      this.loadFiles = () => filesFor!(activity)
    }
  }

  get count(): number {
    let n = 0
    for (const state of this.slots.values()) if (state.kind === 'live') n++
    return n
  }

  get adoptCount(): number {
    return this.count
  }

  attach(update: () => void): void {
    this.update = update
    this.detach = this.service.attachStream(this.host, update)
  }

  render(index: number, source: string, complete: boolean): Element[] {
    if (!complete) return [h('small', h.text('⏳ 正在生成卡片…'))]
    let state = this.slots.get(index)
    if (state === undefined) {
      if (this.slots.size >= this.service.config.maxSlotsPerTurn) {
        state = { kind: 'failed', error: `一条消息最多 ${this.service.config.maxSlotsPerTurn} 张卡片` }
        this.slots.set(index, state)
      } else {
        state = { kind: 'starting', source }
        this.slots.set(index, state)
        const started = this.start(index, source)
        this.pending.add(started)
        void started.finally(() => this.pending.delete(started))
      }
    }
    switch (state.kind) {
      case 'starting': return [h('small', h.text('⏳ 正在加载卡片…'))]
      case 'failed': return [h('small', h.text(`⚠️ 卡片无法显示：${state.error}`))]
      case 'live': return this.service.slotElements(state.id) ?? []
    }
  }

  slot(index: number): Element {
    const state = this.slots.get(index)
    return state?.kind === 'live' ? CardService.slot(this.cardIndex(state.id)) : this.render(index, '', true)[0]!
  }

  async adopt(handle: MessageHandle, slotted: Element<'message'>): Promise<void> {
    const ids = this.ids()
    // Slot placeholders were numbered by block index; the host stores them by position in `ids`.
    await this.service.adoptHost(this.host, handle, slotted, ids)
  }

  async settle(): Promise<void> {
    while (this.pending.size > 0) await Promise.allSettled([...this.pending])
  }

  dispose(options?: { readonly adopted?: boolean }): void {
    this.detach?.()
    this.detach = undefined
    this.update = undefined
    if (options?.adopted === false) {
      this.abandoned = true
      for (const state of this.slots.values()) {
        if (state.kind === 'live') void this.service.discardSlot(state.id)
      }
      this.slots.clear()
    }
  }

  private ids(): string[] {
    return [...this.slots.entries()]
      .sort(([a], [b]) => a - b)
      .flatMap(([, state]) => (state.kind === 'live' ? [state.id] : []))
  }

  private cardIndex(id: string): number {
    return this.ids().indexOf(id)
  }

  private async start(index: number, source: string): Promise<void> {
    try {
      const where = await this.loadFiles()
      const files: CardFiles = where?.files ?? { read: async () => undefined }
      const bundle = await bundleCard({ inline: source, cwd: normalizePath(where?.cwd ?? '/') }, files, {
        maxModules: this.service.config.maxModules, maxBytes: this.service.config.maxSourceBytes,
      })
      if (this.abandoned) return
      const card = await this.service.mountSlot({
        bundle, props: {}, session: this.target.session, chat: this.target.chat, host: this.host, index,
        ...where?.cwd === undefined ? {} : { cwd: where.cwd },
        ...this.target.requester === undefined ? {} : { requester: { ...this.target.requester } },
      })
      if (this.abandoned) {
        await this.service.discardSlot(card.id)
        return
      }
      this.slots.set(index, { kind: 'live', id: card.id })
    } catch (error) {
      if (this.abandoned) return
      this.slots.set(index, { kind: 'failed', error: (error instanceof Error ? error.message : String(error)).split('\n')[0] ?? '' })
    }
    this.update?.()
  }
}
