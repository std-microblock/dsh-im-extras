/**
 * `dsh-im-polish`: send-time wording polish for dsh-im, plus the ceiling on one plain text bubble.
 *
 * The plugin listens to `im/before-send`. A text message longer than `limits.maxTextChars` that the platform would draw
 * as one plain text bubble is dropped with a reason the agent can act on: write it as markdown (headings, lists, code,
 * links — the platform renders those), render it with typst and send the picture, or cut it down. A message that really
 * is markdown, an image, a card or a file is not measured.
 *
 * A message that passes the ceiling and is eligible is rewritten in the configured style — one main style plus a few
 * sub-styles drawn at random per send — by a short model call that also sees the chat's recent messages and the bot's
 * own last few, so successive messages neither sound alike nor say the same thing twice. A rewrite that loses a link,
 * a mention, a number or code, or adds a line break, is discarded and the original goes out; a rewrite that outgrows
 * the ceiling is discarded the same way. A message that repeats one of the bot's recent messages (bigram Dice at or
 * above `repeat.threshold`, or the model's skip marker on a draft that is close to one) is retried once with feedback
 * and otherwise dropped: the send then reports `dropped: true` with a reason the agent reads.
 *
 * Messages with images, files, cards or other elements, streams, code blocks, tables and long answers are left
 * unchecked by the polish. Every decision is recorded in the `im_polish` storage domain; `ctx.imPolish` lists the
 * records, counts them, previews a decision and switches the polish per chat for the panel.
 *
 * @module dsh-im-polish
 */
import { Service, type Context } from '@deepseek-ai/cordis'
import type { ImChatKey, ImOutgoing } from '@deepseek-ai/dsh-im'
import type {} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-storage-domain'
import { Config, type PolishConfig } from './config.ts'
import type { ChatOverride, PolishRecord, PolishSettingsOverride } from './domain.ts'
import {
  PolishHost, type ChatOverridePatch, type PolishRecordFilter, type PolishSettingsPatch, type PolishSettingsView,
  type PolishStats,
} from './host.ts'
import { complete, type Complete } from './llm.ts'
import { applyPanel } from './panel.ts'
import type { PolishOutcome } from './polisher.ts'

export {
  Config, DEFAULT_MAIN_STYLE, DEFAULT_SUB_STYLES, mergePolishConfig, resolveChat, ruleMatches,
  type ContextConfig, type LimitsConfig, type ModelConfig, type PolishConfig, type PolishConfigOverride,
  type PolishRule, type RepeatConfig, type ResolvedChatConfig, type RuleSubject, type StyleConfig,
} from './config.ts'
export { textContent, type TextContent } from './content.ts'
export {
  imPolishDomain, type ChatOverride, type ImPolishDomain, type PolishRecord, type PolishSettingsOverride,
} from './domain.ts'
export {
  PolishHost, type ChatOverridePatch, type PolishHostDeps, type PolishRecordFilter, type PolishSettingsPatch,
  type PolishSettingsView, type PolishStats,
} from './host.ts'
export { complete, COMPLETION_TIMEOUT_CODE, type Complete, type CompletionRequest } from './llm.ts'
export { tooLongMessage, usesMarkdown } from './markdown.ts'
export { decide, repeatMessage, type PolishAttempt, type PolishInput, type PolishOutcome } from './polisher.ts'
export { applyPanel, POLISH_TAB, polishTab, type PanelHost, type PanelTabDefinition } from './panel.ts'
export {
  DEFAULT_POLISH_SYSTEM_TEMPLATE, DEFAULT_POLISH_USER_TEMPLATE, polishSystem, polishUser,
  type SystemPromptInput, type UserPromptInput,
} from './prompt.ts'
export { diceSimilarity, mostSimilar, similarityKey, type SimilarMatch } from './similarity.ts'
export { acceptStyled, checkStyled, pickSubStyles, readAnswer, type PolishAnswer } from './style.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Send-time polish: its log, its per-chat switches and a preview. */
    imPolish: ImPolishService
  }
  interface Events {
    /**
     * One polish decision was recorded.
     * @param record - the stored record.
     * @mode emit
     */
    'im-polish/record'(record: PolishRecord): void
  }
}

