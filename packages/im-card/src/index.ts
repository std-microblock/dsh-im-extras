/**
 * `dsh-im-card`: interactive IM cards (Lark, QQ) written as React-like TSX.
 *
 * - `ctx.imCards` runs every card: one QuickJS VM per card, hooks, click callbacks, timers, `agent.send`, a data
 *   folder (`fs`, `useStoredState`) and bounded `fetch`, whole-VM snapshots that survive restarts (see `service.ts`).
 * - `im_send_card` publishes a card from a `.tsx` file (registered where `tools`, `fs` and `workingDirectory` exist).
 * - One unified `im/publish` around-waterfall handler renders ```` ```satori-tsx ```` blocks (`<pre lang="satori-tsx">`)
 *   across single sends (`im_send`, `im_reply`, `router_reply`) and streaming messages (`dsh-im-output-summary`) alike.
 * - The prebuilt quick-reply components (`PromptButton`, `PromptChoices`, `PromptForm`, `Switch`, `Segmented`,
 *   `Stepper`) are part of the card vocabulary, and {@link GUIDANCE} teaches them from the first turn on.
 * - The `im-card` skill teaches the model how to write cards.
 *
 * ```yaml
 * - dsh-im-card:
 *     maxLive: 32
 *     editIntervalMs: 1000
 * ```
 *
 * @module dsh-im-card
 */
import { readFileSync } from 'node:fs'
import { Service, type Context } from '@deepseek-ai/cordis'
import { h, type Element } from '@deepseek-ai/cordis-plugin-im-core'
import {
  ImError,
  type ImApi, type ImChatKey, type ImMessageKey, type ImPublishContext, type ImPublishResult,
} from '@deepseek-ai/dsh-im'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-storage-domain'
import type {} from '@deepseek-ai/dsh-skill'
import type {} from '@deepseek-ai/dsh-fs'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-working-directory'
import { bundleCard, CardSourceError, normalizePath, type CardFiles } from './bundle.ts'
import { Config, type CardsConfig } from './config.ts'
import { GUIDANCE, GUIDANCE_ORDER, GUIDANCE_SECTION } from './guidance.ts'
import { CardService, requesterFrom } from './service.ts'
import { applyCardTool } from './tools.ts'
import { CARD_FENCE, GENERATING_PLACEHOLDER, TurnCardSet, type InlineCardTarget } from './turn.ts'

export { bundleCard, CARD_TYPES, CardSourceError, type CardBundle } from './bundle.ts'
export { Config, type CardsConfig } from './config.ts'
export { cardFiles, DEFAULT_DATA_DIR } from './data.ts'
export { imCardsDomain, type CardRecord, type HostRecord } from './domain.ts'
export {
  CardEngine, CardVm, type CardContext, type CardFetchReply, type CardFetchRequest, type CardFetchResult,
  type CardFilesReply, type CardFilesRequest, type CardNode, type CardSnapshot, type CardVmHost,
} from './engine.ts'
export { GUIDANCE, GUIDANCE_ORDER, GUIDANCE_SECTION } from './guidance.ts'
export { cardFetch, type FetchLimits } from './http.ts'
export { FULL_PLATFORM, platformNotes, probePlatform, type CardPlatform } from './platform.ts'
export {
  CARD_BUTTON_PREFIX, CardService, reportNotes, requesterFrom, routedId, type RequesterSender, type CardActionContext,
  type CardActionHandler, type CardGuardContext, type CardGuardResult, type CardInteractionGuard,
  type PublishedCard, type PublishRequest, type RehearseRequest,
} from './service.ts'
export { CARD_FENCE, GENERATING_PLACEHOLDER, TurnCardSet, type InlineCardTarget } from './turn.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Interactive cards. */
    imCards: ImCardsService
  }
}

const SKILL = readFileSync(new URL('../skill/SKILL.md', import.meta.url), 'utf8')

interface StreamCardState {
  readonly set: TurnCardSet
  readonly offAbort: () => void
}

/** The card service, provided as `ctx.imCards`. */
export class ImCardsService extends Service {
  static inject = ['im', 'storageDomain']
  static Config = Config

  readonly config: CardsConfig
  readonly cards: CardService
  private readonly home: Context
  private readonly im: ImApi
  private readonly streamStates = new Map<string, StreamCardState>()

  constructor(ctx: Context, config: CardsConfig) {
    super(ctx, 'imCards')
    this.config = config
    this.home = ctx
    this.im = ctx.im
    this.cards = new CardService(ctx, this.im, config)
  }

