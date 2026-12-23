/**
 * `dsh-im-output-summary`: the streamed summary output renderer.
 *
 * Sessions whose `output` is `summary` stream a live progress card while the agent works (current step / tool being
 * called, a model-written progress summary refreshed on the configured cadence, and a stop button where action buttons
 * exist). When the turn ends, if a live streamed card went out and another plugin contributes `process` content (such
 * as the session page link), that card collapses in place to the `process` content and the final answer + footer (or
 * error line) is sent as a separate new message; cancelled turns with no answer settle in place on the process card,
 * and turns that never opened a streamed card send one result message directly. Sessions with `output: 'none'` (the
 * default) are untouched: nothing is published unless the agent calls a send tool.
 *
 * Markdown answers and progress summaries are parsed via `ctx.im.markdown.parse` into standard Satori elements (zero
 * `<markdown>` nodes), with trailing unclosed code fences forwarded to `stream.update(content, { unclosedFences })`
 * so downstream `im/publish` plugins (such as `dsh-im-card`) handle fenced blocks without any renderer coupling.
 *
 * ```yaml
 * - dsh-im-output-summary:
 *     locale: zh
 *     intervalMs: 1200
 *     firstOutput: first-tool
 *     showStop: true
 *     progress: true
 *     progressIntervalMs: 60000
 *     progressMinSteps: 3
 * ```
 *
 * @module @deepseek-ai/dsh-im-output-summary
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ImChatKey } from '@deepseek-ai/dsh-im'
import type {} from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-storage-domain'
import type {} from '@deepseek-ai/dsh-tools'
import type { SummaryConfig } from './config.ts'
import {
  deserializeHandle, imOutputSummaryDomain, PersistentOutputSummaryStore, PersistentStreamHandleStore,
  RESUME_HANDLE_MAX_AGE_MS, serializeHandle, type ImOutputSummaryDomain, type SilenceStore, type StoredSilence,
  type StoredStreamHandle, type StreamHandleStore,
} from './handles.ts'
import { ProgressSummarizer } from './progress.ts'
import { MemorySilenceStore, SummaryRenderer } from './renderer.ts'
import { applyNoOutputTool, GUIDANCE, GUIDANCE_ORDER, GUIDANCE_SECTION } from './tools.ts'
import { stopTargetOf } from './view.ts'

export { Config, type Config as SummaryConfig, type FirstOutput, type SummaryLocale } from './config.ts'
export {
  deserializeHandle, imOutputSummaryDomain, PersistentOutputSummaryStore, PersistentStreamHandleStore,
  RESUME_HANDLE_MAX_AGE_MS, serializeHandle, type ImOutputSummaryDomain, type SilenceStore, type StoredSilence,
  type StoredStreamHandle, type StreamHandleStore,
}
export { stringsOf, type SummaryStrings } from './locale.ts'
export {
  PROGRESS_SUMMARY_TIMEOUT_CODE, ProgressSummarizer,
  type ImProgressSummaryEventData, type ImProgressSummaryRequestEventData, type ProgressListener, type ProgressSource,
} from './progress.ts'
export { type ImStreamingMessage, type StreamingPart } from './events.ts'
export { normalizeSummary, progressPrompt } from './prompt.ts'
export {
  MemorySilenceStore, SummaryRenderer, SUMMARY_RENDERER_ID, type MessageComposer, type MessageEditor, type StopClick,
  type SummaryLog,
} from './renderer.ts'
export { applyNoOutputTool, GUIDANCE, GUIDANCE_ORDER, GUIDANCE_SECTION, NO_OUTPUT_TOOL } from './tools.ts'
export {
  answerBody, answerOf, AUTH_STOP_BUTTON_PREFIX, LEGACY_STOP_BUTTON_PREFIX, STOP_BUTTON_PREFIX, stopTargetOf,
  boundedError, failureOf, closingContent, defaultParseMarkdown, finalContent, footerLine, runningContent,
  runningTool, statusLine, stopButton, SUMMARY_ERROR_CHARS, toolCalls, type RenderedView, type SummaryPlan,
} from './view.ts'

export const name = 'output-summary'
/** The IM host whose renderer registry this plugin registers into, and the services the progress summaries use. */
export const inject = ['im', 'llm', 'sessions']

/**
 * Human-originated `user/message` source kinds that start fresh user-facing work and re-enable a `no_output`-silenced
 * turn. Automated wakes/steers (`schedule`, `self-notify`, `agent-message`) must not reopen output the turn explicitly
 * silenced: a watcher updating a background task is not a person waiting for a reply in the chat.
 */
const UNSILENCE_SOURCES = new Set(['im', 'user'])

/**
 * Register the summary renderer, its progress summarizer and the `no_output` tool.
 * @param ctx - context carrying `im`, `llm`, and `sessions`.
 * @param config - resolved operator configuration.
 */
