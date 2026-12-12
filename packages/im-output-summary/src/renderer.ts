/**
 * The summary output renderer: streams a progress message while a turn runs, collapses it to any contributed process
 * panel when finished, and sends the final answer as a separate message.
 *
 * While the turn runs the message shows a small progress line (thinking / the tool being called) followed by the
 * latest model-written progress summary — or, before the first summary, the answer so far — plus a stop control. At the
 * end, when a live streamed card was published and a contributing plugin supplies `process` content (such as the
 * session page link), that card collapses in place to the `process` content and the settled answer (with its footer) or
 * error goes out as a fresh message so the chat notifies natively and shows the result in the conversation preview.
 * Cancelled turns with no answer settle in place on the process card instead; turns that never opened a streamed card
 * (`firstOutput: first-tool` with no tool calls) send one result message directly. Everything is derived from the
 * platform-neutral vocabulary — the renderer never names a platform:
 *
 * - The stream's own strategy decides how much may be published before the end. A stream that rewrites what it already
 *   shows (`patch` / `edit`) carries a *provisional* status line, the progress summaries, and the stop control;
 *   an append-only or final-only stream omits them, because an appended suffix cannot be taken back and a final-only
 *   stream must not publish anything before the end.
 * - The message appears at the turn's first tool call when `config.firstOutput` is `first-tool`, so a turn that only
 *   answers arrives as the single message the person reads; `immediate` publishes the progress line from the start.
 * - `no_output` silences a turn: what it published is withdrawn and nothing further goes out, so a card-only turn
 *   leaves the chat untouched.
 * - Every state of the message is composed through the `im/streaming-message` waterfall, which is where another plugin
 *   adds what only it knows — a page link for the session, for one.
 * - The stop control is a `<fallback>`: an action button where the mode renders one, and a `reply /stop` line
 *   everywhere else, so the turn always offers a way out and never sends dead button glyphs.
 * - A turn that produced nothing to show (and no contributed `process` panel to keep) is recalled; when the platform
 *   refuses the deletion, its last published state stays and the turn is logged.
 * - `config.maxChars` bounds the answer with a truncation note.
 *
 * The stream scheduler of the core coalesces these updates, so `update()` may be called for every delta.
 */
import type { Child, Element, MessageHandle, MessageStream, StreamStrategy } from '@deepseek-ai/cordis-plugin-im-core'
import { directive, EXPRESSIVE_DIRECTIVE, h, readDirectives } from '@deepseek-ai/cordis-plugin-im-core'
import type {
  ImActivity, ImActivityChange, ImChatKey, ImFenceBatch, ImFences, ImOutputIO, ImOutputRenderer, ImTurnOutput,
} from '@deepseek-ai/dsh-im'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { SummaryConfig } from './config.ts'
import type { ImStreamingMessage, StreamingPart } from './events.ts'
import type { StreamHandleStore } from './handles.ts'
import { stringsOf } from './locale.ts'
import type { ProgressSource } from './progress.ts'
import { adaptLegacyTurnCards, type TurnCardService } from './cards.ts'
import { NO_OUTPUT_TOOL } from './tools.ts'
import {
  answerOf, boundedAnswer, closingContent, failureOf, finalContent, footerLine, runningContent, slottedContent,
  stopButton, stopTargetOf, type SummaryPlan,
} from './view.ts'

/** `spec.output` value that selects this renderer. */
export const SUMMARY_RENDERER_ID = 'summary'

/**
 * How a message is composed with other plugins' contributions: `ctx.waterfall('im/streaming-message', …)`. A function
 * rather than the context, so a test drives the renderer without one.
 */
export type MessageComposer = (message: ImStreamingMessage, next: () => Child[]) => Child[]

/** In-place message editor used to refresh a settled collapsed `process` card when background state changes. */
export type MessageEditor = (chat: ImChatKey, handle: MessageHandle, content: Element<'message'>) => Promise<void>

/** Maximum number of recent collapsed `process` cards retained for post-turn live status refresh. */
const MAX_SETTLED_PROCESS_CARDS = 128

/** Debounce window before editing a settled collapsed `process` card after an external state change. */
const PROCESS_REFRESH_DEBOUNCE_MS = 300

interface SettledProcessCard {
  readonly chat: ImChatKey
  readonly handle: MessageHandle
  readonly activity: ImActivity
  readonly part: 'process' | 'closing'
  readonly base: () => Child[]
  lastSerialized: string
  timer: ReturnType<typeof setTimeout> | undefined
  inFlight: Promise<void> | undefined
  pending: boolean
}

type SettledCardRecorder = (
  chat: ImChatKey,
  handle: MessageHandle,
  activity: ImActivity,
  part: 'process' | 'closing',
  base: () => Child[],
  serialized: string,
) => void

function serializeChildren(children: readonly Child[]): string {
  try {
    return JSON.stringify(children)
  } catch {
    return ''
  }
}

/** The bit of a logger this renderer uses: one line per turn, so an operator can see what a card was allowed to show. */
export interface SummaryLog {
  info(message: string, ...args: unknown[]): void
  warn(message: string, ...args: unknown[]): void
}