  async* [Service.init](): AsyncGenerator<() => Promise<void>, void> {
    const ctx = this.home
    await this.cards.open()
    const offResolveChat = ctx.on('im/resolve-chat', async (request, next) => {
      const testChat = this.config.testChat?.trim()
      if (request.purpose === 'im_send_card_test' && testChat && request.requested === testChat) {
        const chat = this.im.chat(testChat as ImChatKey)
        if (chat !== undefined) return chat
        throw new ImError('access', `Test chat ${testChat} is not admitted to IM.`)
      }
      return await next()
    })
    const offPublish = ctx.on('im/publish', (req, next) => this.handlePublish(req, next))
    yield async () => {
      offPublish()
      offResolveChat()
      const remaining = [...this.streamStates.values()]
      this.streamStates.clear()
      for (const state of remaining) state.offAbort()
      await Promise.allSettled(remaining.map(state => state.set.dispose({ adopted: false })))
      await this.cards.dispose()
    }
    ctx.inject(['tools', 'fs', 'workingDirectory'], (scoped) => { applyCardTool(scoped, this.im, this.cards) })
    ctx.inject(['skills'], (scoped) => {
      const { description, body } = frontmatter(SKILL)
      scoped.effect(() => scoped.skills.register({ name: 'im-card', description, content: body, source: 'runtime' }))
    })
    // The prebuilt components are told up front, so a confirmation does not depend on the model loading the skill.
    ctx.inject(['systemPrompt'], (scoped) => {
      const text = this.config.guidance ?? GUIDANCE
      if (text === '') return
      scoped.effect(() => scoped.systemPrompt.section({
        name: GUIDANCE_SECTION, order: GUIDANCE_ORDER, interpolate: false, text,
      }))
    })
  }

  /**
   * Unified `im/publish` around-waterfall handler for both single sends and streaming messages (`update` + `close`):
   * replaces `<pre lang="satori-tsx">` elements with live interactive cards, coordinates streaming `unclosedFences`
   * and `refresh()`, settles VMs before final publication, and adopts onto (or discards on failure of) the handle.
   */
  private async handlePublish(
    req: ImPublishContext,
    next: () => Promise<ImPublishResult>,
  ): Promise<ImPublishResult> {
    if (!hasCardPre(req.content)) {
      if (req.final && req.stream !== undefined) {
        const existing = this.streamStates.get(req.stream.id)
        if (existing !== undefined) {
          this.streamStates.delete(req.stream.id)
          existing.offAbort()
          await existing.set.dispose({ adopted: false })
        }
      }
      return await next()
    }
    const session = req.options.session
    if (session === undefined) return await next()

    const stream = req.stream
    let streamState: StreamCardState | undefined
    let set: TurnCardSet
    if (stream !== undefined) {
      streamState = this.streamStates.get(stream.id)
      if (streamState === undefined) {
        const created = this.createCardSet(session, req)
        const offAbort = stream.onAbort(() => {
          if (this.streamStates.get(stream.id)?.set !== created) return
          this.streamStates.delete(stream.id)
          void created.dispose({ adopted: false })
        })
        streamState = { set: created, offAbort }
        this.streamStates.set(stream.id, streamState)
      }
      set = streamState.set
      set.attach(stream.refresh)
    } else {
      set = this.createCardSet(session, req)
    }

    const originalContent = req.content
    const renderNode = (pre: Element, index: number): Element[] => {
      if (stream?.unclosedFences.has(pre)) return [h('small', h.text(GENERATING_PLACEHOLDER))]
      return set.render(index, preTextOf(pre), true)
    }

    const cleanupFinal = async (adopted: boolean): Promise<void> => {
      if (stream !== undefined && streamState !== undefined) {
        if (this.streamStates.get(stream.id) === streamState) this.streamStates.delete(stream.id)
        streamState.offAbort()
      }
      await set.dispose({ adopted })
    }

    try {
      const firstPass = replaceCardPres(originalContent, renderNode)
      if (firstPass.count === 0) {
        if (req.final) await cleanupFinal(false)
        return await next()
      }

      if (req.final) {
        await set.prune(firstPass.count)
        await set.settle()
        const finalPass = replaceCardPres(originalContent, renderNode)
        req.content = finalPass.tree
        req.directives.preferExpressiveMode = true
        const slottedTree = set.adoptCount > 0
          ? replaceCardPres(originalContent, (pre, index) => (
            stream?.unclosedFences.has(pre) ? [h('small', h.text(GENERATING_PLACEHOLDER))] : [set.slot(index)]
          )).tree
          : undefined

        const result = await next()
        if ((result.status === 'confirmed' || result.status === 'partial')
          && result.handle !== undefined
          && set.adoptCount > 0
          && slottedTree !== undefined) {
          await set.adopt(result.handle, slottedTree)
          await cleanupFinal(true)
        } else {
          await cleanupFinal(false)
        }
        return result
      }

      req.content = firstPass.tree
      req.directives.preferExpressiveMode = true
      return await next()
    } catch (error) {
      if (req.final) await cleanupFinal(false)
      throw error
    }
  }

