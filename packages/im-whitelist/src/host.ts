/**
 * Core whitelist, approval workflow, admin management, audit trail, and usage statistics host
 * for `dsh-im-whitelist`.
 *
 * @module dsh-im-whitelist/host
 */
import type { Context } from '@deepseek-ai/cordis'
import { h, type Bot, type ButtonEvent, type ChatRef, type Element, type MessageHandle, type Session } from '@deepseek-ai/cordis-plugin-im-core'
import {
  ImError,
  type ImActivity, type ImActivityChange, type ImApi, type ImButtonEvent, type ImChat, type ImChatKey,
  type ImMessage, type ImMessageEvent, type ImOutcome, type ImPublishContext, type ImPublishResult,
  type ImResolveChatRequest, type ImSessionRecord,
} from '@deepseek-ai/dsh-im'
import {
  WHITELIST_CARD_MARKERS, actorText, buildApprovalCard, buildApprovedNoticeCard,
  buildPendingNoticeCard, buildRejectedNoticeCard, buildRevokedNoticeCard,
  buildUnwhitelistedNoticeCard, parseWhitelistButtonId, pureDisplayName,
} from './cards.ts'
import { normalizeChatKey, normalizeUserId, splitKey, type Config } from './config.ts'
import {
  auditKey, createWhitelistDomain, shanghaiDayKey, type ActorRef, type AdminRecord,
  type ApprovalRequestRecord, type AuditAction, type AuditEntry, type CardLocation,
  type ChatUsageStats, type ImWhitelistDomain, type WhitelistChatType, type WhitelistEntry,
  type WhitelistGlobalState,
} from './domain.ts'
import type {
  PanelAdminItem, PanelApprovalRequest, PanelAuditEntry, PanelChatSession,
  PanelChatSessionsResponse, PanelChatStats, PanelKnownChatCandidate, PanelUserCandidate,
  PanelUserCandidatesResponse, PanelWhitelistItem, PanelWhitelistOverview,
} from './panel-types.ts'
import type { DispatchServiceLike, ImAuthLike, ImPagesLike, ImTasksLike, ImUserNamesLike } from './types.ts'

const MAX_NOTICE_CARDS_PER_REQUEST = 5
const MAX_AUDIT_ENTRIES = 2000
const MAX_RECENT_USERS_PER_CHAT = 200
const MAX_DAILY_BUCKETS = 30
const MAX_SEEN_BUTTON_KEYS = 2000
const CHAT_LOOKUP_TIMEOUT_MS = 1500
const MEMBERS_LOOKUP_TIMEOUT_MS = 4000
const MESSAGE_STATS_FLUSH_INTERVAL_MS = 5000

interface ChatCapableBot {
  getChat?(chat: ChatRef): Promise<{ name?: string; chat_mode?: string }>
  api?: {
    getChat?(chatId: string, query?: Record<string, unknown>, signal?: AbortSignal): Promise<{ name?: string; chat_mode?: string }>
  }
}

function asChatType(raw: string | undefined): WhitelistChatType {
  if (raw === 'direct' || raw === 'p2p' || raw === 'private') return 'direct'
  if (raw === 'topic') return 'topic'
  if (raw === 'group') return 'group'
  return 'unknown'
}

function toCoreChatType(type: WhitelistChatType): 'direct' | 'group' | 'topic' {
  if (type === 'direct') return 'direct'
  if (type === 'topic') return 'topic'
  return 'group'
}

function normalizeBaseUrl(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim()
  if (!trimmed) return undefined
  return trimmed.replace(/\/+$/, '')
}

async function raceTimeout<T>(promise: Promise<T>, timeoutMs: number, onTimeout?: () => void): Promise<T> {
  void promise.catch(() => {})
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          onTimeout?.()
          reject(new Error(`timed out after ${String(timeoutMs)} ms`))
        }, timeoutMs)
        timer.unref?.()
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

function emptyStats(chatKey: string, now: number): ChatUsageStats {
  return {
    chatKey,
    totalMessages: 0,
    addressedTriggers: 0,
    blockedTriggers: 0,
    turnsCompleted: 0,
    turnsErrored: 0,
    recentUsers: [],
    daily: {},
    updatedAt: now,
  }
}

function pruneDaily(daily: Record<string, { messages: number; triggers: number; turns: number }>): void {
  const keys = Object.keys(daily).sort()
  while (keys.length > MAX_DAILY_BUCKETS) {
    const oldest = keys.shift()
    if (oldest !== undefined) delete daily[oldest]
  }
}

export interface WhitelistHostOptions {
  ctx: Context
  im: ImApi
  config: Config
  now?: () => number
}

/** Single-process owner of chat/DM whitelist, approval cards, admins, audit log, and usage stats. */
export class ImWhitelistHost {
  readonly ctx: Context
  readonly im: ImApi
  readonly config: Config
  private readonly now: () => number

  private domain: ImWhitelistDomain | undefined
  private globalState: WhitelistGlobalState = { nextRequestId: 1, nextAuditId: 1, seededChats: [] }
  private readonly opened: Promise<void>
  private resolveOpened!: () => void
  private rejectOpened!: (error: unknown) => void
  private disposed = false

  private readonly whitelist = new Map<string, WhitelistEntry>()
  private readonly admins = new Map<string, AdminRecord>()
  private readonly requests = new Map<number, ApprovalRequestRecord>()
  private readonly audit: AuditEntry[] = []
  private readonly stats = new Map<string, ChatUsageStats>()

  /** Cached display names of chats and users observed at runtime (in addition to durable records). */
  private readonly knownChatNames = new Map<string, { name: string; type: WhitelistChatType }>()
  private readonly knownUsers = new Map<string, string>()

  /** Latest un-submitted refusal notice cards sent per chat (so clicking Apply edits them in place). */
  private readonly latestNoticeByChat = new Map<string, CardLocation>()
  /** Message keys of our own refusal/notice cards (so quoting a refusal card without @ doesn't loop). */
  private readonly ownNoticeMessageKeys = new Set<string>()
  /** Last refusal card timestamp per chat for cooldown throttling. */
  private readonly lastNoticeAt = new Map<string, number>()

  /** Button click dedupe across `im/button` and `interaction/button`. */
  private readonly seenRawButtons = new WeakSet<object>()
  private readonly seenButtonKeys = new Set<string>()

  /** Per-chat mutation serialization & global durable write chain. */
  private readonly chatChains = new Map<string, Promise<unknown>>()
  private writeChain: Promise<void> = Promise.resolve()
  private readonly statsFlushAt = new Map<string, number>()
  private readonly dirtyStats = new Set<string>()
  private statsTimer: ReturnType<typeof setInterval> | undefined

  private readonly disposers: Array<() => void> = []

  constructor(options: WhitelistHostOptions) {
    this.ctx = options.ctx
    this.im = options.im
    this.config = options.config
    this.now = options.now ?? (() => Date.now())
    this.opened = new Promise<void>((resolve, reject) => {
      this.resolveOpened = resolve
      this.rejectOpened = reject
    })
    this.opened.catch(() => {})
  }

  private get logger() {
    return this.ctx.logger('im-whitelist')
  }

  private pages(): ImPagesLike | undefined {
    return this.ctx.get('imPages') as ImPagesLike | undefined
  }

  private resolvePageBaseUrl(): string | undefined {
    return normalizeBaseUrl(this.config.pageBaseUrl) ?? normalizeBaseUrl(this.pages()?.baseUrl)
  }

  private dispatch(): DispatchServiceLike | undefined {
    return this.ctx.get('imDispatch') as DispatchServiceLike | undefined
  }

  private tasks(): ImTasksLike | undefined {
    return this.ctx.get('imTasks') as ImTasksLike | undefined
  }

  private auth(): ImAuthLike | undefined {
    return this.ctx.get('imAuth') as ImAuthLike | undefined
  }