/** The click this renderer reads: the stop control of one of its own messages. */
export interface StopClick {
  /** `summary:stop:<sessionId>` (or the legacy `dsh:stop:` / guarded `dsh:auth-stop:`), as the stop control carries it. */
  id: string
  /** Who clicked it. */
  user: { id: string; name?: string }
}

/** Registers itself as {@link SUMMARY_RENDERER_ID} and renders every turn that selects it. */
export class SummaryRenderer implements ImOutputRenderer {
  readonly id = SUMMARY_RENDERER_ID

  /**
   * This renderer publishes a session's turns as one streamed message, and takes other plugins' contributions to it
   * through `im/streaming-message`. A plugin that would otherwise post a message per turn — a page-link plugin, for
   * one — reads this and contributes instead of publishing beside it.
   */
  readonly streamsMessage = true

  /** The turn this renderer publishes for each session, newest last: what `no_output` and the stop control reach. */
  private readonly turns = new Map<SessionId, SummaryTurn>()
  /**
   * Turns silenced by `no_output`, kept across turn recreation for the same turn so a stale activity event cannot
   * bring a silenced turn back as a visible card. Only the latest silenced turn per session is remembered.
   */
  private readonly silencedTurns = new Map<SessionId, number>()

  /**
   * Recent collapsed `process` / `closing` cards retained so post-turn refreshes (e.g. a lingering background job or
   * subagent finishing or getting stopped from the card) update the card in place.
   */
  private readonly settledCards = new Map<SessionId, SettledProcessCard>()

  /**
   * The failure each session last reported to its chat, as the reader saw it. A session whose next turn fails the
   * same way says nothing new: one dropped execution environment used to post the same card into a group once per
   * wake — three times in forty seconds on 2026-11-23 — until a turn succeeded again.
   */
  private readonly failures = new Map<SessionId, string>()

  /**
   * @param config - resolved operator configuration.
   * @param progress - progress-summary feed; without it (or with `config.progress` off) no summary is shown.
   * @param logger - optional diagnostic sink for the per-turn rendering plan.
   * @param cards - looked up per turn: the card service may mount after this renderer.
   * @param compose - the contribution waterfall; without it the message is only what this renderer builds.
   * @param hasAuth - whether session auth guard is active.
   * @param handles - persistent stream handle store across restarts.
   * @param editMessage - optional in-place message editor for refreshing settled `process` cards.
   */
  constructor(
    readonly config: SummaryConfig,
    readonly progress?: ProgressSource,
    readonly logger?: SummaryLog,
    readonly cards?: () => TurnCardService | undefined,
    readonly compose?: MessageComposer,
    readonly hasAuth?: () => boolean,
    readonly handles?: StreamHandleStore,
    readonly editMessage?: MessageEditor,
    readonly fences?: () => ImFences | undefined,
  ) {}

  begin(activity: ImActivity, io: ImOutputIO): ImTurnOutput {
    const sessionId = activity.session.sessionId
    this.dropSettledCard(sessionId)
    const silenced = this.silencedTurns.get(sessionId)
    if (silenced !== undefined && activity.turn > silenced) this.silencedTurns.delete(sessionId)
    const silent = this.silencedTurns.get(sessionId) === activity.turn
    const turn = new SummaryTurn(activity, io, this.config, () => {
      if (this.turns.get(sessionId) === turn) this.turns.delete(sessionId)
    }, this.failures, this.config.progress ? this.progress : undefined, this.logger, this.cards?.(), this.compose,
    this.hasAuth, this.handles, (chat, handle, settledActivity, part, base, serialized) => {
      this.rememberSettledCard(sessionId, chat, handle, settledActivity, part, base, serialized)
    }, silent, this.fences?.())
    this.turns.set(sessionId, turn)
    return turn
  }

  /**
   * Request a redraw of one session's live streaming card — or, after the turn ended, its collapsed `process` /
   * `closing` card — when contributed status (background jobs, subagents, todos, rules) changed.
   * @param sessionId - hosted session to refresh.
   * @returns whether a live or settled card was scheduled for refresh.
   */
  refresh(sessionId: SessionId): boolean {
    const active = this.turns.get(sessionId)
    if (active !== undefined) return active.refresh()
    const settled = this.settledCards.get(sessionId)
    if (settled === undefined || this.editMessage === undefined || this.compose === undefined) return false
    this.scheduleSettledRefresh(sessionId, settled)
    return true
  }

  /** Clear pending post-turn refresh timers on plugin disposal. */
  dispose(): void {
    for (const entry of this.settledCards.values()) {
      if (entry.timer !== undefined) clearTimeout(entry.timer)
    }
    this.settledCards.clear()
  }

  private dropSettledCard(sessionId: SessionId): void {
    const existing = this.settledCards.get(sessionId)
    if (existing !== undefined) {
      if (existing.timer !== undefined) clearTimeout(existing.timer)
      this.settledCards.delete(sessionId)
    }
  }