  private createCardSet(session: SessionId, req: ImPublishContext): TurnCardSet {
    const trigger = this.im.sessions.trigger?.(session)
    const quote = req.options.quote
    const quoted = quote === undefined ? undefined : this.im.history.get(quote)
    const requester = requesterFrom(trigger?.sender) ?? requesterFrom(quoted?.sender)
    const target: InlineCardTarget = {
      session,
      chat: req.chat,
      ...requester === undefined ? {} : { requester },
    }
    return new TurnCardSet(this.cards, target, () => this.filesForSession(session))
  }

  /**
   * Register a synchronous host action handler invoked by trusted preset components (e.g. `<AuthRequest>`).
   * @param name - host action name.
   * @param handler - action handler.
   * @returns disposer removing the registration.
   */
  registerAction(name: string, handler: import('./service.ts').CardActionHandler): () => void {
    return this.cards.registerAction(name, handler)
  }

  /**
   * Register an interaction guard checked before any click, select, or checkbox toggle reaches a card VM.
   * @param guard - guard predicate.
   * @returns disposer removing the guard.
   */
  registerGuard(guard: import('./service.ts').CardInteractionGuard): () => void {
    return this.cards.registerGuard(guard)
  }

  /**
   * Push a host-originated event into a live or stored card, re-rendering and republishing if state changed.
   * @param cardId - target card id.
   * @param channel - channel name.
   * @param data - JSON-serializable payload.
   * @returns whether a listener in the card handled the event.
   */
  pushEvent(cardId: string, channel: string, data: unknown): Promise<boolean> {
    return this.cards.pushEvent(cardId, channel, data)
  }

  /**
   * Compile an inline TSX card snippet and publish it directly into a hosted session.
   * Used by host plugins such as `dsh-im-session-auth` (trusted presets with `typecheck: false`) and automation hooks
   * (`typecheck: true`, `rehearse: true`, `useSessionFiles: true`).
   */
  async publishInline(request: {
    source: string
    props?: unknown
    session: SessionId
    chat: ImChatKey
    quote?: ImMessageKey
    operationId?: string
    requester?: { id: string; name?: string }
    cwd?: string
    typecheck?: boolean
    rehearse?: boolean
    useSessionFiles?: boolean
  }): Promise<import('./service.ts').PublishedCard> {
    const emptyFiles: CardFiles = { read: async () => undefined }
    const sessionFiles = request.useSessionFiles === true
      ? await this.filesForSession(request.session).catch(() => undefined)
      : undefined
    const effectiveCwd = request.cwd ?? sessionFiles?.cwd
    const bundle = await bundleCard(
      { inline: request.source, cwd: effectiveCwd ?? '/' },
      sessionFiles?.files ?? emptyFiles,
      {
        maxModules: this.config.maxModules,
        maxBytes: this.config.maxSourceBytes,
        typecheck: request.typecheck ?? false,
      },
    )
    const props = request.props ?? {}
    if (request.rehearse === true) {
      await this.cards.rehearse({
        bundle,
        props,
        chat: request.chat,
        ...effectiveCwd === undefined ? {} : { cwd: effectiveCwd },
      })
    }
    return await this.cards.publish({
      bundle,
      props,
      session: request.session,
      chat: request.chat,
      ...effectiveCwd === undefined ? {} : { cwd: effectiveCwd },
      ...request.quote === undefined ? {} : { quote: request.quote },
      ...request.operationId === undefined ? {} : { operationId: request.operationId },
      ...request.requester === undefined ? {} : { requester: request.requester },
    })
  }