  private userNames(): ImUserNamesLike | undefined {
    return this.ctx.get('imUserNames') as ImUserNamesLike | undefined
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Lifecycle

  async open(): Promise<void> {
    try {
      const domainName = this.config.storageDomain.trim() || 'im_whitelist'
      const domain = await this.ctx.storageDomain.open(createWhitelistDomain(domainName))
      this.domain = domain

      const loadedGlobal = domain.global.get()
      this.globalState = {
        nextRequestId: Math.max(1, loadedGlobal.nextRequestId || 1),
        nextAuditId: Math.max(1, loadedGlobal.nextAuditId || 1),
        seededChats: [...(loadedGlobal.seededChats ?? [])],
      }

      for (const [, entry] of domain.table('whitelist').entries()) {
        this.whitelist.set(entry.chatKey, entry)
        if (entry.name) this.knownChatNames.set(entry.chatKey, { name: entry.name, type: entry.chatType })
      }
      for (const [, admin] of domain.table('admins').entries()) {
        this.admins.set(admin.userId, admin)
        if (admin.name) this.knownUsers.set(admin.userId, admin.name)
      }
      for (const [, req] of domain.table('requests').entries()) {
        this.requests.set(req.id, req)
        if (req.id >= this.globalState.nextRequestId) this.globalState.nextRequestId = req.id + 1
        if (req.chatName) this.knownChatNames.set(req.chatKey, { name: req.chatName, type: req.chatType })
        if (req.applicant.id && req.applicant.name) this.knownUsers.set(req.applicant.id, req.applicant.name)
        if (req.decidedBy?.id && req.decidedBy.name) this.knownUsers.set(req.decidedBy.id, req.decidedBy.name)
        if (req.revokedBy?.id && req.revokedBy.name) this.knownUsers.set(req.revokedBy.id, req.revokedBy.name)
      }
      const audits: AuditEntry[] = []
      for (const [, item] of domain.table('audit').entries()) {
        audits.push(item)
        if (item.id >= this.globalState.nextAuditId) this.globalState.nextAuditId = item.id + 1
      }
      audits.sort((a, b) => a.id - b.id)
      this.audit.push(...audits)

      for (const [, st] of domain.table('stats').entries()) {
        this.stats.set(st.chatKey, st)
      }

      await this.seedConfigAdmins()
      await this.ensureDefaultWhitelistSeeded()
      this.wireRuntime()

      this.statsTimer = setInterval(() => {
        void this.flushDirtyStats()
      }, MESSAGE_STATS_FLUSH_INTERVAL_MS)
      this.statsTimer.unref?.()

      this.resolveOpened()
      this.logger.info(
        'im-whitelist: ready (enabled=%s, whitelisted=%d, pending=%d, admins=%d, approvalChat=%s)',
        String(this.config.enabled),
        this.whitelist.size,
        this.pendingRequestCount(),
        this.admins.size,
        this.config.approvalChat || '(unset)',
      )
    } catch (error) {
      this.rejectOpened(error)
      throw error
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    clearInterval(this.statsTimer)
    this.statsTimer = undefined
    while (this.disposers.length > 0) {
      this.disposers.pop()?.()
    }
    await this.flushDirtyStats().catch(() => {})
    await Promise.allSettled([...this.chatChains.values()])
    await this.writeChain.catch(() => {})
    const domain = this.domain
    this.domain = undefined
    await domain?.close()
  }

  private wireRuntime(): void {
    this.disposers.push(
      this.ctx.on('im/button', (event: ImButtonEvent) => {
        void this.handleImButton(event).catch((err: unknown) => {
          this.logger.warn('im-whitelist: im/button handler failed: %s', String(err))
        })
      }),
      this.ctx.on('interaction/button', (session: Session) => {
        if (session.button !== undefined) {
          void this.handleRawButton(session.button).catch((err: unknown) => {
            this.logger.warn('im-whitelist: interaction/button handler failed: %s', String(err))
          })
        }
      }),
      this.ctx.on('im/activity', (activity: ImActivity, change: ImActivityChange) => {
        this.onActivity(activity, change)
      }),
      this.ctx.on('im/resolve-chat', async (request: ImResolveChatRequest, next: () => Promise<ImChat>) => {
        return await this.handleResolveChat(request, next)
      }, { prepend: true }),
      this.ctx.on('im/publish', async (req: ImPublishContext, next: () => Promise<ImPublishResult>) => {
        return await this.handlePublish(req, next)
      }, { prepend: true }),
    )

    this.ctx.inject(['imDispatch'], (scoped) => {
      const service = scoped.get('imDispatch') as DispatchServiceLike | undefined
      if (service?.ephemeral !== undefined) {
        const off = service.ephemeral((text: string) => WHITELIST_CARD_MARKERS.some(marker => text.includes(marker)))
        scoped.effect(() => off, 'im-whitelist: ephemeral markers')
      }
    })
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Identity & seeding helpers

  /** Resolve the active bot ID (config.botId → first mounted lark bot → any mounted bot). */
  resolveDefaultBotId(): string | undefined {
    const configured = this.config.botId.trim()
    if (configured) return configured
    const bots = this.im.status?.().bots ?? []
    const lark = bots.find(b => b.id.startsWith('lark:'))
    if (lark) return lark.id
    return bots[0]?.id
  }

  /** Resolve canonical `botId|chatId` of the configured approval chat (approval chat). */
  resolveApprovalChat(preferredBotId?: string): { chatKey: string; botId: string; chatId: string } | undefined {
    const botId = preferredBotId || this.resolveDefaultBotId()
    return normalizeChatKey(this.config.approvalChat, botId)
  }

  private resolveBotById(botId: string): Bot | undefined {
    try {
      return this.im.bot(`${botId}|_` as ImChatKey)
    } catch {
      const bots = (this.ctx as unknown as { bots?: readonly Bot[] }).bots ?? []
      return bots.find(b => b.id === botId)
    }
  }

  private async seedConfigAdmins(): Promise<void> {
    const now = this.now()
    for (const raw of this.config.admins) {
      const userId = normalizeUserId(raw)
      if (!userId || this.admins.has(userId)) continue
      const record: AdminRecord = {
        userId,
        source: 'config',
        addedBy: 'config',
        addedAt: now,
      }
      this.admins.set(userId, record)
      await this.persistAdmin(record)
    }
  }

  /**
   * Seed `config.defaultAllowedChats` once per canonical `chatKey`.
   * Tracked in `globalState.seededChats` so an explicitly revoked default chat is never re-added on restart.
   */
  async ensureDefaultWhitelistSeeded(observedBotId?: string): Promise<void> {
    if (this.config.defaultAllowedChats.length === 0) return
    const fallbackBot = observedBotId || this.resolveDefaultBotId()
    if (!fallbackBot) return

    const seeded = new Set(this.globalState.seededChats)
    let globalChanged = false
    const now = this.now()

    for (const raw of this.config.defaultAllowedChats) {
      const norm = normalizeChatKey(raw, fallbackBot)
      if (!norm) continue
      if (seeded.has(norm.chatKey)) continue
      seeded.add(norm.chatKey)
      globalChanged = true
      if (this.whitelist.has(norm.chatKey)) continue

      const info = this.dispatch()?.chatInfo?.(norm.chatKey)
      const knownImChat = this.im.chat?.(norm.chatKey as ImChatKey)
      const chatType = asChatType(info?.type ?? knownImChat?.ref.type)
      const name = info?.name?.trim()
        || knownImChat?.ref.name?.trim()
        || (norm.chatId === splitKey(this.config.approvalChat).id ? this.config.approvalChatName : undefined)

      const entry: WhitelistEntry = {
        chatKey: norm.chatKey,
        botId: norm.botId,
        chatId: norm.chatId,
        chatType: chatType === 'unknown' ? 'group' : chatType,
        ...name ? { name } : {},
        source: 'default',
        addedBy: { id: 'system', name: '默认配置', kind: 'system' },
        addedAt: now,
        note: '初始默认白名单',
        updatedAt: now,
      }
      this.whitelist.set(entry.chatKey, entry)
      if (entry.name) this.knownChatNames.set(entry.chatKey, { name: entry.name, type: entry.chatType })
      await this.persistWhitelistEntry(entry)
    }

    if (globalChanged) {
      this.globalState.seededChats = [...seeded]
      await this.persistGlobalState()
    }
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Public queries

  isWhitelisted(chatKey: string): boolean {
    if (this.whitelist.has(chatKey)) return true
    // Also tolerate bare chatId queries by checking suffix match against current default bot.
    const fallback = this.resolveDefaultBotId()
    if (fallback && !chatKey.includes('|')) {
      return this.whitelist.has(`${fallback}|${chatKey}`)
    }
    return false
  }

  /**
   * Whether `chat` is allowed by the whitelist, tracing child thread chats up to their enclosing parent chat.
   * A whitelisted group automatically covers all its child thread chats; an un-whitelisted group blocks them.
   */
  isChatAllowed(chat: ImChat | ImChatKey): boolean {
    if (typeof chat === 'string') {
      if (this.isWhitelisted(chat)) return true
      const info = this.im.chat?.(chat)
      return info?.parent !== undefined && this.isWhitelisted(info.parent)
    }
    if (this.isWhitelisted(chat.key)) return true
    const parent = chat.parent ?? this.im.chat?.(chat.key)?.parent
    return parent !== undefined && this.isWhitelisted(parent)
  }

  /** Enclosing chat key for stats/session/approval aggregation (parent chat for thread chats, else `chatKey`). */
  private enclosingChatKey(chatKey: ImChatKey): string {
    return this.im.chat?.(chatKey)?.parent ?? chatKey
  }

  isAdmin(userId: string): boolean {
    const id = normalizeUserId(userId)
    return id.length > 0 && this.admins.has(id)
  }

  pendingRequestCount(): number {
    let count = 0
    for (const req of this.requests.values()) {
      if (req.status === 'pending') count++
    }
    return count
  }

  listWhitelist(): WhitelistEntry[] {
    return [...this.whitelist.values()].sort((a, b) => (b.addedAt - a.addedAt) || a.chatKey.localeCompare(b.chatKey))
  }

  listAdmins(): AdminRecord[] {
    return [...this.admins.values()].sort((a, b) => (a.addedAt - b.addedAt) || a.userId.localeCompare(b.userId))
  }

  listRequests(): ApprovalRequestRecord[] {
    return [...this.requests.values()].sort((a, b) => (b.requestedAt - a.requestedAt) || (b.id - a.id))
  }

  listAudit(limit = 200): AuditEntry[] {
    return this.audit.slice(-limit).reverse()
  }

  private findPendingRequest(chatKey: string): ApprovalRequestRecord | undefined {
    for (const req of this.requests.values()) {
      if (req.chatKey === chatKey && req.status === 'pending') return req
    }
    return undefined
  }

  private findLatestRequest(chatKey: string): ApprovalRequestRecord | undefined {
    let latest: ApprovalRequestRecord | undefined
    for (const req of this.requests.values()) {
      if (req.chatKey !== chatKey) continue
      if (latest === undefined || req.id > latest.id) latest = req
    }
    return latest
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Message gate (`im/message`) & outbound gates (`im/resolve-chat` + `im/publish`)

  async handleMessage(event: ImMessageEvent, next: () => Promise<ImOutcome>): Promise<ImOutcome> {
    await this.opened
    const { message } = event
    if (message.sender.self) return await next()

    const botId = message.chat.bot || splitKey(message.chat.key).bot
    await this.ensureDefaultWhitelistSeeded(botId)

    // Normalize Thread Chats to their enclosing parent chat so approval, refusal cards, and stats operate on the group.
    const parentKey = message.chat.parent
    const parentChat = parentKey !== undefined ? this.im.chat?.(parentKey) : undefined
    const targetChatKey = parentKey ?? message.chat.key
    const targetChatId = parentChat?.ref.id
      ?? (parentKey !== undefined ? splitKey(parentKey).id : message.chat.ref.id)
    const targetChatType = parentKey !== undefined
      ? asChatType(parentChat?.ref.type ?? message.chat.ref.parent?.type ?? 'group')
      : asChatType(message.chat.ref.type)
    const targetRefName = parentKey !== undefined
      ? (parentChat?.ref.name ?? message.chat.ref.parent?.name)
      : message.chat.ref.name

    // Passively learn user & chat display names.
    const senderPure = this.learnUserName(botId, message.sender.id, message.sender.name)
    const passiveChatName = this.learnChatName(targetChatKey, targetChatType, targetRefName, senderPure)
    if (passiveChatName !== undefined) {
      const existingEntry = this.whitelist.get(targetChatKey)
      if (existingEntry !== undefined && (existingEntry.name !== passiveChatName || existingEntry.chatType === 'unknown')) {
        existingEntry.name = passiveChatName
        if (existingEntry.chatType === 'unknown') existingEntry.chatType = targetChatType
        existingEntry.updatedAt = this.now()
        this.queueWrite(d => d.table('whitelist').put(targetChatKey, existingEntry))
      }
    }

    const triggered = this.isMessageTriggered(message)

    if (!this.config.enabled) {
      if (this.isChatAllowed(message.chat)) {
        this.recordWhitelistedMessage(targetChatKey, triggered, message.sender.id)
      }
      return await next()
    }

    if (this.isChatAllowed(message.chat)) {
      this.recordWhitelistedMessage(targetChatKey, triggered, message.sender.id)
      return await next()
    }

    // Non-whitelisted chat: silently drop unaddressed ambient messages so routers/rules/threads never wake.
    if (!triggered) {
      return { kind: 'handled', by: 'im-whitelist' }
    }

    // Non-whitelisted chat WAS triggered (group @bot / reply to bot, or DM): send status/request card.
    this.recordBlockedTrigger(targetChatKey, message.sender.id)

    const now = this.now()
    const lastSent = this.lastNoticeAt.get(targetChatKey) ?? 0
    if (this.config.noticeCooldownMs > 0 && now - lastSent < this.config.noticeCooldownMs) {
      return { kind: 'handled', by: 'im-whitelist' }
    }
    this.lastNoticeAt.set(targetChatKey, now)

    let resolvedSenderName = senderPure
    if (resolvedSenderName === undefined && message.sender.id && this.userNames()?.resolve !== undefined) {
      try {
        const lookedUp = await this.userNames()!.resolve!(botId, message.sender.id, {
          chatKey: targetChatKey,
          chatType: parentChat?.ref.type ?? message.chat.ref.parent?.type ?? message.chat.ref.type,
          allowLive: true,
          timeoutMs: 1200,
        })
        resolvedSenderName = this.learnUserName(botId, message.sender.id, lookedUp)
      } catch {
        // Non-fatal: fall back to sender open_id.
      }
    }

    const chatName = await this.resolveChatName(targetChatKey, botId, targetChatId, targetChatType, resolvedSenderName)
    const pending = this.findPendingRequest(targetChatKey)
    let card: Element<'message'>
    if (pending !== undefined) {
      if (chatName && pending.chatName !== chatName) {
        pending.chatName = chatName
        pending.updatedAt = now
        this.queueWrite(d => d.table('requests').put(String(pending.id), pending))
      }
      card = buildPendingNoticeCard(
        {
          agentName: this.config.agentName,
          approvalChatName: this.config.approvalChatName,
          noticeDescription: this.config.noticeDescription,
        },
        pending,
      )
    } else {
      const prev = this.findLatestRequest(targetChatKey)
      const previousStatus = prev?.status === 'rejected' || prev?.status === 'revoked' ? prev.status : undefined
      card = buildUnwhitelistedNoticeCard({
        agentName: this.config.agentName,
        approvalChatName: this.config.approvalChatName,
        noticeDescription: this.config.noticeDescription,
        chatKey: targetChatKey,
        chatId: targetChatId,
        chatType: targetChatType,
        ...chatName ? { chatName } : {},
        ...previousStatus ? { previousStatus } : {},
      })
    }

    try {
      const sent = await event.reply(card, { operationId: `im-whitelist:notice:${message.key}` })
      const sentKey = sent.message?.key
      const sentMsgId = sent.handle?.parts?.[0]?.id ?? (sentKey ? splitKey(sentKey).id : undefined)
      if (sentKey) {
        this.markOwnNotice(sentKey)
        this.dispatch()?.markEphemeral?.(sentKey)
      }
      if (sentMsgId) {
        const loc: CardLocation = {
          botId,
          chatKey: message.chat.key,
          chatId: message.chat.ref.id,
          chatType: targetChatType,
          messageId: sentMsgId,
          sentAt: now,
        }
        this.latestNoticeByChat.set(targetChatKey, loc)
        if (pending !== undefined) {
          this.appendNoticeCard(pending, loc)
          await this.persistRequest(pending)
        }
      }
    } catch (error) {
      this.logger.warn('im-whitelist: failed to send refusal card to %s: %s', message.chat.key, String(error))
    }

    return { kind: 'handled', by: 'im-whitelist' }
  }

  async handleResolveChat(request: ImResolveChatRequest, next: () => Promise<ImChat>): Promise<ImChat> {
    const resolved = await next()
    if (!this.config.enabled || !this.config.blockSessionSend || request.kind === 'read') {
      return resolved
    }
    await this.opened
    const botId = resolved.bot || splitKey(resolved.key).bot
    await this.ensureDefaultWhitelistSeeded(botId)
    if (!this.isChatAllowed(resolved)) {
      throw new ImError('access', `会话 ${resolved.key} 不在 ${this.config.agentName} 白名单内`)
    }
    return resolved
  }

  async handlePublish(req: ImPublishContext, next: () => Promise<ImPublishResult>): Promise<ImPublishResult> {
    if (!this.config.enabled || !this.config.blockSessionSend) {
      return await next()
    }
    // Session-less publications (such as our own whitelist cards and system notices) are always permitted.
    if (req.options.session === undefined) {
      return await next()
    }
    await this.opened
    const botId = req.chatInfo.bot || splitKey(req.chat).bot
    await this.ensureDefaultWhitelistSeeded(botId)
    if (!this.isChatAllowed(req.chatInfo)) {
      return {
        status: 'failed',
        dropped: true,
        error: `会话 ${req.chat} 不在 ${this.config.agentName} 白名单内`,
      }
    }
    return await next()
  }

  private isMessageTriggered(message: ImMessage): boolean {
    if (message.chat.ref.type === 'direct') return true
    if (message.addressed) return true
    if (message.quote === undefined) return false
    // Avoid infinite loops if someone replies to our own refusal notice card without @bot.
    if (this.ownNoticeMessageKeys.has(message.quote.key)) return false
    const stored = this.im.history.get(message.quote.key)
    if (stored !== undefined) return stored.sender.self
    if (message.quote.sender !== undefined) {
      const bot = this.resolveBotById(message.chat.bot || splitKey(message.chat.key).bot)
      if (bot?.selfId && message.quote.sender.id === bot.selfId) return true
    }
    return false
  }

  private markOwnNotice(messageKey: string): void {
    if (this.ownNoticeMessageKeys.size >= 1000) {
      const oldest = this.ownNoticeMessageKeys.values().next().value
      if (oldest !== undefined) this.ownNoticeMessageKeys.delete(oldest)
    }
    this.ownNoticeMessageKeys.add(messageKey)
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Card button handlers (`im/button` + `interaction/button`)

  private markSeenButton(raw: object | undefined, fallbackKey: string): boolean {
    if (raw !== undefined) {
      if (this.seenRawButtons.has(raw)) return false
      this.seenRawButtons.add(raw)
    }
    if (this.seenButtonKeys.has(fallbackKey)) return false
    if (this.seenButtonKeys.size >= MAX_SEEN_BUTTON_KEYS) {
      const oldest = this.seenButtonKeys.values().next().value
      if (oldest !== undefined) this.seenButtonKeys.delete(oldest)
    }
    this.seenButtonKeys.add(fallbackKey)
    return true
  }

  private isOwnButtonId(id: string): boolean {
    return parseWhitelistButtonId(id) !== undefined
  }

  private async handleRawButton(button: ButtonEvent): Promise<void> {
    if (!this.isOwnButtonId(button.id)) return
    const key = `${button.bot.id}:${button.message?.id ?? ''}:${button.id}:${button.user.id}:${String(button.time)}`
    if (!this.markSeenButton(button, key)) return
    await this.dispatchButton({
      buttonId: button.id,
      botId: button.bot.id,
      chatId: button.chat.id,
      chatType: asChatType(button.chat.type),
      messageId: button.message?.id,
      userId: button.user.id,
      userName: button.user.name,
      respond: button.respond,
    })
  }

  private async handleImButton(event: ImButtonEvent): Promise<void> {
    if (!this.isOwnButtonId(event.id)) return
    const msgId = event.raw?.message?.id ?? (event.message ? splitKey(event.message.key).id : '')
    const key = `${event.bot.id}:${msgId}:${event.id}:${event.user.id}:${String(event.time)}`
    if (!this.markSeenButton(event.raw, key)) return
    await this.dispatchButton({
      buttonId: event.id,
      botId: event.bot.id,
      chatId: event.chat.ref.id,
      chatType: asChatType(event.chat.ref.type),
      messageId: msgId || undefined,
      userId: event.user.id,
      userName: event.user.name,
      respond: event.raw?.respond,
    })
  }

  private async dispatchButton(click: {
    buttonId: string
    botId: string
    chatId: string
    chatType: WhitelistChatType
    messageId?: string
    userId: string
    userName?: string
    respond?: ButtonEvent['respond']
  }): Promise<void> {
    await this.opened
    await this.ensureDefaultWhitelistSeeded(click.botId)

    const respondToast = async (type: 'info' | 'success' | 'warning' | 'error', content: string): Promise<void> => {
      try {
        await click.respond?.({ toast: { type, content } })
      } catch (error) {
        this.logger.warn('im-whitelist: button respond failed: %s', String(error))
      }
    }

    const actor = this.buildUserActor(click.botId, click.userId, click.userName)
    const parsed = parseWhitelistButtonId(click.buttonId)
    if (parsed === undefined) return

    if (parsed.action === 'apply') {
      const rawNorm = normalizeChatKey(parsed.payload, click.botId)
      if (!rawNorm) {
        await respondToast('error', '无法识别当前会话标识，请重新 @机器人 触发')
        return
      }
      const rawImChat = this.im.chat?.(rawNorm.chatKey as ImChatKey)
      const norm = (rawImChat?.parent !== undefined ? normalizeChatKey(rawImChat.parent, click.botId) : undefined) ?? rawNorm
      const targetImChat = this.im.chat?.(norm.chatKey as ImChatKey)
      const targetChatType: WhitelistChatType = click.chatType !== 'unknown' && norm.chatId === click.chatId
        ? click.chatType
        : asChatType(targetImChat?.ref.type ?? rawImChat?.ref.parent?.type ?? this.knownChatNames.get(norm.chatKey)?.type ?? 'group')
      await this.handleApplyClick(norm, targetChatType, click.chatId, click.messageId, actor, respondToast)
      return
    }

    if (parsed.action === 'approve') {
      await this.handleDecisionClick('approve', Number(parsed.payload), actor, respondToast)
      return
    }

    if (parsed.action === 'reject') {
      await this.handleDecisionClick('reject', Number(parsed.payload), actor, respondToast)
      return
    }

    await this.handleRevokeClick(Number(parsed.payload), actor, respondToast)
  }

  private async handleApplyClick(
    target: { chatKey: string; botId: string; chatId: string },
    targetChatType: WhitelistChatType,
    clickedChatId: string,
    clickedMessageId: string | undefined,
    applicant: ActorRef,
    respondToast: (type: 'info' | 'success' | 'warning' | 'error', content: string) => Promise<void>,
  ): Promise<void> {
    const approvalTarget = this.resolveApprovalChat(target.botId)
    if (approvalTarget === undefined) {
      await respondToast('error', `未配置审批群（${this.config.approvalChatName}），请联系管理员在后台添加白名单`)
      return
    }

    await this.serialChat(target.chatKey, async () => {
      const clickedLoc: CardLocation | undefined = clickedMessageId
        ? {
            botId: target.botId,
            chatKey: `${target.botId}|${clickedChatId}`,
            chatId: clickedChatId,
            chatType: targetChatType,
            messageId: clickedMessageId,
          }
        : undefined

      if (this.whitelist.has(target.chatKey)) {
        await respondToast('info', '当前会话已在白名单内，可以直接使用了')
        if (clickedLoc) {
          const entry = this.whitelist.get(target.chatKey)!
          const fakeReq: ApprovalRequestRecord = {
            id: entry.requestId ?? 0,
            chatKey: entry.chatKey,
            botId: entry.botId,
            chatId: entry.chatId,
            chatType: entry.chatType,
            ...entry.name ? { chatName: entry.name } : {},
            applicant,
            requestedAt: entry.addedAt,
            status: 'approved',
            noticeCards: [clickedLoc],
            decidedBy: entry.addedBy,
            decidedAt: entry.addedAt,
            updatedAt: entry.updatedAt,
          }
          void this.editCard(clickedLoc, buildApprovedNoticeCard({ agentName: this.config.agentName }, fakeReq))
        }
        return
      }

      const existingPending = this.findPendingRequest(target.chatKey)
      if (existingPending !== undefined) {
        if (clickedLoc) {
          this.appendNoticeCard(existingPending, clickedLoc)
          await this.persistRequest(existingPending)
          void this.editCard(
            clickedLoc,
            buildPendingNoticeCard(
              {
                agentName: this.config.agentName,
                approvalChatName: this.config.approvalChatName,
                noticeDescription: this.config.noticeDescription,
              },
              existingPending,
            ),
          )
        }
        await respondToast('info', `已有待审批申请（#${String(existingPending.id)}），请等待管理员审批`)
        return
      }

      const cachedName = this.cachedChatName(target.chatKey, targetChatType, applicant.name)
      const chatName = cachedName ?? await this.resolveChatName(
        target.chatKey,
        target.botId,
        target.chatId,
        targetChatType,
        applicant.name,
        800,
      )

      const now = this.now()
      const reqId = this.globalState.nextRequestId++
      const noticeCards: CardLocation[] = []
      const remembered = this.latestNoticeByChat.get(target.chatKey)
      if (remembered) noticeCards.push(remembered)
      if (clickedLoc && !noticeCards.some(c => c.messageId === clickedLoc.messageId)) {
        noticeCards.push(clickedLoc)
      }

      const req: ApprovalRequestRecord = {
        id: reqId,
        chatKey: target.chatKey,
        botId: target.botId,
        chatId: target.chatId,
        chatType: targetChatType,
        ...chatName ? { chatName } : {},
        applicant,
        requestedAt: now,
        status: 'pending',
        noticeCards,
        updatedAt: now,
      }

      // Send approval card to approval chat BEFORE persisting pending status so a send failure doesn't strand the chat.
      const approvalCard = buildApprovalCard(this.config.agentName, req)
      let approvalLoc: CardLocation | undefined
      try {
        approvalLoc = await this.sendCardToChat(approvalTarget.chatKey, approvalTarget.botId, approvalTarget.chatId, 'group', approvalCard)
      } catch (error) {
        this.logger.warn('im-whitelist: failed to send approval card #%d to %s: %s', reqId, approvalTarget.chatKey, String(error))
        await respondToast('error', `发送到「${this.config.approvalChatName}」失败，请稍后重试或联系管理员`)
        return
      }

      if (approvalLoc) req.approvalCard = approvalLoc
      this.requests.set(req.id, req)
      await this.persistGlobalState()
      await this.persistRequest(req)
      await this.appendAudit({
        action: 'request',
        chatKey: req.chatKey,
        chatId: req.chatId,
        ...req.chatName ? { chatName: req.chatName } : {},
        chatType: req.chatType,
        requestId: req.id,
        applicant: req.applicant,
        actor: req.applicant,
      })

      await respondToast('success', `已提交白名单申请（#${String(req.id)}）至「${this.config.approvalChatName}」`)

      // Edit the requesting chat's notice card(s) in place to "申请中，待通过" after callback ACK.
      const pendingNotice = buildPendingNoticeCard(
        {
          agentName: this.config.agentName,
          approvalChatName: this.config.approvalChatName,
          noticeDescription: this.config.noticeDescription,
        },
        req,
      )
      for (const loc of req.noticeCards) {
        void this.editCard(loc, pendingNotice)
      }
    })
  }

  private async handleDecisionClick(
    decision: 'approve' | 'reject',
    reqId: number,
    actor: ActorRef,
    respondToast: (type: 'info' | 'success' | 'warning' | 'error', content: string) => Promise<void>,
  ): Promise<void> {
    if (!this.isAdmin(actor.id)) {
      await respondToast('error', '仅管理员可审批白名单申请，请在后台添加管理员后操作')
      return
    }
    if (!Number.isInteger(reqId) || reqId <= 0) {
      await respondToast('error', '无效的申请单号')
      return
    }
    const existing = this.requests.get(reqId)
    if (existing === undefined) {
      await respondToast('error', `未找到申请单 #${String(reqId)}`)
      return
    }

    const result = decision === 'approve'
      ? await this.approveRequestInternal(reqId, actor)
      : await this.rejectRequestInternal(reqId, actor)

    await respondToast(result.toastType, result.message)
  }

  private async handleRevokeClick(
    reqId: number,
    actor: ActorRef,
    respondToast: (type: 'info' | 'success' | 'warning' | 'error', content: string) => Promise<void>,
  ): Promise<void> {
    if (!this.isAdmin(actor.id)) {
      await respondToast('error', '仅管理员可撤销白名单权限')
      return
    }
    if (!Number.isInteger(reqId) || reqId <= 0) {
      await respondToast('error', '无效的申请单号')
      return
    }
    const result = await this.revokeRequestInternal(reqId, actor)
    await respondToast(result.toastType, result.message)
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Core atomic transitions (shared by Feishu card buttons & operator panel)

  async approveRequestInternal(
    reqId: number,
    actor: ActorRef,
    note?: string,
  ): Promise<{ ok: boolean; toastType: 'info' | 'success' | 'warning' | 'error'; message: string }> {
    const initial = this.requests.get(reqId)
    if (initial === undefined) {
      return { ok: false, toastType: 'error', message: `未找到申请单 #${String(reqId)}` }
    }

    return await this.serialChat(initial.chatKey, async () => {
      const req = this.requests.get(reqId)
      if (req === undefined) return { ok: false, toastType: 'error', message: `未找到申请单 #${String(reqId)}` }
      if (req.status !== 'pending') {
        if (req.approvalCard) void this.editCard(req.approvalCard, buildApprovalCard(this.config.agentName, req))
        const label = req.status === 'approved' ? '已同意' : req.status === 'rejected' ? '已拒绝' : '已撤销'
        return { ok: false, toastType: 'info', message: `申请单 #${String(req.id)} 已处理（${label}）` }
      }

      const now = this.now()
      req.status = 'approved'
      req.decidedBy = actor
      req.decidedAt = now
      if (note?.trim()) req.decisionNote = note.trim()
      req.updatedAt = now

      const entry: WhitelistEntry = {
        chatKey: req.chatKey,
        botId: req.botId,
        chatId: req.chatId,
        chatType: req.chatType,
        ...req.chatName ? { name: req.chatName } : {},
        source: actor.kind === 'panel' ? 'panel' : 'approval',
        addedBy: actor,
        addedAt: now,
        ...note?.trim() ? { note: note.trim() } : {},
        requestId: req.id,
        ...req.approvalCard ? { approvalCard: req.approvalCard } : {},
        updatedAt: now,
      }

      this.whitelist.set(entry.chatKey, entry)
      await this.persistRequest(req)
      await this.persistWhitelistEntry(entry)
      await this.appendAudit({
        action: 'approve',
        chatKey: req.chatKey,
        chatId: req.chatId,
        ...req.chatName ? { chatName: req.chatName } : {},
        chatType: req.chatType,
        requestId: req.id,
        applicant: req.applicant,
        actor,
        ...note?.trim() ? { note: note.trim() } : {},
      })

      // Update approval card in approval chat (now with Revoke button) and notice card(s) in requesting chat.
      if (req.approvalCard) {
        void this.editCard(req.approvalCard, buildApprovalCard(this.config.agentName, req))
      }
      const approvedNotice = buildApprovedNoticeCard({ agentName: this.config.agentName }, req)
      for (const loc of req.noticeCards) {
        void this.editCard(loc, approvedNotice)
      }
      // Also notify the requesting chat directly so members see approval immediately even if the original card scrolled up.
      void this.sendApprovalNotificationToChat(req, actor)

      const label = req.chatName || req.chatId
      return { ok: true, toastType: 'success', message: `已同意「${label}」加入白名单` }
    })
  }

  async rejectRequestInternal(
    reqId: number,
    actor: ActorRef,
    note?: string,
  ): Promise<{ ok: boolean; toastType: 'info' | 'success' | 'warning' | 'error'; message: string }> {
    const initial = this.requests.get(reqId)
    if (initial === undefined) {
      return { ok: false, toastType: 'error', message: `未找到申请单 #${String(reqId)}` }
    }

    return await this.serialChat(initial.chatKey, async () => {
      const req = this.requests.get(reqId)
      if (req === undefined) return { ok: false, toastType: 'error', message: `未找到申请单 #${String(reqId)}` }
      if (req.status !== 'pending') {
        if (req.approvalCard) void this.editCard(req.approvalCard, buildApprovalCard(this.config.agentName, req))
        const label = req.status === 'approved' ? '已同意' : req.status === 'rejected' ? '已拒绝' : '已撤销'
        return { ok: false, toastType: 'info', message: `申请单 #${String(req.id)} 已处理（${label}）` }
      }

      const now = this.now()
      req.status = 'rejected'
      req.decidedBy = actor
      req.decidedAt = now
      if (note?.trim()) req.decisionNote = note.trim()
      req.updatedAt = now

      await this.persistRequest(req)
      await this.appendAudit({
        action: 'reject',
        chatKey: req.chatKey,
        chatId: req.chatId,
        ...req.chatName ? { chatName: req.chatName } : {},
        chatType: req.chatType,
        requestId: req.id,
        applicant: req.applicant,
        actor,
        ...note?.trim() ? { note: note.trim() } : {},
      })

      if (req.approvalCard) {
        void this.editCard(req.approvalCard, buildApprovalCard(this.config.agentName, req))
      }
      const rejectedNotice = buildRejectedNoticeCard(
        { agentName: this.config.agentName, approvalChatName: this.config.approvalChatName },
        req,
      )
      for (const loc of req.noticeCards) {
        void this.editCard(loc, rejectedNotice)
      }

      const label = req.chatName || req.chatId
      return { ok: true, toastType: 'info', message: `已拒绝「${label}」的白名单申请` }
    })
  }

  async revokeRequestInternal(
    reqId: number,
    actor: ActorRef,
    note?: string,
  ): Promise<{ ok: boolean; toastType: 'info' | 'success' | 'warning' | 'error'; message: string }> {
    const initial = this.requests.get(reqId)
    if (initial === undefined) {
      return { ok: false, toastType: 'error', message: `未找到申请单 #${String(reqId)}` }
    }

    return await this.serialChat(initial.chatKey, async () => {
      const req = this.requests.get(reqId)
      if (req === undefined) return { ok: false, toastType: 'error', message: `未找到申请单 #${String(reqId)}` }
      if (req.status === 'revoked') {
        if (req.approvalCard) void this.editCard(req.approvalCard, buildApprovalCard(this.config.agentName, req))
        return { ok: false, toastType: 'info', message: `申请单 #${String(req.id)} 权限已处于撤销状态` }
      }
      if (req.status !== 'approved') {
        return { ok: false, toastType: 'info', message: `申请单 #${String(req.id)} 尚未处于已授权状态，无需撤销` }
      }

      const now = this.now()
      req.status = 'revoked'
      req.revokedBy = actor
      req.revokedAt = now
      if (note?.trim()) req.revokeNote = note.trim()
      req.updatedAt = now

      this.whitelist.delete(req.chatKey)
      await this.persistRequest(req)
      await this.deleteWhitelistEntry(req.chatKey)
      await this.appendAudit({
        action: 'revoke',
        chatKey: req.chatKey,
        chatId: req.chatId,
        ...req.chatName ? { chatName: req.chatName } : {},
        chatType: req.chatType,
        requestId: req.id,
        applicant: req.applicant,
        actor,
        ...note?.trim() ? { note: note.trim() } : {},
      })

      if (this.config.stopSessionsOnRevoke) {
        void this.stopChatSessions(req.chatKey)
      }

      if (req.approvalCard) {
        void this.editCard(req.approvalCard, buildApprovalCard(this.config.agentName, req))
      }
      const revokedNotice = buildRevokedNoticeCard(
        { agentName: this.config.agentName, approvalChatName: this.config.approvalChatName },
        req,
      )
      for (const loc of req.noticeCards) {
        void this.editCard(loc, revokedNotice)
      }

      const label = req.chatName || req.chatId
      return { ok: true, toastType: 'warning', message: `已撤销「${label}」的白名单权限` }
    })
  }

  /** Add a chat/DM directly from the operator panel. */
  async addWhitelistFromPanel(input: {
    chat: string
    name?: string
    chatType?: WhitelistChatType
    note?: string
  }): Promise<{ ok: boolean; text: string; entry?: WhitelistEntry }> {
    await this.opened
    const botId = this.resolveDefaultBotId()
    const norm = normalizeChatKey(input.chat, botId)
    if (!norm) {
      return { ok: false, text: '请输入有效的飞书群/私聊 ID（如 oc_xxx）或完整 chatKey（botId|oc_xxx）' }
    }

    return await this.serialChat(norm.chatKey, async () => {
      const existing = this.whitelist.get(norm.chatKey)
      if (existing !== undefined) {
        // Update optional note/name if supplied.
        let changed = false
        if (input.name?.trim() && existing.name !== input.name.trim()) {
          existing.name = input.name.trim()
          changed = true
        }
        if (input.note !== undefined && existing.note !== (input.note.trim() || undefined)) {
          if (input.note.trim()) existing.note = input.note.trim()
          else delete existing.note
          changed = true
        }
        if (changed) {
          existing.updatedAt = this.now()
          await this.persistWhitelistEntry(existing)
          return { ok: true, text: `已更新白名单备注：${existing.name ?? existing.chatId}`, entry: existing }
        }
        return { ok: true, text: `该会话已在白名单中：${existing.name ?? existing.chatId}`, entry: existing }
      }

      const now = this.now()
      const panelActor: ActorRef = { id: 'panel', name: '后台运维', kind: 'panel' }

      // If there is a pending Feishu request for this chat, approve it cleanly so Feishu cards stay in sync!
      const pending = this.findPendingRequest(norm.chatKey)
      if (pending !== undefined) {
        pending.status = 'approved'
        pending.decidedBy = panelActor
        pending.decidedAt = now
        if (input.note?.trim()) pending.decisionNote = input.note.trim()
        pending.updatedAt = now
        await this.persistRequest(pending)
        if (pending.approvalCard) void this.editCard(pending.approvalCard, buildApprovalCard(this.config.agentName, pending))
        const approvedNotice = buildApprovedNoticeCard({ agentName: this.config.agentName }, pending)
        for (const loc of pending.noticeCards) void this.editCard(loc, approvedNotice)
        void this.sendApprovalNotificationToChat(pending, panelActor)
      }

      const dispatchInfo = this.dispatch()?.chatInfo?.(norm.chatKey)
      const imChat = this.im.chat?.(norm.chatKey as ImChatKey)
      const known = this.knownChatNames.get(norm.chatKey)
      const chatType: WhitelistChatType = input.chatType && input.chatType !== 'unknown'
        ? input.chatType
        : asChatType(dispatchInfo?.type ?? imChat?.ref.type ?? known?.type ?? pending?.chatType)
      const resolvedName = input.name?.trim()
        || dispatchInfo?.name?.trim()
        || imChat?.ref.name?.trim()
        || known?.name
        || pending?.chatName
        || await this.resolveChatName(norm.chatKey, norm.botId, norm.chatId, chatType, undefined, 1200)

      const entry: WhitelistEntry = {
        chatKey: norm.chatKey,
        botId: norm.botId,
        chatId: norm.chatId,
        chatType: chatType === 'unknown' ? 'group' : chatType,
        ...resolvedName ? { name: resolvedName } : {},
        source: 'panel',
        addedBy: panelActor,
        addedAt: now,
        ...input.note?.trim() ? { note: input.note.trim() } : {},
        ...pending ? { requestId: pending.id } : {},
        ...pending?.approvalCard ? { approvalCard: pending.approvalCard } : {},
        updatedAt: now,
      }

      this.whitelist.set(entry.chatKey, entry)
      if (entry.name) this.knownChatNames.set(entry.chatKey, { name: entry.name, type: entry.chatType })
      await this.persistWhitelistEntry(entry)
      await this.appendAudit({
        action: 'panel_add',
        chatKey: entry.chatKey,
        chatId: entry.chatId,
        ...entry.name ? { chatName: entry.name } : {},
        chatType: entry.chatType,
        ...pending ? { requestId: pending.id, applicant: pending.applicant } : {},
        actor: panelActor,
        ...entry.note ? { note: entry.note } : {},
      })

      return { ok: true, text: `已将「${entry.name ?? entry.chatId}」加入白名单`, entry }
    })
  }

  /** Remove/revoke a chat/DM from the operator panel. */
  async removeWhitelistFromPanel(chatKeyInput: string, note?: string): Promise<{ ok: boolean; text: string }> {
    await this.opened
    const norm = normalizeChatKey(chatKeyInput, this.resolveDefaultBotId())
    const chatKey = norm?.chatKey ?? chatKeyInput.trim()

    return await this.serialChat(chatKey, async () => {
      const existing = this.whitelist.get(chatKey)
      if (existing === undefined) {
        return { ok: false, text: `白名单中不存在会话 ${chatKey}` }
      }

      const now = this.now()
      const panelActor: ActorRef = { id: 'panel', name: '后台运维', kind: 'panel' }

      this.whitelist.delete(chatKey)
      await this.deleteWhitelistEntry(chatKey)

      // Synchronize any linked approved Feishu approval card(s) to revoked state.
      for (const req of this.requests.values()) {
        if (req.chatKey !== chatKey || req.status !== 'approved') continue
        req.status = 'revoked'
        req.revokedBy = panelActor
        req.revokedAt = now
        if (note?.trim()) req.revokeNote = note.trim()
        req.updatedAt = now
        await this.persistRequest(req)
        if (req.approvalCard) void this.editCard(req.approvalCard, buildApprovalCard(this.config.agentName, req))
        const revokedNotice = buildRevokedNoticeCard(
          { agentName: this.config.agentName, approvalChatName: this.config.approvalChatName },
          req,
        )
        for (const loc of req.noticeCards) void this.editCard(loc, revokedNotice)
      }

      await this.appendAudit({
        action: 'panel_remove',
        chatKey: existing.chatKey,
        chatId: existing.chatId,
        ...existing.name ? { chatName: existing.name } : {},
        chatType: existing.chatType,
        ...existing.requestId === undefined ? {} : { requestId: existing.requestId },
        actor: panelActor,
        ...note?.trim() ? { note: note.trim() } : {},
      })

      if (this.config.stopSessionsOnRevoke) {
        void this.stopChatSessions(chatKey)
      }

      return { ok: true, text: `已撤销「${existing.name ?? existing.chatId}」的白名单权限` }
    })
  }

  /** Add an admin from the operator panel. */
  async addAdminFromPanel(input: { userId: string; name?: string; note?: string }): Promise<{ ok: boolean; text: string }> {
    await this.opened
    const userId = normalizeUserId(input.userId)
    if (!userId) return { ok: false, text: '请输入有效的飞书用户 open_id（如 ou_xxx）' }

    const botId = this.resolveDefaultBotId() ?? ''
    const resolvedName = pureDisplayName(input.name, userId)
      ?? (botId ? pureDisplayName(this.userNames()?.lookup?.(botId, userId), userId) : undefined)
      ?? this.knownUsers.get(userId)

    const now = this.now()
    const record: AdminRecord = {
      userId,
      ...resolvedName ? { name: resolvedName } : {},
      source: 'panel',
      addedBy: 'panel',
      addedAt: now,
      ...input.note?.trim() ? { note: input.note.trim() } : {},
    }
    this.admins.set(userId, record)
    if (resolvedName) this.knownUsers.set(userId, resolvedName)
    await this.persistAdmin(record)
    await this.appendAudit({
      action: 'admin_add',
      actor: { id: 'panel', name: '后台运维', kind: 'panel' },
      targetUser: { id: userId, ...resolvedName ? { name: resolvedName } : {}, kind: 'user' },
      ...record.note ? { note: record.note } : {},
    })

    return { ok: true, text: `已添加管理员：${resolvedName ? `${resolvedName} (${userId})` : userId}` }
  }

  /** Remove an admin from the operator panel. */
  async removeAdminFromPanel(userIdInput: string): Promise<{ ok: boolean; text: string }> {
    await this.opened
    const userId = normalizeUserId(userIdInput)
    const existing = this.admins.get(userId)
    if (existing === undefined) return { ok: false, text: `管理员 ${userId} 不存在` }

    this.admins.delete(userId)
    await this.deleteAdmin(userId)
    await this.appendAudit({
      action: 'admin_remove',
      actor: { id: 'panel', name: '后台运维', kind: 'panel' },
      targetUser: { id: userId, ...existing.name ? { name: existing.name } : {}, kind: 'user' },
    })

    return { ok: true, text: `已移除管理员：${existing.name ? `${existing.name} (${userId})` : userId}` }
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Operator panel read models (overview, per-chat session list, admin user candidates)

  async buildPanelOverview(): Promise<PanelWhitelistOverview> {
    await this.opened
    const defaultBotId = this.resolveDefaultBotId()
    await this.ensureDefaultWhitelistSeeded(defaultBotId)

    const now = this.now()
    const dispatch = this.dispatch()
    const tasksSvc = this.tasks()
    const status = this.im.status?.()
    const sessions = status?.sessions ?? this.im.sessions.list()
    const tasks = tasksSvc?.list() ?? []
    const dispatchChats = dispatch?.chats ? await dispatch.chats() : []

    // Index sessions & tasks by enclosing chatKey in one pass.
    const sessionsByChat = new Map<string, ImSessionRecord[]>()
    for (const s of sessions) {
      if (s.chat === undefined) continue
      const ownerChat = this.enclosingChatKey(s.chat)
      const list = sessionsByChat.get(ownerChat)
      if (list) list.push(s)
      else sessionsByChat.set(ownerChat, [s])
    }
    const tasksByChat = new Map<string, typeof tasks[number][]>()
    for (const t of tasks) {
      const list = tasksByChat.get(t.chat)
      if (list) list.push(t)
      else tasksByChat.set(t.chat, [t])
    }

    const dispatchChatMap = new Map(dispatchChats.map(c => [c.chat, c]))
    const pendingByChat = new Map<string, number>()
    for (const req of this.requests.values()) {
      if (req.status === 'pending') pendingByChat.set(req.chatKey, req.id)
    }

    const buildStats = (chatKey: string): PanelChatStats => {
      const chatSessions = sessionsByChat.get(chatKey) ?? []
      const chatTasks = tasksByChat.get(chatKey) ?? []
      const st = this.stats.get(chatKey)
      let routerSessions = 0
      let taskSessions = 0
      let activeSessions24h = 0
      let lastSessionActiveAt: number | undefined
      const cutoff24h = now - 86_400_000
      const cutoff7d = now - 7 * 86_400_000

      for (const s of chatSessions) {
        if (dispatch?.isRouter?.(s.key) || s.key.startsWith('dispatch:')) routerSessions++
        else if (s.key.startsWith('task:') || s.parent !== undefined) taskSessions++
        if (s.lastActiveAt >= cutoff24h) activeSessions24h++
        if (lastSessionActiveAt === undefined || s.lastActiveAt > lastSessionActiveAt) {
          lastSessionActiveAt = s.lastActiveAt
        }
      }
      const tasks7d = chatTasks.filter(t => t.updatedAt >= cutoff7d || t.createdAt >= cutoff7d).length
      const storedSeq = this.im.history.latest(chatKey as ImChatKey)?.seq ?? 0

      // Compute 7-day rolling triggers and turns from daily buckets.
      let triggers7d = 0
      let turns7d = 0
      if (st !== undefined) {
        const validDays = new Set<string>()
        for (let i = 0; i < 7; i++) validDays.add(shanghaiDayKey(now - i * 86_400_000))
        for (const [day, bucket] of Object.entries(st.daily)) {
          if (!validDays.has(day)) continue
          triggers7d += bucket.triggers
          turns7d += bucket.turns
        }
      }

      const timestamps = [lastSessionActiveAt, st?.lastTriggerAt, st?.lastTurnAt, st?.lastMessageAt]
        .filter((v): v is number => v !== undefined)
      const lastActiveAt = timestamps.length > 0 ? Math.max(...timestamps) : undefined

      return {
        totalSessions: chatSessions.length,
        routerSessions,
        taskSessions,
        activeSessions24h,
        totalTasks: chatTasks.length,
        tasks7d,
        totalMessages: st?.totalMessages ?? 0,
        storedMessageSeq: storedSeq,
        addressedTriggers: st?.addressedTriggers ?? 0,
        blockedTriggers: st?.blockedTriggers ?? 0,
        turnsCompleted: st?.turnsCompleted ?? 0,
        turnsErrored: st?.turnsErrored ?? 0,
        triggers7d,
        turns7d,
        uniqueUsers: st?.recentUsers.length ?? 0,
        ...lastActiveAt === undefined ? {} : { lastActiveAt },
      }
    }

    // Build whitelist items with live stats.
    const whitelistItems: PanelWhitelistItem[] = []
    let whitelistedGroups = 0
    let whitelistedDirects = 0
    let totalSessions = 0
    let totalTasks = 0
    let totalTriggers = 0

    for (const entry of this.whitelist.values()) {
      const dc = dispatchChatMap.get(entry.chatKey)
      const chatType = entry.chatType !== 'unknown' ? entry.chatType : asChatType(dc?.type)
      const name = entry.name || dc?.name || this.knownChatNames.get(entry.chatKey)?.name
      const itemStats = buildStats(entry.chatKey)
      if (chatType === 'direct') whitelistedDirects++
      else whitelistedGroups++
      totalSessions += itemStats.totalSessions
      totalTasks += itemStats.totalTasks
      totalTriggers += itemStats.addressedTriggers
      whitelistItems.push({
        chatKey: entry.chatKey,
        botId: entry.botId,
        chatId: entry.chatId,
        chatType,
        ...name ? { name } : {},
        source: entry.source,
        addedBy: entry.addedBy,
        addedAt: entry.addedAt,
        ...entry.note ? { note: entry.note } : {},
        ...entry.requestId === undefined ? {} : { requestId: entry.requestId },
        stats: itemStats,
      })
    }
    whitelistItems.sort((a, b) => (b.stats.lastActiveAt ?? b.addedAt) - (a.stats.lastActiveAt ?? a.addedAt))

    // Aggregate all known chats across dispatch, sessions, stats, requests, and whitelist for easy operator picking.
    const allChatKeys = new Set<string>([
      ...dispatchChatMap.keys(),
      ...sessionsByChat.keys(),
      ...this.stats.keys(),
      ...this.knownChatNames.keys(),
      ...this.whitelist.keys(),
    ])
    for (const req of this.requests.values()) allChatKeys.add(req.chatKey)

    let totalBlocked = 0
    for (const st of this.stats.values()) totalBlocked += st.blockedTriggers

    const knownChats: PanelKnownChatCandidate[] = []
    for (const chatKey of allChatKeys) {
      const parts = splitKey(chatKey)
      if (!parts.id) continue
      const dc = dispatchChatMap.get(chatKey)
      const wl = this.whitelist.get(chatKey)
      const known = this.knownChatNames.get(chatKey)
      const st = this.stats.get(chatKey)
      const chatSessions = sessionsByChat.get(chatKey) ?? []
      const chatType = wl?.chatType && wl.chatType !== 'unknown'
        ? wl.chatType
        : asChatType(dc?.type ?? known?.type ?? this.im.chat?.(chatKey as ImChatKey)?.ref.type)
      const name = wl?.name || dc?.name || known?.name || this.findLatestRequest(chatKey)?.chatName
      let lastActiveAt = st?.lastTriggerAt ?? st?.lastBlockedAt ?? st?.lastMessageAt
      for (const s of chatSessions) {
        if (lastActiveAt === undefined || s.lastActiveAt > lastActiveAt) lastActiveAt = s.lastActiveAt
      }
      const pendingRequestId = pendingByChat.get(chatKey)
      knownChats.push({
        chatKey,
        botId: parts.bot || defaultBotId || '',
        chatId: parts.id,
        chatType,
        ...name ? { name } : {},
        whitelisted: wl !== undefined,
        ...pendingRequestId === undefined ? {} : { pendingRequestId },
        totalSessions: chatSessions.length,
        blockedTriggers: st?.blockedTriggers ?? 0,
        ...lastActiveAt === undefined ? {} : { lastActiveAt },
      })
    }
    knownChats.sort((a, b) => {
      if (a.whitelisted !== b.whitelisted) return a.whitelisted ? 1 : -1
      return (b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0) || (a.name ?? a.chatId).localeCompare(b.name ?? b.chatId)
    })

    const approval = this.resolveApprovalChat(defaultBotId)

    const requestViews: PanelApprovalRequest[] = this.listRequests().map(req => ({
      id: req.id,
      chatKey: req.chatKey,
      botId: req.botId,
      chatId: req.chatId,
      chatType: req.chatType,
      ...req.chatName ? { chatName: req.chatName } : {},
      applicant: req.applicant,
      requestedAt: req.requestedAt,
      status: req.status,
      ...req.decidedBy ? { decidedBy: req.decidedBy } : {},
      ...req.decidedAt === undefined ? {} : { decidedAt: req.decidedAt },
      ...req.decisionNote ? { decisionNote: req.decisionNote } : {},
      ...req.revokedBy ? { revokedBy: req.revokedBy } : {},
      ...req.revokedAt === undefined ? {} : { revokedAt: req.revokedAt },
      ...req.revokeNote ? { revokeNote: req.revokeNote } : {},
      updatedAt: req.updatedAt,
    }))

    const adminViews: PanelAdminItem[] = this.listAdmins().map(admin => {
      const resolvedName = admin.name
        || (defaultBotId ? pureDisplayName(this.userNames()?.lookup?.(defaultBotId, admin.userId), admin.userId) : undefined)
        || this.knownUsers.get(admin.userId)
      return {
        userId: admin.userId,
        ...resolvedName ? { name: resolvedName } : {},
        source: admin.source,
        addedBy: admin.addedBy,
        addedAt: admin.addedAt,
        ...admin.note ? { note: admin.note } : {},
      }
    })

    const auditViews: PanelAuditEntry[] = this.listAudit(300)

    return {
      now,
      enabled: this.config.enabled,
      agentName: this.config.agentName,
      ...approval ? { approvalChatKey: approval.chatKey, approvalChatId: approval.chatId } : {},
      approvalChatName: this.config.approvalChatName,
      ...defaultBotId ? { defaultBotId } : {},
      summary: {
        whitelistedTotal: whitelistItems.length,
        whitelistedGroups,
        whitelistedDirects,
        pendingRequests: this.pendingRequestCount(),
        adminCount: adminViews.length,
        totalSessions,
        totalTasks,
        totalTriggers,
        totalBlocked,
      },
      whitelist: whitelistItems,
      knownChats,
      requests: requestViews,
      admins: adminViews,
      audit: auditViews,
    }
  }

  /** Return all hosted sessions and usage stats for one chat/DM. */
  async buildChatSessions(chatKeyInput: string): Promise<PanelChatSessionsResponse> {
    await this.opened
    const defaultBotId = this.resolveDefaultBotId()
    const norm = normalizeChatKey(chatKeyInput, defaultBotId)
    const chatKey = norm?.chatKey ?? chatKeyInput.trim()
    const chatId = norm?.chatId ?? splitKey(chatKey).id

    const dispatch = this.dispatch()
    const tasksSvc = this.tasks()
    const authSvc = this.auth()
    const pageBase = this.resolvePageBaseUrl()
    const now = this.now()

    const status = this.im.status?.()
    const allSessions = status?.sessions ?? this.im.sessions.list()
    const chatSessions = allSessions
      .filter(s => s.chat !== undefined && (s.chat === chatKey || this.im.chat?.(s.chat)?.parent === chatKey))
      .sort((a, b) => b.lastActiveAt - a.lastActiveAt)

    const chatTasks = tasksSvc?.list({ chat: chatKey }) ?? []
    const taskBySession = new Map(chatTasks.map(t => [t.session, t]))

    const sessionViews: PanelChatSession[] = chatSessions.map((s) => {
      const task = taskBySession.get(s.sessionId)
      const role: PanelChatSession['role'] = dispatch?.isRouter?.(s.key) || s.key.startsWith('dispatch:')
        ? 'router'
        : task !== undefined || s.key.startsWith('task:') || s.parent !== undefined
          ? 'task'
          : 'other'
      const title = dispatch?.sessionTitle?.(s.sessionId, s) ?? task?.title
      const acl = authSvc?.aclOf?.(s.sessionId)
      const activeGrants = acl?.grants.filter(g => g.status !== 'revoked') ?? []
      const hasAuth = acl !== undefined && (acl.exclusive || activeGrants.length > 0)

      return {
        sessionId: s.sessionId,
        key: s.key,
        ...title ? { title } : {},
        role,
        owner: s.owner,
        ...s.output ? { output: s.output } : {},
        generation: s.generation,
        createdAt: s.createdAt,
        lastActiveAt: s.lastActiveAt,
        ...task ? { taskId: task.id, taskTitle: task.title } : {},
        ...pageBase ? { pageUrl: `${pageBase}/sessions/${encodeURIComponent(s.sessionId)}` } : {},
        ...hasAuth && acl
          ? {
              auth: {
                exclusive: acl.exclusive,
                ...acl.owner ? { owner: acl.owner } : {},
                collaborators: acl.allowedUsers.filter(u => u.id !== acl.owner?.id),
                grants: activeGrants.map(g => ({ capabilityId: g.capabilityId, title: g.title, status: g.status })),
              },
            }
          : {},
      }
    })

    const wl = this.whitelist.get(chatKey)
    const dispatchInfo = dispatch?.chatInfo?.(chatKey)
    const known = this.knownChatNames.get(chatKey)
    const chatType = wl?.chatType && wl.chatType !== 'unknown'
      ? wl.chatType
      : asChatType(dispatchInfo?.type ?? known?.type ?? this.im.chat?.(chatKey as ImChatKey)?.ref.type)
    const chatName = wl?.name || dispatchInfo?.name || known?.name || this.findLatestRequest(chatKey)?.chatName

    const cutoff24h = now - 86_400_000
    const cutoff7d = now - 7 * 86_400_000
    const st = this.stats.get(chatKey)
    let triggers7d = 0
    let turns7d = 0
    if (st) {
      const validDays = new Set<string>()
      for (let i = 0; i < 7; i++) validDays.add(shanghaiDayKey(now - i * 86_400_000))
      for (const [day, bucket] of Object.entries(st.daily)) {
        if (!validDays.has(day)) continue
        triggers7d += bucket.triggers
        turns7d += bucket.turns
      }
    }
    const lastSessionActiveAt = chatSessions[0]?.lastActiveAt
    const timestamps = [lastSessionActiveAt, st?.lastTriggerAt, st?.lastTurnAt, st?.lastMessageAt]
      .filter((v): v is number => v !== undefined)
    const lastActiveAt = timestamps.length > 0 ? Math.max(...timestamps) : undefined

    const stats: PanelChatStats = {
      totalSessions: sessionViews.length,
      routerSessions: sessionViews.filter(s => s.role === 'router').length,
      taskSessions: sessionViews.filter(s => s.role === 'task').length,
      activeSessions24h: sessionViews.filter(s => s.lastActiveAt >= cutoff24h).length,
      totalTasks: chatTasks.length,
      tasks7d: chatTasks.filter(t => t.updatedAt >= cutoff7d || t.createdAt >= cutoff7d).length,
      totalMessages: st?.totalMessages ?? 0,
      storedMessageSeq: this.im.history.latest(chatKey as ImChatKey)?.seq ?? 0,
      addressedTriggers: st?.addressedTriggers ?? 0,
      blockedTriggers: st?.blockedTriggers ?? 0,
      turnsCompleted: st?.turnsCompleted ?? 0,
      turnsErrored: st?.turnsErrored ?? 0,
      triggers7d,
      turns7d,
      uniqueUsers: st?.recentUsers.length ?? 0,
      ...lastActiveAt === undefined ? {} : { lastActiveAt },
    }

    return {
      chatKey,
      chatId,
      ...chatName ? { chatName } : {},
      chatType,
      whitelisted: wl !== undefined,
      stats,
      sessions: sessionViews,
    }
  }

  /** Fetch candidate users for admin selection (members of approval chat + known users). */
  async buildUserCandidates(): Promise<PanelUserCandidatesResponse> {
    await this.opened
    const defaultBotId = this.resolveDefaultBotId()
    const approval = this.resolveApprovalChat(defaultBotId)
    const users = new Map<string, PanelUserCandidate>()
    let approvalChatError: string | undefined

    // 1. Live members of the approval chat (approval chat) via bot.members / ctx.im.members.
    if (approval !== undefined) {
      try {
        const bot = this.resolveBotById(approval.botId)
        let cursor: string | undefined
        for (let pageIndex = 0; pageIndex < 5; pageIndex++) {
          const page = this.im.chat?.(approval.chatKey as ImChatKey) !== undefined && this.im.members !== undefined
            ? await raceTimeout(this.im.members(approval.chatKey as ImChatKey, cursor, 100), MEMBERS_LOOKUP_TIMEOUT_MS)
            : bot?.members !== undefined
              ? await raceTimeout(bot.members({ id: approval.chatId, type: 'group' }, cursor, 100), MEMBERS_LOOKUP_TIMEOUT_MS)
              : undefined
          if (page === undefined) break
          for (const member of page.data) {
            if (!member.id || member.isBot) continue
            const cleanName = pureDisplayName(member.name, member.id)
            if (cleanName) this.knownUsers.set(member.id, cleanName)
            users.set(member.id, {
              userId: member.id,
              ...cleanName ? { name: cleanName } : {},
              source: 'approval-chat',
              isAdmin: this.admins.has(member.id),
            })
          }
          if (!page.next) break
          cursor = page.next
        }
      } catch (error) {
        approvalChatError = error instanceof Error ? error.message : String(error)
      }
    }

    // 2. Also include known users from requests, admins, and DM chat names.
    for (const [userId, name] of this.knownUsers.entries()) {
      if (users.has(userId)) continue
      users.set(userId, {
        userId,
        name,
        source: 'known',
        isAdmin: this.admins.has(userId),
      })
    }
    const dispatchChats = this.dispatch()?.chats ? await this.dispatch()!.chats!() : []
    for (const c of dispatchChats) {
      if (c.type !== 'direct' || !c.name) continue
      const match = /\((ou_[A-Za-z0-9_-]+)\)$/.exec(c.name.trim())
      if (!match) continue
      const userId = match[1]!
      const cleanName = pureDisplayName(c.name, userId)
      if (!users.has(userId)) {
        users.set(userId, {
          userId,
          ...cleanName ? { name: cleanName } : {},
          source: 'known',
          isAdmin: this.admins.has(userId),
        })
      }
    }

    const list = [...users.values()].sort((a, b) => {
      if (a.source !== b.source) return a.source === 'approval-chat' ? -1 : 1
      if (a.isAdmin !== b.isAdmin) return a.isAdmin ? -1 : 1
      return (a.name ?? a.userId).localeCompare(b.name ?? b.userId, 'zh-CN')
    })

    return {
      users: list,
      ...approvalChatError ? { approvalChatError } : {},
    }
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Usage stats tracking

  private getOrCreateStats(chatKey: string, now: number): ChatUsageStats {
    let st = this.stats.get(chatKey)
    if (st === undefined) {
      st = emptyStats(chatKey, now)
      this.stats.set(chatKey, st)
    }
    return st
  }

  private getDailyBucket(st: ChatUsageStats, now: number): { messages: number; triggers: number; turns: number } {
    const day = shanghaiDayKey(now)
    let bucket = st.daily[day]
    if (bucket === undefined) {
      bucket = { messages: 0, triggers: 0, turns: 0 }
      st.daily[day] = bucket
      pruneDaily(st.daily)
    }
    return bucket
  }

  private recordWhitelistedMessage(chatKey: string, triggered: boolean, senderId: string): void {
    const now = this.now()
    const st = this.getOrCreateStats(chatKey, now)
    const bucket = this.getDailyBucket(st, now)
    st.totalMessages += 1
    st.lastMessageAt = now
    bucket.messages += 1
    if (triggered) {
      st.addressedTriggers += 1
      st.lastTriggerAt = now
      bucket.triggers += 1
      if (senderId && !st.recentUsers.includes(senderId)) {
        st.recentUsers.push(senderId)
        if (st.recentUsers.length > MAX_RECENT_USERS_PER_CHAT) st.recentUsers.shift()
      }
    }
    st.updatedAt = now
    this.markStatsDirty(chatKey, triggered)
  }

  private recordBlockedTrigger(chatKey: string, senderId: string): void {
    const now = this.now()
    const st = this.getOrCreateStats(chatKey, now)
    st.blockedTriggers += 1
    st.lastBlockedAt = now
    if (senderId && !st.recentUsers.includes(senderId)) {
      st.recentUsers.push(senderId)
      if (st.recentUsers.length > MAX_RECENT_USERS_PER_CHAT) st.recentUsers.shift()
    }
    st.updatedAt = now
    this.markStatsDirty(chatKey, true)
  }

  private onActivity(activity: ImActivity, change: ImActivityChange): void {
    if (change !== 'end') return
    if (activity.session.chat === undefined) return
    const chatKey = this.enclosingChatKey(activity.session.chat)
    const now = this.now()
    const st = this.getOrCreateStats(chatKey, now)
    const bucket = this.getDailyBucket(st, now)
    st.turnsCompleted += 1
    if (activity.status === 'error') st.turnsErrored += 1
    st.lastTurnAt = now
    bucket.turns += 1
    st.updatedAt = now
    this.markStatsDirty(chatKey, true)
  }

  private markStatsDirty(chatKey: string, immediate: boolean): void {
    const now = this.now()
    const lastFlush = this.statsFlushAt.get(chatKey) ?? 0
    if (immediate || now - lastFlush >= MESSAGE_STATS_FLUSH_INTERVAL_MS) {
      this.dirtyStats.delete(chatKey)
      this.statsFlushAt.set(chatKey, now)
      const snapshot = this.stats.get(chatKey)
      if (snapshot) this.queueWrite(d => d.table('stats').put(chatKey, snapshot))
    } else {
      this.dirtyStats.add(chatKey)
    }
  }

  async flushDirtyStats(): Promise<void> {
    if (this.dirtyStats.size === 0 || this.domain === undefined) return
    const keys = [...this.dirtyStats]
    this.dirtyStats.clear()
    const now = this.now()
    for (const key of keys) this.statsFlushAt.set(key, now)
    await this.queueWriteAsync(async (domain) => {
      const table = domain.table('stats')
      for (const key of keys) {
        const st = this.stats.get(key)
        if (st) await table.put(key, st)
      }
    })
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Name resolution & platform card I/O

  private learnUserName(botId: string, userId: string, rawName?: string): string | undefined {
    const id = normalizeUserId(userId)
    if (!id) return undefined
    const clean = pureDisplayName(rawName, id)
      ?? pureDisplayName(this.userNames()?.lookup?.(botId, id), id)
    if (clean) this.knownUsers.set(id, clean)
    return clean ?? this.knownUsers.get(id)
  }

  private buildUserActor(botId: string, userId: string, rawName?: string): ActorRef {
    const id = normalizeUserId(userId)
    const clean = this.learnUserName(botId, id, rawName)
    return { id, ...clean ? { name: clean } : {}, kind: 'user' }
  }

  private learnChatName(
    chatKey: string,
    chatType: WhitelistChatType,
    refName: string | undefined,
    senderPureName: string | undefined,
  ): string | undefined {
    if (chatType === 'direct') {
      const name = senderPureName ? `私聊 · ${senderPureName}` : undefined
      if (name) this.knownChatNames.set(chatKey, { name, type: 'direct' })
      return name
    }
    const clean = refName?.trim()
    if (clean) {
      this.knownChatNames.set(chatKey, { name: clean, type: chatType })
      return clean
    }
    return this.knownChatNames.get(chatKey)?.name
  }

  private cachedChatName(
    chatKey: string,
    chatType: WhitelistChatType,
    applicantName: string | undefined,
  ): string | undefined {
    if (chatType === 'direct') {
      if (applicantName) return `私聊 · ${applicantName}`
    }
    return this.whitelist.get(chatKey)?.name
      || this.dispatch()?.chatInfo?.(chatKey)?.name
      || this.knownChatNames.get(chatKey)?.name
      || this.im.chat?.(chatKey as ImChatKey)?.ref.name
      || this.findLatestRequest(chatKey)?.chatName
  }

  private async resolveChatName(
    chatKey: string,
    botId: string,
    chatId: string,
    chatType: WhitelistChatType,
    fallbackUserName: string | undefined,
    timeoutMs = CHAT_LOOKUP_TIMEOUT_MS,
  ): Promise<string | undefined> {
    const cached = this.cachedChatName(chatKey, chatType, fallbackUserName)
    if (cached) return cached
    if (chatType === 'direct') {
      if (fallbackUserName) {
        const label = `私聊 · ${fallbackUserName}`
        this.knownChatNames.set(chatKey, { name: label, type: 'direct' })
        return label
      }
      return undefined
    }
    const bot = this.resolveBotById(botId) as (Bot & ChatCapableBot) | undefined
    if (bot === undefined) return undefined
    const controller = new AbortController()
    try {
      const lookup = bot.getChat !== undefined
        ? bot.getChat({ id: chatId, type: toCoreChatType(chatType) })
        : bot.api?.getChat !== undefined
          ? bot.api.getChat(chatId, {}, controller.signal)
          : undefined
      if (lookup === undefined) return undefined
      const info = await raceTimeout(lookup, timeoutMs, () => { controller.abort() })
      const name = info?.name?.trim()
      if (name) {
        this.knownChatNames.set(chatKey, { name, type: asChatType(info.chat_mode) !== 'unknown' ? asChatType(info.chat_mode) : chatType })
        return name
      }
    } catch {
      // Missing im:chat:readonly scope or transient API error falls back cleanly to chatId.
    }
    return undefined
  }

  private async sendCardToChat(
    chatKey: string,
    botId: string,
    chatId: string,
    chatType: WhitelistChatType,
    content: Element<'message'>,
  ): Promise<CardLocation | undefined> {
    const now = this.now()
    // Prefer `ctx.im.send` when the chat is admitted in `dsh-im` so the message is tracked normally.
    if (this.im.chat?.(chatKey as ImChatKey) !== undefined) {
      const sent = await this.im.send(chatKey as ImChatKey, content)
      if (sent.status === 'failed') {
        throw new Error(sent.error ?? `failed to publish card to ${chatKey}`)
      }
      const msgKey = sent.message?.key
      const messageId = sent.handle?.parts?.[0]?.id ?? (msgKey ? splitKey(msgKey).id : undefined)
      if (msgKey) this.dispatch()?.markEphemeral?.(msgKey)
      if (!messageId) return undefined
      return { botId, chatKey, chatId, chatType, messageId, sentAt: now }
    }

    // Fallback directly through the mounted bot (e.g. if approvalChat has never received an inbound message yet).
    const bot = this.resolveBotById(botId)
    if (bot === undefined) {
      throw new Error(`Bot ${botId} is not mounted`)
    }
    const sent = await bot.send({ chat: { id: chatId, type: toCoreChatType(chatType) } }, content)
    const messageId = sent.handle.parts[0]?.id
    if (!messageId) return undefined
    this.dispatch()?.markEphemeral?.(`${botId}|${messageId}`)
    return { botId, chatKey, chatId, chatType, messageId, sentAt: now }
  }

  private async editCard(loc: CardLocation, content: Element<'message'>): Promise<void> {
    const bot = this.resolveBotById(loc.botId)
    if (bot === undefined || typeof bot.edit !== 'function' || typeof bot.handleOf !== 'function') return
    try {
      const handle: MessageHandle = bot.handleOf(
        { id: loc.messageId, chat: { id: loc.chatId, type: toCoreChatType(loc.chatType) } },
        'card',
        'card-inline',
      )
      if (loc.sentAt !== undefined) handle.createdAt = loc.sentAt
      await bot.edit(handle, content, { strategy: 'in-place' })
    } catch (error) {
      this.logger.warn('im-whitelist: in-place card edit failed (%s/%s): %s', loc.chatId, loc.messageId, String(error))
    }
  }

  private async sendApprovalNotificationToChat(req: ApprovalRequestRecord, actor: ActorRef): Promise<void> {
    try {
      const note = h('message',
        h('p',
          `✅ 本${req.chatType === 'direct' ? '私聊' : '群聊'}的 ${this.config.agentName} 白名单申请（#${String(req.id)}）已通过（审批人：${actorText(actor)}），现在可以正常使用了。`,
        ),
      )
      const loc = await this.sendCardToChat(req.chatKey, req.botId, req.chatId, req.chatType, note)
      if (loc) this.markOwnNotice(`${loc.botId}|${loc.messageId}`)
    } catch (error) {
      this.logger.warn('im-whitelist: failed to notify approved chat %s: %s', req.chatKey, String(error))
    }
  }

  private async stopChatSessions(chatKey: string): Promise<void> {
    try {
      const records = this.im.sessions.list().filter(
        record => record.chat === chatKey || (record.chat !== undefined && this.im.chat?.(record.chat)?.parent === chatKey),
      )
      await Promise.allSettled(records.map(r => this.im.sessions.stop(r.sessionId)))
    } catch (error) {
      this.logger.warn('im-whitelist: stopping sessions on revoke for %s failed: %s', chatKey, String(error))
    }
  }

  private appendNoticeCard(req: ApprovalRequestRecord, loc: CardLocation): void {
    if (req.noticeCards.some(existing => existing.messageId === loc.messageId)) return
    req.noticeCards.push(loc)
    while (req.noticeCards.length > MAX_NOTICE_CARDS_PER_REQUEST) {
      req.noticeCards.shift()
    }
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Durable write helpers & concurrency serialization

  private serialChat<T>(chatKey: string, task: () => Promise<T>): Promise<T> {
    const previous = this.chatChains.get(chatKey) ?? Promise.resolve()
    const running = previous.then(task, task)
    const settled = running.then(() => undefined, () => undefined)
    this.chatChains.set(chatKey, settled)
    void settled.then(() => {
      if (this.chatChains.get(chatKey) === settled) this.chatChains.delete(chatKey)
    })
    return running
  }

  private queueWrite(job: (domain: ImWhitelistDomain) => Promise<void>): void {
    void this.queueWriteAsync(job).catch((error: unknown) => {
      this.logger.warn('im-whitelist: durable write failed: %s', String(error))
    })
  }

  private queueWriteAsync(job: (domain: ImWhitelistDomain) => Promise<void>): Promise<void> {
    const next = this.writeChain.then(async () => {
      if (this.domain === undefined) return
      await job(this.domain)
    })
    this.writeChain = next.catch(() => {})
    return next
  }

  private persistGlobalState(): Promise<void> {
    const snap: WhitelistGlobalState = {
      nextRequestId: this.globalState.nextRequestId,
      nextAuditId: this.globalState.nextAuditId,
      seededChats: [...this.globalState.seededChats],
    }
    return this.queueWriteAsync(d => d.global.set(snap))
  }

  private persistWhitelistEntry(entry: WhitelistEntry): Promise<void> {
    return this.queueWriteAsync(d => d.table('whitelist').put(entry.chatKey, entry))
  }

  private deleteWhitelistEntry(chatKey: string): Promise<void> {
    return this.queueWriteAsync(async (d) => { await d.table('whitelist').delete(chatKey) })
  }

  private persistAdmin(admin: AdminRecord): Promise<void> {
    return this.queueWriteAsync(d => d.table('admins').put(admin.userId, admin))
  }

  private deleteAdmin(userId: string): Promise<void> {
    return this.queueWriteAsync(async (d) => { await d.table('admins').delete(userId) })
  }

  private persistRequest(req: ApprovalRequestRecord): Promise<void> {
    return this.queueWriteAsync(d => d.table('requests').put(String(req.id), req))
  }

  private async appendAudit(
    input: Omit<AuditEntry, 'id' | 'at'> & { action: AuditAction },
  ): Promise<AuditEntry> {
    const entry: AuditEntry = {
      id: this.globalState.nextAuditId++,
      at: this.now(),
      ...input,
    }
    this.audit.push(entry)
    const evictedKeys: string[] = []
    while (this.audit.length > MAX_AUDIT_ENTRIES) {
      const oldest = this.audit.shift()
      if (oldest !== undefined) evictedKeys.push(auditKey(oldest.id))
    }
    await this.persistGlobalState()
    await this.queueWriteAsync(async (d) => {
      const table = d.table('audit')
      await table.put(auditKey(entry.id), entry)
      for (const k of evictedKeys) await table.delete(k)
    })
    return entry
  }
}