  private rememberSettledCard(
    sessionId: SessionId,
    chat: ImChatKey,
    handle: MessageHandle,
    activity: ImActivity,
    part: 'process' | 'closing',
    base: () => Child[],
    lastSerialized: string,
  ): void {
    if (this.editMessage === undefined || this.compose === undefined) return
    this.dropSettledCard(sessionId)
    if (this.settledCards.size >= MAX_SETTLED_PROCESS_CARDS) {
      const oldest = this.settledCards.keys().next().value
      if (oldest !== undefined) this.dropSettledCard(oldest)
    }
    this.settledCards.set(sessionId, {
      chat, handle, activity, part, base, lastSerialized,
      timer: undefined, inFlight: undefined, pending: false,
    })
  }

  private scheduleSettledRefresh(sessionId: SessionId, entry: SettledProcessCard): void {
    if (entry.inFlight !== undefined) {
      entry.pending = true
      return
    }
    if (entry.timer !== undefined) return
    entry.timer = setTimeout(() => {
      entry.timer = undefined
      if (this.settledCards.get(sessionId) !== entry) return
      void this.flushSettledRefresh(sessionId, entry)
    }, PROCESS_REFRESH_DEBOUNCE_MS)
    entry.timer.unref()
  }

  private async flushSettledRefresh(sessionId: SessionId, entry: SettledProcessCard): Promise<void> {
    if (this.settledCards.get(sessionId) !== entry || this.editMessage === undefined || this.compose === undefined) return
    const children = this.compose({ activity: entry.activity, part: entry.part }, entry.base)
    if (children.length === 0) return
    const serialized = serializeChildren(children)
    if (serialized !== '' && serialized === entry.lastSerialized) return
    const run = (async () => {
      try {
        await this.editMessage!(entry.chat, entry.handle, h('message', ...children))
        entry.lastSerialized = serialized
      } catch (error: unknown) {
        this.logger?.warn('IM output summary could not refresh settled card for session %s: %s',
          sessionId, error instanceof Error ? error.message : String(error))
        this.dropSettledCard(sessionId)
      }
    })()
    entry.inFlight = run
    try {
      await run
    } finally {
      if (entry.inFlight === run) entry.inFlight = undefined
      if (entry.pending && this.settledCards.get(sessionId) === entry) {
        entry.pending = false
        this.scheduleSettledRefresh(sessionId, entry)
      }
    }
  }

  /**
   * Close and clear a persisted stream card when auto-resume gives up on a session (e.g. crash loop limit reached),
   * so the card never stays stuck on the "restarting" notice.
   */
  async abandon(
    sessionId: SessionId,
    chat: ImChatKey,
    openStream: (chat: ImChatKey, resumeHandle: MessageHandle) => Promise<MessageStream>,
  ): Promise<void> {
    const handle = this.handles?.get(sessionId, chat)
    this.handles?.clear(sessionId)
    if (handle === undefined) return
    try {
      const stream = await openStream(chat, handle)
      await stream.close(h('message', h('small', stringsOf(this.config.locale).resumeExhausted)))
    } catch (error) {
      this.logger?.warn('IM output summary could not close abandoned card for session %s: %s',
        sessionId, error instanceof Error ? error.message : String(error))
    }
  }

  /**
   * Silence the turn this renderer is publishing for one session.
   * @param sessionId - the hosted session.
   * @returns whether a message the turn already published was withdrawn; `false` when nothing was published or no
   *   turn of that session is running here.
   */
  async silence(sessionId: SessionId, turn?: number): Promise<boolean> {
    const active = this.turns.get(sessionId)
    const target = turn ?? active?.turn
    if (target !== undefined) this.silencedTurns.set(sessionId, target)
    if (active === undefined || (turn !== undefined && active.turn !== turn)) return false
    return await active.silence()
  }

  /**
   * Re-enable output on a silenced turn after a new external input (such as a steered IM message) arrives mid-turn.
   * @param sessionId - the hosted session.
   * @returns whether an active silenced turn was re-enabled.
   */
  unsilence(sessionId: SessionId): boolean {
    const turn = this.turns.get(sessionId)
    if (turn === undefined) return false
    const reenabled = turn.unsilence()
    if (reenabled && this.silencedTurns.get(sessionId) === turn.turn) this.silencedTurns.delete(sessionId)
    return reenabled
  }

  /**
   * Record who pressed the stop control of a turn, so its closing footer names them instead of saying only that the
   * turn was stopped. Clicks on other messages and other controls are ignored.
   * @param click - the button click as the IM host reports it.
   */
  stoppedBy(click: StopClick): void {
    const target = stopTargetOf(click.id)
    if (target === undefined) return
    this.turns.get(target.sessionId as SessionId)?.stoppedBy(click.user)
  }
}

/**
 * Whether a stream may carry provisional content: it has to rewrite what the chat already shows.
 * @param strategy - strategy of the opened stream.
 * @returns `true` for `patch` and `edit`.
 */
function rewritesInPlace(strategy: StreamStrategy | undefined): boolean {
  return strategy === 'patch' || strategy === 'edit'
}