export function apply(ctx: Context, config: SummaryConfig): void {
  const progress = new ProgressSummarizer(ctx, config)
  progress.start()
  // One domain handle owned by one store: it carries both resumable card handles and sticky per-session silences.
  const store = new PersistentOutputSummaryStore(ctx)
  const renderer = new SummaryRenderer(
    config,
    progress,
    ctx.logger,
    (message, next) => ctx.waterfall('im/streaming-message', message, next),
    () => ctx.get('imAuth') !== undefined,
    store,
    async (chat, handle, content) => {
      const bot = ctx.im.bot(chat) as { edit?: (h: unknown, c: unknown, opts?: { strategy?: string }) => Promise<unknown> } | undefined
      if (typeof bot?.edit !== 'function') return
      await bot.edit(handle, content, { strategy: 'in-place' })
    },
    ctx.im.markdown,
    store,
  )
  // Register the renderer only after its store finished loading: a turn that opened while the silence table was still
  // loading would start visible (and could not be withdrawn by an earlier turn's sticky silence). If the storage
  // cannot be opened, keep rendering with the in-memory mirrors instead of failing output altogether.
  ctx.effect(async () => {
    try {
      await store.start()
    } catch (error: unknown) {
      ctx.logger.warn('IM output summary could not open its store; continuing without persisted handles/silences: %s',
        String(error))
    }
    const unregister = ctx.im.outputs.register(renderer)
    return async () => {
      unregister?.()
      renderer.dispose()
      await store.dispose()
    }
  })
  ctx.on('im/streaming-refresh', (sessionId) => {
    renderer.refresh(sessionId)
  })
  // If fresh human input (a steered IM or GUI user message) enters an already-silenced turn mid-flight, re-enable
  // output so the new request's answer is not silently swallowed by an earlier `no_output` call. Automated deliveries
  // (self-notify steering a task, scheduled injections, agent messages) keep the turn silent.
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'user/message') return
    const kind = event.data.source?.kind
    if (typeof kind === 'string' && UNSILENCE_SOURCES.has(kind)) {
      // Unconditional: a person's message clears sticky silence even when the session is idle (no active turn).
      renderer.unsilence(session.id)
    }
  })
  // A reset gives the key a new sessionId; the old generation's silence row would never match again, so drop it.
  ctx.on('im/session/reset', (record) => {
    const sessionId = record?.sessionId
    if (typeof sessionId !== 'string') return
    void store.forget(sessionId).catch((error: unknown) => {
      ctx.logger.warn('IM output summary could not forget silence for reset session %s: %s', sessionId, String(error))
    })
  })
  // When an IM auto-resume plugin gives up after repeated restarts, close any lingering "restarting" card in place.
  ctx.on('im/auto-resume-exhausted' as never, ((event: { sessionId: SessionId; chat?: ImChatKey }) => {
    if (!event?.sessionId || !event.chat) {
      if (event?.sessionId) store.clear(event.sessionId)
      return
    }
    void renderer.abandon(event.sessionId, event.chat, (chat, resumeHandle) =>
      ctx.im.stream(chat, { session: event.sessionId, resumeHandle }))
  }) as never)
  // The stop control belongs to this renderer: `summary:stop:<id>` (and `dsh:stop:<id>` on cards published while the
  // IM host still routed it) stops a session whose chat matches the button's chat (or enclosing parent chat). When
  // `imAuth` is active, stop controls carry `dsh:auth-stop:` so unauthorized group members cannot cancel an exclusive
  // session. A turn somebody stopped from the card closes with a footer naming them.
  ctx.on('im/button', (event) => {
    // A QQ client may report a keyboard click without the button id; the id then rides in the button data.
    const id = stopTargetOf(event.id) === undefined && typeof event.data === 'string' ? event.data : event.id
    const target = stopTargetOf(id)
    if (target === undefined) return
    const record = ctx.im.sessions.get(target.sessionId)
    if (record === undefined) return
    const chatMatches = record.chat === event.chat.key
      || (record.chat !== undefined && ctx.im.chat?.(record.chat)?.parent === event.chat.key)
      || (record.chat !== undefined && event.chat.parent === record.chat)
    if (!chatMatches) return
    if (target.auth) {
      const auth = ctx.get('imAuth') as { canInteract(sessionId: string, userId: string): boolean } | undefined
      if (auth !== undefined && !auth.canInteract(record.sessionId, event.user.id)) {
        void event.raw?.respond?.({
          toast: { type: 'warning', content: '当前会话已被独占，仅独占者及已授权协作者可停止运行' },
        })
        return
      }
    }
    renderer.stoppedBy({ id, user: event.user })
    void event.raw?.respond?.({
      toast: { type: 'info', content: '正在停止当前运行…' },
    })
    void ctx.im.sessions.stop(record.sessionId).catch((error: unknown) => {
      ctx.logger.warn('IM stop button could not stop session %s: %s', record.sessionId, error)
    })
  })
  // A turn that must leave the chat untouched says so before it publishes: `no_output`, plus the guidance that makes a
  // model reach for it. Both need services a headless deployment may not mount.
  ctx.inject(['tools'], (scoped) => { scoped.effect(() => applyNoOutputTool(scoped, ctx.im, renderer)) })
  ctx.inject(['systemPrompt'], (scoped) => {
    scoped.effect(() => scoped.systemPrompt.section({
      name: GUIDANCE_SECTION, order: GUIDANCE_ORDER, interpolate: false, text: GUIDANCE,
    }))
  })
  ctx.logger.info('IM output summary renders turns in %s (%s, summary cadence %d ms)',
    config.locale, config.firstOutput, config.progressIntervalMs)
}
