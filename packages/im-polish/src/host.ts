/**
 * The polish host: the `im/before-send` listener body, the polish log, and the per-chat switches.
 *
 * Two things happen to one outgoing text, in this order:
 *
 * 1. **The length guard** (`limits.maxTextChars`). A message the platform draws as a single plain text bubble may not
 *    be longer than the ceiling; one that is gets dropped with a reason the agent can act on (write it as markdown, or
 *    render it with typst and send the picture). The guard is independent of the polish switch — it is a rule about
 *    what the chat receives, not about how it is worded — and it never touches a message that really is markdown, an
 *    image, a card or a file.
 * 2. **The polish**, for the messages that are eligible (see {@link PolishHost.beforeSend}). A rewrite that grows past
 *    the same ceiling is not used: the draft goes out.
 *
 * One chat's sends are decided one at a time, so the second of two quick messages is compared with the first even
 * before the first was stored. Every decision is recorded (original, result, drop and reason) in the `im_polish`
 * domain for the panel, bounded by `maxRecords`.
 *
 * @module dsh-im-polish/host
 */
import type { ImApi, ImChatKey, ImMessage, ImOutgoing } from '@deepseek-ai/dsh-im'
import type { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import {
  DEFAULT_MAIN_STYLE, DEFAULT_SUB_STYLES, mergePolishConfig, resolveChat,
  type PolishConfig, type PolishConfigOverride, type ResolvedChatConfig, type RuleSubject, type StyleConfig,
} from './config.ts'
import { textContent } from './content.ts'
import { imPolishDomain, type ChatOverride, type ImPolishDomain, type PolishRecord, type PolishSettingsOverride } from './domain.ts'
import type { Complete } from './llm.ts'
import { tooLongMessage, usesMarkdown } from './markdown.ts'
import { decide, type PolishOutcome } from './polisher.ts'
import { DEFAULT_POLISH_SYSTEM_TEMPLATE, DEFAULT_POLISH_USER_TEMPLATE } from './prompt.ts'

/** What the host needs from its surroundings; the service passes the live services, a test passes stubs. */
export interface PolishHostDeps {
  im: Pick<ImApi, 'history' | 'format' | 'sessions' | 'chat'>
  storage: Pick<DomainFacility, 'open'>
  /** The model call; absent when no `llm` service is mounted. */
  complete: () => Complete | undefined
  logger: { info(...args: unknown[]): void; warn(...args: unknown[]): void; debug(...args: unknown[]): void }
  /** Called after each recorded decision (panel live update). */
  onRecord?: (record: PolishRecord) => void
  now?: () => number
  rnd?: () => number
}

/** Filter of {@link PolishHost.records}. */
export interface PolishRecordFilter {
  chat?: string
  action?: PolishRecord['action']
  /** Only records older than this id (paging). */
  before?: string
  /** Free text searched in the original and the result. */
  query?: string
  limit?: number
}

/** Counts of the polish log. */
export interface PolishStats {
  total: number
  rewritten: number
  kept: number
  dropped: number
  /** Kept reasons and how often each occurred. */
  reasons: Record<string, number>
}

/** Patch for updating global polish settings from the panel; `null` clears a field back to the deployment seed. */
export type PolishSettingsPatch = {
  [K in keyof PolishConfigOverride]?: PolishConfigOverride[K] | null
} & { reset?: boolean }

/** Snapshot of polish settings returned to the panel. */
export interface PolishSettingsView {
  effective: PolishConfig
  seed: PolishConfig
  saved: PolishSettingsOverride | null
  builtin: {
    main: string
    subs: string[]
    systemPrompt: string
    userPrompt: string
  }
}

/** Patch for one chat's override (`null` clears a field back to default). */
export interface ChatOverridePatch {
  enabled?: boolean | null
  style?: Partial<StyleConfig> | null
  note?: string | null
  clear?: boolean
}

/** Messages the bot sent recently but the store may not have yet, per chat. */
interface PendingSent { text: string; at: number }

let sequence = 0

export class PolishHost {
  private domain: ImPolishDomain | undefined
  private readonly ids: string[] = []
  private readonly chains = new Map<string, Promise<unknown>>()
  private readonly pending = new Map<string, PendingSent[]>()
  private readonly now: () => number

  constructor(readonly deps: PolishHostDeps, public config: PolishConfig) {
    this.now = deps.now ?? Date.now
  }

  /** Open the domain and load the record index. */
  async open(): Promise<void> {
    const domain = await this.deps.storage.open(imPolishDomain)
    this.domain = domain
    this.ids.push(...[...domain.table('records').keys()].sort())
  }

  /** Wait for the decisions in flight and close the domain. */
  async dispose(): Promise<void> {
    await Promise.allSettled([...this.chains.values()])
    const domain = this.domain
    this.domain = undefined
    await domain?.close()
  }

  // ---------------------------------------------------------------------------------------------------------------
  // the send listener

  /**
   * Polish one outgoing publication in place: replace `content`, or set `drop`.
   *
   * The length guard runs first and independently of the polish switch: a message the platform draws as one plain
   * text bubble may not exceed `limits.maxTextChars`, whether or not this chat gets its wording rewritten. A message
   * that is really markdown (or an image, a card, a file — `textContent` refuses those) is not measured: a document
   * is allowed to be long, a chat bubble is not.
   * @param outgoing - the draft of `im/before-send`.
   */
  async beforeSend(outgoing: ImOutgoing): Promise<void> {
    if (outgoing.drop !== undefined) return
    const text = textContent(outgoing.content)
    if (text === undefined) return
    const subject = this.subjectOf(outgoing.chat, outgoing.options.session)
    const draft = text.text.trim()
    const cfg = this.effectiveConfig()
    const { limits } = cfg
    const refused = this.ceiling(draft, text.markdown)
    if (refused !== undefined) {
      outgoing.drop = refused
      this.deps.logger.info('IM polish dropped a %d-character text bubble in %s (limit %d)',
        charCount(draft), outgoing.chat, limits.maxTextChars)
      await this.record(outgoing.chat, subject, outgoing.options.session, draft, {
        action: 'dropped', text: draft, reason: 'too-long', dropMessage: refused, subs: [], attempts: [],
      }, this.now())
      return
    }
    const chatConfig = this.resolve(subject)
    if (!chatConfig.enabled) return
    if (charCount(draft) < limits.minChars) return
    if (draft.length > limits.maxInputChars || draft.split('\n').length > limits.maxLines) return
    // Code and tables are content: their wording is not the bot's voice.
    if (/```|^\s*\|.*\|\s*$/m.test(draft)) return
    await this.serial(outgoing.chat, async () => {
      const started = this.now()
      let outcome = await this.decideFor(outgoing.chat, draft, text.markdown, chatConfig, outgoing.options.session)
      // A rewrite may not turn a short bubble into a wall of text: the draft kept the ceiling, so it goes out instead.
      if (outcome.action === 'rewritten' && this.ceiling(outcome.text, text.markdown) !== undefined) {
        outcome = { ...outcome, action: 'kept', text: draft, reason: 'rewrite-too-long' }
      }
      if (outcome.action === 'dropped') outgoing.drop = outcome.dropMessage ?? 'repeat'
      else {
        if (outcome.action === 'rewritten') outgoing.content = text.rebuild(outcome.text)
        this.remember(outgoing.chat, outcome.text)
      }
      await this.record(outgoing.chat, subject, outgoing.options.session, draft, outcome, started)
    })
  }

  /**
   * The refusal of a message that would go out as one plain text bubble above the ceiling.
   * @param value - the text of the message (or of a rewrite of it).
   * @param markdown - the message travels in a `<markdown>` element; prose in one still renders as plain text.
   * @returns what the agent reads when the message is refused, or undefined when it may go out as it is.
   */
  ceiling(value: string, markdown: boolean): string | undefined {
    const text = value.trim()
    if (markdown && usesMarkdown(text)) return undefined
    const { maxTextChars } = this.effectiveConfig().limits
    return charCount(text) > maxTextChars ? tooLongMessage(charCount(text), maxTextChars) : undefined
  }

  /**
   * What the polish would do with one text in one chat (or globally when `chat` is empty), without sending or recording anything (panel preview).
   * @param chat - the chat key (empty string previews global style without chat context).
   * @param draft - the text.
   * @param session - optional sending session (route and rule matching).
   * @returns the decision.
   */
  async preview(chat: ImChatKey | '', draft: string, session?: string): Promise<PolishOutcome> {
    const text = draft.trim()
    // The preview answers the same question a send would, ceiling included.
    const refused = this.ceiling(text, false)
    if (refused !== undefined) {
      return { action: 'dropped', text, reason: 'too-long', dropMessage: refused, subs: [], attempts: [] }
    }
    const cfg = this.effectiveConfig()
    if (chat === '') {
      const chatConfig: ResolvedChatConfig = {
        enabled: cfg.enabled,
        style: { ...cfg.style, subs: [...cfg.style.subs] },
        note: cfg.note?.trim() ?? '',
      }
      return this.decideFor('', text, false, chatConfig, session)
    }
    const subject = this.subjectOf(chat, session)
    return this.decideFor(chat, text, false, this.resolve(subject), session)
  }

  private async decideFor(
    chat: ImChatKey | '', draft: string, markdown: boolean, chatConfig: ResolvedChatConfig, session: string | undefined,
  ): Promise<PolishOutcome> {
    const cfg = this.effectiveConfig()
    const { transcript, botRecent } = chat === '' ? { transcript: '', botRecent: [] } : await this.contextOf(chat)
    const route = this.routeOf(session)
    const complete = this.deps.complete()
    return decide({
      draft, markdown, transcript, botRecent, style: chatConfig.style, note: chatConfig.note,
      route: complete === undefined ? undefined : route,
    }, cfg, complete ?? (() => Promise.reject(new Error('no llm service'))), this.deps.rnd)
  }

  /** The recent chat as transcript lines, and the bot's own recent messages. */
  async contextOf(chat: ImChatKey): Promise<{ transcript: string; botRecent: string[] }> {
    const { context, repeat } = this.effectiveConfig()
    const history = this.deps.im.history
    const latest = history.latest(chat)
    const end = latest === undefined ? 0 : latest.seq + 1
    const recent = latest === undefined || context.messages === 0 ? [] : history.before(chat, end, context.messages)
    let transcript = ''
    if (recent.length > 0) {
      const blocks = await this.deps.im.format(recent, { style: 'line' })
      transcript = blocks.flatMap(block => (block.type === 'text' ? [block.text] : [])).join('\n')
        .split('\n').map(line => clip(line, context.maxChars)).join('\n')
    }
    const since = this.now() - repeat.windowMs
    const own = latest === undefined || context.botMessages === 0
      ? []
      : history.before(chat, end, context.botMessages, (message: ImMessage) => message.sender.self && message.time >= since)
    const texts = own.map(message => message.text.trim()).filter(Boolean)
    for (const sent of this.pending.get(chat) ?? []) {
      if (sent.at >= since && !texts.includes(sent.text)) texts.push(sent.text)
    }
    return { transcript, botRecent: texts.slice(-Math.max(context.botMessages, 1)).map(text => clip(text, context.maxChars)) }
  }

  /** The route of the rewrite: the configured one, else the sending session's own. */
  routeOf(session: string | undefined): { provider: string; model: string } | undefined {
    const { provider, model } = this.effectiveConfig().model
    if (provider && model) return { provider, model }
    if (session === undefined) return undefined
    const record = this.deps.im.sessions.of(session as never)
    return record === undefined ? undefined : { provider: record.composition.provider, model: record.composition.model }
  }

  /** The chat and sending session, as the rules see them. */
  subjectOf(chat: ImChatKey, session: string | undefined): RuleSubject {
    const info = this.deps.im.chat(chat)
    const record = session === undefined ? undefined : this.deps.im.sessions.of(session as never)
    return {
      chat,
      source: info?.source,
      bot: info?.bot ?? (chat.includes('|') ? chat.slice(0, chat.indexOf('|')) : undefined),
      preset: record?.composition.agentPreset,
      owner: record?.owner,
    }
  }

  /** The effective configuration of one send. */
  resolve(subject: RuleSubject): ResolvedChatConfig {
    return resolveChat(this.effectiveConfig(), subject, this.domain?.table('chats').get(subject.chat))
  }

  private remember(chat: string, text: string): void {
    const cfg = this.effectiveConfig()
    const since = this.now() - cfg.repeat.windowMs
    const list = (this.pending.get(chat) ?? []).filter(sent => sent.at >= since)
    list.push({ text, at: this.now() })
    this.pending.set(chat, list.slice(-Math.max(1, cfg.context.botMessages)))
  }

  private serial<T>(chat: string, run: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(chat) ?? Promise.resolve()
    const next = previous.then(run, run)
    const tail = next.catch(() => {})
    this.chains.set(chat, tail)
    void tail.then(() => { if (this.chains.get(chat) === tail) this.chains.delete(chat) })
    return next
  }

  // ---------------------------------------------------------------------------------------------------------------
  // the log

  private async record(
    chat: string, subject: RuleSubject, session: string | undefined, original: string, outcome: PolishOutcome, started: number,
  ): Promise<void> {
    const at = this.now()
    const id = `${at.toString(36).padStart(9, '0')}-${(sequence++ % 1296).toString(36).padStart(2, '0')}`
    const route = this.routeOf(session)
    const record: PolishRecord = {
      id, at, chat,
      ...subject.source === undefined ? {} : { source: subject.source },
      ...session === undefined ? {} : { session },
      action: outcome.action,
      original,
      result: outcome.text,
      ...outcome.reason === undefined ? {} : { reason: outcome.reason },
      ...outcome.dropMessage === undefined ? {} : { dropMessage: outcome.dropMessage },
      subs: outcome.subs,
      ...outcome.similar === undefined ? {} : { similarity: round(outcome.similar.score), similarTo: outcome.similar.text },
      attempts: outcome.attempts,
      ...route === undefined ? {} : { model: `${route.provider}/${route.model}` },
      durationMs: at - started,
    }
    const level = outcome.action === 'dropped' ? 'info' : 'debug'
    this.deps.logger[level]('IM polish %s in %s (%s): %s', outcome.action, chat, outcome.reason ?? '-',
      JSON.stringify(outcome.text.slice(0, 80)))
    const domain = this.domain
    if (domain === undefined) return
    try {
      await domain.table('records').put(id, record)
      this.ids.push(id)
      while (this.ids.length > this.config.maxRecords) {
        const oldest = this.ids.shift()
        if (oldest !== undefined) await domain.table('records').delete(oldest)
      }
    } catch (error) {
      this.deps.logger.warn('IM polish could not record a decision: %s', error)
    }
    this.deps.onRecord?.(record)
  }

  /**
   * Recorded decisions, newest first.
   * @param filter - chat, action, free text and paging.
   * @returns the matching records.
   */
  records(filter: PolishRecordFilter = {}): PolishRecord[] {
    const table = this.domain?.table('records')
    if (table === undefined) return []
    const limit = Math.max(1, Math.min(filter.limit ?? 50, 500))
    const query = filter.query?.trim().toLowerCase()
    const out: PolishRecord[] = []
    for (let i = this.ids.length - 1; i >= 0 && out.length < limit; i--) {
      const id = this.ids[i]!
      if (filter.before !== undefined && id >= filter.before) continue
      const record = table.get(id)
      if (record === undefined) continue
      if (filter.chat !== undefined && record.chat !== filter.chat) continue
      if (filter.action !== undefined && record.action !== filter.action) continue
      if (query && !`${record.original}\n${record.result}`.toLowerCase().includes(query)) continue
      out.push(record)
    }
    return out
  }

  /**
   * One recorded decision.
   * @param id - its id.
   * @returns the record, when kept.
   */
  get(id: string): PolishRecord | undefined {
    return this.domain?.table('records').get(id)
  }

  /**
   * Counts of the log, optionally for one chat and a time window.
   * @param filter - chat and the earliest decision time.
   * @returns totals per action and per reason.
   */
  stats(filter: { chat?: string; since?: number } = {}): PolishStats {
    const stats: PolishStats = { total: 0, rewritten: 0, kept: 0, dropped: 0, reasons: {} }
    const table = this.domain?.table('records')
    if (table === undefined) return stats
    for (const [, record] of table.entries()) {
      if (filter.chat !== undefined && record.chat !== filter.chat) continue
      if (filter.since !== undefined && record.at < filter.since) continue
      stats.total++
      stats[record.action]++
      if (record.reason !== undefined) {
        const reason = record.reason.split(' ')[0]!
        stats.reasons[reason] = (stats.reasons[reason] ?? 0) + 1
      }
    }
    return stats
  }

  /**
   * Delete records (all of them, or one chat's).
   * @param filter - the chat whose records go; absent clears the log.
   * @returns how many were deleted.
   */
  async clear(filter: { chat?: string } = {}): Promise<number> {
    const domain = this.domain
    if (domain === undefined) return 0
    let removed = 0
    for (const id of [...this.ids]) {
      const record = domain.table('records').get(id)
      if (filter.chat !== undefined && record?.chat !== filter.chat) continue
      await domain.table('records').delete(id)
      this.ids.splice(this.ids.indexOf(id), 1)
      removed++
    }
    return removed
  }

  // ---------------------------------------------------------------------------------------------------------------
  // global settings & per-chat overrides

  /** Saved global panel overrides, if any. */
  savedSettings(): PolishSettingsOverride | undefined {
    return this.domain?.table('settings').get('current')
  }

  /** Deployment config seed merged with saved panel overrides. */
  effectiveConfig(): PolishConfig {
    return mergePolishConfig(this.config, this.savedSettings())
  }

  /** Snapshot of polish settings for the panel UI. */
  settingsView(): PolishSettingsView {
    return {
      effective: this.effectiveConfig(),
      seed: this.config,
      saved: this.savedSettings() ?? null,
      builtin: {
        main: DEFAULT_MAIN_STYLE,
        subs: [...DEFAULT_SUB_STYLES],
        systemPrompt: DEFAULT_POLISH_SYSTEM_TEMPLATE,
        userPrompt: DEFAULT_POLISH_USER_TEMPLATE,
      },
    }
  }

  /** Save panel overrides durably (`reset: true` returns every field to the deployment config seed). */
  async saveSettings(patch: PolishSettingsPatch): Promise<PolishSettingsView> {
    const table = this.domain?.table('settings')
    if (table === undefined) throw new Error('The polish store is not open.')
    if (patch.reset === true) {
      await table.delete('current')
      return this.settingsView()
    }
    const current: Partial<PolishSettingsOverride> = { ...table.get('current') }
    const keys = ['enabled', 'style', 'note', 'systemPrompt', 'userPrompt', 'model', 'limits', 'repeat', 'context', 'skipMarker'] as const
    for (const key of keys) {
      if (!(key in patch)) continue
      const value = patch[key]
      if (value === null || value === undefined) {
        delete current[key]
      } else if (key === 'style' || key === 'model' || key === 'limits' || key === 'repeat' || key === 'context') {
        const prev = (current[key] as Record<string, unknown> | undefined) ?? {}
        ;(current as Record<string, unknown>)[key] = { ...prev, ...(value as Record<string, unknown>) }
      } else {
        ;(current as Record<string, unknown>)[key] = value
      }
    }
    delete current.updatedAt
    if (Object.keys(current).length === 0) {
      await table.delete('current')
    } else {
      await table.put('current', { ...current, updatedAt: this.now() })
    }
    return this.settingsView()
  }

  /** The panel's per-chat overrides. */
  overrides(): ChatOverride[] {
    const table = this.domain?.table('chats')
    return table === undefined ? [] : [...table.entries()].map(([, value]) => value)
  }

  /**
   * Set or clear one chat's override. Accepts a bare boolean (`undefined` clears the switch while preserving style/note
   * if none set) or a patch object `{ enabled?, style?, note?, clear? }`.
   * @param chat - the chat key.
   * @param value - boolean switch, patch object, or undefined to clear.
   * @returns the stored override, or undefined when it was cleared.
   */
  async setChat(chat: string, value: boolean | ChatOverridePatch | undefined): Promise<ChatOverride | undefined> {
    const table = this.domain?.table('chats')
    if (table === undefined) throw new Error('The polish store is not open.')
    if (value === undefined || (typeof value === 'object' && value.clear === true)) {
      await table.delete(chat)
      return undefined
    }
    const prev = table.get(chat)
    const next: ChatOverride = {
      chat,
      ...prev?.enabled === undefined ? {} : { enabled: prev.enabled },
      ...prev?.style === undefined ? {} : { style: prev.style },
      ...prev?.note === undefined ? {} : { note: prev.note },
      updatedAt: this.now(),
    }
    if (typeof value === 'boolean') {
      next.enabled = value
    } else {
      if ('enabled' in value) {
        if (value.enabled === null || value.enabled === undefined) delete next.enabled
        else next.enabled = value.enabled
      }
      if ('note' in value) {
        const trimmed = value.note?.trim() ?? ''
        if (trimmed === '') delete next.note
        else next.note = trimmed
      }
      if ('style' in value) {
        if (value.style === null || value.style === undefined) {
          delete next.style
        } else {
          const style: Partial<StyleConfig> = {}
          if (typeof value.style.main === 'string' && value.style.main.trim() !== '') style.main = value.style.main
          if (Array.isArray(value.style.subs) && value.style.subs.length > 0) style.subs = value.style.subs.map(s => String(s))
          if (typeof value.style.pickMin === 'number' && Number.isFinite(value.style.pickMin)) style.pickMin = Math.max(0, Math.floor(value.style.pickMin))
          if (typeof value.style.pickMax === 'number' && Number.isFinite(value.style.pickMax)) style.pickMax = Math.max(0, Math.floor(value.style.pickMax))
          if (Object.keys(style).length === 0) delete next.style
          else next.style = style
        }
      }
    }
    if (next.enabled === undefined && next.style === undefined && next.note === undefined) {
      await table.delete(chat)
      return undefined
    }
    await table.put(chat, next)
    return next
  }
}

function clip(text: string, max: number): string {
  const chars = Array.from(text)
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : text
}

/** Length in characters as a reader counts them (one emoji is one character, not two UTF-16 units). */
function charCount(text: string): number {
  return Array.from(text).length
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000
}
