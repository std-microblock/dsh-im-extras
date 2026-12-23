/**
 * The dispatch host: per-chat router sessions (including first-class thread chats), 3-tier inbound routing
 * (QuickJS RouteRules -> opt-in Thread Chat follow-up -> per-chat full-context delta router), unified
 * `im/resolve-chat` authorization policy, cross-chat worker continuity, 5-step router guardrail, and prefix-cached
 * Chronicle integration.
 *
 * @module dsh-im-dispatch/host
 */

import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { newQuickJSWASMModule, type QuickJSWASMModule } from '@tootallnate/quickjs-emscripten'
import {
  CHRONICLE_QUERY_SYSTEM_PROMPT, COMPACT_SYSTEM_PROMPT, EphemeralTracker, isEphemeralSelfMessage,
  type ChronicleQueryResult, type ChronicleService, type ChronicleStatus,
} from './chronicle/index.ts'
import type {
  AgentLike, ChatRefLike, ContentBlockLike, DispatchIm, ImChatAccessKindLike, ImChatLike, ImCompositionLike,
  ImHostedRecord, ImMessageEventLike, ImOutcomeLike, ImReactionEventLike, ImResolveChatRequestLike, ImSessionSpecLike,
  ImStoredMessage, ImTaskLike, ImTaskStartLike, ImTasksLike, LiveSessionLike, Logger, PreStepDecisionLike,
  PreStepMessageLike, SessionAclLike, SessionAuthLike, SessionEventLike, SkillRegistryLike, StorageDomainLike,
} from './types.ts'
import {
  BY, DISPATCHER_CHAT_PREFIX, DISPATCHER_KEY, DISPATCHER_OWNER, DISPATCHER_TOPIC_PREFIX, isRouterKey, routerKeyOf,
  type ChatConfigView, type ChatReplyMode, type ChatWakeMode, type ConfigureChatRequest, type DispatchConfig,
  type DispatchPromptsPatch, type DispatchPromptsView, type MessageRefInput, type MessageView, type RouteRuleMode,
  type RouteRuleRequest, type RouteRuleView, type RuleSearch, type RuleSearchRequest, type TaskRequest,
} from './api.ts'
import {
  dispatchDomain, dispatchStore, type DispatchChat, type DispatchStore, type PromptOverrides, type RouteRule,
} from './domain.ts'
import { ImError, messageKey, operationId, splitKey } from './im.ts'
import { DEFAULT_DISPATCHER_PROMPT, workerPrompt, type WorkerPromptContext } from './prompt.ts'
import { RuleEngine, ruleInput, type RuleInput, type RuleOutcome } from './rules.ts'
import { SkillCommandResolver, parseSlashInvocation, renderSkillContentBlock, type SlashSkillView } from './skills.ts'
import { formatRouterSessionTitle, formatTaskSessionTitle, type ChatTitleInfo } from './titles.ts'

/** Why one message was delivered to a task session. */
export type DeliveryCause =
  | { kind: 'rule'; rules: { id: number; mode: RouteRuleMode; match: string; note?: string; taskId: number }[] }
  | { kind: 'dispatch'; taskId: number }
  | { kind: 'thread'; taskId: number }

const MAX_DELIVERY_CAUSES = 2000
const MAX_REFUSAL_TIMESTAMPS = 1000
const REFUSAL_THROTTLE_MS = 15_000
const MAX_ACTIVE_TASK_SUMMARY = 15
const MAX_TASK_DELTA = 30
const MAX_TRACKED_TASK_VERSIONS = 1000
const MAX_CHAT_TOPICS = 20
const MAX_CHAT_TEXT_CHARS = 500
const PROACTIVE_WINDOW_MS = 3_600_000
const CHAT_NAME_PROBE_INTERVAL_MS = 10 * 60_000
const CHAT_NAME_PROBE_TIMEOUT_MS = 3000

/**
 * Source of the guardrail notice injected into a router step. `source` is not optional in practice: a later
 * `agent/pre-step` listener reads `message.source.kind` on every claimed message, so a bare `{ role, content }`
 * takes the whole turn — and the messages it was carrying — down with a `Cannot read properties of undefined`
 * error. `form: 'notice'` matches the harness vocabulary for a one-line account of what happened.
 */
const GUARDRAIL_SOURCE = 'im-dispatch'

/**
 * Guardrail notice as a message the loop and every later listener can consume: an identity, and the source
 * kind above.
 * @param text - the notice text.
 * @param summary - short label for the notice source.
 * @returns the user-role notice message to append to the step's decision or pass to `agent.steer()`.
 */
function guardrailNotice(text: string, summary = 'Router 步数上限提醒'): PreStepMessageLike {
  return {
    role: 'user',
    id: randomUUID(),
    content: [{ type: 'text', text }],
    source: { kind: GUARDRAIL_SOURCE, form: 'notice', summary },
  }
}

/** Outward router tools registered outside `im-dispatch` (e.g. `dsh-im-stickers`) that satisfy a direct wake. */
const EXTERNAL_OUTWARD_ROUTER_TOOLS: ReadonlySet<string> = new Set(['send_sticker'])

/** Pattern matching a real `<im-chat ... trigger="direct"` wake header (never a guardrail notice). */
const DIRECT_WAKE_HEADER = /<im-chat\b[^>]*\btrigger="direct"/

function hasDirectWakeHeader(messages: readonly PreStepMessageLike[]): boolean {
  for (const msg of messages) {
    const srcKind = (msg.source as { kind?: unknown } | undefined)?.kind
    if (srcKind === GUARDRAIL_SOURCE) continue
    for (const block of msg.content) {
      if (block.type === 'text' && typeof block.text === 'string' && DIRECT_WAKE_HEADER.test(block.text)) {
        return true
      }
    }
  }
  return false
}

interface RouterTurnState {
  turn: number
  direct: boolean
  acted: boolean
  nudged: boolean
  pendingExternalCalls: Map<string, string>
}
const MAX_PENDING_REACTIONS = 100
const MAX_USER_NAMES = 4000
const REACTION_PREVIEW_CHARS = 80

const ROUTER_REACTION_NOTICE = '<reaction-notice>本批上下文包含他人对机器人消息的表情回应（reaction）。如仅为普通点赞/已阅/认可（如 THUMBSUP、OK、DONE、SMILE 等）且上下文无需进一步处理，请不调用任何工具直接结束本轮保持沉默，避免客套刷屏；若表情表达了疑问、否定、催促或命中前文约定的确认信号，请按需用 router_reply 或派发任务跟进。</reaction-notice>'
const WORKER_REACTION_NOTICE = '<reaction-notice>以下为他人对你发出消息的表情回应（reaction）。如仅为普通点赞/已阅且无需进一步动作，请调用 no_output 保持静默；若包含疑问、否定或需要跟进的确认信号，再按需处理或回复。</reaction-notice>'

type RouterWakeKind = 'direct' | 'ambient' | 'reaction'

interface PendingReaction {
  id: string
  action: 'added' | 'removed'
  emoji: string
  userId: string
  userName?: string
  message: ImStoredMessage
  time: number
}

interface Candidate {
  rule: RouteRule
  task: ImTaskLike
}

type Role =
  | { kind: 'dispatcher'; record: ImHostedRecord }
  | { kind: 'worker'; record: ImHostedRecord; task: ImTaskLike }