/** One turn: the streamed process message it owns, plus the separate settled result when split. */
class SummaryTurn implements ImTurnOutput {
  /** The message stream, opened on the turn's first publication; absent until then. */
  private ready: Promise<MessageStream | undefined> | undefined
  /** The rendering plan; resolved with the stream, because the stream's strategy decides what may be published. */
  private plan: SummaryPlan | undefined
  /** Whether `stream.update()` was actually invoked during this turn (a live progress card went out). */
  private published = false
  private closed = false
  /** `no_output` was called: the turn publishes nothing, from that moment on and at the end (until unsilenced). */
  private silent = false
  /** Whether the silencing call withdrew a message this turn had already published. */
  private withdrawn = false
  /** Incremented whenever a silenced turn is unsilenced by a mid-turn steered message, fencing stale stream work. */
  private epoch = 0
  /** Segments before this index belonged to a silenced prefix and are hidden once unsilenced. */
  private segmentOffset = 0
  /** Timestamp when the turn was last unsilenced, used as the footer's elapsed start when valid. */
  private visibleStartedAt: number | undefined
  /** Whoever pressed this turn's stop control, recorded before the turn ends. */
  private stopper: { id: string; name?: string } | undefined
  /** Latest activity, redrawn when a summary arrives between two activity changes. */
  private latest: ImActivity
  /** Latest progress summary of the turn. */
  private summary: string | undefined
  /** Ends the progress watch; absent when the turn shows no summaries. */
  private unwatch: (() => void) | undefined
  /** Last stream state reported in the log, so a frozen card is visible without logging every delta. */
  private lastState: string | undefined
  /** Summary length at the last report: a new summary always logs, unchanged ones do not. */
  private lastSummaryChars = -1
  /** Persisted message handle from a previous interrupted turn, reused to keep streaming in place. */
  private readonly resumeHandle: MessageHandle | undefined

  constructor(
    activity: ImActivity,
    private readonly io: ImOutputIO,
    private readonly config: SummaryConfig,
    /** Drops this turn from the renderer's registry, so a later `no_output` call reaches the next turn. */
    private readonly release: () => void,
    /** The failure this session last reported, shared across its turns (see {@link SummaryRenderer.failures}). */
    private readonly failures: Map<SessionId, string>,
    private readonly progress?: ProgressSource,
    private readonly logger?: SummaryLog,
    private readonly cardService?: TurnCardService,
    private readonly compose?: MessageComposer,
    private readonly hasAuth?: () => boolean,
    private readonly handles?: StreamHandleStore,
    private readonly onSettledCard?: SettledCardRecorder,
    silentInitially = false,
    private readonly fenceRegistry?: ImFences,
  ) {
    this.latest = activity
    this.silent = silentInitially
    this.resumeHandle = this.handles?.get(activity.session.sessionId, io.chat)
    if (this.resumeHandle !== undefined) {
      this.published = true
      this.logger?.info('IM output summary resumes persisted card %s for session %s in %s',
        this.resumeHandle.parts[0]?.id ?? '?', activity.session.sessionId, io.chat)
    }
    // `immediate` opens the turn's message here, so the chat watches the work from the first second and a turn that
    // produces nothing to show stays recallable; `first-tool` waits for the first tool call (see `showing`).
    this.publish(activity)
  }

  /** The turn number this output belongs to. */
  get turn(): number {
    return this.latest.turn
  }

  update(activity: ImActivity, _change: ImActivityChange): void {
    if (this.closed) return
    this.latest = activity
    this.publish(activity)
  }