  /**
   * Compile a `.tsx` card file in the publishing session's working directory, rehearse it against the target chat,
   * and publish it.
   */
  async publishFile(request: {
    path: string
    props?: unknown
    session: SessionId
    chat: ImChatKey
    quote?: ImMessageKey
    operationId?: string
    requester?: { id: string; name?: string }
    cwd?: string
    typecheck?: boolean
  }): Promise<import('./service.ts').PublishedCard> {
    const fs = this.home.get('fs') as Context['fs'] | undefined
    const wd = this.home.get('workingDirectory') as Context['workingDirectory'] | undefined
    if (fs === undefined || wd === undefined) {
      throw new CardSourceError('cannot load a card file: filesystem or workingDirectory service is not mounted')
    }
    const agent = await this.agentForSession(request.session)
    if (agent === undefined) {
      throw new CardSourceError(`cannot load a card file: session "${request.session}" is not available`)
    }
    const cwd = await wd.ensure(agent)
    const target = await fs.resolve(request.path, { cwd })
    const root = await fs.resolve('.', { cwd })
    const files: CardFiles = {
      read: async (candidate) => {
        try {
          const file = await fs.resolve(candidate, { cwd })
          const info = await fs.stat(file)
          if (info?.type !== 'file') return undefined
          return await fs.readText(file)
        } catch {
          return undefined
        }
      },
    }
    const bundle = await bundleCard(
      { path: normalizePath(fs.processPath(target)) },
      files,
      {
        maxModules: this.config.maxModules,
        maxBytes: this.config.maxSourceBytes,
        typecheck: request.typecheck ?? true,
      },
    )
    const resolvedCwd = request.cwd ?? normalizePath(fs.processPath(root))
    const props = request.props ?? {}
    await this.cards.rehearse({ bundle, props, chat: request.chat, cwd: resolvedCwd })
    return await this.cards.publish({
      bundle,
      props,
      session: request.session,
      chat: request.chat,
      cwd: resolvedCwd,
      ...request.quote === undefined ? {} : { quote: request.quote },
      ...request.operationId === undefined ? {} : { operationId: request.operationId },
      ...request.requester === undefined ? {} : { requester: request.requester },
    })
  }

  /** The working directory and file reader of a hosted session, when the deployment has a filesystem. */
  private async filesForSession(sessionId: SessionId): Promise<{ files: CardFiles; cwd: string } | undefined> {
    const fs = this.home.get('fs') as Context['fs'] | undefined
    const wd = this.home.get('workingDirectory') as Context['workingDirectory'] | undefined
    if (fs === undefined || wd === undefined) return undefined
    const agent = await this.agentForSession(sessionId)
    if (agent === undefined) return undefined
    const cwd = await wd.ensure(agent)
    const cwdTarget = await fs.resolve('.', { cwd })
    return {
      cwd: normalizePath(fs.processPath(cwdTarget)),
      files: {
        read: async (path) => {
          try {
            const target = await fs.resolve(path, { cwd })
            const info = await fs.stat(target)
            return info?.type === 'file' ? await fs.readText(target) : undefined
          } catch {
            // Absent or unreadable: the bundler probes the next candidate.
            return undefined
          }
        },
      },
    }
  }

  /** Resolve one session's agent from the IM host or the live agent registry. */
  private async agentForSession(sessionId: SessionId): Promise<Awaited<ReturnType<ImApi['sessions']['agent']>> | undefined> {
    try {
      return await this.im.sessions.agent(sessionId)
    } catch {
      const agents = this.home.get('agents') as { get?(id: SessionId): Awaited<ReturnType<ImApi['sessions']['agent']>> | undefined } | undefined
      return agents?.get?.(sessionId)
    }
  }
}

function isCardPre(node: Element): boolean {
  return node.type === 'pre'
    && typeof node.attrs.lang === 'string'
    && node.attrs.lang.trim().toLowerCase() === CARD_FENCE
}

function hasCardPre(node: Element): boolean {
  if (isCardPre(node)) return true
  return node.children.some(hasCardPre)
}

function preTextOf(node: Element): string {
  return node.children
    .map(child => (child.type === 'text' ? String(child.attrs.content ?? '') : preTextOf(child)))
    .join('')
}

function replaceCardPres(
  root: Element<'message'>,
  replace: (pre: Element, index: number) => Element[],
): { tree: Element<'message'>; count: number } {
  let index = 0
  const walk = (node: Element): Element => {
    const children: Element[] = []
    for (const child of node.children) {
      if (isCardPre(child)) {
        children.push(...replace(child, index++))
      } else {
        children.push(walk(child))
      }
    }
    return {
      type: node.type,
      attrs: { ...node.attrs },
      children,
      ...node.key === undefined ? {} : { key: node.key },
    } as Element
  }
  return { tree: walk(root) as Element<'message'>, count: index }
}

/** Split YAML-ish frontmatter (`description:` only) from a skill file. */
function frontmatter(text: string): { description: string; body: string } {
  const match = /^---\n([\s\S]*?)\n---\n?/.exec(text)
  if (match === null) return { description: 'Interactive IM cards', body: text }
  const description = /^description:\s*(.+)$/m.exec(match[1]!)?.[1]?.trim() ?? 'Interactive IM cards'
  return { description, body: text.slice(match[0].length) }
}

export default ImCardsService