function attr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function clock(time: number): string {
  const date = new Date(time)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

function previewText(text: string): string {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  const chars = Array.from(collapsed)
  return chars.length > REACTION_PREVIEW_CHARS ? `${chars.slice(0, REACTION_PREVIEW_CHARS - 1).join('')}…` : collapsed
}

function pushPendingReaction(list: PendingReaction[], entry: PendingReaction): void {
  if (list.some(item => item.id === entry.id)) return
  for (let i = list.length - 1; i >= 0; i--) {
    const existing = list[i]!
    if (
      existing.userId === entry.userId
      && existing.message.key === entry.message.key
      && existing.emoji === entry.emoji
      && existing.action !== entry.action
    ) {
      list.splice(i, 1)
      return
    }
  }
  if (list.length >= MAX_PENDING_REACTIONS) list.shift()
  list.push(entry)
}

function senderName(message: ImStoredMessage): string {
  return message.sender.name?.trim() || message.sender.id
}

function isDirectType(type: string): boolean {
  return type === 'direct' || type === 'private'
}

/**
 * Extract the 32-byte sender fingerprint (`[16..47]`) from a 96-byte QQ `REFIDX_<base64>` index.
 * QQ's official bot sometimes returns a different `[0..15]` message block in `POST /messages` (`ext_info.ref_idx`)
 * than in a later inbound `ref_msg_idx`, breaking exact alias lookups; the `[16..47]` sender block stays stable
 * across every message from one sender, letting us recover replies to the bot even on cold restarts.
 */
function qqRefIdxSenderBlock(id: string | undefined): string | undefined {
  if (id === undefined || !id.startsWith('REFIDX_')) return undefined
  const decoded = Buffer.from(id.slice(7), 'base64')
  if (decoded.length !== 96) return undefined
  const block = decoded.subarray(16, 48)
  return block.some(byte => byte !== 0) ? block.toString('hex') : undefined
}

export function messageView(message: ImStoredMessage): MessageView {
  return { seq: message.seq, from: senderName(message), time: message.time, text: message.text }
}

/** Session spec of one per-chat router. */
function routerSpec(
  key: string,
  config: DispatchConfig,
  chatKey: string,
): ImSessionSpecLike {
  return {
    key,
    owner: DISPATCHER_OWNER,
    composition: {
      agentPreset: config.main.agentPreset,
      provider: config.main.provider,
      model: config.main.model,
      cwd: config.main.cwd,
      restrict: { allow: [...config.tools.main] },
    },
    chat: chatKey,
    output: 'none',
  }
}

const TASK_OWNER_TOOLS = ['task_start', 'task_list', 'task_message']

function workerComposition(config: DispatchConfig): ImCompositionLike {
  const { agentPreset, provider, model, cwd } = config.worker
  const deny = [
    ...config.tools.main.filter(name => !config.tools.worker.includes(name)),
    ...TASK_OWNER_TOOLS.filter(name => !config.tools.worker.includes(name)),
  ]
  return {
    agentPreset,
    provider,
    model,
    cwd,
    ...deny.length === 0 ? {} : { restrict: { deny } },
  }
}

interface Opened {
  store: DispatchStore
  engine: RuleEngine
}

function refusalContent(owner?: { id: string; name?: string }): unknown {
  return {
    type: 'p',
    attrs: {},
    children: [
      { type: 'text', attrs: { content: '当前任务由 ' }, children: [] },
      owner?.id
        ? { type: 'at', attrs: { type: 'user', id: owner.id, ...owner.name ? { name: owner.name } : {} }, children: [] }
        : { type: 'text', attrs: { content: owner?.name || '其他成员' }, children: [] },
      { type: 'text', attrs: { content: ' 独占，如需协作请让其 @bot 授权给你，或另开新消息 @bot。' }, children: [] },
    ],
  }
}

/** Observers of the host's decisions and contributors to its guidance, wired by the plugin entry. */
export interface DispatchHostHooks {
  /** One message was delivered to a task worker, and why. */
  delivered?(sessionId: string, messageKey: string, cause: DeliveryCause): void
  /** A route rule was added, changed or removed (by a worker, a router or an operator). */
  ruleChanged?(change: 'added' | 'changed' | 'removed', rule: RouteRuleView): void
  /** A chat's wake/reply configuration changed. */
  chatConfigured?(view: ChatConfigView): void
  /** Extra guidance appended to the shipped (or configured) prompt of one role. */
  prompts?(role: 'router' | 'worker'): readonly string[]
}

export interface DispatchHostOptions {
  im: DispatchIm
  tasks: ImTasksLike
  storage: StorageDomainLike
  logger: Logger
  config: DispatchConfig
  auth?: () => SessionAuthLike | undefined
  skills?: () => SkillRegistryLike | undefined
  chronicle?: ChronicleService
  ephemeral?: EphemeralTracker
  onChatUpdated?: (chatKey: string) => void
  /** Observers and contributions the plugin's public service relays (events, extension prompts). */
  hooks?: DispatchHostHooks
  now?: () => number
  quickjs?: () => Promise<QuickJSWASMModule>
}

export class DispatchHost {
  readonly im: DispatchIm
  readonly tasks: ImTasksLike
  readonly config: DispatchConfig
  readonly ephemeral: EphemeralTracker
  private readonly logger: Logger
  private readonly storage: StorageDomainLike
  private readonly auth: (() => SessionAuthLike | undefined) | undefined
  private readonly skillResolver: SkillCommandResolver
  private readonly chronicle: ChronicleService | undefined
  private readonly onChatUpdated: ((chatKey: string) => void) | undefined
  private readonly hooks: DispatchHostHooks
  private readonly now: () => number
  private readonly opened: Promise<Opened>
  private readonly chats = new Map<string, DispatchChat>()
  private readonly routerKeys = new Set<string>()
  private readonly extraChats = new Map<string, Set<string>>()
  private readonly routedReplyChats = new Map<string, string>()
  private readonly workerActiveTurns = new Map<string, { turn?: number; chat?: string }>()
  private readonly failures = new Map<number, { count: number; last: string }>()
  private readonly deliveries = new Map<string, DeliveryCause>()
  private readonly refusalAt = new Map<string, number>()
  private readonly stepCounts = new Map<string, { turn: number; steps: number }>()
  private readonly routerTurnState = new Map<string, RouterTurnState>()
  private readonly chatNameProbedAt = new Map<string, number>()
  private readonly ambientTimers = new Map<string, {
    timer: ReturnType<typeof setTimeout>
    firstAt: number
    message?: ImStoredMessage
    router: ImHostedRecord
  }>()
  private readonly botRefIdxBlocks = new Map<string, string>()
  private readonly pendingRouterReactions = new Map<string, PendingReaction[]>()
  private readonly taskReactionTimers = new Map<number, {
    timer: ReturnType<typeof setTimeout>
    task: ImTaskLike
    items: PendingReaction[]
  }>()
  private readonly userNames = new Map<string, string>()
  private readonly routerWakeKind = new Map<string, RouterWakeKind>()
  private readonly routerLastBatchLastMsg = new Map<string, ImStoredMessage>()
  private readonly routerActiveTurn = new Map<string, number>()
  private readonly routerWakeKeys = new Map<string, Set<string>>()
  private readonly routerQueuedWakeKeys = new Map<string, Set<string>>()
  private readonly routerUnconsumedWake = new Set<string>()
  private readonly proactiveReplies = new Map<string, number[]>()
  private promptOverrides: PromptOverrides | undefined
  private lastRouterKey: string | undefined
  private disposed = false
  private chain: Promise<unknown> = Promise.resolve()

  constructor(options: DispatchHostOptions) {
    this.im = options.im
    this.tasks = options.tasks
    this.config = options.config
    this.logger = options.logger
    this.storage = options.storage
    this.auth = options.auth
    this.skillResolver = new SkillCommandResolver(options.skills ?? (() => undefined), options.logger)
    this.chronicle = options.chronicle
    this.ephemeral = options.ephemeral ?? options.chronicle?.ephemeral ?? new EphemeralTracker()
    this.onChatUpdated = options.onChatUpdated
    this.hooks = options.hooks ?? {}
    this.now = options.now ?? (() => Date.now())
    for (const entry of [this.config.main, this.config.worker]) {
      if (!entry.agentPreset.trim() || !entry.provider.trim() || !entry.model.trim() || !isAbsolute(entry.cwd)) {
        throw new ImError('configuration', 'IM dispatch sessions require a preset, a model route, and an absolute cwd.')
      }
    }
    this.opened = this.load(options.quickjs ?? newQuickJSWASMModule)
    this.opened.catch(() => {})
  }

  /** Lookup the router serving one chat. */
  routerFor(chatKey: string): ImHostedRecord | undefined {
    return this.im.sessions.get(`${DISPATCHER_CHAT_PREFIX}${chatKey}`)
  }

  /** All live router session records created or seen by this host. */
  routers(): ImHostedRecord[] {
    const found = new Map<string, ImHostedRecord>()
    for (const key of this.routerKeys) {
      const record = this.im.sessions.get(key)
      if (record !== undefined) found.set(record.sessionId, record)
    }
    for (const chatKey of this.chats.keys()) {
      const record = this.im.sessions.get(`${DISPATCHER_CHAT_PREFIX}${chatKey}`)
      if (record !== undefined) found.set(record.sessionId, record)
    }
    return [...found.values()]
  }

  /** Most recently active router session (kept for diagnostics/compatibility). */
  get dispatcher(): ImHostedRecord | undefined {
    if (this.lastRouterKey !== undefined) {
      const rec = this.im.sessions.get(this.lastRouterKey)
      if (rec !== undefined) return rec
    }
    return this.routers()[0]
  }

  /** Wait until durable dispatch stores and router registrations finish loading. */
  async whenReady(): Promise<void> {
    await this.opened
  }

  /** Clear cached slash-skill index after a skill catalog change. */
  invalidateSkillCache(): void {
    this.skillResolver.invalidate()
  }

  /** User-invocable skills reachable as `/<name>` or an alias, read for the workers' working directory. */
  slashSkills(): Promise<SlashSkillView[]> {
    return this.skillResolver.list(this.config.worker.cwd)
  }

  /** Known display metadata (name + platform chat type) for one admitted chat. */
  chatInfo(chatKey: string): ChatTitleInfo | undefined {
    const stored = this.chats.get(chatKey)
    const live = this.im.chat?.(chatKey)
    const configured = this.config.chatNames[chatKey]?.trim() || this.config.chatNames[splitKey(chatKey).id]?.trim()
    let name = configured || stored?.name || live?.ref.name?.trim() || undefined
    if (name === undefined) {
      const parentKey = this.parentChatKeyOf(chatKey)
      if (parentKey !== undefined) {
        const parentStored = this.chats.get(parentKey)
        const parentConfigured = this.config.chatNames[parentKey]?.trim() || this.config.chatNames[splitKey(parentKey).id]?.trim()
        name = parentConfigured || parentStored?.name || this.im.chat?.(parentKey)?.ref.name?.trim() || undefined
      }
    }
    const type = stored?.type ?? live?.ref.type
    if (name === undefined && type === undefined) return undefined
    return {
      ...name === undefined ? {} : { name },
      ...type === undefined ? {} : { type },
    }
  }

  /** Desired automatic Web GUI title for a router or dispatch task worker session. */
  desiredSessionTitle(sessionId: string, recordOverride?: { key: string }): string | undefined {
    const task = this.tasks.of(sessionId)
    if (task !== undefined && this.isDispatchTask(task)) {
      return formatTaskSessionTitle(task, key => this.chatInfo(key))
    }
    const record = recordOverride ?? this.im.sessions.get(sessionId)
    if (record !== undefined && isRouterKey(record.key)) {
      return formatRouterSessionTitle(record.key, key => this.chatInfo(key))
    }
    return undefined
  }

  /** Collect every known router and task worker session id belonging to `chatKey` (and its child thread chats). */
  sessionIdsForChat(chatKey: string): string[] {
    const ids = new Set<string>()
    for (const record of this.im.sessions.list?.() ?? this.routers()) {
      if (record.key === `${DISPATCHER_CHAT_PREFIX}${chatKey}`
        || record.key.startsWith(`${DISPATCHER_CHAT_PREFIX}${chatKey}#`)
        || record.key.startsWith(`${DISPATCHER_TOPIC_PREFIX}${chatKey}:`)
        || record.key === DISPATCHER_KEY) {
        ids.add(record.sessionId)
      }
    }
    for (const task of this.tasks.list()) {
      if (!this.isDispatchTask(task)) continue
      if (task.chat === chatKey || this.parentChatKeyOf(task.chat) === chatKey) {
        ids.add(task.session)
      }
    }
    return [...ids]
  }

  /** Finish in-flight serialized writes and close stores. */
  async dispose(): Promise<void> {
    this.disposed = true
    for (const entry of this.ambientTimers.values()) clearTimeout(entry.timer)
    this.ambientTimers.clear()
    this.pendingRouterReactions.clear()
    for (const entry of this.taskReactionTimers.values()) clearTimeout(entry.timer)
    this.taskReactionTimers.clear()
    this.userNames.clear()
    await this.chain
    await this.chronicle?.dispose()
    this.chats.clear()
    this.routerKeys.clear()
    this.extraChats.clear()
    this.routedReplyChats.clear()
    this.workerActiveTurns.clear()
    this.failures.clear()
    this.deliveries.clear()
    this.refusalAt.clear()
    this.stepCounts.clear()
    this.routerTurnState.clear()
    this.chatNameProbedAt.clear()
    this.routerWakeKind.clear()
    this.routerLastBatchLastMsg.clear()
    this.routerActiveTurn.clear()
    this.routerWakeKeys.clear()
    this.routerQueuedWakeKeys.clear()
    this.routerUnconsumedWake.clear()
    this.proactiveReplies.clear()
    const { store } = await this.opened
    await store.close()
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Lifecycle hooks: im/resolve-chat, im/session/reset, agent/pre-step

  /**
   * Unified `im/resolve-chat` waterfall policy for dispatch routers and task workers.
   *
   * - **Routers (`isRouterKey`)**: never use automatic `output`; for `write`, only permit `router_reply` and
   *   `send_sticker`; confined strictly to their own `session.chat` and its direct child thread chats.
   * - **Task workers**: omit `requested` -> default boundary (`session.chat`, i.e., Thread Chat); explicit
   *   `requested` allows `session.chat` and its child threads, plus the enclosing regular `'group'` parent of a
   *   Thread Chat worker (NEVER `'topic'`), plus explicitly routed extra chats when `!isolateChats` and neither chat
   *   is direct or topic-scoped.
   */
  async resolveChat(
    request: ImResolveChatRequestLike,
    next: () => Promise<ImChatLike>,
  ): Promise<ImChatLike> {
    const { session } = request

    if (isRouterKey(session.key)) {
      if (request.kind === 'output') {
        throw new ImError('access', 'Router sessions do not use automatic output.')
      }
      if (request.kind === 'write' && request.purpose !== 'router_reply' && request.purpose !== 'send_sticker') {
        throw new ImError('access', `Router sessions may not use ${request.purpose}; use router_reply instead.`)
      }
      if (request.requested === undefined) {
        return await next()
      }
      const homeChatKey = session.chat
      if (homeChatKey === undefined) {
        throw new ImError('access', 'This router session has no default chat.')
      }
      const candidate = this.findKnownChat(request.requested, splitKey(homeChatKey).bot)
      if (candidate === undefined) {
        return await next()
      }
      if (candidate.key === homeChatKey || candidate.parent === homeChatKey) {
        return await next()
      }
      throw new ImError('access', `Router session ${session.key} may not access chat ${candidate.key}.`)
    }

    const task = this.tasks.of(session.sessionId)
    if (task !== undefined && this.isDispatchTask(task)) {
      const homeChatKey = session.chat ?? task.chat
      if (request.requested === undefined) {
        // The IM host snapshots the reply target of the delivery that owns this turn. It is authoritative:
        // trigger slots can already name a later queued follow-up, or remain from an earlier turn.
        const turnReplyChat = request.replyChat ?? this.im.sessions.replyChat?.(session.sessionId)
        if ((request.kind === 'output' || request.kind === 'write') && turnReplyChat !== undefined) {
          if (!this.isRoutedReplyAllowed(homeChatKey, turnReplyChat)) {
            throw new ImError('access', `This task worker may not reply in chat ${turnReplyChat}.`)
          }
          const replyChat = this.im.chat?.(turnReplyChat)
          if (replyChat !== undefined) {
            this.setWorkerActiveTurnChat(session.sessionId, replyChat.key)
            return replyChat
          }
        }
        if (request.kind === 'output') {
          const routed = request.trigger === undefined ? undefined : this.resolveRoutedReplyChat(task, request.trigger)
          const resolved = routed ?? await next()
          this.setWorkerActiveTurnChat(session.sessionId, resolved.key)
          return resolved
        }
        if (request.kind === 'write') {
          const active = this.workerActiveTurns.get(session.sessionId)
          if (active?.turn !== undefined && active.chat !== undefined) {
            const locked = this.im.chat?.(active.chat)
            if (locked !== undefined && (homeChatKey === undefined || this.isRoutedReplyAllowed(homeChatKey, locked.key))) {
              return locked
            }
          }
          if (request.trigger !== undefined) {
            const routed = this.resolveRoutedReplyChat(task, request.trigger)
            if (routed !== undefined) return routed
          }
        }
        return await next()
      }
      const homeChat = homeChatKey !== undefined ? this.im.chat?.(homeChatKey) : undefined
      const preferredBot = homeChat?.bot ?? (homeChatKey !== undefined ? splitKey(homeChatKey).bot : undefined)
      const candidate = this.findKnownChat(request.requested, preferredBot)
      if (candidate === undefined) {
        return await next()
      }
      if (candidate.key === homeChatKey || (candidate.parent !== undefined && candidate.parent === homeChatKey)) {
        return await next()
      }
      const parentKey = homeChat?.ref.type === 'thread' ? this.parentChatKeyOf(homeChat.key) : undefined
      const parentChat = parentKey !== undefined ? this.im.chat?.(parentKey) : undefined
      const isTopicWorker = homeChat?.ref.type === 'thread'
        && (parentChat?.ref.type === 'topic' || homeChat.ref.parent?.type === 'topic')

      // Feishu regular group Worker parent relaxation: allow read & write on the enclosing regular 'group' (NOT 'topic').
      if (
        homeChat?.ref.type === 'thread'
        && parentChat !== undefined
        && candidate.key === parentChat.key
        && parentChat.ref.type === 'group'
        && (request.kind === 'read' || request.kind === 'write')
      ) {
        return parentChat
      }

      // Same-group sibling thread chats routed to this worker stay reachable even when `isolateChats` is enabled.
      const extras = this.extraChats.get(session.sessionId)
      if (
        !isTopicWorker
        && homeChatKey !== undefined
        && !this.isDirectChat(candidate.key)
        && !this.isDirectChat(homeChatKey)
        && extras?.has(candidate.key) === true
        && this.isSiblingThreadInRegularGroup(homeChatKey, candidate.key)
      ) {
        return candidate
      }

      // Isolation & DM leak guard (also strictly isolates topic-mode thread workers).
      if (
        this.config.isolateChats
        || this.isDirectChat(candidate.key)
        || (homeChatKey !== undefined && this.isDirectChat(homeChatKey))
        || isTopicWorker
      ) {
        throw new ImError('access', `This session may not access chat ${candidate.key}.`)
      }

      // Routed extra chats (when !isolateChats, neither chat is direct, and not a topic-mode worker).
      if (extras !== undefined && extras.size > 0) {
        if (extras.has(candidate.key)) return candidate
        if (candidate.parent !== undefined && extras.has(candidate.parent)) return candidate
        if (candidate.ref.type === 'group') {
          for (const extraKey of extras) {
            const extraChat = this.im.chat?.(extraKey)
            if (extraChat?.ref.type === 'thread' && this.parentChatKeyOf(extraKey) === candidate.key) {
              return candidate
            }
          }
        }
      }

      return await next()
    }

    return await next()
  }

  /** Clear router delivery cursor when a router session is `/clear` or `/new` reset. */
  async onSessionReset(record: ImHostedRecord): Promise<void> {
    if (!isRouterKey(record.key)) return
    const pendingTimer = this.ambientTimers.get(record.key)
    if (pendingTimer !== undefined) {
      clearTimeout(pendingTimer.timer)
      this.ambientTimers.delete(record.key)
    }
    this.pendingRouterReactions.delete(record.key)
    this.routerWakeKind.delete(record.sessionId)
    this.routerLastBatchLastMsg.delete(record.sessionId)
    this.routerActiveTurn.delete(record.sessionId)
    this.routerWakeKeys.delete(record.sessionId)
    this.routerQueuedWakeKeys.delete(record.sessionId)
    this.routerUnconsumedWake.delete(record.sessionId)
    this.routerTurnState.delete(record.sessionId)
    this.stepCounts.delete(record.sessionId)
    const { store } = await this.opened
    if (record.key.startsWith(DISPATCHER_CHAT_PREFIX)) {
      const chatKey = record.key.slice(DISPATCHER_CHAT_PREFIX.length)
      await this.serial(async () => {
        const current = store.chats.get(chatKey) ?? this.chats.get(chatKey)
        if (current === undefined) return
        const {
          deliveredSeq: _droppedSeq,
          deliveredTasks: _droppedTasks,
          deliveredTaskFloorId: _droppedFloor,
          ...rest
        } = current
        await store.chats.put(chatKey, rest)
        this.chats.set(chatKey, rest)
      })
    }
  }

  /**
   * 5-round router guardrail (`agent/pre-step`): warns on step `maxRouterSteps`, injects final stop order on
   * `maxRouterSteps + 1`, and rejects runaway loops beyond `maxRouterSteps + 1`. Also tracks whether the current
   * router turn carries a `trigger="direct"` wake so `onTurnStopping` can catch dropped plain-text replies.
   */
  async beforeStep(
    payload: { agent: AgentLike; messages: PreStepMessageLike[]; turn: number; step: number; signal: AbortSignal },
    next: () => Promise<PreStepDecisionLike>,
  ): Promise<PreStepDecisionLike> {
    if (this.peek(payload.agent)?.kind !== 'dispatcher') return await next()

    const sid = payload.agent.session.id
    this.promoteRouterTurn(sid, payload.turn)
    const freshDirect = hasDirectWakeHeader(payload.messages)
    const prev = this.stepCounts.get(sid)
    const steps = prev !== undefined && prev.turn === payload.turn && !freshDirect ? prev.steps + 1 : 1
    this.stepCounts.set(sid, { turn: payload.turn, steps })

    const state = this.ensureRouterTurnState(sid, payload.turn)
    if (freshDirect) {
      state.direct = true
      // A newly steered direct wake in the middle of an ambient/multi-step turn gets its own step budget and requires its own outward action.
      if (prev !== undefined && prev.turn === payload.turn) {
        state.acted = false
        state.nudged = false
      }
    } else if (steps === 1 && this.routerWakeKind.get(sid) === 'direct') {
      state.direct = true
    }

    const limit = this.config.maxRouterSteps
    if (steps < limit) return await next()
    if (steps > limit + 1) {
      this.logger.warn('im-dispatch: router %s exceeded hard step guardrail (%d/%d); rejecting step', sid, steps, limit)
      return { kind: 'reject' }
    }

    const decision = await next()
    if (decision.kind !== 'enter') return decision
    const notice = steps === limit
      ? `⚠️ [Router 步数上限提醒] 当前已是本轮第 ${steps}/${limit} 步。请在当前步骤立即收口：能直接答复的用 router_reply 简短回答，需要调查/写代码/查文档/耗时处理的立刻用 create_task / route_messages_to_task / steer_task 派发给后台 Worker，不要继续调用只读搜索工具。`
      : `⛔ [Router 步数已达硬上限 ${steps}] 禁止继续发起新的调研/搜索工具，请立即结束本轮！`
    return { ...decision, messages: [...decision.messages, guardrailNotice(notice)] }
  }

  /** Observe external outward router tools (e.g. `send_sticker`) and router/worker turn boundaries through `session/event`. */
  onSessionEvent(session: LiveSessionLike, event: SessionEventLike): void {
    const turn = event.data?.turn
    if (event.type === 'turn/start' && typeof turn === 'number') {
      if (this.routerWakeKind.has(session.id) || this.routerTurnState.has(session.id)) {
        this.promoteRouterTurn(session.id, turn)
      }
      const task = this.tasks.of(session.id)
      if (task !== undefined && this.isDispatchTask(task)) {
        const trigger = this.triggerOf(session.id)
        const routed = trigger === undefined ? undefined : this.resolveRoutedReplyChat(task, trigger)
        const durableReplyChat = this.im.sessions.replyChat?.(session.id)
        const existing = this.workerActiveTurns.get(session.id)
        const chat = (durableReplyChat === undefined ? undefined : this.im.chat?.(durableReplyChat)?.key)
          ?? routed?.key
          ?? (existing?.turn === undefined ? existing?.chat : undefined)
          ?? this.im.sessions.get(session.id)?.chat
          ?? task.chat
        this.workerActiveTurns.set(session.id, { turn, chat })
      }
      return
    }
    if (event.type === 'turn/end' && typeof turn === 'number') {
      if (this.workerActiveTurns.get(session.id)?.turn === turn) {
        this.workerActiveTurns.delete(session.id)
      }
      if (this.routerActiveTurn.get(session.id) === turn) {
        this.routerActiveTurn.delete(session.id)
        const queued = this.routerQueuedWakeKeys.get(session.id)
        this.routerQueuedWakeKeys.delete(session.id)
        if (queued !== undefined && queued.size > 0) {
          this.routerWakeKeys.set(session.id, queued)
          this.routerUnconsumedWake.add(session.id)
        } else {
          this.routerWakeKeys.delete(session.id)
          this.routerUnconsumedWake.delete(session.id)
        }
      }
      return
    }
    const state = this.routerTurnState.get(session.id)
    if (state === undefined || event.data?.turn !== state.turn) return
    if (event.type === 'tool/call') {
      const name = event.data.name
      const callId = event.data.callId
      if (typeof name === 'string' && typeof callId === 'string' && EXTERNAL_OUTWARD_ROUTER_TOOLS.has(name)) {
        state.pendingExternalCalls.set(callId, name)
      }
      return
    }
    if (event.type === 'tool/result') {
      const callId = event.data.message?.source?.callId
      if (callId !== undefined && state.pendingExternalCalls.has(callId)) {
        state.pendingExternalCalls.delete(callId)
        if (event.data.message?.isError !== true) state.acted = true
      }
    }
  }

  /**
   * Direct-reply safety net (`agent/turn-stopping`): routers run with `output: "none"`, so plain text never reaches
   * the chat. If a `trigger="direct"` turn tries to stop without having called any outward tool, steer it once so the
   * model can immediately invoke `router_reply` / `create_task` (or explicitly confirm intentional silence).
   */
  onTurnStopping(payload: { agent: AgentLike; turn: number; signal?: AbortSignal }): void {
    if (payload.signal?.aborted === true) return
    if (this.peek(payload.agent)?.kind !== 'dispatcher') return
    if (typeof payload.agent.steer !== 'function') return

    const sid = payload.agent.session.id
    const state = this.routerTurnState.get(sid)
    if (state === undefined || state.turn !== payload.turn) return
    if (!state.direct || state.acted || state.nudged) return

    const stepInfo = this.stepCounts.get(sid)
    if (stepInfo !== undefined && stepInfo.turn === payload.turn && stepInfo.steps >= this.config.maxRouterSteps) {
      return
    }

    state.nudged = true
    this.logger.warn(
      'im-dispatch: router %s attempted to end direct turn %d without calling any outward tool; steering retry',
      sid,
      payload.turn,
    )
    payload.agent.steer(guardrailNotice(
      '⚠️ [系统提醒：你的纯文本输出不会发给用户！] 本轮是用户直接触发（trigger="direct"），但你还没有调用任何对外工具（router_reply / create_task / route_messages_to_task / steer_task / send_sticker / configure_chat）。你刚才写的纯文本只留在内部会话记录里，群里/私聊完全看不到！如需回复请立即调用 router_reply（或 send_sticker）；如需查证或动手请立即调用 create_task / route_messages_to_task / steer_task；仅当按隐私/边界硬规则确实必须完全静默不回应时，才不调用工具直接结束。',
      'Router 未调工具直接输出纯文本提醒',
    ))
  }

  private ensureRouterTurnState(sessionId: string, turn: number): RouterTurnState {
    const existing = this.routerTurnState.get(sessionId)
    if (existing !== undefined && existing.turn === turn) return existing
    const fresh: RouterTurnState = {
      turn,
      direct: false,
      acted: false,
      nudged: false,
      pendingExternalCalls: new Map(),
    }
    this.routerTurnState.set(sessionId, fresh)
    return fresh
  }

  private markRouterActed(sessionId: string): void {
    const state = this.routerTurnState.get(sessionId)
    if (state !== undefined) state.acted = true
  }

  // ---------------------------------------------------------------------------------------------------------------
  // The im/message 3-tier waterfall listener

  async handle(event: ImMessageEventLike, next: () => Promise<ImOutcomeLike>): Promise<ImOutcomeLike> {
    const opened = await this.opened
    const message = event.message
    this.rememberUserName(message.sender.id, message.sender.name)
    const router = await this.learn(message)
    const addressed = await this.isAddressed(message)
    const auth = this.auth?.()
    const senderId = message.sender?.id ?? ''

    // Tier 0: Direct `/skill` (or `/alias`) invocation when addressed -> immediately open a dedicated worker
    // with the skill loaded and auto-request any capabilities declared in its metadata.
    if (addressed && !message.sender.self) {
      const slashSession = await this.tryHandleSlashSkill(router, message, auth)
      if (slashSession !== undefined) {
        return { kind: 'handled', by: BY, sessions: [slashSession] }
      }
    }

    // Tier 1: Explicit QuickJS RouteRules across all live dispatch tasks bound to this chat.
    const candidates = this.candidates(opened.store, message.chat.key)
    const outcomes = this.evaluate(opened.engine, candidates, ruleInput(message, addressed))
    const matched = candidates.filter(({ rule }) => outcomes.get(rule.id)?.matched === true)
    const rulesByTask = new Map<number, { task: ImTaskLike; rules: RouteRule[] }>()
    for (const { task, rule } of matched) {
      const entry = rulesByTask.get(task.id)
      if (entry === undefined) rulesByTask.set(task.id, { task, rules: [rule] })
      else entry.rules.push(rule)
    }

    const allowedTier1: Array<{ task: ImTaskLike; rules: RouteRule[] }> = []
    const blockedEntries: Array<{ task: ImTaskLike; rules: RouteRule[] }> = []
    for (const entry of rulesByTask.values()) {
      if (auth === undefined || auth.canInteract(entry.task.session, senderId)) allowedTier1.push(entry)
      else blockedEntries.push(entry)
    }

    const deliveredTaskSessions: string[] = []
    const matchedTaskIds = new Set<number>()
    for (const { task, rules } of allowedTier1) {
      matchedTaskIds.add(task.id)
      this.recordDelivery(task.session, message.key, {
        kind: 'rule',
        rules: rules.map(rule => ({
          id: rule.id,
          mode: rule.mode,
          match: rule.match,
          ...rule.note === undefined ? {} : { note: rule.note },
          taskId: task.id,
        })),
      })
      await this.recordExtraChat(task, message.chat.key)
      await this.deliverMessagesToTask(task, [message])
      deliveredTaskSessions.push(task.session)
    }

    // Tier 2: Opt-in automatic thread follow-up for unaddressed messages inside a Thread Chat owned by a task.
    const tier2Blocked: ImTaskLike[] = []
    if (!addressed && !message.sender.self && message.chat.ref.type === 'thread') {
      const threadTasks = this.findThreadTasks(message).filter(task => !matchedTaskIds.has(task.id))
      for (const task of threadTasks) {
        if (task.followThread !== true) continue
        if (auth !== undefined && !auth.canInteract(task.session, senderId)) {
          tier2Blocked.push(task)
          continue
        }
        this.recordDelivery(task.session, message.key, { kind: 'thread', taskId: task.id })
        await this.deliverMessagesToTask(task, [message], { header: this.threadFollowupNotice(message) })
        deliveredTaskSessions.push(task.session)
      }
    }

    // Tier 3: Per-chat full-context router wake when addressed and not cut,
    // or debounced ambient wake when chat wakeMode allows it.
    const cut = matched.some(({ rule }) => rule.mode === 'cut')
    const main = addressed && !cut
    let ambientScheduled = false
    if (main) {
      const pendingAmbient = this.ambientTimers.get(router.key)
      const hadPendingAmbient = pendingAmbient?.message !== undefined && this.shouldAmbientWake(message.chat.key)
      if (pendingAmbient !== undefined) {
        clearTimeout(pendingAmbient.timer)
        this.ambientTimers.delete(router.key)
      }
      this.routerWakeKind.set(router.sessionId, 'direct')
      this.routerLastBatchLastMsg.set(router.sessionId, message)
      const { content, wakeKeys } = await this.buildRouterWakeContent(opened.store, router, message, 'direct', true)
      const admittedWakeKeys = hadPendingAmbient
        ? wakeKeys
        : (message.sender.self ? [] : [message.key])
      this.recordRouterWake(router.sessionId, admittedWakeKeys)
      await event.deliver(router.sessionId, {
        id: message.key,
        mode: 'steer',
        content,
        trigger: message,
      })
    } else if (
      !addressed
      && !message.sender.self
      && !cut
      && deliveredTaskSessions.length === 0
      && blockedEntries.length === 0
      && tier2Blocked.length === 0
      && this.shouldAmbientWake(message.chat.key)
    ) {
      this.scheduleAmbientWake(router, message)
      ambientScheduled = true
    }

    if (addressed && allowedTier1.length === 0) {
      const blockedCut = blockedEntries.find(entry => entry.rules.some(rule => rule.mode === 'cut'))
      if (blockedCut !== undefined) {
        await this.maybeNotifyExclusive(message, blockedCut.task.session, senderId, auth)
        return { kind: 'handled', by: BY, sessions: [] }
      }
    }

    const sessions = [...main ? [router.sessionId] : [], ...deliveredTaskSessions]
    if (sessions.length === 0) {
      if (blockedEntries.length > 0 || tier2Blocked.length > 0 || ambientScheduled) {
        return { kind: 'handled', by: BY, sessions: [] }
      }
      return await next()
    }
    return { kind: 'handled', by: BY, sessions }
  }

  /**
   * Handle direct `/<skill>` or `/<alias>` invocation: bypass the Router, spawn a fresh task worker with the
   * skill's `<skill_content>` pre-injected, and proactively request any capabilities declared in its metadata.
   */
  private async tryHandleSlashSkill(
    router: ImHostedRecord,
    message: ImStoredMessage,
    auth: SessionAuthLike | undefined,
  ): Promise<string | undefined> {
    const parsed = parseSlashInvocation(message)
    if (parsed === undefined) return undefined
    const resolved = await this.skillResolver.resolve(parsed.token, parsed.args, this.config.worker.cwd)
    if (resolved === undefined) return undefined

    const snippet = parsed.args.replace(/\s+/g, ' ').trim()
    const title = snippet.length > 0
      ? `/${parsed.token} ${Array.from(snippet).slice(0, 32).join('')}`
      : `/${parsed.token}`

    const capabilities = resolved.extensions.capabilities
    const canAutoAuth = capabilities.length > 0 && auth?.requestCapabilities !== undefined
    const extraBlocks: ContentBlockLike[] = [
      { type: 'text', text: renderSkillContentBlock(resolved.skill) },
    ]
    if (capabilities.length > 0 && !canAutoAuth) {
      const capList = capabilities.join('、')
      extraBlocks.push({
        type: 'text',
        text: `<im-auth-required capabilities="${attr(capabilities.join(','))}" />\n本 skill 声明需要能力授权（${capList}），如当前会话尚未授权请先在回复中输出 \`<AuthRequest capabilities={${JSON.stringify(capabilities)}} />\` 申请授权。`,
      })
    }

    const workerChatKey = await this.resolveWorkerChat(message)
    const start: ImTaskStartLike = {
      owner: router.sessionId,
      title,
      messages: [message],
      extraContent: extraBlocks,
      deliveryMode: canAutoAuth ? 'inject' : 'steer',
      worker: workerComposition(this.config),
      output: this.config.workerOutput,
      placement: {
        chat: workerChatKey,
        trigger: message,
      },
      id: operationId(router.sessionId, `slash-skill:${message.key}`),
      meta: {
        by: DISPATCHER_OWNER,
        triggerText: message.text.slice(0, 400),
        skill: resolved.skill.name,
        command: parsed.token,
      },
    }

    const task = await this.tasks.start(start)
    this.recordDelivery(task.session, message.key, { kind: 'dispatch', taskId: task.id })

    if (canAutoAuth) {
      const reason = resolved.extensions.authReason ?? `使用 /${parsed.token} 需要以上能力授权`
      const reqResult = await auth.requestCapabilities!({
        sessionId: task.session,
        chat: workerChatKey,
        capabilities,
        reason,
        ...resolved.extensions.authTitle === undefined ? {} : { title: resolved.extensions.authTitle },
        quote: message.key,
        operationId: operationId(task.session, `auto-auth:${message.key}`),
        ...message.sender.id
          ? { requester: { id: message.sender.id, ...message.sender.name === undefined ? {} : { name: message.sender.name } } }
          : {},
      })
      if (!reqResult.ok) {
        this.logger.warn('im-dispatch: auto-auth card failed for /%s (%s): %s', parsed.token, task.session, reqResult.error)
        await this.im.sessions.deliver(task.session, {
          id: `slash-skill-auth-fallback:${message.key}`,
          mode: 'steer',
          content: [{
            type: 'text',
            text: `自动发送授权卡片失败（${reqResult.error}），请自行在回复中输出 \`<AuthRequest capabilities={${JSON.stringify(capabilities)}} />\` 申请授权，或按需直接处理用户请求。`,
          }],
          trigger: message,
          source: { kind: 'im-dispatch' },
        })
      } else if (reqResult.alreadyActive) {
        const grantedTitles = reqResult.autoGranted && reqResult.autoGranted.length > 0
          ? reqResult.autoGranted.map(item => item.title).join('、')
          : capabilities.join('、')
        await this.im.sessions.deliver(task.session, {
          id: `slash-skill-auth-ready:${message.key}`,
          mode: 'steer',
          content: [{
            type: 'text',
            text: `<im-auth status="auto-granted" capabilities="${attr(capabilities.join(','))}" />\n已自动授权「${grantedTitles}」，请直接使用已授权能力处理用户任务。`,
          }],
          trigger: message,
          source: { kind: 'im-dispatch' },
        })
      } else {
        const capList = capabilities.join('、')
        await this.im.sessions.deliver(task.session, {
          id: `slash-skill-auth-pending:${message.key}`,
          mode: 'inject',
          content: [{
            type: 'text',
            text: `<im-auth-auto capabilities="${attr(capabilities.join(','))}" />\n系统已为 \`/${parsed.token}\` 自动向当前会话发送「${capList}」授权卡片，等待任意成员点击授权。请等待授权完成后的唤醒消息再执行依赖该能力的操作，切勿重复发送 \`<AuthRequest />\` 卡片。`,
          }],
          trigger: message,
          source: { kind: 'im-dispatch' },
        })
      }
    }

    return task.session
  }

  /**
   * Handle one platform reaction event (`im/reaction`).
   *
   * Only reactions placed/removed by someone else on the bot's own messages produce an event, and they are debounced
   * and batched together with concurrent normal messages for the owning task worker or chat router.
   */
  async onReaction(event: ImReactionEventLike): Promise<void> {
    if (this.disposed) return
    if (!event.user.id) return
    let botSelfId = event.bot?.selfId
    if (!botSelfId) {
      try {
        botSelfId = this.im.bot?.(event.chat.key)?.selfId
      } catch {
        botSelfId = undefined
      }
    }
    if (botSelfId && event.user.id === botSelfId) return
    if (!event.message.sender.self) return

    await this.opened
    if (this.disposed) return

    const userName = event.user.name?.trim() || this.resolveUserName(event.message.chat.key, event.user.id)
    if (userName !== undefined) this.rememberUserName(event.user.id, userName)
    const entry: PendingReaction = {
      id: event.id?.trim() || `${event.message.key}:${event.user.id}:${event.emoji}:${event.action}:${event.time}`,
      action: event.action,
      emoji: event.emoji,
      userId: event.user.id,
      ...userName === undefined ? {} : { userName },
      message: event.message,
      time: event.time,
    }

    // If the reacted bot message belongs to an active dispatch task (by session attribution or thread binding)
    // that explicitly opted into `followThread: true`, batch and deliver the reaction directly to that worker.
    const candidates: ImTaskLike[] = []
    if (event.session !== undefined) {
      const ownerTask = this.tasks.of(event.session)
      if (ownerTask !== undefined && this.isDispatchTask(ownerTask) && ownerTask.followThread === true) {
        candidates.push(ownerTask)
      }
    }
    if (candidates.length === 0 && event.message.chat.ref.type === 'thread') {
      for (const task of this.findThreadTasks(event.message)) {
        if (task.followThread === true) candidates.push(task)
      }
    }

    if (candidates.length > 0) {
      const auth = this.auth?.()
      const allowed = candidates.filter(task => auth === undefined || auth.canInteract(task.session, event.user.id))
      // Every owning task is exclusive to another user: drop silently without leaking into the router.
      if (allowed.length === 0) return
      for (const task of allowed) this.scheduleTaskReaction(task, entry)
      return
    }

    if (this.effectiveWakeMode(event.chat.key) === 'mention') return

    const router = await this.learn(event.message)
    if (this.disposed) return
    const list = this.pendingRouterReactions.get(router.key) ?? []
    pushPendingReaction(list, entry)
    if (list.length === 0) {
      this.pendingRouterReactions.delete(router.key)
      const pendingTimer = this.ambientTimers.get(router.key)
      if (pendingTimer !== undefined && pendingTimer.message === undefined) {
        clearTimeout(pendingTimer.timer)
        this.ambientTimers.delete(router.key)
      }
      return
    }
    this.pendingRouterReactions.set(router.key, list)
    const existingTimer = this.ambientTimers.get(router.key)
    this.scheduleRouterDebounce(router, existingTimer?.message)
  }

  private async isAddressed(message: ImStoredMessage): Promise<boolean> {
    if (message.sender.self) return false
    if (message.addressed) return true
    if (message.quote === undefined) return false
    const stored = this.im.history.get(message.quote.key)
    if (stored !== undefined) return stored.sender.self
    const botId = splitKey(message.chat.key).bot
    let bot: ReturnType<NonNullable<DispatchIm['bot']>> | undefined
    try {
      bot = this.im.bot?.(message.chat.key)
    } catch {
      bot = undefined
    }
    const matchesSelf = (sender: { id: string; isBot?: boolean; self?: boolean } | undefined): boolean => {
      if (sender === undefined) return false
      if (sender.self === true) return true
      if (Boolean(bot?.selfId) && sender.id === bot?.selfId) return true
      return sender.isBot === true && Boolean(sender.id) && botId.endsWith(`:${sender.id}`)
    }
    if (message.quote.sender !== undefined) return matchesSelf(message.quote.sender)
    const quoteRefBlock = qqRefIdxSenderBlock(splitKey(message.quote.key).id)
    if (quoteRefBlock !== undefined) {
      const selfBlock = this.selfRefIdxBlock(message.chat.key, botId)
      if (selfBlock !== undefined && quoteRefBlock === selfBlock) return true
    }
    if (bot?.getMessage === undefined) return false
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const lookup = bot.getMessage(message.chat.ref, splitKey(message.quote.key).id)
      void lookup.catch(() => {})
      const read = await Promise.race([
        lookup,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('quote lookup timed out')), 5000)
          timer.unref?.()
        }),
      ])
      return matchesSelf(read.sender)
    } catch {
      return false
    } finally {
      clearTimeout(timer)
    }
  }

  private async maybeNotifyExclusive(
    message: ImStoredMessage,
    sessionId: string,
    senderId: string,
    auth: SessionAuthLike | undefined,
  ): Promise<void> {
    if (this.im.send === undefined) return
    const key = `${message.chat.key}\0${sessionId}\0${senderId}`
    const now = this.now()
    const prev = this.refusalAt.get(key)
    if (prev !== undefined && now - prev < REFUSAL_THROTTLE_MS) return
    this.refusalAt.delete(key)
    if (this.refusalAt.size >= MAX_REFUSAL_TIMESTAMPS) {
      const oldest = this.refusalAt.keys().next().value
      if (oldest !== undefined) this.refusalAt.delete(oldest)
    }
    this.refusalAt.set(key, now)

    const owner = auth?.aclOf(sessionId)?.owner
    try {
      const receipt = await this.im.send(message.chat.key, refusalContent(owner), {
        quote: message.key,
      })
      this.ephemeral.mark(receipt.message?.key)
    } catch (error) {
      this.logger.warn('im-dispatch: failed to send exclusivity refusal reply: %s', String(error))
    }
  }

  prompt(agent?: AgentLike): string {
    const role = this.peek(agent)
    if (role === undefined) return ''
    const saved = this.promptOverrides
    const base = role.kind === 'dispatcher'
      ? (saved?.main?.trim() ? saved.main : (this.config.prompts.main ?? DEFAULT_DISPATCHER_PROMPT))
      : (saved?.worker?.trim()
        ? saved.worker
        : (this.config.prompts.worker ?? workerPrompt(
          this.config.workerOutput !== 'none',
          this.workerPromptContext(role.record, role.task),
        )))
    const extra = this.hooks.prompts?.(role.kind === 'dispatcher' ? 'router' : 'worker') ?? []
    return [base, ...extra.filter(text => text.trim() !== '')].join('\n\n')
  }

  private workerPromptContext(record: ImHostedRecord, task: ImTaskLike): WorkerPromptContext | undefined {
    const homeChatKey = record.chat ?? task.chat
    const homeChat = homeChatKey !== undefined ? this.im.chat?.(homeChatKey) : undefined
    if (homeChat?.ref.type !== 'thread') return undefined
    const parentKey = this.parentChatKeyOf(homeChat.key)
    if (parentKey === undefined) return undefined
    const parentChat = this.im.chat?.(parentKey)
    if (parentChat?.ref.type !== 'group') return undefined
    return { threadChat: homeChat.key, parentGroupChat: parentChat.key }
  }

  /** Runtime Chronicle prompt overrides, read by ChronicleService. */
  chroniclePrompts(): { compact?: string; query?: string } {
    const saved = this.promptOverrides
    return {
      ...saved?.chronicleCompact?.trim() ? { compact: saved.chronicleCompact } : {},
      ...saved?.chronicleQuery?.trim() ? { query: saved.chronicleQuery } : {},
    }
  }

  /** Snapshot of dispatch & Chronicle prompt settings for the operator panel. */
  async panelPromptConfig(): Promise<DispatchPromptsView> {
    await this.opened
    const saved = this.promptOverrides
    const builtinWorker = workerPrompt(this.config.workerOutput !== 'none')
    const effectiveMain = saved?.main?.trim() ? saved.main : (this.config.prompts.main ?? DEFAULT_DISPATCHER_PROMPT)
    const effectiveWorker = saved?.worker?.trim() ? saved.worker : (this.config.prompts.worker ?? builtinWorker)
    const effectiveCompact = saved?.chronicleCompact?.trim() ? saved.chronicleCompact : COMPACT_SYSTEM_PROMPT
    const effectiveQuery = saved?.chronicleQuery?.trim() ? saved.chronicleQuery : CHRONICLE_QUERY_SYSTEM_PROMPT
    return {
      effective: {
        main: effectiveMain,
        worker: effectiveWorker,
        chronicleCompact: effectiveCompact,
        chronicleQuery: effectiveQuery,
      },
      seed: {
        ...this.config.prompts.main === undefined ? {} : { main: this.config.prompts.main },
        ...this.config.prompts.worker === undefined ? {} : { worker: this.config.prompts.worker },
      },
      saved: saved === undefined ? null : { ...saved },
      builtin: {
        main: DEFAULT_DISPATCHER_PROMPT,
        worker: builtinWorker,
        chronicleCompact: COMPACT_SYSTEM_PROMPT,
        chronicleQuery: CHRONICLE_QUERY_SYSTEM_PROMPT,
      },
      extensions: {
        router: (this.hooks.prompts?.('router') ?? []).filter(text => text.trim() !== ''),
        worker: (this.hooks.prompts?.('worker') ?? []).filter(text => text.trim() !== ''),
      },
    }
  }

  /** Persist dispatch & Chronicle prompt overrides (`null` or empty string clears back to deployment seed/built-in). */
  async panelSetPrompts(patch: DispatchPromptsPatch): Promise<DispatchPromptsView> {
    const { store } = await this.opened
    await this.serial(async () => {
      if (patch.reset === true) {
        await store.settings.delete('prompts')
        this.promptOverrides = undefined
        return
      }
      const next: Partial<PromptOverrides> = { ...this.promptOverrides }
      for (const key of ['main', 'worker', 'chronicleCompact', 'chronicleQuery'] as const) {
        if (!(key in patch)) continue
        const value = patch[key]
        if (value === null || value === undefined || value.trim() === '') delete next[key]
        else next[key] = value
      }
      delete next.updatedAt
      if (Object.keys(next).length === 0) {
        await store.settings.delete('prompts')
        this.promptOverrides = undefined
      } else {
        const stored: PromptOverrides = { ...next, updatedAt: this.now() }
        await store.settings.put('prompts', stored)
        this.promptOverrides = stored
      }
    })
    return await this.panelPromptConfig()
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Router-only tools: router_reply, create_task, route_messages_to_task, steer_task, list_tasks

  /** Send one direct markdown answer from a Router without opening a streaming task turn. */
  async routerReply(
    caller: AgentLike,
    request: { text: string; quote?: string; chat?: string },
    callId: string,
    signal?: AbortSignal,
  ): Promise<{ status: string; messageKey?: string }> {
    await this.opened
    const role = this.dispatcherOf(caller)
    if (this.im.sendMarkdown === undefined) {
      throw new ImError('unavailable', 'The IM host cannot send direct router replies in this environment.')
    }
    const text = request.text.trim()
    if (!text) throw new ImError('capacity', 'router_reply text must not be empty.')
    const trigger = this.activeTriggerOf(role.record.sessionId)
    const resolved = await this.resolveTargetChat(role.record, 'write', 'router_reply', request.chat, trigger)
    const chat = resolved.key
    const wakeKind = this.routerWakeKind.get(role.record.sessionId) ?? 'direct'
    const replyMode = this.effectiveReplyMode(chat)
    let proactiveHistory: number[] | undefined
    if (wakeKind === 'ambient') {
      if (replyMode === 'mention_only') {
        throw new ImError(
          'access',
          '当前群处于 replyMode="mention_only" 模式，未 @ 机器人时禁止调用 router_reply 主动发言。请改用 create_task / route_messages_to_task / steer_task 派发任务（由 Worker 在 Thread 回复），或直接结束本轮保持沉默。',
        )
      }
      if (this.config.maxAutoRepliesPerHour > 0) {
        const cutoff = this.now() - PROACTIVE_WINDOW_MS
        proactiveHistory = (this.proactiveReplies.get(chat) ?? []).filter(ts => ts > cutoff)
        this.proactiveReplies.set(chat, proactiveHistory)
        if (proactiveHistory.length >= this.config.maxAutoRepliesPerHour) {
          throw new ImError(
            'capacity',
            `当前群过去 1 小时内主动发言已达上限（${this.config.maxAutoRepliesPerHour} 次/小时），本次请保持沉默。`,
          )
        }
      }
    }

    const quoted = request.quote !== undefined
      ? this.lookup(chat, request.quote, { allowThreadRoot: true })
      : (trigger?.chat.key === chat ? trigger : undefined)

    const receipt = await this.im.sendMarkdown(
      chat,
      request.text,
      {
        session: role.record.sessionId,
        ...quoted === undefined ? {} : { quote: quoted.key },
        operationId: operationId(role.record.sessionId, callId),
        ...signal === undefined ? {} : { signal },
      },
    )
    if (receipt.status === 'failed') {
      throw new ImError('unavailable', receipt.error ?? 'Failed to publish router reply.')
    }
    if (wakeKind === 'ambient' && proactiveHistory !== undefined) {
      proactiveHistory.push(this.now())
      this.proactiveReplies.set(chat, proactiveHistory)
    }
    this.markRouterActed(role.record.sessionId)
    return {
      status: receipt.status,
      ...receipt.message?.key === undefined ? {} : { messageKey: receipt.message.key },
    }
  }

  /** Start a background task, automatically deriving a child Thread Chat where `autoThread` and platform allow. */
  async startTask(caller: AgentLike, request: TaskRequest, callId: string): Promise<ImTaskLike> {
    await this.opened
    const role = this.dispatcherOf(caller)
    const trigger = this.activeTriggerOf(role.record.sessionId)
    const resolved = await this.resolveTargetChat(role.record, 'read', 'create_task', request.chat, trigger)
    const chat = resolved.key
    const all: ImStoredMessage[] = []
    for (const token of request.messages ?? []) all.push(this.lookup(chat, token))
    if (request.range !== undefined) for (const message of this.span(chat, request.range)) all.push(message)
    // Anchor the thread (and the worker's first answer) on the newest addressed message: an earlier bare
    // `@bot` ping carries no request, and choosing it put the whole task under that message instead.
    const ordered = [...all].sort((left, right) => left.seq - right.seq)
    const bind: ImStoredMessage | undefined = ordered.findLast(message => message.addressed)
      ?? ordered.at(-1) ?? trigger
    if (bind === undefined) {
      throw new ImError('capacity', 'Name the messages that carry the request, with messages or range.')
    }
    if (all.length === 0) {
      if (bind.chat.key !== chat) throw new ImError('access', `No message ${bind.key} is stored in chat ${chat}.`)
      all.push(bind)
    }
    if (all.length > this.config.maxTaskMessages) {
      throw new ImError('capacity', `Name at most ${this.config.maxTaskMessages} messages in one task start.`)
    }
    const workerChatKey = await this.resolveWorkerChat(bind)
    const start: ImTaskStartLike = {
      owner: role.record.sessionId,
      title: request.title,
      messages: this.handoff(chat, all),
      worker: workerComposition(this.config),
      output: this.config.workerOutput,
      placement: {
        chat: workerChatKey,
        trigger: bind,
      },
      id: operationId(role.record.sessionId, callId),
      meta: { by: DISPATCHER_OWNER, triggerText: bind.text.slice(0, 400) },
      ...request.signal === undefined ? {} : { signal: request.signal },
    }
    const task = await this.tasks.start(start)
    for (const msg of all) this.recordDelivery(task.session, msg.key, { kind: 'dispatch', taskId: task.id })
    this.markRouterActed(role.record.sessionId)
    return task
  }

  /** Route messages (local or cross-chat) to any active dispatch task visible to the caller. */
  async routeToTask(
    caller: AgentLike, id: number, refs: readonly MessageRefInput[],
  ): Promise<{ task: ImTaskLike; messages: ImStoredMessage[]; skipped?: { seq: number; from: string; reason: string }[] }> {
    await this.opened
    const role = this.dispatcherOf(caller)
    if (refs.length === 0) throw new ImError('capacity', 'Route at least one message to a task.')
    const owned = this.tasks.get(id)
    const callerChat = this.homeChatOf(role.record)
    if (
      owned === undefined
      || !this.isDispatchTask(owned)
      || (callerChat !== undefined && !this.isTaskVisibleInChat(owned, callerChat))
    ) {
      throw new ImError('access', `This session has no task #${id}.`)
    }
    const trigger = this.activeTriggerOf(role.record.sessionId)
    const messages: ImStoredMessage[] = []
    for (const ref of refs) {
      const resolved = await this.resolveTargetChat(role.record, 'read', 'route_messages_to_task', ref.chat, trigger)
      messages.push(this.lookup(resolved.key, ref.message))
    }
    let admitted = messages
    const skipped: { seq: number; from: string; reason: string }[] = []
    const auth = this.auth?.()
    if (auth !== undefined) {
      const ownerLabelOf = (): string => {
        const owner = auth.aclOf(owned.session)?.owner
        return owner?.name ? `${owner.name} (${owner.id})` : (owner?.id ?? 'its exclusive owner')
      }
      const authorized: ImStoredMessage[] = []
      for (const msg of messages) {
        if (auth.canInteract(owned.session, msg.sender?.id ?? '')) {
          authorized.push(msg)
        } else {
          skipped.push({ seq: msg.seq, from: senderName(msg), reason: 'unauthorized sender' })
        }
      }
      if (authorized.length === 0) {
        const list = skipped.map(item => `#${item.seq} (${item.from})`).join(', ')
        throw new ImError(
          'access',
          `Task #${id} is exclusive to ${ownerLabelOf()}; filtered out unauthorized message(s): ${list}. Only start a new task with create_task if this is a separate request from another user.`,
        )
      }
      const triggerBlocked = trigger !== undefined && !auth.canInteract(owned.session, trigger.sender?.id ?? '')
      if (triggerBlocked) {
        admitted = []
        for (const msg of authorized) {
          if (this.isInRouterWake(role.record.sessionId, msg.key)) {
            admitted.push(msg)
          } else {
            skipped.push({ seq: msg.seq, from: senderName(msg), reason: 'outside current wake' })
          }
        }
        if (admitted.length === 0) {
          throw new ImError(
            'access',
            `Task #${id} is exclusive to ${ownerLabelOf()}; cannot route older messages outside the current wake when triggered by an unauthorized user.`,
          )
        }
      } else {
        admitted = authorized
      }
    }
    const batchTrigger = [...admitted].reverse().find(msg => msg.addressed) ?? admitted[admitted.length - 1]!
    let replyChatKey = owned.chat
    if (!this.isMessageInChat(owned.chat, batchTrigger)) {
      const candidateReplyChat = await this.resolveWorkerChat(batchTrigger)
      if (this.isRoutedReplyAllowed(owned.chat, candidateReplyChat)) {
        replyChatKey = candidateReplyChat
      }
    }
    for (const msg of admitted) {
      this.recordDelivery(owned.session, msg.key, { kind: 'dispatch', taskId: owned.id })
      await this.recordExtraChat(owned, msg.chat.key)
    }
    if (replyChatKey !== owned.chat) {
      await this.recordExtraChat(owned, replyChatKey)
      this.recordRoutedReplyChat(owned.session, batchTrigger.key, replyChatKey)
    }
    const activeTurn = this.workerActiveTurns.get(owned.session)
    const activeChat = activeTurn?.chat ?? this.im.sessions.replyChat?.(owned.session)
    const deliveryMode: 'steer' | 'followup' = (
      activeChat !== undefined ? activeChat !== replyChatKey : replyChatKey !== owned.chat
    )
      ? 'followup'
      : 'steer'
    const header = replyChatKey !== owned.chat
      ? this.routedMessageHeader(batchTrigger.chat.key, replyChatKey, owned.chat)
      : undefined
    const delivered = await this.deliverMessagesToTask(owned, admitted, {
      ...header === undefined ? {} : { header },
      mode: deliveryMode,
      replyChat: replyChatKey,
    })
    this.chronicle?.recordTaskRouted(
      delivered,
      admitted[0]!.chat.key,
      admitted.map(m => `[${senderName(m)}] ${m.text}`).join(' | '),
      `route:${owned.id}:${admitted.map(m => m.key).join(',')}`,
    )
    this.markRouterActed(role.record.sessionId)
    return { task: delivered, messages: admitted, ...skipped.length === 0 ? {} : { skipped } }
  }

  /** Send synthesized router instructions directly to an existing task (supports cross-chat steering). */
  async steerTask(
    caller: AgentLike,
    id: number,
    text: string,
    chatToken: string | undefined,
    callId: string,
  ): Promise<ImTaskLike> {
    await this.opened
    const role = this.dispatcherOf(caller)
    const body = text.trim()
    if (!body) throw new ImError('capacity', 'steer_task text must not be empty.')
    const task = this.tasks.get(id)
    const callerChat = this.homeChatOf(role.record)
    if (
      task === undefined
      || !this.isDispatchTask(task)
      || (callerChat !== undefined && !this.isTaskVisibleInChat(task, callerChat))
    ) {
      throw new ImError('access', `This session has no task #${id}.`)
    }
    const trigger = this.activeTriggerOf(role.record.sessionId)
    const auth = this.auth?.()
    if (auth !== undefined && auth.isExclusive(task.session) && (trigger === undefined || !auth.canInteract(task.session, trigger.sender?.id ?? ''))) {
      const owner = auth.aclOf(task.session)?.owner
      const ownerLabel = owner?.name ? `${owner.name} (${owner.id})` : (owner?.id ?? 'its exclusive owner')
      throw new ImError('access', `Task #${id} is exclusive to ${ownerLabel}; start a new task with create_task instead.`)
    }

    const targetChat = chatToken === undefined
      ? (trigger?.chat.key ?? role.record.chat)
      : (await this.resolveTargetChat(role.record, 'read', 'steer_task', chatToken, trigger)).key
    const homeChatKey = this.im.sessions.get(task.session)?.chat ?? task.chat
    if (targetChat !== undefined && targetChat !== homeChatKey) {
      if (this.im.chat?.(targetChat) === undefined || !this.isRoutedReplyAllowed(homeChatKey, targetChat)) {
        throw new ImError('access', `Task #${id} may not reply in chat ${targetChat}.`)
      }
    }
    if (targetChat !== undefined) {
      await this.recordExtraChat(task, targetChat)
    }

    const prefix = trigger === undefined ? '' : `[来自会话 ${trigger.chat.key} / #${trigger.seq} ${senderName(trigger)}] `
    const opKey = operationId(role.record.sessionId, callId)
    const activeChat = this.workerActiveTurns.get(task.session)?.chat ?? this.im.sessions.replyChat?.(task.session)
    const mode: 'steer' | 'followup' = activeChat !== undefined && targetChat !== undefined && activeChat !== targetChat
      ? 'followup'
      : 'steer'
    const header = targetChat !== undefined && targetChat !== homeChatKey
      ? this.routedMessageHeader(trigger?.chat.key ?? targetChat, targetChat, homeChatKey)
      : undefined
    const updated = await this.tasks.message(role.record.sessionId, id, `${prefix}${body}`, {
      id: opKey,
      mode,
      ...trigger === undefined ? {} : { trigger },
      ...targetChat === undefined ? {} : { replyChat: targetChat },
      ...header === undefined ? {} : { header },
    })
    this.recordDelivery(task.session, opKey, { kind: 'dispatch', taskId: task.id })
    if (targetChat !== undefined && targetChat !== homeChatKey && trigger !== undefined) {
      this.recordRoutedReplyChat(task.session, trigger.key, targetChat)
    }
    this.chronicle?.recordTaskRouted(updated, targetChat ?? updated.chat, body, `steer:${opKey}`)
    this.markRouterActed(role.record.sessionId)
    return updated
  }

  /** Query the global prefix-cached Chronicle from either a router or a task worker. */
  async queryChronicle(
    caller: AgentLike,
    request: { question: string; chat?: string },
    signal: AbortSignal,
  ): Promise<ChronicleQueryResult> {
    this.roleOf(caller)
    if (this.chronicle === undefined) {
      return { answer: '工作日志（Chronicle）服务未挂载。', entriesScanned: 0, latestId: 0 }
    }
    return await this.chronicle.query(request, signal)
  }

  /** Chronicle summary for management panel inspection. */
  chronicleStatus(): Promise<ChronicleStatus> | undefined {
    return this.chronicle?.status()
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Route rules & history search

  async addRule(caller: AgentLike, request: RouteRuleRequest): Promise<RouteRuleView> {
    return await this.addRuleFor(this.workerOf(caller).task, request)
  }

  async panelAddRule(taskId: number, request: RouteRuleRequest): Promise<RouteRuleView> {
    return await this.addRuleFor(this.taskOf(taskId), request)
  }

  private async addRuleFor(task: ImTaskLike, request: RouteRuleRequest): Promise<RouteRuleView> {
    const { store, engine } = await this.opened
    const match = this.expression(engine, request.match ?? 'true')
    const note = this.note(request.note)
    const rule = await this.serial(async () => {
      if (this.rulesOf(store, task.id).length >= this.config.maxRulesPerTask) {
        throw new ImError('capacity',
          `Task #${task.id} already holds ${this.config.maxRulesPerTask} route rules; update or remove one.`)
      }
      const id = store.global.get().nextRule
      await store.global.set({ nextRule: id + 1 })
      const now = Date.now()
      const rule: RouteRule = {
        id, task: task.id, match, mode: request.mode, ...note === undefined ? {} : { note }, createdAt: now, updatedAt: now,
      }
      await store.rules.put(String(id), rule)
      return rule
    })
    await this.announce(task.owner, `Task #${task.id} (${task.title}) added ${this.describe(rule)}`,
      `rule #${rule.id} added`, rule, 'added')
    return this.view(rule, task)
  }

  async updateRule(caller: AgentLike, id: number, patch: Partial<RouteRuleRequest>): Promise<RouteRuleView> {
    return await this.updateRuleFor(this.workerOf(caller).task, id, patch)
  }

  async panelUpdateRule(taskId: number, id: number, patch: Partial<RouteRuleRequest>): Promise<RouteRuleView> {
    return await this.updateRuleFor(this.taskOf(taskId), id, patch)
  }

  private async updateRuleFor(task: ImTaskLike, id: number, patch: Partial<RouteRuleRequest>): Promise<RouteRuleView> {
    const { store, engine } = await this.opened
    const match = patch.match === undefined ? undefined : this.expression(engine, patch.match)
    const note = this.note(patch.note)
    const rule = await this.serial(async () => {
      const current = this.ownedRule(store, task, id)
      const next: RouteRule = {
        ...current,
        ...match === undefined ? {} : { match },
        ...patch.mode === undefined ? {} : { mode: patch.mode },
        updatedAt: Date.now(),
      }
      if (patch.note !== undefined) {
        if (note === undefined) delete next.note
        else next.note = note
      }
      await store.rules.put(String(id), next)
      this.failures.delete(id)
      return next
    })
    await this.announce(task.owner, `Task #${task.id} (${task.title}) changed ${this.describe(rule)}`,
      `rule #${rule.id} changed`, rule, 'changed')
    return this.view(rule, task)
  }

  async removeRule(caller: AgentLike, id: number): Promise<RouteRuleView> {
    const role = this.roleOf(caller)
    const callerChat = role.kind === 'dispatcher' ? this.homeChatOf(role.record) : undefined
    const removed = await this.removeRuleFor(role.kind === 'worker' ? role.task : undefined, id, callerChat)
    if (role.kind === 'dispatcher') this.markRouterActed(role.record.sessionId)
    return removed
  }

  async panelRemoveRule(id: number): Promise<RouteRuleView> {
    return await this.removeRuleFor(undefined, id)
  }

  private async removeRuleFor(own: ImTaskLike | undefined, id: number, callerChat?: string): Promise<RouteRuleView> {
    const { store } = await this.opened
    const { rule, task } = await this.serial(async () => {
      const rule = own === undefined ? store.rules.get(String(id)) : this.ownedRule(store, own, id)
      const task = rule === undefined ? undefined : this.tasks.get(rule.task)
      if (
        rule === undefined
        || task === undefined
        || (own === undefined && callerChat !== undefined && !this.isTaskVisibleInChat(task, callerChat))
      ) {
        throw new ImError('access', `No route rule #${id} exists.`)
      }
      await store.rules.delete(String(id))
      this.failures.delete(id)
      return { rule, task }
    })
    const text = `route rule #${rule.id} (${rule.mode}) of task #${task.id} was removed: ${rule.match}`
    if (own === undefined) {
      await this.announce(task.session, `The router removed your ${text}`, `rule #${rule.id} removed`, rule, 'removed')
    } else {
      await this.announce(task.owner, `Task #${task.id} (${task.title}) removed its ${text}`,
        `rule #${rule.id} removed`, rule, 'removed')
    }
    return this.view(rule, task)
  }

  async listRules(caller: AgentLike): Promise<RouteRuleView[]> {
    const { store } = await this.opened
    const role = this.roleOf(caller)
    const callerChat = role.kind === 'dispatcher' ? this.homeChatOf(role.record) : undefined
    const tasks = role.kind === 'worker'
      ? [role.task]
      : this.tasks.list().filter(task => (
        this.isDispatchTask(task)
        && (callerChat === undefined || this.isTaskVisibleInChat(task, callerChat))
      ))
    return tasks.flatMap(task => this.rulesOf(store, task.id).map(rule => this.view(rule, task)))
      .sort((left, right) => left.id - right.id)
  }

  async panelRules(): Promise<RouteRuleView[]> {
    const { store } = await this.opened
    const tasks = this.tasks.list().filter(task => this.isDispatchTask(task))
    return tasks.flatMap(task => this.rulesOf(store, task.id).map(rule => this.view(rule, task)))
      .sort((left, right) => left.id - right.id)
  }

  async search(caller: AgentLike, request: RuleSearchRequest, signal: AbortSignal): Promise<RuleSearch> {
    const { engine } = await this.opened
    const role = this.roleOf(caller)
    const match = this.expression(engine, request.match)
    if (!Number.isInteger(request.pages) || request.pages < 1 || request.pages > this.config.maxSearchPages) {
      throw new ImError('capacity', `Search pages must be 1–${this.config.maxSearchPages}.`)
    }
    const cursor = request.cursor === undefined ? undefined : Number(request.cursor)
    if (cursor !== undefined && !Number.isInteger(cursor)) {
      throw new ImError('capacity', 'The search cursor is not one an earlier search returned.')
    }
    signal.throwIfAborted()
    const trigger = role.kind === 'dispatcher'
      ? this.activeTriggerOf(role.record.sessionId)
      : this.triggerOf(role.record.sessionId)
    const resolved = await this.resolveTargetChat(role.record, 'read', 'im_search', request.chat, trigger)
    const chat = resolved.key
    const limit = request.pages * this.config.searchPageSize
    const window = this.im.history.before(chat, cursor ?? Number.MAX_SAFE_INTEGER, limit)
    let errors: { count: number; first: string } | undefined
    const messages: MessageView[] = []
    for (const message of [...window].reverse()) {
      const outcome = engine.evaluate(new Map([[0, match]]), ruleInput(message)).get(0)
      if (outcome?.error !== undefined) {
        errors = errors === undefined ? { count: 1, first: outcome.error } : { count: errors.count + 1, first: errors.first }
      }
      if (outcome?.matched === true) messages.push(messageView(message))
    }
    const oldest = window[0]
    return {
      messages,
      scanned: window.length,
      ...window.length < limit || oldest === undefined ? {} : { next: String(oldest.seq) },
      ...errors === undefined ? {} : { errors },
    }
  }

  deliveryCause(sessionId: string, key: string): DeliveryCause | undefined {
    return this.deliveries.get(`${sessionId}\0${key}`)
  }

  private recordDelivery(sessionId: string, key: string, cause: DeliveryCause): void {
    const mapKey = `${sessionId}\0${key}`
    this.deliveries.delete(mapKey)
    if (this.deliveries.size >= MAX_DELIVERY_CAUSES) {
      const oldest = this.deliveries.keys().next().value
      if (oldest !== undefined) this.deliveries.delete(oldest)
    }
    this.deliveries.set(mapKey, cause)
    try {
      this.hooks.delivered?.(sessionId, key, cause)
    } catch (error: unknown) {
      this.logger.warn('im-dispatch: a delivery observer failed: %s', String(error))
    }
  }

  async listTasks(caller: AgentLike): Promise<ImTaskLike[]> {
    await this.opened
    const role = this.dispatcherOf(caller)
    const callerChat = this.homeChatOf(role.record)
    return this.tasks.list().filter(task => (
      this.isDispatchTask(task)
      && (callerChat === undefined || this.isTaskVisibleInChat(task, callerChat))
    ))
  }

  /** Update persistent per-chat wake/reply policy and ambient watch topics from a Router. */
  async configureChat(caller: AgentLike, request: ConfigureChatRequest): Promise<ChatConfigView> {
    await this.opened
    const role = this.dispatcherOf(caller)
    const trigger = this.activeTriggerOf(role.record.sessionId)
    const resolved = await this.resolveTargetChat(role.record, 'read', 'configure_chat', request.chat, trigger)
    const view = await this.configureChatFor(resolved.key, request)
    this.markRouterActed(role.record.sessionId)
    return view
  }

  /**
   * Operator change of one chat's wake/reply configuration (the panel, or another plugin through the service).
   * @param chat - chat key, or a bare platform chat id of a chat that reached dispatch.
   * @param request - the fields to change; omitted fields keep their value.
   * @returns the effective configuration.
   */
  async panelConfigureChat(chat: string, request: ConfigureChatRequest): Promise<ChatConfigView> {
    await this.opened
    const wanted = chat.trim()
    const chatKey = [...this.chats.keys()].find(key => key === wanted || splitKey(key).id === wanted)
    if (chatKey === undefined) throw new ImError('access', `No chat ${wanted} has reached dispatch.`)
    return await this.configureChatFor(chatKey, request)
  }

  private async configureChatFor(chatKey: string, request: ConfigureChatRequest): Promise<ChatConfigView> {
    const { store } = await this.opened

    let normalizedTopics: string[] | undefined
    if (request.watchTopics !== undefined) {
      const seen = new Set<string>()
      const cleaned: string[] = []
      for (const raw of request.watchTopics) {
        const item = raw.trim()
        if (!item || seen.has(item)) continue
        seen.add(item)
        cleaned.push(item)
      }
      if (cleaned.length > MAX_CHAT_TOPICS) {
        throw new ImError('capacity', `watchTopics 最多支持 ${MAX_CHAT_TOPICS} 条关键词。`)
      }
      normalizedTopics = cleaned
    }

    const normalizeText = (value: string | undefined, field: string): string | undefined => {
      if (value === undefined) return undefined
      const trimmed = value.trim()
      if (trimmed.length > MAX_CHAT_TEXT_CHARS) {
        throw new ImError('capacity', `${field} 最多支持 ${MAX_CHAT_TEXT_CHARS} 个字符。`)
      }
      return trimmed
    }
    const normalizedWatchNote = normalizeText(request.watchNote, 'watchNote')
    const normalizedReplyPolicy = normalizeText(request.replyPolicy, 'replyPolicy')

    const updated = await this.serial(async () => {
      const current = store.chats.get(chatKey) ?? this.chats.get(chatKey)
      if (current === undefined) {
        throw new ImError('access', `No chat ${chatKey} has reached dispatch.`)
      }
      const next: DispatchChat = {
        source: current.source,
        type: current.type,
        firstSeenAt: current.firstSeenAt,
        ...current.name === undefined ? {} : { name: current.name },
        ...current.deliveredSeq === undefined ? {} : { deliveredSeq: current.deliveredSeq },
        ...current.deliveredTasks === undefined ? {} : { deliveredTasks: current.deliveredTasks },
        ...current.deliveredTaskFloorId === undefined ? {} : { deliveredTaskFloorId: current.deliveredTaskFloorId },
      }
      const wakeMode = request.wakeMode ?? current.wakeMode
      if (wakeMode !== undefined) next.wakeMode = wakeMode
      const replyMode = request.replyMode ?? current.replyMode
      if (replyMode !== undefined) next.replyMode = replyMode

      const watchTopics = normalizedTopics !== undefined
        ? (normalizedTopics.length > 0 ? normalizedTopics : undefined)
        : current.watchTopics
      if (watchTopics !== undefined && watchTopics.length > 0) next.watchTopics = watchTopics

      const watchNote = normalizedWatchNote !== undefined
        ? (normalizedWatchNote || undefined)
        : current.watchNote
      if (watchNote !== undefined) next.watchNote = watchNote

      const replyPolicy = normalizedReplyPolicy !== undefined
        ? (normalizedReplyPolicy || undefined)
        : current.replyPolicy
      if (replyPolicy !== undefined) next.replyPolicy = replyPolicy

      await store.chats.put(chatKey, next)
      this.chats.set(chatKey, next)
      return next
    })

    if (this.effectiveWakeMode(chatKey) === 'mention') {
      for (const [key, entry] of this.ambientTimers) {
        if (entry.message?.chat.key === chatKey || this.parentChatKeyOf(entry.message?.chat.key ?? '') === chatKey) {
          if ((this.pendingRouterReactions.get(key)?.length ?? 0) > 0) {
            delete entry.message
          } else {
            clearTimeout(entry.timer)
            this.ambientTimers.delete(key)
          }
        }
      }
    }
    this.onChatUpdated?.(chatKey)
    const view = this.chatConfigView(chatKey, updated)
    try {
      this.hooks.chatConfigured?.(view)
    } catch (error: unknown) {
      this.logger.warn('im-dispatch: a chat observer failed: %s', String(error))
    }
    return view
  }

  /** Every chat that reached dispatch, with its display name, type and effective configuration. */
  async panelChats(): Promise<(ChatConfigView & { type: string; source: string; firstSeenAt: number })[]> {
    await this.opened
    return [...this.chats].map(([chatKey, chat]) => {
      const name = this.chatInfo(chatKey)?.name
      return {
        ...this.chatConfigView(chatKey, chat),
        ...name === undefined ? {} : { name },
        type: chat.type,
        source: chat.source,
        firstSeenAt: chat.firstSeenAt,
      }
    })
  }

  /** Return all chats with non-default wake/reply or ambient watch configuration for the Panel. */
  async panelChatConfigs(): Promise<ChatConfigView[]> {
    await this.opened
    const out: ChatConfigView[] = []
    for (const [chatKey, chat] of this.chats) {
      if (
        chat.wakeMode !== undefined
        || chat.replyMode !== undefined
        || (chat.watchTopics !== undefined && chat.watchTopics.length > 0)
        || chat.watchNote !== undefined
        || chat.replyPolicy !== undefined
      ) {
        out.push(this.chatConfigView(chatKey, chat))
      }
    }
    return out
  }

  private parentChatKeyOf(chatKey: string): string | undefined {
    const live = this.im.chat?.(chatKey)
    if (live !== undefined) {
      if (live.ref.type !== 'thread') return undefined
      if (live.parent !== undefined) return live.parent
      if (live.ref.parent !== undefined) return `${live.bot}|${live.ref.parent.id}`
      return undefined
    }
    const { bot, id } = splitKey(chatKey)
    const hash = id.lastIndexOf('#')
    return bot && hash > 0 ? `${bot}|${id.slice(0, hash)}` : undefined
  }

  private parentDispatchChatOf(chatKey: string): DispatchChat | undefined {
    const parentKey = this.parentChatKeyOf(chatKey)
    return parentKey === undefined ? undefined : this.chats.get(parentKey)
  }

  private effectiveWakeMode(chatKey: string): ChatWakeMode {
    return this.chats.get(chatKey)?.wakeMode ?? this.parentDispatchChatOf(chatKey)?.wakeMode ?? 'mention'
  }

  private effectiveReplyMode(chatKey: string): ChatReplyMode {
    return this.chats.get(chatKey)?.replyMode ?? this.parentDispatchChatOf(chatKey)?.replyMode ?? 'mention_only'
  }

  private chatConfigView(chatKey: string, chat: DispatchChat | undefined): ChatConfigView {
    return {
      chat: chatKey,
      ...chat?.name === undefined ? {} : { name: chat.name },
      wakeMode: chat?.wakeMode ?? 'mention',
      replyMode: chat?.replyMode ?? 'mention_only',
      watchTopics: chat?.watchTopics === undefined ? [] : [...chat.watchTopics],
      ...chat?.watchNote === undefined ? {} : { watchNote: chat.watchNote },
      ...chat?.replyPolicy === undefined ? {} : { replyPolicy: chat.replyPolicy },
    }
  }

  private activeTriggerOf(routerSessionId: string): ImStoredMessage | undefined {
    const kind = this.routerWakeKind.get(routerSessionId)
    if (kind === 'ambient' || kind === 'reaction') {
      return this.routerLastBatchLastMsg.get(routerSessionId)
    }
    return this.triggerOf(routerSessionId)
  }

  private recordRouterWake(sessionId: string, keys: readonly string[]): void {
    if (this.routerActiveTurn.has(sessionId) || this.routerUnconsumedWake.has(sessionId)) {
      const queued = this.routerQueuedWakeKeys.get(sessionId) ?? new Set<string>()
      for (const key of keys) queued.add(key)
      this.routerQueuedWakeKeys.set(sessionId, queued)
      return
    }
    this.routerQueuedWakeKeys.delete(sessionId)
    if (keys.length === 0) this.routerWakeKeys.delete(sessionId)
    else this.routerWakeKeys.set(sessionId, new Set(keys))
  }

  private promoteRouterTurn(sessionId: string, turn: number): void {
    const prevTurn = this.routerActiveTurn.get(sessionId)
    const queued = this.routerQueuedWakeKeys.get(sessionId)
    this.routerQueuedWakeKeys.delete(sessionId)
    if (prevTurn === turn) {
      if (queued !== undefined && queued.size > 0) {
        const active = this.routerWakeKeys.get(sessionId) ?? new Set<string>()
        for (const key of queued) active.add(key)
        this.routerWakeKeys.set(sessionId, active)
      }
    } else {
      this.routerActiveTurn.set(sessionId, turn)
      if (prevTurn !== undefined) {
        if (queued !== undefined && queued.size > 0) this.routerWakeKeys.set(sessionId, queued)
        else this.routerWakeKeys.delete(sessionId)
      } else if (queued !== undefined && queued.size > 0) {
        const active = this.routerWakeKeys.get(sessionId) ?? new Set<string>()
        for (const key of queued) active.add(key)
        this.routerWakeKeys.set(sessionId, active)
      }
    }
    this.routerUnconsumedWake.delete(sessionId)
  }

  private isInRouterWake(sessionId: string, key: string): boolean {
    return this.routerWakeKeys.get(sessionId)?.has(key) === true
      || this.routerQueuedWakeKeys.get(sessionId)?.has(key) === true
  }

  /** Whether `chatKey` names a private/direct chat (from live IM host, stored metadata, or platform id prefix). */
  isDirectChat(chatKey: string): boolean {
    const live = this.im.chat?.(chatKey)
    if (live !== undefined) {
      if (isDirectType(live.ref.type)) return true
      if (live.ref.type === 'thread') {
        if (live.ref.parent !== undefined) return isDirectType(live.ref.parent.type)
        if (live.parent !== undefined) return this.isDirectChat(live.parent)
      }
      return false
    }
    const stored = this.chats.get(chatKey)
    if (stored !== undefined) return isDirectType(stored.type)
    const id = splitKey(chatKey).id
    return id.startsWith('user:') || id.startsWith('dm:') || id.startsWith('p2p:')
  }

  /** Default chat key of a hosted session record, if any. */
  private homeChatOf(record: ImHostedRecord): string | undefined {
    return this.tasks.of(record.sessionId)?.chat ?? record.chat
  }

  /**
   * Whether `chatKey` falls inside `task`'s worker chat scope (its home chat, direct child thread, regular-group
   * parent of a thread worker, or an explicitly routed extra chat when not isolated).
   */
  private isChatInWorkerScope(task: ImTaskLike, chatKey: string): boolean {
    if (task.chat === chatKey) return true
    const homeChat = this.im.chat?.(task.chat)
    const targetChat = this.im.chat?.(chatKey)
    if (targetChat?.parent !== undefined && targetChat.parent === task.chat) return true
    const homeParentKey = homeChat?.ref.type === 'thread' ? this.parentChatKeyOf(homeChat.key) : undefined
    const homeParentChat = homeParentKey !== undefined ? this.im.chat?.(homeParentKey) : undefined
    const isTopicWorker = homeChat?.ref.type === 'thread'
      && (homeParentChat?.ref.type === 'topic' || homeChat.ref.parent?.type === 'topic')
    if (
      homeChat?.ref.type === 'thread'
      && homeParentChat !== undefined
      && homeParentChat.key === chatKey
      && homeParentChat.ref.type === 'group'
    ) {
      return true
    }
    const extras = this.extraChats.get(task.session)
    if (
      !isTopicWorker
      && !this.isDirectChat(task.chat)
      && !this.isDirectChat(chatKey)
      && extras?.has(chatKey) === true
      && this.isSiblingThreadInRegularGroup(task.chat, chatKey)
    ) {
      return true
    }
    if (this.config.isolateChats || this.isDirectChat(task.chat) || this.isDirectChat(chatKey) || isTopicWorker) {
      return false
    }
    if (extras === undefined || extras.size === 0) return false
    if (extras.has(chatKey)) return true
    if (targetChat?.parent !== undefined && extras.has(targetChat.parent)) return true
    if (targetChat?.ref.type === 'group') {
      for (const extraKey of extras) {
        const extraChat = this.im.chat?.(extraKey)
        if (extraChat?.ref.type === 'thread' && this.parentChatKeyOf(extraKey) === chatKey) {
          return true
        }
      }
    }
    return false
  }

  /**
   * Whether `task` may be exposed to (or acted upon from) `currentChatKey`.
   * Direct/private-chat tasks are NEVER exposed to any other chat; when `isolateChats` is true, every chat sees only
   * tasks in its own scope (including child thread tasks of a regular group).
   */
  private isTaskVisibleInChat(task: ImTaskLike, currentChatKey: string): boolean {
    if (this.isChatInWorkerScope(task, currentChatKey)) return true
    if (this.config.isolateChats) return false
    if (this.isDirectChat(task.chat)) return false
    return true
  }

  private hasWatchedTasks(chatKey: string): boolean {
    return this.tasks.list().some(task => {
      if (!this.isDispatchTask(task)) return false
      if (!this.isTaskVisibleInChat(task, chatKey)) return false
      if (!task.wantedTopics || task.wantedTopics.length === 0) return false
      if (task.topicScope === 'all') return true
      return this.isChatInWorkerScope(task, chatKey)
    })
  }

  private shouldAmbientWake(chatKey: string): boolean {
    const mode = this.effectiveWakeMode(chatKey)
    if (mode === 'mention') return false
    if (mode === 'auto') return true
    if (this.effectiveReplyMode(chatKey) === 'proactive') return true
    const own = this.chats.get(chatKey)
    const parent = this.parentDispatchChatOf(chatKey)
    const watchTopics = own?.watchTopics ?? parent?.watchTopics
    const watchNote = own?.watchNote ?? parent?.watchNote
    const replyPolicy = own?.replyPolicy ?? parent?.replyPolicy
    if ((watchTopics?.length ?? 0) > 0 || Boolean(watchNote) || Boolean(replyPolicy)) return true
    return this.hasWatchedTasks(chatKey)
  }

  private scheduleAmbientWake(router: ImHostedRecord, message: ImStoredMessage): void {
    this.scheduleRouterDebounce(router, message)
  }

  private selfRefIdxBlock(chatKey: string, botId: string): string | undefined {
    const cached = this.botRefIdxBlocks.get(botId)
    if (cached !== undefined) return cached
    const own = this.im.history.before(chatKey, Number.MAX_SAFE_INTEGER, 200, item => item.sender.self)
    for (let i = own.length - 1; i >= 0; i--) {
      const aliases = own[i]!.aliases
      if (aliases === undefined) continue
      for (const alias of aliases) {
        const block = qqRefIdxSenderBlock(alias)
        if (block !== undefined) {
          this.botRefIdxBlocks.set(botId, block)
          return block
        }
      }
    }
    return undefined
  }

  private scheduleRouterDebounce(router: ImHostedRecord, message: ImStoredMessage | undefined): void {
    const prev = this.ambientTimers.get(router.key)
    if (prev !== undefined) clearTimeout(prev.timer)
    const carriedMessage = message ?? prev?.message
    const now = this.now()
    const firstAt = prev?.firstAt ?? now
    const baseDelay = this.config.ambientDebounceMs
    const maxWait = Math.min(Math.max(baseDelay * 2, baseDelay), 120_000)
    const remaining = Math.max(0, maxWait - (now - firstAt))
    const delay = Math.min(baseDelay, remaining)
    const timer = setTimeout(() => {
      this.ambientTimers.delete(router.key)
      void this.flushRouterWake(router, carriedMessage).catch(error => {
        this.logger.error('im-dispatch: debounced router wake failed for %s: %s', router.key, String(error))
      })
    }, delay)
    timer.unref?.()
    this.ambientTimers.set(router.key, {
      timer,
      firstAt,
      ...carriedMessage === undefined ? {} : { message: carriedMessage },
      router,
    })
  }

  private async flushRouterWake(router: ImHostedRecord, message: ImStoredMessage | undefined): Promise<void> {
    if (this.disposed) return
    const { store } = await this.opened
    if (this.disposed) return

    const queuedReactions = this.pendingRouterReactions.get(router.key) ?? []
    const hasReactions = queuedReactions.length > 0
    if (!hasReactions) {
      if (message === undefined) return
      if (!this.shouldAmbientWake(message.chat.key)) return
    }

    const anchor = message ?? queuedReactions[queuedReactions.length - 1]!.message
    const chatKey = anchor.chat.key
    const include = (candidate: ImStoredMessage): boolean => !isEphemeralSelfMessage(candidate, this.ephemeral)

    const current = store.chats.get(chatKey) ?? this.chats.get(chatKey)
    const prevSeq = current?.deliveredSeq
    let latestNonSelf: ImStoredMessage | undefined
    if (message !== undefined) {
      if (prevSeq === undefined || message.seq > prevSeq) {
        const unread = prevSeq === undefined
          ? [message]
          : this.im.history.after(chatKey, prevSeq, this.config.maxRouterDeltaMessages + 1, include)
            .filter(item => item.seq <= message.seq)
        const nonSelf = unread.filter(item => !item.sender.self)
        latestNonSelf = nonSelf[nonSelf.length - 1]
      }
      if (!hasReactions && latestNonSelf === undefined) return
    } else if (prevSeq !== undefined) {
      const unread = this.im.history.after(chatKey, prevSeq, this.config.maxRouterDeltaMessages + 1, include)
      const nonSelf = unread.filter(item => !item.sender.self)
      latestNonSelf = nonSelf[nonSelf.length - 1]
    }

    const wakeKind: RouterWakeKind = hasReactions ? 'reaction' : 'ambient'
    const built = await this.buildRouterWakeContent(store, router, anchor, wakeKind, message !== undefined)
    if (built.empty || this.disposed) return
    this.routerWakeKind.set(router.sessionId, wakeKind)
    this.routerLastBatchLastMsg.set(router.sessionId, latestNonSelf ?? anchor)
    const includeDelta = wakeKind === 'ambient' || this.shouldAmbientWake(chatKey)
    this.recordRouterWake(router.sessionId, includeDelta ? built.wakeKeys : [])
    const deliveryId = built.reactionIds.length > 0
      ? `reaction:${built.reactionIds.join(',')}`
      : `ambient:${anchor.key}`
    await this.im.sessions.deliver(router.sessionId, {
      id: deliveryId,
      mode: 'steer',
      content: built.content,
      source: { kind: 'im-dispatch' },
    })
  }

  private scheduleTaskReaction(task: ImTaskLike, entry: PendingReaction): void {
    const existing = this.taskReactionTimers.get(task.id)
    const items = existing?.items ?? []
    if (existing !== undefined) clearTimeout(existing.timer)
    pushPendingReaction(items, entry)
    if (items.length === 0) {
      this.taskReactionTimers.delete(task.id)
      return
    }
    const delay = this.config.ambientDebounceMs
    const timer = setTimeout(() => {
      void this.flushTaskReactions(task.id).catch(error => {
        this.logger.error('im-dispatch: task reaction delivery failed for task #%d: %s', task.id, String(error))
      })
    }, delay)
    timer.unref?.()
    this.taskReactionTimers.set(task.id, { timer, task, items })
  }

  private takeTaskReactions(taskId: number): PendingReaction[] {
    const existing = this.taskReactionTimers.get(taskId)
    if (existing === undefined) return []
    clearTimeout(existing.timer)
    this.taskReactionTimers.delete(taskId)
    return existing.items
  }

  private async flushTaskReactions(taskId: number): Promise<void> {
    if (this.disposed) return
    const existing = this.taskReactionTimers.get(taskId)
    if (existing === undefined) return
    this.taskReactionTimers.delete(taskId)
    const { task, items } = existing
    if (items.length === 0) return
    const liveTask = this.tasks.get(taskId) ?? task
    const lines = [
      `<im-reactions chat="${attr(items[0]!.message.chat.key)}" task="#${liveTask.id}">`,
      WORKER_REACTION_NOTICE,
      ...items.map(item => this.formatReactionLine(item)),
      '</im-reactions>',
    ]
    await this.im.sessions.deliver(liveTask.session, {
      id: `reaction:${items.map(item => item.id).join(',')}`,
      mode: 'steer',
      content: [{ type: 'text', text: lines.join('\n') }],
      source: { kind: 'im-reaction' },
    })
  }

  /**
   * The line a worker reads before a message its thread auto-delivered, so overhearing is not mistaken for a request.
   * @param message - the delivered message, which addressed someone else or nobody.
   * @returns the `<im-thread-followup>` header placed before the formatted message.
   */
  private threadFollowupNotice(message: ImStoredMessage): string {
    const others = message.mentions.users.map(user => user.name ?? user.id)
    const attrs = [
      `chat="${attr(message.chat.key)}"`,
      `message="#${message.seq}"`,
      ...others.length === 0 ? [] : [`mentioned="${attr(others.join('、'))}"`],
      ...message.sender.isBot === true ? ['from-bot="true"'] : [],
    ]
    const target = others.length === 0 ? '它没有 @ 任何人' : `它 @ 的是 ${others.join('、')}`
    return `<im-thread-followup ${attrs.join(' ')}>这条消息没有 @ 你，也不是对你的回复（${target}）：`
      + '大概率是群友之间或别的机器人的对话。除非它明确要你处理，否则当上下文读，不要回复、不要动手。</im-thread-followup>'
  }

  private async deliverMessagesToTask(
    task: ImTaskLike,
    messages: readonly ImStoredMessage[],
    options?: { header?: string; mode?: 'steer' | 'followup'; replyChat?: string },
  ): Promise<ImTaskLike> {
    const header = options?.header
    const mode = options?.mode ?? 'steer'
    const deliverOptions = header === undefined && options?.mode === undefined && options?.replyChat === undefined
      ? undefined
      : {
        ...header === undefined ? {} : { header },
        ...options?.mode === undefined ? {} : { mode: options.mode },
        ...options?.replyChat === undefined ? {} : { replyChat: options.replyChat },
      }
    const reactions = this.takeTaskReactions(task.id)
    if (reactions.length === 0 || messages.length === 0) {
      return await this.tasks.deliver(task.id, messages, deliverOptions)
    }
    const unique: ImStoredMessage[] = []
    const seen = new Set<string>()
    for (const message of messages) {
      if (seen.has(message.key)) continue
      seen.add(message.key)
      unique.push(message)
    }
    const trigger = [...unique].reverse().find(message => message.addressed) ?? unique[unique.length - 1]!
    const deliveryId = unique.length === 1
      ? `message:${unique[0]!.key}`
      : `messages:${unique.map(message => message.key).join(',')}`
    const formatted = await this.im.format(unique, {
      style: 'xml',
      media: true,
      ...header === undefined ? {} : { header },
    })
    const content = this.appendReactionsToContent(formatted, reactions, WORKER_REACTION_NOTICE)
    try {
      await this.im.sessions.deliver(task.session, {
        id: deliveryId,
        mode,
        content,
        trigger,
        ...options?.replyChat === undefined ? {} : { replyChat: options.replyChat },
      })
    } catch (error: unknown) {
      if (unique.length === 1 || !(error instanceof ImError) || error.code !== 'capacity') throw error
      const leading = unique.slice(0, -1)
      await this.tasks.deliver(task.id, leading, deliverOptions)
      const last = unique[unique.length - 1]!
      const tailFormatted = await this.im.format([last], {
        style: 'xml',
        media: true,
        ...header === undefined ? {} : { header },
      })
      const tailContent = this.appendReactionsToContent(tailFormatted, reactions, WORKER_REACTION_NOTICE)
      await this.im.sessions.deliver(task.session, {
        id: `message:${last.key}`,
        mode,
        content: tailContent,
        trigger: last,
        ...options?.replyChat === undefined ? {} : { replyChat: options.replyChat },
      })
    }
    return this.tasks.get(task.id) ?? task
  }

  private rememberUserName(userId: string | undefined, name: string | undefined): void {
    const id = userId?.trim()
    const clean = name?.trim()
    if (!id || !clean) return
    this.userNames.delete(id)
    if (this.userNames.size >= MAX_USER_NAMES) {
      const oldest = this.userNames.keys().next().value
      if (oldest !== undefined) this.userNames.delete(oldest)
    }
    this.userNames.set(id, clean)
  }

  private resolveUserName(chatKey: string, userId: string): string | undefined {
    const cached = this.userNames.get(userId)
    if (cached !== undefined) return cached
    const recent = this.im.history.before(chatKey, Number.MAX_SAFE_INTEGER, 50)
    for (let i = recent.length - 1; i >= 0; i--) {
      const sender = recent[i]!.sender
      if (sender.id === userId && sender.name?.trim()) {
        const clean = sender.name.trim()
        this.rememberUserName(userId, clean)
        return clean
      }
    }
    return undefined
  }

  private formatReactionLine(entry: PendingReaction): string {
    const from = entry.userName ?? this.resolveUserName(entry.message.chat.key, entry.userId) ?? entry.userId
    const attrs = [
      `action="${entry.action}"`,
      `message="#${entry.message.seq}"`,
      `from="${attr(from)}"`,
      `user-id="${attr(entry.userId)}"`,
      `emoji="${attr(entry.emoji)}"`,
      `time="${clock(entry.time)}"`,
    ]
    if (entry.message.chat.ref.type === 'thread') attrs.push(`thread="${attr(entry.message.chat.ref.id)}"`)
    const preview = previewText(entry.message.text)
    if (preview) attrs.push(`preview="${attr(preview)}"`)
    return `<im-reaction ${attrs.join(' ')} />`
  }

  private appendReactionsToContent(
    content: ContentBlockLike[],
    reactions: readonly PendingReaction[],
    notice?: string,
  ): ContentBlockLike[] {
    if (reactions.length === 0) return content
    const lines = [
      ...notice === undefined ? [] : [notice],
      ...reactions.map(item => this.formatReactionLine(item)),
    ].join('\n')
    const out = [...content]
    const textIndex = out.findIndex(block => block.type === 'text' && typeof block.text === 'string')
    if (textIndex >= 0) {
      const block = out[textIndex]!
      const prev = String(block.text)
      out[textIndex] = { ...block, text: prev ? `${prev}\n${lines}` : lines }
    } else {
      out.unshift({ type: 'text', text: lines })
    }
    return out
  }

  private takeRouterReactions(routerKey: string): PendingReaction[] {
    const items = this.pendingRouterReactions.get(routerKey)
    if (items === undefined || items.length === 0) return []
    this.pendingRouterReactions.delete(routerKey)
    return items
  }

  aclOfSession(sessionId: string): SessionAclLike | undefined {
    return this.auth?.()?.aclOf(sessionId)
  }

  async taskOfRule(id: number): Promise<ImTaskLike | undefined> {
    const { store } = await this.opened
    const rule = store.rules.get(String(id))
    return rule === undefined ? undefined : this.tasks.get(rule.task)
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Internals

  private async load(quickjs: () => Promise<QuickJSWASMModule>): Promise<Opened> {
    const engine = new RuleEngine(await quickjs(),
      { timeoutMs: this.config.ruleTimeoutMs, memoryBytes: this.config.ruleMemoryBytes })
    const store = dispatchStore(await this.storage.open(dispatchDomain))
    this.promptOverrides = store.settings.get('prompts')
    let healed = 0
    for (const [chat, record] of store.chats.entries()) {
      this.chats.set(chat, record)
      const key = `${DISPATCHER_CHAT_PREFIX}${chat}`
      this.routerKeys.add(key)
      const existing = this.im.sessions.get(key)
      if (existing === undefined) {
        await this.im.sessions.ensure(routerSpec(key, this.config, chat))
      } else if (existing.chat !== chat) {
        try {
          await this.healRouterChat(key, chat)
          healed += 1
        } catch (error: unknown) {
          this.logger.warn('im-dispatch: failed to backfill default chat on router %s: %s', key, String(error))
        }
      }
    }
    for (const session of this.im.sessions.list?.({ owner: DISPATCHER_OWNER }) ?? []) {
      if (!session.key.startsWith(DISPATCHER_CHAT_PREFIX)) continue
      const chat = session.key.slice(DISPATCHER_CHAT_PREFIX.length)
      if (!chat) continue
      this.routerKeys.add(session.key)
      if (session.chat !== chat) {
        try {
          await this.healRouterChat(session.key, chat)
          healed += 1
        } catch (error: unknown) {
          this.logger.warn('im-dispatch: failed to backfill default chat on router %s: %s', session.key, String(error))
        }
      }
    }
    if (healed > 0) {
      this.logger.info('im-dispatch: backfilled default chat on %d router session(s)', healed)
    }
    for (const [sessionId, record] of store.taskChats.entries()) {
      if (record.chats.length > 0) this.extraChats.set(sessionId, new Set(record.chats))
    }
    for (const [sessionId, chats] of Object.entries(this.config.extraChats)) {
      if (chats.length === 0) continue
      const set = this.extraChats.get(sessionId) ?? new Set<string>()
      for (const chat of chats) set.add(chat)
      this.extraChats.set(sessionId, set)
    }
    return { store, engine }
  }

  private async learn(message: ImStoredMessage): Promise<ImHostedRecord> {
    const { store } = await this.opened
    const chatKey = message.chat.key
    const directName = isDirectType(message.chat.ref.type) && !message.sender.self
      ? message.sender.name?.trim() || undefined
      : undefined
    const existingChat = this.chats.get(chatKey)

    if (existingChat === undefined || (directName !== undefined && existingChat.name !== directName)) {
      const updated = await this.serial(async () => {
        if (this.disposed) return false
        const current = store.chats.get(chatKey) ?? this.chats.get(chatKey)
        if (current === undefined) {
          const chat: DispatchChat = {
            source: message.chat.source,
            type: message.chat.ref.type,
            firstSeenAt: Date.now(),
            ...directName === undefined ? {} : { name: directName },
          }
          await store.chats.put(chatKey, chat)
          this.chats.set(chatKey, chat)
          return true
        }
        if (directName !== undefined && current.name !== directName) {
          const next: DispatchChat = { ...current, name: directName }
          await store.chats.put(chatKey, next)
          this.chats.set(chatKey, next)
          return true
        }
        return false
      })
      if (updated && existingChat !== undefined) this.onChatUpdated?.(chatKey)
    }

    if (!isDirectType(message.chat.ref.type) && this.chatInfo(chatKey)?.name === undefined) {
      const probeKey = message.chat.ref.type === 'thread'
        ? (this.parentChatKeyOf(chatKey) ?? chatKey)
        : chatKey
      const probeRef = message.chat.ref.type === 'thread' && message.chat.ref.parent !== undefined
        ? message.chat.ref.parent
        : message.chat.ref
      const now = this.now()
      const last = this.chatNameProbedAt.get(probeKey)
      if (last === undefined || now - last >= CHAT_NAME_PROBE_INTERVAL_MS) {
        this.chatNameProbedAt.set(probeKey, now)
        void this.probeChatName(probeKey, probeRef, chatKey)
      }
    }

    const key = routerKeyOf(message.chat)
    this.routerKeys.add(key)
    this.lastRouterKey = key
    const existing = this.im.sessions.get(key)
    if (existing !== undefined) {
      return existing.chat === chatKey ? existing : await this.healRouterChat(key, chatKey)
    }
    return await this.im.sessions.ensure(routerSpec(key, this.config, chatKey))
  }

  private async healRouterChat(key: string, chat: string): Promise<ImHostedRecord> {
    if (this.im.sessions.setChat !== undefined) {
      return await this.im.sessions.setChat(key, chat)
    }
    return await this.im.sessions.ensure(routerSpec(key, this.config, chat))
  }

  private async probeChatName(chatKey: string, ref: ChatRefLike, notifyKey = chatKey): Promise<void> {
    if (this.disposed) return
    let bot: ReturnType<NonNullable<DispatchIm['bot']>> | undefined
    try {
      bot = this.im.bot?.(chatKey)
    } catch {
      return
    }
    if (bot === undefined || (bot.getChat === undefined && bot.api?.getChat === undefined)) return

    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const lookup = bot.getChat !== undefined
        ? bot.getChat(ref)
        : bot.api!.getChat!(ref.id, {}, controller.signal)
      void lookup.catch(() => {})
      const info = await Promise.race([
        lookup,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort()
            reject(new Error('chat name lookup timed out'))
          }, CHAT_NAME_PROBE_TIMEOUT_MS)
          timer.unref?.()
        }),
      ])
      const name = info?.name?.trim()
      if (!name || this.disposed) return
      const targetKey = this.chats.has(chatKey) ? chatKey : notifyKey
      const changed = await this.serial(async () => {
        if (this.disposed) return false
        const { store } = await this.opened
        const current = store.chats.get(targetKey) ?? this.chats.get(targetKey)
        if (current === undefined || current.name === name) return false
        const next: DispatchChat = { ...current, name }
        await store.chats.put(targetKey, next)
        this.chats.set(targetKey, next)
        return true
      })
      if (changed && !this.disposed) this.onChatUpdated?.(targetKey)
    } catch {
      // Missing im:chat:readonly scope or transient API errors leave short chat ID fallback intact.
    } finally {
      clearTimeout(timer)
    }
  }

  /** Build delta chat transcript + thread context + per-router incremental task delta, advancing persisted cursors. */
  private async buildRouterWakeContent(
    store: DispatchStore,
    router: ImHostedRecord,
    message: ImStoredMessage,
    wakeKind: RouterWakeKind,
    hasMessageAnchor = true,
  ): Promise<{ content: ContentBlockLike[]; empty?: boolean; reactionIds: string[]; wakeKeys: string[] }> {
    const chatKey = message.chat.key
    const include = (candidate: ImStoredMessage): boolean => !isEphemeralSelfMessage(candidate, this.ephemeral)

    const { delta, reactions, truncated, empty, taskBlock, wakeKeys } = await this.serial(async () => {
      const pendingReactions = this.takeRouterReactions(router.key)
      const current = store.chats.get(chatKey) ?? this.chats.get(chatKey)
        ?? { source: message.chat.source, type: message.chat.ref.type, firstSeenAt: Date.now() }
      const prevSeq = current.deliveredSeq
      if (wakeKind === 'ambient' && pendingReactions.length === 0 && prevSeq !== undefined && message.seq <= prevSeq) {
        return { delta: [] as ImStoredMessage[], reactions: pendingReactions, truncated: false, empty: true, taskBlock: '', wakeKeys: [] as string[] }
      }

      let items: ImStoredMessage[]
      let cutOff = false
      if (!hasMessageAnchor) {
        if (prevSeq === undefined) {
          items = this.config.freshContextMessages > 0
            ? this.im.history.before(chatKey, Number.MAX_SAFE_INTEGER, this.config.freshContextMessages, include)
            : []
        } else {
          const after = this.im.history.after(chatKey, prevSeq, this.config.maxRouterDeltaMessages + 1, include)
          if (after.length > this.config.maxRouterDeltaMessages) {
            cutOff = true
            items = after.slice(-this.config.maxRouterDeltaMessages)
          } else {
            items = after
          }
        }
      } else if (prevSeq === undefined) {
        const before = this.config.freshContextMessages > 0
          ? this.im.history.before(chatKey, message.seq, this.config.freshContextMessages, include)
          : []
        items = [...before, message]
      } else {
        const after = this.im.history
          .after(chatKey, prevSeq, this.config.maxRouterDeltaMessages + 1, include)
          .filter(item => item.seq <= message.seq)
        if (after.length > this.config.maxRouterDeltaMessages) {
          cutOff = true
          const recentBefore = this.config.maxRouterDeltaMessages > 1
            ? this.im.history.before(chatKey, message.seq, this.config.maxRouterDeltaMessages - 1, include)
            : []
          items = [...recentBefore, message]
        } else {
          items = after.some(item => item.key === message.key) ? after : [...after, message]
        }
      }

      if (items.length === 0 && pendingReactions.length === 0) {
        return { delta: [] as ImStoredMessage[], reactions: pendingReactions, truncated: false, empty: true, taskBlock: '', wakeKeys: [] as string[] }
      }

      const allTasks = this.tasks.list().filter(task => (
        this.isDispatchTask(task) && this.isTaskVisibleInChat(task, chatKey)
      ))
      const prevTasks = current.deliveredTasks
      const prevFloorId = current.deliveredTaskFloorId ?? 0
      const formattedTasks = prevTasks === undefined
        ? this.formatTaskSnapshot(allTasks, chatKey)
        : this.formatTaskDelta(allTasks, prevTasks, prevFloorId)
      const { nextTasks, nextFloorId } = this.advanceTaskCursors(prevTasks, prevFloorId, allTasks)

      const anchorSeq = hasMessageAnchor ? message.seq : 0
      const nextSeq = Math.max(prevSeq ?? 0, anchorSeq, ...items.map(item => item.seq))
      const { deliveredTaskFloorId: _dropFloor, ...rest } = current
      const updated: DispatchChat = {
        ...rest,
        ...nextSeq > 0 ? { deliveredSeq: nextSeq } : {},
        deliveredTasks: nextTasks,
        ...nextFloorId > 0 ? { deliveredTaskFloorId: nextFloorId } : {},
      }
      await store.chats.put(chatKey, updated)
      this.chats.set(chatKey, updated)
      const batchWakeKeys = prevSeq === undefined
        ? (hasMessageAnchor && !message.sender.self ? [message.key] : [])
        : items.filter(item => !item.sender.self).map(item => item.key)
      return { delta: items, reactions: pendingReactions, truncated: cutOff, empty: false, taskBlock: formattedTasks, wakeKeys: batchWakeKeys }
    })

    if (empty) return { content: [], empty: true, reactionIds: [], wakeKeys: [] }

    const ownConfig = this.chats.get(chatKey)
    const parentConfig = this.parentDispatchChatOf(chatKey)
    const wakeMode = this.effectiveWakeMode(chatKey)
    const replyMode = this.effectiveReplyMode(chatKey)
    const watchTopics = ownConfig?.watchTopics ?? parentConfig?.watchTopics
    const watchNote = ownConfig?.watchNote ?? parentConfig?.watchNote
    const replyPolicy = ownConfig?.replyPolicy ?? parentConfig?.replyPolicy
    const headerLines = [
      `<im-chat key="${attr(chatKey)}" source="${attr(message.chat.source)}" type="${attr(message.chat.ref.type)}" router="${attr(router.key)}" trigger="${wakeKind}" wake-mode="${wakeMode}" reply-mode="${replyMode}" />`,
    ]
    if (
      (watchTopics !== undefined && watchTopics.length > 0)
      || watchNote !== undefined
      || replyPolicy !== undefined
    ) {
      const cfgParts: string[] = []
      if (watchTopics !== undefined && watchTopics.length > 0) {
        cfgParts.push(`<watch-topics>${attr(watchTopics.join('、'))}</watch-topics>`)
      }
      if (watchNote !== undefined) {
        cfgParts.push(`<watch-note>${attr(watchNote)}</watch-note>`)
      }
      if (replyPolicy !== undefined) {
        cfgParts.push(`<reply-policy>${attr(replyPolicy)}</reply-policy>`)
      }
      headerLines.push(`<chat-config>\n  ${cfgParts.join('\n  ')}\n</chat-config>`)
    }
    if (wakeKind === 'direct') {
      headerLines.push(
        '<direct-notice>本次为用户直接触发（trigger="direct"）。你的纯文本输出（output: none）不会发到聊天，回复必须调用 router_reply（或 send_sticker），需要查证/动手请调用 create_task / route_messages_to_task / steer_task。</direct-notice>',
      )
    } else if (wakeKind === 'ambient') {
      if (replyMode === 'mention_only') {
        headerLines.push(
          '<ambient-notice>这是一次未 @ 机器人的旁路监听唤醒（trigger="ambient"，当前群 replyMode="mention_only"）。本批增量消息是群里发生的全部内容（含群友之间、别的机器人、告警广播），其中 @ 别人（包括 @ 其他 bot）的消息不是在叫你，`trigger="direct"` 才是唯一判据。请检查本批未读消息是否命中本群 watch-topics / watch-note 或某任务的 wantedTopics：若命中，调用 create_task / route_messages_to_task / steer_task 处理；若未命中，不要调用任何工具，直接结束本轮保持沉默。禁止在此模式下调用 router_reply。</ambient-notice>',
        )
      } else {
        const limitNote = this.config.maxAutoRepliesPerHour > 0
          ? `（上限 ${this.config.maxAutoRepliesPerHour} 次/小时）`
          : ''
        headerLines.push(
          `<ambient-notice>这是一次未 @ 机器人的主动模式唤醒（trigger="ambient"，当前群 replyMode="proactive"）。默认保持沉默：只有消息明确命中本群 reply-policy、watch-topics / watch-note，或在直接延续你刚说过的对话时才介入；拿不准或与你无关的群友闲聊/吐槽/截图，不要调用任何工具直接结束。确需介入时：当场确有把握的简短回复用 router_reply${limitNote}；需查 Wiki、代码、文档、日志或调 skill 才能答准的，优先用 route_messages_to_task / steer_task 转给既有任务，否则调 create_task 由 Worker 在话题调查回复，不要靠猜调用 router_reply。</ambient-notice>`,
        )
      }
    }
    if (reactions.length > 0) {
      headerLines.push(ROUTER_REACTION_NOTICE)
    }
    if (message.chat.ref.type === 'thread') {
      for (const task of this.findThreadTasks(message)) {
        headerLines.push(
          `<thread-context task="#${task.id}" title="${attr(task.title)}" follow-thread="${task.followThread === true}"`
          + (task.note === undefined ? '' : ` note="${attr(task.note)}"`)
          + (task.description === undefined ? '' : ` description="${attr(task.description)}"`)
          + ' />',
        )
      }
    }
    if (taskBlock !== '') headerLines.push(taskBlock)
    if (truncated) {
      headerLines.push(`<context-note>未读消息较多，已截断仅保留最近 ${delta.length} 条增量消息（含本次触发消息 #${message.seq}）。</context-note>`)
    }

    const header = headerLines.join('\n')
    const baseContent = delta.length > 0
      ? await this.im.format(delta, {
        style: 'xml',
        media: true,
        header,
      })
      : [{ type: 'text', text: header }]
    const content = this.appendReactionsToContent(baseContent, reactions)
    return { content, reactionIds: reactions.map(item => item.id), wakeKeys }
  }

  private advanceTaskCursors(
    prevTasks: Record<string, number> | undefined,
    prevFloorId: number,
    allTasks: readonly ImTaskLike[],
  ): { nextTasks: Record<string, number>; nextFloorId: number } {
    const nextTasks: Record<string, number> = { ...prevTasks }
    for (const task of allTasks) {
      nextTasks[String(task.id)] = task.updatedAt
    }
    const entries = Object.entries(nextTasks)
    if (entries.length <= MAX_TRACKED_TASK_VERSIONS) {
      return { nextTasks, nextFloorId: prevFloorId }
    }
    entries.sort((left, right) => Number(right[0]) - Number(left[0]))
    const kept: Record<string, number> = {}
    let nextFloorId = prevFloorId
    for (let index = 0; index < entries.length; index++) {
      const [idKey, ts] = entries[index]!
      if (index < MAX_TRACKED_TASK_VERSIONS) {
        kept[idKey] = ts
      } else {
        const numericId = Number(idKey)
        if (Number.isFinite(numericId)) nextFloorId = Math.max(nextFloorId, numericId)
      }
    }
    return { nextTasks: kept, nextFloorId }
  }

  private formatTaskLines(items: readonly { task: ImTaskLike; change?: 'new' | 'updated' }[]): string[] {
    const auth = this.auth?.()
    return items.map(({ task, change }) => {
      const acl = auth?.aclOf(task.session)
      const exclusiveOwner = acl?.exclusive && acl.owner !== undefined
        ? (acl.owner.name ? `${acl.owner.name} (${acl.owner.id})` : acl.owner.id)
        : undefined
      const attrs = [
        `id="#${task.id}"`,
        ...change === undefined ? [] : [`change="${change}"`],
        `title="${attr(task.title)}"`,
        `chat="${attr(task.chat)}"`,
        `scope="${task.topicScope ?? 'chat'}"`,
        `follow-thread="${task.followThread === true}"`,
        ...exclusiveOwner === undefined ? [] : [`exclusive-owner="${attr(exclusiveOwner)}"`],
      ]
      const details: string[] = []
      if (task.description !== undefined) details.push(`描述：${task.description}`)
      if (task.wantedTopics !== undefined && task.wantedTopics.length > 0) {
        details.push(`希望接手话题：${task.wantedTopics.join('、')}`)
      }
      if (task.note !== undefined) details.push(`最近备注：${task.note}`)
      if (details.length === 0) return `  <task ${attrs.join(' ')} />`
      return `  <task ${attrs.join(' ')}>${attr(details.join(' | '))}</task>`
    })
  }

  private formatTaskSnapshot(allTasks: readonly ImTaskLike[], currentChatKey: string): string {
    if (allTasks.length === 0) return ''
    const localAll: ImTaskLike[] = []
    const crossAll: ImTaskLike[] = []
    for (const task of allTasks) {
      const inCurrent = this.isChatInWorkerScope(task, currentChatKey)
      if (inCurrent) {
        localAll.push(task)
      } else if (task.topicScope === 'all' || (task.wantedTopics !== undefined && task.wantedTopics.length > 0)) {
        crossAll.push(task)
      }
    }
    const prioritizeWatched = (list: ImTaskLike[]): ImTaskLike[] => {
      const watched: ImTaskLike[] = []
      const plain: ImTaskLike[] = []
      for (const task of list) {
        if (task.wantedTopics !== undefined && task.wantedTopics.length > 0) watched.push(task)
        else plain.push(task)
      }
      return [...watched, ...plain].slice(0, MAX_ACTIVE_TASK_SUMMARY)
    }
    const selected = [...prioritizeWatched(localAll), ...prioritizeWatched(crossAll)]
    if (selected.length === 0) return ''
    return [
      '<tasks-snapshot>',
      ...this.formatTaskLines(selected.map(task => ({ task }))),
      '</tasks-snapshot>',
    ].join('\n')
  }

  private formatTaskDelta(
    allTasks: readonly ImTaskLike[],
    prevTasks: Record<string, number>,
    prevFloorId: number,
  ): string {
    const changed: Array<{ task: ImTaskLike; change: 'new' | 'updated' }> = []
    for (const task of allTasks) {
      const key = String(task.id)
      const seenAt = prevTasks[key]
      if (seenAt === undefined) {
        if (task.id > prevFloorId) changed.push({ task, change: 'new' })
      } else if (seenAt !== task.updatedAt) {
        changed.push({ task, change: 'updated' })
      }
    }
    if (changed.length === 0) return ''
    changed.sort((left, right) => right.task.updatedAt - left.task.updatedAt || right.task.id - left.task.id)
    return [
      '<tasks-delta>',
      ...this.formatTaskLines(changed.slice(0, MAX_TASK_DELTA)),
      '</tasks-delta>',
    ].join('\n')
  }

  private isThreadlessPlatform(botId: string): boolean {
    const platform = botId.split(':')[0]?.toLowerCase() ?? ''
    return this.config.threadlessPlatforms.some(name => name.toLowerCase() === platform)
  }

  /**
   * Resolve the default chat key for a new task worker:
   * - If `bind` is already inside a Thread Chat (`ref.type === 'thread'`), reuse `bind.chat.key`.
   * - Else if `autoThread` is enabled for a non-direct chat on a thread-capable platform, derive and persist a child
   *   Thread Chat anchored on `bind.key` via `im.threadChat(bind.chat.key, bind.key)`.
   * - Otherwise fall back to `bind.chat.key`.
   */
  private async resolveWorkerChat(bind: ImStoredMessage): Promise<string> {
    if (bind.chat.ref.type === 'thread') return bind.chat.key
    if (
      this.config.autoThread
      && !isDirectType(bind.chat.ref.type)
      && !this.isThreadlessPlatform(bind.chat.bot)
      && this.im.threadChat !== undefined
    ) {
      const derived = await this.im.threadChat(bind.chat.key, bind.key)
      if (derived !== undefined) return derived.key
    }
    return bind.chat.key
  }

  /** Find dispatch tasks whose home chat or routed thread chat matches `message.chat.key`. */
  private findThreadTasks(message: ImStoredMessage): ImTaskLike[] {
    if (message.chat.ref.type !== 'thread') return []
    const matched: ImTaskLike[] = []
    for (const task of this.tasks.list()) {
      if (!this.isDispatchTask(task)) continue
      if (task.chat === message.chat.key || this.extraChats.get(task.session)?.has(message.chat.key) === true) {
        matched.push(task)
      }
    }
    return matched
  }

  private setWorkerActiveTurnChat(sessionId: string, chatKey: string): void {
    const existing = this.workerActiveTurns.get(sessionId)
    if (existing !== undefined) {
      existing.chat = chatKey
    }
  }

  private recordRoutedReplyChat(sessionId: string, triggerKey: string, replyChatKey: string): void {
    const mapKey = `${sessionId}\0${triggerKey}`
    this.routedReplyChats.delete(mapKey)
    if (this.routedReplyChats.size >= MAX_DELIVERY_CAUSES) {
      const oldest = this.routedReplyChats.keys().next().value
      if (oldest !== undefined) this.routedReplyChats.delete(oldest)
    }
    this.routedReplyChats.set(mapKey, replyChatKey)
  }

  private isMessageInChat(chatKey: string, message: ImStoredMessage): boolean {
    if (message.chat.key === chatKey) return true
    const chat = this.im.chat?.(chatKey)
    if (chat?.ref.type !== 'thread') return false
    if (chat.rootMessage !== undefined && message.key === chat.rootMessage) return true
    return chat.parent !== undefined
      && message.chat.key === chat.parent
      && chat.ref.rootMessageId !== undefined
      && splitKey(message.key).id === chat.ref.rootMessageId
  }

  private regularGroupRootOf(chatKey: string): string | undefined {
    const chat = this.im.chat?.(chatKey)
    if (chat === undefined) return undefined
    if (chat.ref.type === 'group') return chat.key
    if (chat.ref.type !== 'thread') return undefined
    if (chat.ref.parent?.type === 'topic') return undefined
    const parentKey = this.parentChatKeyOf(chat.key)
    if (parentKey === undefined) return undefined
    const parent = this.im.chat?.(parentKey)
    return parent?.ref.type === 'group' ? parent.key : undefined
  }

  private isSiblingThreadInRegularGroup(homeChatKey: string, candidateChatKey: string): boolean {
    const candidate = this.im.chat?.(candidateChatKey)
    if (candidate?.ref.type !== 'thread') return false
    const homeRoot = this.regularGroupRootOf(homeChatKey)
    if (homeRoot === undefined) return false
    return this.regularGroupRootOf(candidateChatKey) === homeRoot
  }

  private isRoutedReplyAllowed(homeChatKey: string, replyChatKey: string): boolean {
    if (replyChatKey === homeChatKey) return true
    if (this.isDirectChat(homeChatKey) || this.isDirectChat(replyChatKey)) return false
    const homeChat = this.im.chat?.(homeChatKey)
    const homeParentKey = homeChat?.ref.type === 'thread' ? this.parentChatKeyOf(homeChat.key) : undefined
    const homeParent = homeParentKey !== undefined ? this.im.chat?.(homeParentKey) : undefined
    const isTopicWorker = homeChat?.ref.type === 'thread'
      && (homeParent?.ref.type === 'topic' || homeChat.ref.parent?.type === 'topic')
    if (isTopicWorker) return false
    if (this.isSiblingThreadInRegularGroup(homeChatKey, replyChatKey)) return true
    if (homeChat?.ref.type === 'thread' && homeParent?.ref.type === 'group' && replyChatKey === homeParent.key) {
      return true
    }
    const replyChat = this.im.chat?.(replyChatKey)
    if (replyChat?.parent === homeChatKey) return true
    return !this.config.isolateChats
  }

  private resolveRoutedReplyChat(task: ImTaskLike, trigger: ImStoredMessage): ImChatLike | undefined {
    if (this.deliveryCause(task.session, trigger.key)?.kind === 'rule') return undefined
    const homeChatKey = this.im.sessions.get(task.session)?.chat ?? task.chat
    if (this.isMessageInChat(homeChatKey, trigger)) return undefined

    const directKey = this.routedReplyChats.get(`${task.session}\0${trigger.key}`)
    if (directKey !== undefined && directKey !== homeChatKey && this.isRoutedReplyAllowed(homeChatKey, directKey)) {
      const directChat = this.im.chat?.(directKey)
      if (directChat !== undefined) return directChat
    }

    const extras = this.extraChats.get(task.session)
    if (extras === undefined || extras.size === 0) return undefined
    for (const extraKey of extras) {
      const extraChat = this.im.chat?.(extraKey)
      if (
        extraChat?.ref.type === 'thread'
        && this.isMessageInChat(extraKey, trigger)
        && this.isRoutedReplyAllowed(homeChatKey, extraKey)
      ) {
        return extraChat
      }
    }
    if (
      extras.has(trigger.chat.key)
      && trigger.chat.key !== this.parentChatKeyOf(homeChatKey)
      && this.isRoutedReplyAllowed(homeChatKey, trigger.chat.key)
    ) {
      return this.im.chat?.(trigger.chat.key)
    }
    return undefined
  }

  private routedMessageHeader(fromChatKey: string, replyChatKey: string, taskHomeChatKey: string): string {
    const sameTarget = fromChatKey === replyChatKey
    const readHint = sameTarget
      ? `如需用 im_read / im_history 读取这批消息所在的会话历史，请显式传入 chat="${fromChatKey}"。`
      : `如需用 im_read / im_history 读取这批消息所在的原会话记录，请显式传入 chat="${fromChatKey}"。`
    return `<im-routed from-chat="${attr(fromChatKey)}" reply-chat="${attr(replyChatKey)}">`
      + `这批消息由 Router 从会话 ${fromChatKey} 转交给你（并非你最初的默认话题 ${taskHomeChatKey}）。`
      + (this.config.workerOutput === 'none'
        ? `本轮请回复到 reply-chat ${replyChatKey}。当前任务未开启自动输出（output: none）：聊天窗口不会自动看到最终文本，也没有自动过程卡，必须用 im_reply / im_send（或 im_send_file / im_send_card）显式发送到 reply-chat ${replyChatKey}，且不要再把同一份内容写成最终答复。`
        : `本轮请回复到 reply-chat ${replyChatKey}。自动输出开启时，系统会把本轮唯一、完整的最终回复文本自动流式发布到该会话：直接输出最终答复即可，不要再用 im_reply / im_send / im_send_card 向该会话重发同一份答复。若改用显式工具承载完整答复或最终交付物，必须先调用 no_output 关闭自动输出，再只发一次，最终不要再写答复正文。`)
      + readHint
      + '</im-routed>'
  }

  /** Persist an extra routed chat for a task worker (when not isolated, not direct, and not topic-mode). */
  private async recordExtraChat(task: ImTaskLike, chatKey: string): Promise<void> {
    if (chatKey === task.chat) return
    if (this.isDirectChat(task.chat) || this.isDirectChat(chatKey)) return
    const homeChat = this.im.chat?.(task.chat)
    if (homeChat?.ref.type === 'thread') {
      const parentKey = this.parentChatKeyOf(homeChat.key)
      const parentChat = parentKey !== undefined ? this.im.chat?.(parentKey) : undefined
      if (parentChat?.ref.type === 'topic' || homeChat.ref.parent?.type === 'topic') return
      if (parentChat?.ref.type === 'group' && chatKey === parentChat.key) return
    }
    const targetChat = this.im.chat?.(chatKey)
    if (targetChat?.parent === task.chat) return
    const sameRegularGroup = this.isSiblingThreadInRegularGroup(task.chat, chatKey)
    if (this.config.isolateChats && !sameRegularGroup) return

    const existing = this.extraChats.get(task.session)
    if (existing?.has(chatKey)) return
    const { store } = await this.opened
    await this.serial(async () => {
      const set = this.extraChats.get(task.session) ?? new Set<string>()
      if (set.has(chatKey)) return
      set.add(chatKey)
      this.extraChats.set(task.session, set)
      await store.taskChats.put(task.session, { chats: [...set] })
    })
  }

  private candidates(store: DispatchStore, chat: string): Candidate[] {
    const found: Candidate[] = []
    for (const task of this.tasks.list()) {
      if (!this.isDispatchTask(task)) continue
      if (this.im.sessions.get(task.session) === undefined) continue
      if (!this.isChatInWorkerScope(task, chat)) continue
      for (const rule of this.rulesOf(store, task.id)) found.push({ rule, task })
    }
    return found
  }

  private evaluate(engine: RuleEngine, candidates: readonly Candidate[], input: RuleInput): Map<number, RuleOutcome> {
    const outcomes = engine.evaluate(new Map(candidates.map(({ rule }) => [rule.id, rule.match])), input)
    for (const [id, outcome] of outcomes) {
      if (outcome.error === undefined) continue
      const failure = this.failures.get(id)
      this.failures.set(id, { count: (failure?.count ?? 0) + 1, last: outcome.error })
      this.logger.warn('IM route rule #%d failed on message %s and did not match: %s', id, input.id, outcome.error)
    }
    return outcomes
  }

  private isDispatchTask(task: ImTaskLike): boolean {
    if (task.ownerKind === DISPATCHER_OWNER) return true
    if (task.meta?.by === DISPATCHER_OWNER) return true
    const owner = this.im.sessions.get(task.owner)
    if (owner !== undefined) {
      return isRouterKey(owner.key) || owner.owner === DISPATCHER_OWNER
    }
    return task.ownerKind === undefined
  }

  private peek(agent?: AgentLike): Role | undefined {
    try {
      return this.roleOf(agent)
    } catch {
      return undefined
    }
  }

  private roleOf(agent: AgentLike | undefined): Role {
    const record = agent === undefined ? undefined : this.im.sessions.get(agent.session.id)
    if (record === undefined) throw new ImError('ownership', 'Dispatch tools require a session that the IM host serves.')
    if (isRouterKey(record.key) || record.owner === DISPATCHER_OWNER) {
      return { kind: 'dispatcher', record }
    }
    const task = this.tasks.of(record.sessionId)
    if (task !== undefined && this.isDispatchTask(task)) {
      return { kind: 'worker', record, task }
    }
    throw new ImError('access', 'Only a router or a dispatch task worker can do this.')
  }

  private workerOf(caller: AgentLike): { record: ImHostedRecord; task: ImTaskLike } {
    const role = this.roleOf(caller)
    if (role.kind !== 'worker') {
      throw new ImError('access', 'Only a worker of a dispatch task manages its route rules.')
    }
    return role
  }

  private dispatcherOf(caller: AgentLike): { record: ImHostedRecord } {
    const role = this.roleOf(caller)
    if (role.kind !== 'dispatcher') throw new ImError('access', 'Only a chat router starts, steers, and routes tasks.')
    return role
  }

  private taskOf(id: number): ImTaskLike {
    const task = this.tasks.get(id)
    if (task === undefined) throw new ImError('access', `No task #${id} exists.`)
    return task
  }

  private rulesOf(store: DispatchStore, task: number): RouteRule[] {
    return [...store.rules.entries()].map(([, rule]) => rule).filter(rule => rule.task === task)
  }

  private ownedRule(store: DispatchStore, task: ImTaskLike, id: number): RouteRule {
    const rule = store.rules.get(String(id))
    if (rule === undefined || rule.task !== task.id) {
      throw new ImError('access', `Task #${task.id} holds no route rule #${id}.`)
    }
    return rule
  }

  private expression(engine: RuleEngine, match: string): string {
    if (!match.trim()) {
      throw new ImError('capacity', 'A route rule expression must not be empty; omit it to match every message.')
    }
    if (match.length > this.config.maxRuleChars) {
      throw new ImError('capacity', `A route rule expression exceeds ${this.config.maxRuleChars} characters.`)
    }
    const error = engine.check(match)
    if (error !== undefined) throw new ImError('capacity', `The route rule expression does not compile: ${error}`)
    return match
  }

  private note(note: string | undefined): string | undefined {
    if (note !== undefined && note.length > this.config.maxRuleChars) {
      throw new ImError('capacity', `A route rule note exceeds ${this.config.maxRuleChars} characters.`)
    }
    return note?.trim() ? note : undefined
  }

  private describe(rule: RouteRule): string {
    const effect = rule.mode === 'cut'
      ? 'messages it matches go to that task instead of you, even when they mention the bot'
      : 'messages it matches go to that task, and you still receive the ones that address the bot'
    return `route rule #${rule.id} (${rule.mode}): ${rule.match}${rule.note === undefined ? '' : ` — ${rule.note}`}. `
      + `Every admitted message is evaluated against it: ${effect}.`
  }

  private async announce(
    session: string, text: string, summary: string, rule: RouteRule, change: 'added' | 'changed' | 'removed',
  ): Promise<void> {
    try {
      const task = this.tasks.get(rule.task)
      if (task !== undefined) this.hooks.ruleChanged?.(change, this.view(rule, task))
    } catch (error: unknown) {
      this.logger.warn('im-dispatch: a rule observer failed: %s', String(error))
    }
    if (this.im.sessions.get(session) === undefined) return
    try {
      await this.im.sessions.deliver(session, {
        id: `dispatch:rule:${rule.id}:${rule.updatedAt}:${change}`, mode: 'inject', content: [{ type: 'text', text }],
        source: { kind: 'im-dispatch' },
      })
    } catch (error: unknown) {
      this.logger.error('IM route-rule notice "%s" was not delivered; the change stands: %s', summary, error)
    }
  }

  private view(rule: RouteRule, task: ImTaskLike): RouteRuleView {
    const failure = this.failures.get(rule.id)
    return {
      id: rule.id,
      task: task.id,
      match: rule.match,
      mode: rule.mode,
      ...rule.note === undefined ? {} : { note: rule.note },
      ...failure === undefined ? {} : { errors: failure.count, lastError: failure.last },
    }
  }

  private findKnownChat(requested: string, preferredBot: string | undefined): ImChatLike | undefined {
    const trimmed = requested.trim()
    if (!trimmed) return undefined
    const exact = this.im.chat?.(trimmed)
    if (exact !== undefined) return exact
    if (trimmed.includes('|')) return undefined
    if (preferredBot !== undefined) {
      const preferred = this.im.chat?.(`${preferredBot}|${trimmed}`)
      if (preferred !== undefined) return preferred
    }
    let match: ImChatLike | undefined
    for (const key of this.chats.keys()) {
      if (splitKey(key).id !== trimmed) continue
      const live = this.im.chat?.(key)
      if (live === undefined) continue
      if (match !== undefined && match.key !== live.key) return undefined
      match = live
    }
    return match
  }

  private defaultResolveChatFallback(request: ImResolveChatRequestLike): Promise<ImChatLike> {
    if (request.requested === undefined) {
      const chatKey = request.session.chat
      if (chatKey === undefined) {
        return Promise.reject(new ImError('access', 'This session has no default chat.'))
      }
      const chat = this.im.chat?.(chatKey)
      if (chat === undefined) {
        return Promise.reject(new ImError('access', `Chat ${chatKey} is not admitted to IM.`))
      }
      return Promise.resolve(chat)
    }
    const preferredBot = request.session.chat === undefined ? undefined : splitKey(request.session.chat).bot
    const candidate = this.findKnownChat(request.requested, preferredBot)
    if (candidate === undefined) {
      return Promise.reject(new ImError('access', `Unknown chat ${request.requested}.`))
    }
    const allowed = candidate.key === request.session.chat
      || (candidate.parent !== undefined && candidate.parent === request.session.chat)
    if (!allowed) {
      return Promise.reject(new ImError('access', `This session may not access chat ${candidate.key}.`))
    }
    return Promise.resolve(candidate)
  }

  private async resolveTargetChat(
    session: ImHostedRecord,
    kind: ImChatAccessKindLike,
    purpose: string,
    requested: string | undefined,
    trigger: ImStoredMessage | undefined,
  ): Promise<ImChatLike> {
    const req: ImResolveChatRequestLike = {
      session,
      kind,
      purpose,
      ...requested === undefined ? {} : { requested },
      ...trigger === undefined ? {} : { trigger },
    }
    if (this.im.resolveChat !== undefined) {
      return await this.im.resolveChat(req)
    }
    return await this.resolveChat(req, () => this.defaultResolveChatFallback(req))
  }

  private triggerOf(session: string): ImStoredMessage | undefined {
    return this.im.sessions.trigger?.(session)
  }

  private lookup(chat: string, token: string, options: { allowThreadRoot?: boolean } = {}): ImStoredMessage {
    const trimmed = token.trim()
    const numbered = /^#(\d+)$/.exec(trimmed)
    const seq = numbered === null ? undefined : Number(numbered[1])
    const message = seq === undefined
      ? this.im.history.get(trimmed.includes('|')
        ? messageKey(splitKey(trimmed).bot, splitKey(trimmed).id)
        : messageKey(splitKey(chat).bot, trimmed))
      : this.im.history.after(chat, seq - 1, 1).find(candidate => candidate.seq === seq)
    if (message === undefined) {
      throw new ImError('access', `No message ${trimmed} is stored in chat ${chat}.`)
    }
    if (message.chat.key === chat) return message
    if (options.allowThreadRoot) {
      const chatInfo = this.im.chat?.(chat)
      const isRoot = chatInfo?.ref.type === 'thread'
        && (
          (chatInfo.rootMessage !== undefined && message.key === chatInfo.rootMessage)
          || (chatInfo.parent !== undefined && message.chat.key === chatInfo.parent
            && chatInfo.ref.rootMessageId !== undefined && splitKey(message.key).id === chatInfo.ref.rootMessageId)
        )
      if (isRoot) return message
    }
    throw new ImError('access', `No message ${trimmed} is stored in chat ${chat}.`)
  }

  private span(chat: string, range: { from: string; to: string }): ImStoredMessage[] {
    const from = this.lookup(chat, range.from)
    const to = this.lookup(chat, range.to)
    if (to.seq < from.seq) throw new ImError('capacity', 'A message range ends before it starts.')
    const span = this.im.history.after(chat, from.seq - 1, this.config.maxTaskMessages + 1)
      .filter(message => message.seq <= to.seq)
    if (span.length > this.config.maxTaskMessages) {
      throw new ImError('capacity', `That range reaches further than ${this.config.maxTaskMessages} messages; name fewer.`)
    }
    return span
  }

  private handoff(chat: string, all: readonly ImStoredMessage[]): ImStoredMessage[] {
    if (all.length === 0 || this.config.contextMessages === 0) return [...all]
    let earliest = all[0]!
    let latest = all[0]!
    for (const message of all) {
      if (message.seq < earliest.seq) earliest = message
      if (message.seq > latest.seq) latest = message
    }
    const around = [
      ...this.im.history.before(chat, earliest.seq, this.config.contextMessages),
      ...this.im.history.after(chat, latest.seq, this.config.contextMessages),
    ]
    const chatInfo = this.im.chat?.(chat) ?? all[0]?.chat
    const isThreadRoot = (msg: ImStoredMessage): boolean =>
      chatInfo?.ref.type === 'thread'
      && (
        (chatInfo.rootMessage !== undefined && msg.key === chatInfo.rootMessage)
        || (chatInfo.parent !== undefined && msg.chat.key === chatInfo.parent
          && chatInfo.ref.rootMessageId !== undefined && splitKey(msg.key).id === chatInfo.ref.rootMessageId)
      )
    const quoted = all
      .flatMap(message => (message.quote === undefined ? [] : [this.im.history.get(message.quote.key)]))
      .filter((message): message is ImStoredMessage =>
        message !== undefined && (message.chat.key === chat || isThreadRoot(message)))
    const seen = new Set<string>()
    const parentRoots: ImStoredMessage[] = []
    const sameChat: ImStoredMessage[] = []
    for (const message of [...quoted, ...around, ...all]) {
      if (seen.has(message.key)) continue
      seen.add(message.key)
      if (message.chat.key === chat) sameChat.push(message)
      else parentRoots.push(message)
    }
    sameChat.sort((left, right) => left.seq - right.seq)
    return [...parentRoots, ...sameChat]
  }

  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.chain.then(operation)
    this.chain = result.then(() => {}, () => {})
    return result
  }
}