  async end(activity: ImActivity): Promise<void> {
    this.release()
    if (this.closed) return
    this.closed = true
    const view = this.visible(activity)
    const sessionId = view.session.sessionId
    if (this.silent) {
      // A silenced turn leaves the chat as it found it: nothing is settled, no closing line is posted.
      const dropped = answerOf(view).length
      if (dropped > 0) {
        this.logger?.info('IM output summary of session %s stayed silent via no_output (discarded %d answer chars)',
          sessionId, dropped)
      }
      this.handles?.clear(sessionId)
      this.unwatch?.()
      this.plan?.fences?.dispose({ adopted: false })
      return
    }
    if (view.disposed) {
      // Graceful host shutdown/restart: keep the persisted handle so the next process resumes on this exact card,
      // and switch the card to a neutral "restarting" notice without a stop button.
      this.unwatch?.()
      const stream = this.ready === undefined ? undefined : await this.ready
      const plan = this.plan ?? this.resolveFinalPlan(view)
      plan.fences?.dispose({ adopted: false })
      if (this.published && stream !== undefined && plan.editing) {
        if (stream.handle !== undefined) this.handles?.save(sessionId, this.io.chat, stream.handle)
        const restarting = h('message', ...this.contribute('progress', view, () => [
          h('small', plan.strings.restarting),
        ]))
        await this.closeStream(stream, restarting, view)
      }
      return
    }
    this.handles?.clear(sessionId)
    const failure = view.status === 'error' && view.error !== undefined ? failureOf(view.error) : undefined
    const repeated = failure !== undefined && this.failures.get(sessionId) === failure
    if (failure === undefined) this.failures.delete(sessionId)
    else this.failures.set(sessionId, failure)
    if (repeated) {
      // The chat heard this exact failure from the previous turn and nothing has succeeded since: say it again by
      // staying quiet, and only take the process card back to its collapsed state.
      this.unwatch?.()
      const stream = this.ready === undefined ? undefined : await this.ready
      const plan = this.plan ?? this.resolveFinalPlan(view)
      plan.fences?.dispose({ adopted: false })
      if (this.published && stream !== undefined) {
        const processChildren = plan.editing ? this.contribute('process', view, () => []) : []
        if (processChildren.length > 0) {
          const closed = await this.closeStreamHandle(stream, h('message', ...processChildren), view)
          if (closed.handle !== undefined) {
            this.onSettledCard?.(this.io.chat, closed.handle, view, 'process', () => [], serializeChildren(processChildren))
          }
        } else {
          await stream.abort({ recall: true, reason: 'repeated failure' })
        }
      }
      this.logger?.info('IM output summary of session %s repeats the failure its chat already read; staying quiet', sessionId)
      return
    }
    const stream = this.ready === undefined ? undefined : await this.ready
    // The watch is installed once the stream settles, which may be after this turn ended.
    this.unwatch?.()
    const plan = this.plan ?? this.resolveFinalPlan(view)
    if (plan.fences === undefined) {
      const opened = this.openFences(view)
      if (opened !== undefined) plan.fences = opened
    }
    const fences = plan.fences
    if (fences !== undefined) {
      // A complete fence block whose closing fence arrived in the last delta has to be started (and awaited) before
      // the final content is built; otherwise the settled message would keep its loading placeholder.
      finalContent(view, plan)
      await fences.settle()
    }
    const hasResultOrError = finalContent(view, plan) !== undefined || view.status === 'error'
    const hasStreamedCard = this.published && stream !== undefined && plan.editing

    if (hasResultOrError) {
      let processKept = false
      const processChildren = hasStreamedCard ? this.contribute('process', view, () => []) : []
      if (hasStreamedCard && processChildren.length > 0) {
        const closed = await this.closeStreamHandle(stream, h('message', ...processChildren), view)
        processKept = closed.ok
        if (closed.ok && closed.handle !== undefined) {
          this.onSettledCard?.(this.io.chat, closed.handle, view, 'process', () => [], serializeChildren(processChildren))
        }
      }
      const settled = this.settled(view, plan, processKept)
      const outgoing = settled ?? this.closing(view, plan, processKept)
      const settleInStream = stream !== undefined && (!plan.editing || (this.published && processChildren.length === 0))

      if (fences !== undefined && settled !== undefined && fences.adoptCount > 0) {
        const answer = boundedAnswer(view, plan.maxChars, plan.strings, fences)
        const footer = footerLine(view, plan)
        const result = settleInStream
          ? await this.closeWith(stream, settled, view)
          : (await this.io.send(settled)).handle
        if (result !== undefined) {
          await fences.adopt(result, lang => h('message',
            ...this.contribute('settled', view, () => slottedContent(answer, plan, footer, lang) ?? [], { hasProcessMessage: processKept })))
          fences.dispose({ adopted: true })
        } else {
          fences.dispose({ adopted: false })
        }
        return
      }
      fences?.dispose({ adopted: true })
      if (settleInStream) {
        // The full update carries the final answer and drops the stop button; a card whose turn ended must not keep
        // offering one, so a refused edit is retried once before the answer goes out as a plain message.
        if (await this.closeStream(stream, outgoing, view)) return
      }
      await this.io.send(outgoing)
      return
    }

    fences?.dispose({ adopted: false })
    if (view.status === 'cancelled') {
      const closingBase = () => closingContent(view, plan)
      const closingChildren = this.contribute('closing', view, closingBase, { hasProcessMessage: false })
      const closing = h('message', ...closingChildren)
      if (stream !== undefined && (this.published || !plan.editing)) {
        const closed = await this.closeStreamHandle(stream, closing, view)
        if (closed.ok) {
          if (plan.editing && closed.handle !== undefined) {
            this.onSettledCard?.(this.io.chat, closed.handle, view, 'closing', closingBase, serializeChildren(closingChildren))
          }
          return
        }
      }
      await this.io.send(closing)
      return
    }

    if (!this.published || stream === undefined) return
    if (plan.editing) {
      const processChildren = this.contribute('process', view, () => [])
      if (processChildren.length > 0) {
        const closed = await this.closeStreamHandle(stream, h('message', ...processChildren), view)
        if (closed.ok && closed.handle !== undefined) {
          this.onSettledCard?.(this.io.chat, closed.handle, view, 'process', () => [], serializeChildren(processChildren))
        }
        return
      }
    }
    if (await stream.abort({ recall: true, reason: 'nothing to show' })) return
    this.logger?.warn('IM output summary of session %s published nothing and could not recall its progress message',
      view.session.sessionId)
    // A stopped or failed turn the chat watched still has to end audibly; a completed one that produced nothing stays
    // as quiet as its progress message was.
    if (view.status !== 'done') await this.io.send(this.closing(view, plan))
  }