/** The polish service (`ctx.imPolish`). */
export class ImPolishService extends Service {
  /** `llm` is read when a send is polished (`ctx.get`), so a deployment without it still checks for repeats. */
  static inject = ['im', 'llm', 'storageDomain']
  static Config = Config

  readonly host: PolishHost
  private readonly home: Context

  constructor(ctx: Context, config: PolishConfig) {
    super(ctx, 'imPolish')
    this.home = ctx
    this.host = new PolishHost({
      im: ctx.im,
      storage: ctx.storageDomain,
      complete: (): Complete | undefined => (ctx.get('llm') === undefined ? undefined : request => complete(ctx, request)),
      logger: ctx.logger,
      onRecord: record => { ctx.emit('im-polish/record', record) },
    }, config)
  }

  async* [Service.init](): AsyncGenerator<() => Promise<void>, void> {
    await this.host.open()
    yield async () => { await this.host.dispose() }
    this.home.on('im/before-send', async (outgoing: ImOutgoing, next) => {
      try {
        await this.host.beforeSend(outgoing)
      } catch (error) {
        // A broken polish must never cost the agent its message.
        this.home.logger.warn('IM polish failed for %s; sending as is: %s', outgoing.chat, error)
      }
      return next()
    })
    // The operator panel is optional: its tab appears when `dsh-im-panel` is mounted.
    applyPanel(this.home, this)
  }

  /** The effective configuration in force (deployment config merged with panel overrides). */
  get config(): PolishConfig { return this.host.effectiveConfig() }

  /** Global polish settings snapshot for the panel UI. */
  settingsView(): PolishSettingsView { return this.host.settingsView() }

  /** Save global polish settings overrides from the panel (`reset: true` returns to deployment seed). */
  saveSettings(patch: PolishSettingsPatch): Promise<PolishSettingsView> { return this.host.saveSettings(patch) }

  /**
   * Recorded decisions, newest first.
   * @param filter - chat, action, free text and paging.
   * @returns the records.
   */
  records(filter?: PolishRecordFilter): PolishRecord[] { return this.host.records(filter) }

  /**
   * One recorded decision.
   * @param id - the record id.
   * @returns the record, when kept.
   */
  record(id: string): PolishRecord | undefined { return this.host.get(id) }

  /**
   * Counts of the log.
   * @param filter - chat and the earliest decision time.
   * @returns totals per action and reason.
   */
  stats(filter?: { chat?: string; since?: number }): PolishStats { return this.host.stats(filter) }

  /**
   * Delete records.
   * @param filter - one chat, or everything.
   * @returns how many were deleted.
   */
  clear(filter?: { chat?: string }): Promise<number> { return this.host.clear(filter) }

  /** The per-chat switches the panel set. */
  overrides(): ChatOverride[] { return this.host.overrides() }

  /**
   * Switch the polish for one chat; `undefined` returns it to the configuration.
   * @param chat - chat key.
   * @param enabled - the switch.
   * @returns the stored switch.
   */
  setChat(chat: string, value: boolean | ChatOverridePatch | undefined): Promise<ChatOverride | undefined> {
    return this.host.setChat(chat, value)
  }

  /**
   * Whether the polish is on for one chat, with the style it would use.
   * @param chat - chat key.
   * @returns the effective switch, style and note.
   */
  chatState(chat: ImChatKey): ReturnType<PolishHost['resolve']> { return this.host.resolve(this.host.subjectOf(chat, undefined)) }

  /**
   * What the polish would make of one text in one chat; nothing is sent or recorded.
   * @param chat - chat key.
   * @param text - the draft.
   * @param session - optional session (its route and preset).
   * @returns the decision.
   */
  preview(chat: ImChatKey | '', text: string, session?: string): Promise<PolishOutcome> { return this.host.preview(chat, text, session) }
}

export default ImPolishService
