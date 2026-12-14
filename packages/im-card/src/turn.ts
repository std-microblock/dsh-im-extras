/**
 * Inline `satori-tsx` card slot set used by the `im/publish` around-waterfall handler for both single sends and
 * streaming messages (`update` + `close`).
 *
 * A `<pre lang="satori-tsx">` block is compiled and mounted once its closing fence arrives; until then (and while the
 * VM starts) its place shows a placeholder line, and a block that fails shows the error. While streaming, state
 * changes ask the stream to refresh (`stream.refresh()`); once published, {@link TurnCardSet.adopt} hands the message
 * handle over to {@link CardService.adoptHost}. If the send fails, is dropped, or the stream aborts before adoption,
 * {@link TurnCardSet.dispose} with `{ adopted: false }` discards the un-adopted slot cards.
 *
 * @module dsh-im-card/turn
 */
import { randomBytes } from 'node:crypto'
import { h, type Element, type MessageHandle } from '@deepseek-ai/cordis-plugin-im-core'
import type { ImChatKey } from '@deepseek-ai/dsh-im'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { bundleCard, normalizePath, type CardFiles } from './bundle.ts'
import { CardService } from './service.ts'

/** The code-block language (`<pre lang="satori-tsx">`) handled by `dsh-im-card`. */
export const CARD_FENCE = 'satori-tsx'

/** Placeholder rendered while an inline `satori-tsx` fence is still streaming (unclosed). */
export const GENERATING_PLACEHOLDER = '⏳ 正在生成卡片…'

/** Target identity for one inline card publication (single send or streamed message). */
export interface InlineCardTarget {
  readonly session: SessionId
  readonly chat: ImChatKey
  readonly requester?: { readonly id: string; readonly name?: string }
}

type SlotState =
  | { kind: 'starting'; source: string; version: number }
  | { kind: 'live'; id: string; source: string; version: number }
  | { kind: 'failed'; error: string; source: string; version: number }

/** One message's or stream's inline `satori-tsx` cards. */
export class TurnCardSet {
  private readonly slots = new Map<number, SlotState>()
  private readonly host = `turn-${randomBytes(6).toString('hex')}`
  private detach: (() => void) | undefined
  private update: (() => void) | undefined
  private readonly pending = new Set<Promise<void>>()
  private abandoned = false
  private nextVersion = 1

  private readonly service: CardService
  private readonly target: InlineCardTarget
  private readonly loadFiles: () => Promise<{ files: CardFiles; cwd: string } | undefined>

  constructor(
    service: CardService,
    target: InlineCardTarget,
    loadFiles: () => Promise<{ files: CardFiles; cwd: string } | undefined>,
  ) {
    this.service = service
    this.target = target
    this.loadFiles = loadFiles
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
    if (this.update === update) return
    this.detach?.()
    this.update = update
    this.detach = this.service.attachStream(this.host, update)
  }

  render(index: number, source: string, complete: boolean): Element[] {
    if (!complete) return [h('small', h.text(GENERATING_PLACEHOLDER))]
    let state = this.slots.get(index)
    if (state !== undefined && state.source !== source) {
      if (state.kind === 'live') void this.service.discardSlot(state.id)
      this.slots.delete(index)
      state = undefined
    }
    if (state === undefined) {
      const version = this.nextVersion++
      if (this.slots.size >= this.service.config.maxSlotsPerTurn) {
        state = { kind: 'failed', error: `一条消息最多 ${this.service.config.maxSlotsPerTurn} 张卡片`, source, version }
        this.slots.set(index, state)
      } else {
        state = { kind: 'starting', source, version }
        this.slots.set(index, state)
        const started = this.start(index, source, version)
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
    if (state?.kind === 'live') return CardService.slot(this.cardIndex(state.id))
    if (state?.kind === 'failed') return h('small', h.text(`⚠️ 卡片无法显示：${state.error}`))
    return h('small', h.text('⏳ 正在加载卡片…'))
  }

  /** Discard any previously mounted slots at indices `>= activeCount` (e.g. if a final frame dropped trailing blocks). */
  async prune(activeCount: number): Promise<void> {
    const discards: Promise<void>[] = []
    for (const [index, state] of [...this.slots.entries()]) {
      if (index < activeCount) continue
      this.slots.delete(index)
      if (state.kind === 'live') discards.push(this.service.discardSlot(state.id))
    }
    if (discards.length > 0) await Promise.all(discards)
  }

  async adopt(handle: MessageHandle, slotted: Element<'message'>): Promise<void> {
    const ids = this.ids()
    // Slot placeholders were numbered by position in `ids`, matching `HostRecord.cards`.
    await this.service.adoptHost(this.host, handle, slotted, ids)
  }

  async settle(): Promise<void> {
    while (this.pending.size > 0) await Promise.allSettled([...this.pending])
  }

  async dispose(options?: { readonly adopted?: boolean }): Promise<void> {
    this.detach?.()
    this.detach = undefined
    this.update = undefined
    if (options?.adopted === false) {
      this.abandoned = true
      const discards: Promise<void>[] = []
      for (const state of this.slots.values()) {
        if (state.kind === 'live') discards.push(this.service.discardSlot(state.id))
      }
      this.slots.clear()
      if (discards.length > 0) await Promise.all(discards)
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

  private async start(index: number, source: string, version: number): Promise<void> {
    try {
      const where = await this.loadFiles()
      const files: CardFiles = where?.files ?? { read: async () => undefined }
      const bundle = await bundleCard({ inline: source, cwd: normalizePath(where?.cwd ?? '/') }, files, {
        maxModules: this.service.config.maxModules, maxBytes: this.service.config.maxSourceBytes,
      })
      if (this.abandoned || this.slots.get(index)?.version !== version) return
      const card = await this.service.mountSlot({
        bundle, props: {}, session: this.target.session, chat: this.target.chat, host: this.host, index,
        ...where?.cwd === undefined ? {} : { cwd: where.cwd },
        ...this.target.requester === undefined ? {} : { requester: { ...this.target.requester } },
      })
      if (this.abandoned || this.slots.get(index)?.version !== version) {
        await this.service.discardSlot(card.id)
        return
      }
      this.slots.set(index, { kind: 'live', id: card.id, source, version })
    } catch (error) {
      if (this.abandoned || this.slots.get(index)?.version !== version) return
      this.slots.set(index, {
        kind: 'failed',
        error: (error instanceof Error ? error.message : String(error)).split('\n')[0] ?? '',
        source,
        version,
      })
    }
    this.update?.()
  }
}