  /**
   * Publish nothing for the rest of this turn (`no_output`), withdrawing what already went out.
   * @returns whether a message this turn had already published was withdrawn from the chat.
   */
  async silence(): Promise<boolean> {
    if (this.silent) return this.withdrawn
    this.silent = true
    const epoch = this.epoch
    this.handles?.clear(this.latest.session.sessionId)
    this.unwatch?.()
    this.unwatch = undefined
    // A turn that has not published yet publishes nothing: there is no message to open and none to recall.
    const ready = this.ready
    if (ready === undefined) return false
    const stream = await ready
    if (stream === undefined) return false
    const withdrawn = await stream.abort({ recall: true, reason: 'no_output' })
    if (this.epoch === epoch) this.withdrawn = withdrawn
    return withdrawn
  }

  /**
   * Re-enable output for a silenced turn when a fresh external input (for example a steered IM message) arrives
   * mid-turn. Everything produced before that input stays hidden behind `segmentOffset`, and a fresh stream opens
   * as needed for the new work.
   * @returns whether a silenced turn was re-enabled.
   */
  unsilence(): boolean {
    if (this.closed || !this.silent) return false
    this.silent = false
    this.epoch += 1
    this.ready = undefined
    this.plan?.fences?.dispose({ adopted: false })
    this.plan = undefined
    this.published = false
    this.withdrawn = false
    this.unwatch?.()
    this.unwatch = undefined
    this.summary = undefined
    this.lastState = undefined
    this.lastSummaryChars = -1
    this.segmentOffset = this.latest.segments.length
    this.visibleStartedAt = this.latest.updatedAt
    this.logger?.info(
      'IM output summary unsilences turn %d of session %s after new input arrived (skipping %d prior segments)',
      this.latest.turn, this.latest.session.sessionId, this.segmentOffset,
    )
    this.publish(this.latest)
    return true
  }

  /**
   * Re-publish the running card with fresh plugin contributions (without prematurely opening an unopened card).
   * @returns whether a refresh was triggered.
   */
  refresh(): boolean {
    if (this.closed || this.silent || !this.published) return false
    this.publish(this.latest)
    return true
  }

  /**
   * Record who pressed this turn's stop control.
   * @param user - the person who clicked it.
   */
  stoppedBy(user: { id: string; name?: string }): void {
    this.stopper = user
    if (this.plan !== undefined) this.plan.stoppedBy = user
  }

  /**
   * Close the stream with content and report the message that carries it (for card adoption).
   * @param stream - the turn's message stream.
   * @param content - the settled content.
   * @param activity - the settled turn.
   * @returns the handle of the message that shows the content, or `undefined` when nothing was published.
   */
  private async closeWith(
    stream: MessageStream, content: Element<'message'>, activity: ImActivity,
  ): Promise<MessageHandle | undefined> {
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        return (await stream.close(content)).handle
      } catch (error) {
        if (attempt === 1) continue
        this.logger?.warn('IM output summary of session %s could not close its progress message: %s',
          activity.session.sessionId, error instanceof Error ? error.message : String(error))
      }
    }
    return (await this.io.send(content)).handle
  }

  /**
   * Close the streamed message with the turn's settled content and return whether it succeeded plus the handle.
   */
  private async closeStreamHandle(
    stream: MessageStream, content: Element<'message'>, activity: ImActivity,
  ): Promise<{ ok: boolean; handle?: MessageHandle }> {
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        const result = await stream.close(content)
        const handle = result?.handle ?? stream.handle
        return handle === undefined ? { ok: true } : { ok: true, handle }
      } catch (error) {
        if (attempt === 1) continue
        this.logger?.warn('IM output summary of session %s could not close its progress message, so the closing content '
          + 'goes out as a message instead: %s', activity.session.sessionId,
        error instanceof Error ? error.message : String(error))
      }
    }
    return { ok: false }
  }

  /**
   * Close the streamed message with the turn's settled content. The platform refuses an occasional edit (an expired
   * card, a transient answer), so one refusal is retried before the content has to go out as a plain message.
   * @param stream - the turn's message stream.
   * @param content - the settled content of the turn.
   * @param activity - the settled turn, for the log.
   * @returns whether the streamed message took the content.
   */
  private async closeStream(stream: MessageStream, content: Element<'message'>, activity: ImActivity): Promise<boolean> {
    return (await this.closeStreamHandle(stream, content, activity)).ok
  }

  // ---------------------------------------------------------------------------------------------------------------

  /**
   * The slice of `activity` visible to the chat: after a mid-turn unsilence, segments that preceded the new input
   * stay hidden so silenced narration or tool calls do not leak into the new answer.
   */
  private visible(activity: ImActivity): ImActivity {
    if (this.segmentOffset === 0) return activity
    const startedAt = this.visibleStartedAt !== undefined && this.visibleStartedAt <= activity.updatedAt
      ? this.visibleStartedAt
      : activity.startedAt
    return {
      ...activity,
      startedAt,
      segments: activity.segments.slice(this.segmentOffset),
    }
  }

  /**
   * The turn's message stream, opened on first use and kept for the rest of the turn.
   * @param activity - the turn as it stands when the stream opens: it resolves the rendering plan.
   * @returns the stream, or `undefined` when the platform refused to open one (fallback: one plain send).
   */
  private open(activity: ImActivity): Promise<MessageStream | undefined> {
    if (this.ready === undefined) {
      const epoch = this.epoch
      const resumeHandle = epoch === 0 ? this.resumeHandle : undefined
      this.ready = this.io.stream({
        intervalMs: this.config.intervalMs,
        ...resumeHandle === undefined ? {} : { resumeHandle },
        onOpen: (handle) => {
          if (this.epoch === epoch && !this.silent) {
            this.handles?.save(activity.session.sessionId, this.io.chat, handle)
          }
        },
      }).then(
        (stream) => {
          if (this.epoch === epoch && !this.closed && !this.silent) {
            this.plan = this.resolvePlan(activity, stream, epoch)
          }
          return stream
        },
        () => {
          if (this.epoch === epoch && !this.closed && !this.silent) {
            this.plan = this.resolvePlan(activity, undefined, epoch)
          }
          return undefined
        },
      )
    }
    return this.ready
  }

  /**
   * Whether the turn has reached the point where its message may appear: right away, or at its first tool call.
   * @param activity - the visible slice of the turn as it stands now.
   * @returns whether the message may be published.
   */
  private showing(activity: ImActivity): boolean {
    if (this.ready !== undefined || (this.epoch === 0 && this.resumeHandle !== undefined)) return true
    if (this.config.firstOutput === 'immediate') return true
    // The silencing call itself is not the work the message is waiting for.
    return activity.segments.some(segment => segment.kind === 'tool' && segment.name !== NO_OUTPUT_TOOL)
  }

  /**
   * The plan of this turn: what the stream's strategy allows, and the configured bounds.
   * @param activity - the turn, providing the session whose stop button a click routes back to.
   * @param stream - the opened stream, or `undefined` when the platform refused one.
   * @param epoch - epoch that owns this stream, fencing callbacks after a mid-turn unsilence.
   * @returns the plan every render of this turn uses.
   */
  private resolvePlan(activity: ImActivity, stream: MessageStream | undefined, epoch: number): SummaryPlan {
    const plan: SummaryPlan = {
      editing: rewritesInPlace(stream?.strategy),
      showStop: this.config.showStop,
      ...this.hasAuth?.() ? { authStop: true } : {},
      maxChars: this.config.maxChars,
      strings: stringsOf(this.config.locale),
      sessionId: activity.session.sessionId,
      ...this.stopper === undefined ? {} : { stoppedBy: this.stopper },
    }
    // Live fenced blocks (cards, diagrams, …) need a rewritable message while streaming; non-editing streams expand on `end()`.
    if (plan.editing) {
      const fences = this.openFences(activity, epoch)
      if (fences !== undefined) plan.fences = fences
    }
    this.logger?.info('IM output summary begins turn %d of %s in %s (editing=%s stop=%s progress=%s)',
      activity.turn, activity.session.sessionId, this.io.chat, plan.editing, plan.showStop,
      String(this.progress !== undefined))
    // Summaries need a rewritable message: an appended or final-only one could never replace an outdated summary.
    if (!this.closed && !this.silent && this.epoch === epoch && this.progress !== undefined && plan.editing) {
      this.unwatch = this.progress.watch(activity.session.sessionId, activity.turn, (summary) => {
        if (this.closed || this.silent || this.epoch !== epoch) return
        this.summary = summary
        this.publish(this.latest)
      })
    }
    return plan
  }

  /**
   * The plan of a turn that reached `end()` without ever opening a stream (for example, `firstOutput: 'first-tool'`
   * with zero tool calls): no streamed edits happen, while inline cards still mount and adopt onto the sent message.
   * @param activity - the settled turn.
   * @returns the non-editing rendering plan for the single final publication.
   */
  private resolveFinalPlan(activity: ImActivity): SummaryPlan {
    const plan: SummaryPlan = {
      editing: false,
      showStop: this.config.showStop,
      ...this.hasAuth?.() ? { authStop: true } : {},
      maxChars: this.config.maxChars,
      strings: stringsOf(this.config.locale),
      sessionId: activity.session.sessionId,
      ...this.stopper === undefined ? {} : { stoppedBy: this.stopper },
    }
    const fences = this.openFences(activity)
    if (fences !== undefined) plan.fences = fences
    return plan
  }

  /** Open the fence batch for this turn (`ctx.im.fences` first, falling back to legacy `TurnCardService`). */
  private openFences(activity: ImActivity, attachEpoch?: number): ImFenceBatch | undefined {
    const registry = this.fenceRegistry
    if (registry !== undefined && registry.size > 0) {
      const sender = activity.trigger?.sender
      const requester = sender !== undefined && sender.id && !sender.self && !sender.isBot
        ? (sender.name === undefined ? { id: sender.id } : { id: sender.id, name: sender.name })
        : undefined
      const batch = registry.open({
        chat: this.io.chat,
        session: activity.session.sessionId,
        ...requester === undefined ? {} : { requester },
        activity,
        streaming: true,
      })
      if (attachEpoch !== undefined) {
        batch.attach(() => { if (!this.closed && !this.silent && this.epoch === attachEpoch) this.publish(this.latest) })
      }
      return batch
    }
    if (this.cardService !== undefined) {
      const cards = this.cardService.turn(activity, this.io.chat)
      if (attachEpoch !== undefined) {
        cards.attach(() => { if (!this.closed && !this.silent && this.epoch === attachEpoch) this.publish(this.latest) })
      }
      return adaptLegacyTurnCards(cards)
    }
    return undefined
  }

  /**
   * The running message of this turn, composed with every plugin's contribution.
   * @param activity - the running turn.
   * @returns the message, or `undefined` when there is nothing to show yet.
   */
  private running(activity: ImActivity): Element<'message'> | undefined {
    const plan = this.plan!
    if (!plan.editing) {
      const children = runningContent(activity, plan, this.summary)
      return children === undefined ? undefined : h('message', ...this.contribute('progress', activity, () => children))
    }
    const stop = plan.showStop ? stopButton(plan) : undefined
    let claimed = false
    const claimStop = stop === undefined ? undefined : (): Child | undefined => {
      claimed = true
      return stop
    }
    const composed = this.contribute(
      'progress',
      activity,
      () => {
        const base = runningContent(activity, plan, this.summary, { includeStop: false })
        if (base === undefined) return []
        return stop !== undefined && !claimed ? [...base, stop] : base
      },
      claimStop === undefined ? undefined : { claimStop },
    )
    const finalChildren = claimed && stop !== undefined ? composed.filter(child => child !== stop) : composed
    return h('message', ...finalChildren)
  }

  /**
   * The settled message of this turn, composed with every plugin's contribution.
   * @param activity - the settled turn.
   * @param plan - the turn's resolved rendering plan.
   * @param hasProcessMessage - whether the turn already kept a separate collapsed process message.
   * @returns the message, or `undefined` when the turn has nothing to leave behind.
   */
  private settled(activity: ImActivity, plan: SummaryPlan, hasProcessMessage = false): Element<'message'> | undefined {
    const children = finalContent(activity, plan)
    if (children === undefined) return undefined
    const composed = this.contribute('settled', activity, () => children, { hasProcessMessage })
    if (plan.fences?.expressive === true && !readDirectives(composed as Child).preferExpressiveMode) {
      return h('message', directive(EXPRESSIVE_DIRECTIVE), ...composed)
    }
    return h('message', ...composed)
  }

  /**
   * The one line a stopped or failed turn closes with, composed with every plugin's contribution.
   * @param activity - the settled turn.
   * @param plan - the turn's resolved rendering plan.
   * @param hasProcessMessage - whether the turn already kept a separate collapsed process message.
   * @returns the message.
   */
  private closing(activity: ImActivity, plan: SummaryPlan, hasProcessMessage = false): Element<'message'> {
    return h('message', ...this.contribute('closing', activity, () => closingContent(activity, plan), { hasProcessMessage }))
  }

  /**
   * Run the contribution waterfall for one state of the message.
   * @param part - which state of the turn the message shows.
   * @param activity - the turn the message belongs to.
   * @param next - this renderer's own children of that state.
   * @param options - whether a separate process message was already kept, and optional stop-control relocation.
   * @returns the children to publish.
   */
  private contribute(
    part: StreamingPart,
    activity: ImActivity,
    next: () => Child[],
    options?: { hasProcessMessage?: boolean; claimStop?: () => Child | undefined },
  ): Child[] {
    const message: ImStreamingMessage = {
      activity,
      part,
      ...options?.hasProcessMessage ? { hasProcessMessage: true } : {},
      ...options?.claimStop === undefined ? {} : { claimStop: options.claimStop },
    }
    return this.compose === undefined ? next() : this.compose(message, next)
  }

  /** Replace the streamed state with the running view of `activity` (never throws, never opens an empty message). */
  private publish(activity: ImActivity): void {
    if (this.closed || this.silent) return
    const view = this.visible(activity)
    if (!this.showing(view)) return
    const epoch = this.epoch
    void this.open(view).then((stream) => {
      if (this.closed || this.silent || this.epoch !== epoch || this.plan === undefined) return
      const content = this.running(view)
      if (content === undefined) return
      // A stream that stopped applying updates would otherwise freeze the card with no trace: report the state the
      // stream is in whenever it changes, and whenever a new summary goes out.
      const state = stream?.state ?? 'no-stream'
      const summaryChars = this.summary?.length ?? 0
      if (state !== this.lastState || summaryChars !== this.lastSummaryChars) {
        this.lastState = state
        this.lastSummaryChars = summaryChars
        this.logger?.info('IM output summary of session %s publishes %d answer chars and %d summary chars (stream=%s)',
          view.session.sessionId, answerOf(view).length, summaryChars, state)
      }
      if (stream !== undefined) {
        this.published = true
        stream.update(content)
      }
    })
  }
}
