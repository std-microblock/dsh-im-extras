/**
 * Feishu Project (`feishu-project`) capability provider backed by OAuth 2.0 Device Code flow
 * and proactive IM direct-message login cards.
 *
 * @module dsh-feishu-project-auth/provider
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Bot, ButtonEvent, Element, MessageHandle } from '@deepseek-ai/cordis-plugin-im-core'
import type { ImButtonEvent, ImChatKey } from '@deepseek-ai/dsh-im'
import type {} from '@deepseek-ai/dsh-storage-domain'
import { normalizeHost, type FeishuProjectAuthConfig } from './config.ts'
import {
  buildAuthenticatedCard, buildClearedCard, buildFailedCard, buildPendingLoginCard,
  CAPABILITY_ID, CLEAR_BUTTON_PREFIX, RETRY_BUTTON_PREFIX,
} from './dm.ts'
import {
  feishuProjectAuthDomain, scopedUserKey, type DmLoginCardRecord,
  type FeishuProjectAuthDomain, type FeishuProjectCredential,
} from './domain.ts'
import {
  discoverOAuth, pollDeviceCodeOnce, refreshAccessToken, registerClient, startDeviceCode,
  type DeviceAuthorization, type FetchLike, type OAuthMetadata, type OAuthTokenSet,
} from './oauth.ts'
import type {
  AcquireOutcome, CapabilityAcquireContext, CapabilityProvider, EnsureReadyOutcome,
  ImAuthLike, SessionGrantRecord,
} from './types.ts'

const MAX_SEEN_KEYS = 1000

interface ActiveLoginFlow {
  readonly userId: string
  userName?: string
  readonly abort: AbortController
  readonly waiters: Array<CapabilityAcquireContext['complete']>
  readonly initPromise: Promise<void>
  bot?: Bot
  handle?: MessageHandle
  device?: DeviceAuthorization
  clientId?: string
  metadata?: OAuthMetadata
}

export interface FeishuProjectHostOptions {
  fetch?: FetchLike
  now?: () => number
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true
  return error instanceof Error && error.name === 'AbortError'
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('Aborted'))
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      reject(signal.reason ?? new Error('Aborted'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** Coordinates Feishu Project OAuth credentials, DM login cards, and `imAuth` capability registration. */
export class FeishuProjectAuthHost {
  readonly host: string
  readonly provider: CapabilityProvider

  private readonly fetchImpl: FetchLike
  private readonly now: () => number
  private readonly lifecycleAbort = new AbortController()

  private domain: FeishuProjectAuthDomain | undefined
  private opened: Promise<void> | undefined
  private imAuth: ImAuthLike | undefined
  private disposeProvider: (() => void) | undefined

  private metadataCache: OAuthMetadata | undefined
  private readonly credentials = new Map<string, FeishuProjectCredential>()
  private readonly oauthClients = new Map<string, string>()
  private readonly dmCards = new Map<string, DmLoginCardRecord>()
  private readonly dmHandles = new Map<string, MessageHandle>()
  private readonly pendingFlows = new Map<string, ActiveLoginFlow>()
  private readonly refreshLocks = new Map<string, Promise<
    | { kind: 'ok'; cred: FeishuProjectCredential }
    | { kind: 'rejected'; message: string }
    | { kind: 'transient'; message: string }
  >>()
  private readonly seenRawButtons = new WeakSet<object>()
  private readonly seenButtonKeys = new Set<string>()
  private readonly cleanupCallbacks: Array<() => void> = []

  constructor(
    private readonly ctx: Context,
    private readonly config: FeishuProjectAuthConfig,
    options: FeishuProjectHostOptions = {},
  ) {
    this.host = normalizeHost(config.host)
    this.fetchImpl = options.fetch ?? globalThis.fetch
    this.now = options.now ?? (() => Date.now())
    this.provider = this.buildProvider()
  }

  /** Open durable storage, load cached credentials, subscribe button events, and register with `imAuth`. */
  async open(): Promise<void> {
    if (this.opened !== undefined) return this.opened
    this.opened = this.init()
    return this.opened
  }

  private async init(): Promise<void> {
    const domain = await this.ctx.storageDomain.open(feishuProjectAuthDomain)
    this.domain = domain

    for (const [, client] of domain.table('oauth_clients').entries()) {
      this.oauthClients.set(client.host, client.clientId)
    }
    for (const [, cred] of domain.table('credentials').entries()) {
      if (cred.host === this.host) this.credentials.set(cred.userId, cred)
    }
    for (const [, card] of domain.table('dm_cards').entries()) {
      if (card.host === this.host) this.dmCards.set(card.userId, card)
    }

    // Listen on `interaction/button` directly because `dsh-im` drops `im/button` when a first-time proactive DM chat
    // is not yet in `im.chats`; also keep a deduplicated `im/button` fallback for test harnesses.
    this.cleanupCallbacks.push(
      this.ctx.on('interaction/button', (session) => {
        const button = session.button
        if (button === undefined) return
        void this.handleRawButton(button).catch((error: unknown) => {
          this.ctx.logger.warn('feishu-project-auth button handler failed: %s', String(error))
        })
      }),
      this.ctx.on('im/button', (event) => {
        void this.handleImButton(event).catch((error: unknown) => {
          this.ctx.logger.warn('feishu-project-auth im/button handler failed: %s', String(error))
        })
      }),
    )

    this.ctx.inject(['imAuth' as keyof Context], (scoped) => {
      const auth = scoped.get('imAuth') as ImAuthLike | undefined
      if (auth === undefined) return
      this.imAuth = auth
      this.disposeProvider = auth.registerProvider(this.provider)
      scoped.effect(() => () => {
        this.disposeProvider?.()
        this.disposeProvider = undefined
        if (this.imAuth === auth) this.imAuth = undefined
      }, 'feishu-project-auth: provider registration')
    })
  }

  /** Abort background polling flows and release listeners. */
  async dispose(): Promise<void> {
    this.lifecycleAbort.abort(new Error('feishu-project-auth disposed'))
    for (const flow of this.pendingFlows.values()) {
      flow.abort.abort(new Error('feishu-project-auth disposed'))
    }
    this.pendingFlows.clear()
    this.disposeProvider?.()
    this.disposeProvider = undefined
    while (this.cleanupCallbacks.length > 0) {
      this.cleanupCallbacks.pop()?.()
    }
    await this.domain?.close()
  }

  /** Read one cached credential for the configured host (primarily for diagnostics and tests). */
  getCredential(userId: string): FeishuProjectCredential | undefined {
    return this.credentials.get(userId)
  }

  private buildProvider(): CapabilityProvider {
    return {
      id: CAPABILITY_ID,
      title: '飞书项目 (Meegle)',
      description: `使用当前成员的飞书项目（${this.host}）个人身份凭据调用 meegle CLI 查询/操作工作项、流程、视图与字段。`,
      requestGuidance: [
        '当任务需要访问飞书项目 (Meegle) 数据或执行 `meegle` 命令且当前会话尚未激活 `feishu-project` 能力时：',
        '- 请在对话中直接输出 ```satori-tsx 代码块：`export default <AuthRequest capabilities={["feishu-project"]} reason="..." />`，向用户申请飞书项目授权与当前会话独占。',
        '- 切勿在终端自行运行 `meegle login` 或要求用户手动复制 token。',
      ].join('\n'),
      activeGuidance: [
        '当前会话已获得 `feishu-project` 授权，系统已自动向命令环境注入 `MEEGLE_HOST` 和 `MEEGLE_USER_ACCESS_TOKEN`；可直接运行 `meegle` CLI 命令完成任务，无需再执行登录命令。',
      ].join('\n'),
      execEnv: {
        variables: {
          MEEGLE_HOST: { description: 'Configured Feishu Project base URL (e.g. https://project.feishu.cn).' },
          MEEGLE_USER_ACCESS_TOKEN: { description: 'Authenticated user access token for meegle CLI.' },
          MEEGLE_NO_UPDATE_CHECK: { description: 'Disable meegle CLI update prompts in headless runs.' },
          MEEGLE_TELEMETRY: { description: 'Disable meegle CLI telemetry in headless runs.' },
        },
        resolve: (grant: SessionGrantRecord) => {
          const cred = this.credentials.get(grant.grantor.id)
          if (cred === undefined) return {}
          return {
            MEEGLE_HOST: `https://${this.host}`,
            MEEGLE_USER_ACCESS_TOKEN: cred.accessToken,
            MEEGLE_NO_UPDATE_CHECK: '1',
            MEEGLE_TELEMETRY: 'disabled',
          }
        },
      },
      acquire: (acquireCtx) => this.acquire(acquireCtx),
      tryAutoAcquire: (autoCtx) => this.tryReuseOrRefresh(autoCtx.grantor.id),
      ensureReady: (grant, signal) => this.ensureReady(grant, signal),
    }
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Capability lifecycle

  private async tryReuseOrRefresh(
    userId: string,
  ): Promise<{ status: 'granted'; message?: string; meta?: Record<string, unknown> } | undefined> {
    await this.open()
    const currentNow = this.now()
    const existing = this.credentials.get(userId)

    if (existing !== undefined) {
      if (currentNow + this.config.refreshAheadMs < existing.expiresAt) {
        return { status: 'granted', message: '已使用已保存的飞书项目凭据完成授权' }
      }
      if (existing.refreshToken !== undefined) {
        const refreshed = await this.tryRefreshCredential(existing, this.lifecycleAbort.signal)
        if (refreshed.kind === 'ok') {
          return { status: 'granted', message: '飞书项目凭据已自动续期并授权' }
        }
        if (refreshed.kind === 'transient' && currentNow < existing.expiresAt) {
          return { status: 'granted', message: '飞书项目凭据仍在有效期内' }
        }
        if (refreshed.kind === 'rejected') {
          await this.deleteCredential(userId)
        }
      } else if (currentNow < existing.expiresAt) {
        return { status: 'granted', message: '已使用已保存的飞书项目凭据完成授权' }
      } else {
        await this.deleteCredential(userId)
      }
    }
    return undefined
  }

  private async acquire(acquireCtx: CapabilityAcquireContext): Promise<AcquireOutcome> {
    const reused = await this.tryReuseOrRefresh(acquireCtx.grantor.id)
    if (reused !== undefined) return reused

    const userId = acquireCtx.grantor.id

    const initiated = await this.startOrJoinDmLogin({
      userId,
      ...acquireCtx.grantor.name === undefined ? {} : { userName: acquireCtx.grantor.name },
      preferredChat: acquireCtx.chat,
      reasonText: acquireCtx.reason
        ? `群聊任务申请您的飞书项目 (${this.host}) 权限（原因：${acquireCtx.reason}），请点击下方按钮完成登录：`
        : undefined,
      waiter: acquireCtx.complete,
    })

    if (!initiated.ok) {
      return { status: 'failed', error: initiated.error }
    }
    return {
      status: 'pending',
      message: '尚未检测到有效的飞书项目凭据，已私聊发送登录卡片，请在私聊中完成网页授权（完成后将自动继续）',
    }
  }

  private async ensureReady(grant: SessionGrantRecord, signal: AbortSignal): Promise<EnsureReadyOutcome> {
    await this.open()
    const userId = grant.grantor.id
    const cred = this.credentials.get(userId)
    const currentNow = this.now()

    if (cred === undefined) {
      await this.triggerReauthDmSafely(
        userId,
        grant.grantor.name,
        grant.chat,
        `当前任务需要您的飞书项目 (${this.host}) 授权，但未检测到已存凭据，请点击下方按钮登录：`,
      )
      return { status: 'reauth_required', message: '未找到有效的飞书项目凭据，已私聊发送登录卡片' }
    }

    if (currentNow + this.config.refreshAheadMs < cred.expiresAt) {
      return { status: 'ready' }
    }

    if (cred.refreshToken === undefined) {
      if (currentNow < cred.expiresAt) return { status: 'ready' }
      await this.deleteCredential(userId)
      await this.triggerReauthDmSafely(
        userId,
        grant.grantor.name,
        grant.chat,
        `您的飞书项目 (${this.host}) 凭据已过期，请点击下方按钮重新登录：`,
      )
      return { status: 'reauth_required', message: '飞书项目登录已过期，已私聊发送重新登录卡片' }
    }

    const refreshed = await this.tryRefreshCredential(cred, signal)
    if (refreshed.kind === 'ok') return { status: 'ready' }
    if (refreshed.kind === 'rejected') {
      await this.deleteCredential(userId)
      await this.triggerReauthDmSafely(
        userId,
        grant.grantor.name,
        grant.chat,
        `您的飞书项目 (${this.host}) 登录状态已失效（${refreshed.message}），请点击下方按钮重新登录：`,
      )
      return { status: 'reauth_required', message: '飞书项目登录已失效，已私聊发送重新登录卡片' }
    }

    if (currentNow < cred.expiresAt) return { status: 'ready' }
    throw new Error(`Feishu Project token refresh failed transiently after expiry: ${refreshed.message}`)
  }

  private async triggerReauthDmSafely(
    userId: string,
    userName: string | undefined,
    preferredChat: ImChatKey | undefined,
    reasonText: string,
  ): Promise<void> {
    try {
      const result = await this.startOrJoinDmLogin({
        userId,
        ...userName === undefined ? {} : { userName },
        ...preferredChat === undefined ? {} : { preferredChat },
        reasonText,
      })
      if (!result.ok) {
        this.ctx.logger.warn('feishu-project-auth could not DM %s for re-login: %s', userId, result.error)
      }
    } catch (error) {
      this.ctx.logger.warn('feishu-project-auth re-login DM failed for %s: %s', userId, String(error))
    }
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Refresh and OAuth helpers

  private async getMetadata(signal?: AbortSignal): Promise<OAuthMetadata> {
    if (this.metadataCache !== undefined) return this.metadataCache
    const metadata = await discoverOAuth(this.host, this.fetchImpl, signal)
    this.metadataCache = metadata
    return metadata
  }

  private async ensureClientId(metadata: OAuthMetadata, forceRefresh = false, signal?: AbortSignal): Promise<string> {
    if (!forceRefresh) {
      const cached = this.oauthClients.get(this.host)
      if (cached !== undefined) return cached
    }
    const clientId = await registerClient(metadata, this.fetchImpl, signal, this.config.clientName)
    this.oauthClients.set(this.host, clientId)
    await this.domain?.table('oauth_clients').put(this.host, {
      host: this.host,
      clientId,
      updatedAt: this.now(),
    })
    return clientId
  }

  private async clearClientId(): Promise<void> {
    this.oauthClients.delete(this.host)
    await this.domain?.table('oauth_clients').delete(this.host)
  }

  private async tryRefreshCredential(
    cred: FeishuProjectCredential,
    signal?: AbortSignal,
  ): Promise<
    | { kind: 'ok'; cred: FeishuProjectCredential }
    | { kind: 'rejected'; message: string }
    | { kind: 'transient'; message: string }
  > {
    const inFlight = this.refreshLocks.get(cred.userId)
    if (inFlight !== undefined) return inFlight

    const run = (async (): Promise<
      | { kind: 'ok'; cred: FeishuProjectCredential }
      | { kind: 'rejected'; message: string }
      | { kind: 'transient'; message: string }
    > => {
      if (cred.refreshToken === undefined) {
        return { kind: 'rejected', message: 'missing refresh_token' }
      }
      let metadata: OAuthMetadata
      try {
        metadata = await this.getMetadata(signal)
      } catch (error) {
        return { kind: 'transient', message: error instanceof Error ? error.message : String(error) }
      }
      const result = await refreshAccessToken(metadata, cred.clientId, cred.refreshToken, this.fetchImpl, signal)
      if (result.kind === 'token') {
        const updated = await this.saveCredential(cred.userId, cred.userName, cred.clientId, result.token)
        return { kind: 'ok', cred: updated }
      }
      if (result.kind === 'rejected') {
        if (result.code === 'invalid_client') await this.clearClientId()
        return { kind: 'rejected', message: result.message }
      }
      return { kind: 'transient', message: result.message }
    })().finally(() => {
      if (this.refreshLocks.get(cred.userId) === run) {
        this.refreshLocks.delete(cred.userId)
      }
    })

    this.refreshLocks.set(cred.userId, run)
    return run
  }

  private async saveCredential(
    userId: string,
    userName: string | undefined,
    clientId: string,
    token: OAuthTokenSet,
  ): Promise<FeishuProjectCredential> {
    const currentNow = this.now()
    const record: FeishuProjectCredential = {
      key: scopedUserKey(this.host, userId),
      host: this.host,
      userId,
      ...userName === undefined ? {} : { userName },
      clientId,
      accessToken: token.accessToken,
      ...token.refreshToken === undefined ? {} : { refreshToken: token.refreshToken },
      expiresAt: currentNow + token.expiresIn * 1000,
      ...token.scope === undefined ? {} : { scope: token.scope },
      ...token.tokenType === undefined ? {} : { tokenType: token.tokenType },
      updatedAt: currentNow,
    }
    this.credentials.set(userId, record)
    await this.domain?.table('credentials').put(record.key, record)
    return record
  }

  private async deleteCredential(userId: string): Promise<void> {
    this.credentials.delete(userId)
    await this.domain?.table('credentials').delete(scopedUserKey(this.host, userId))
  }

  // ---------------------------------------------------------------------------------------------------------------
  // DM Device Code flow

  private resolveBot(preferredChat?: ImChatKey, preferredBotId?: string): Bot | undefined {
    if (preferredChat !== undefined && typeof this.ctx.im?.bot === 'function') {
      try {
        return this.ctx.im.bot(preferredChat)
      } catch {
        // Fall through to bot-id / satori bot list lookup.
      }
    }
    if (preferredBotId !== undefined && typeof this.ctx.im?.bot === 'function') {
      try {
        return this.ctx.im.bot(`${preferredBotId}|direct` as ImChatKey)
      } catch {
        // Fall through to satori bot list lookup.
      }
    }
    let bots: readonly Bot[] = []
    try {
      bots = (this.ctx.bots ?? []) as readonly Bot[]
    } catch {
      bots = []
    }
    if (bots.length === 0) return undefined
    const targetBotId = preferredBotId
      ?? (preferredChat === undefined ? undefined : this.ctx.im?.chat?.(preferredChat)?.bot)
    if (targetBotId !== undefined) {
      const matched = bots.find(bot => bot.id === targetBotId)
      if (matched !== undefined) return matched
    }
    if (preferredChat !== undefined) {
      const prefixMatched = bots.find(bot =>
        preferredChat.startsWith(`${bot.id}|`)
        || preferredChat.startsWith(`${bot.id}:`)
        || preferredChat.startsWith(`${bot.id}/`),
      )
      if (prefixMatched !== undefined) return prefixMatched
    }
    return bots[0]
  }

  private async startOrJoinDmLogin(params: {
    userId: string
    userName?: string
    preferredChat?: ImChatKey
    preferredBotId?: string
    reasonText?: string
    waiter?: CapabilityAcquireContext['complete']
    forceNew?: boolean
  }): Promise<{ ok: true } | { ok: false; error: string }> {
    const existing = this.pendingFlows.get(params.userId)
    if (existing !== undefined && !params.forceNew) {
      if (params.waiter !== undefined) existing.waiters.push(params.waiter)
      try {
        await existing.initPromise
        return { ok: true }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    }

    const carriedWaiters: Array<CapabilityAcquireContext['complete']> = []
    if (existing !== undefined && params.forceNew) {
      carriedWaiters.push(...existing.waiters)
      existing.waiters.length = 0
      existing.abort.abort(new Error('Restarted DM login'))
      this.pendingFlows.delete(params.userId)
    }
    if (params.waiter !== undefined) carriedWaiters.push(params.waiter)

    const bot = this.resolveBot(params.preferredChat, params.preferredBotId)
    if (bot === undefined) {
      const message = '当前没有可用的 IM 机器人实例，无法发送私聊登录卡片'
      await this.settleWaiters(carriedWaiters, { ok: false, error: message })
      return { ok: false, error: message }
    }

    const flowAbort = new AbortController()
    const combinedAbort = AbortSignal.any([this.lifecycleAbort.signal, flowAbort.signal])
    const flow: ActiveLoginFlow = {
      userId: params.userId,
      ...params.userName === undefined ? {} : { userName: params.userName },
      abort: flowAbort,
      waiters: carriedWaiters,
      bot,
      initPromise: Promise.resolve(),
    }

    const initPromise = this.initiateFlow(flow, combinedAbort, params.reasonText)
    ;(flow as { initPromise: Promise<void> }).initPromise = initPromise
    this.pendingFlows.set(params.userId, flow)

    try {
      await initPromise
    } catch (error) {
      if (this.pendingFlows.get(params.userId) === flow) {
        this.pendingFlows.delete(params.userId)
      }
      const message = error instanceof Error ? error.message : String(error)
      await this.settleWaiters(flow.waiters, { ok: false, error: message })
      return { ok: false, error: message }
    }

    // Spawn the background polling loop detached from acquire()'s immediate return.
    void this.pollFlow(flow, combinedAbort).catch((error: unknown) => {
      if (!isAbortError(error, combinedAbort)) {
        this.ctx.logger.warn('feishu-project-auth pollFlow(%s) crashed: %s', params.userId, String(error))
      }
    })
    return { ok: true }
  }

  private async initiateFlow(flow: ActiveLoginFlow, signal: AbortSignal, reasonText?: string): Promise<void> {
    const metadata = await this.getMetadata(signal)
    let clientId = await this.ensureClientId(metadata, false, signal)
    let device: DeviceAuthorization
    try {
      device = await startDeviceCode(metadata, clientId, this.fetchImpl, signal)
    } catch {
      clientId = await this.ensureClientId(metadata, true, signal)
      device = await startDeviceCode(metadata, clientId, this.fetchImpl, signal)
    }

    flow.metadata = metadata
    flow.clientId = clientId
    flow.device = device

    const card = buildPendingLoginCard(this.host, device.userCode, device.verificationUrl, reasonText)
    let sent
    try {
      sent = await flow.bot!.send({ chat: { id: flow.userId, type: 'direct' } }, card)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      throw new Error(`无法发送私聊登录卡片，请先私聊机器人任意消息后重试（${detail}）`)
    }

    flow.handle = sent.handle
    this.dmHandles.set(flow.userId, sent.handle)
    const partId = sent.handle.parts[0]?.id ?? ''
    const cardRecord: DmLoginCardRecord = {
      key: scopedUserKey(this.host, flow.userId),
      host: this.host,
      userId: flow.userId,
      botId: flow.bot!.id,
      chatId: sent.handle.target.chat.id,
      messageId: partId,
      verificationUrl: device.verificationUrl,
      userCode: device.userCode,
      status: 'pending',
      updatedAt: this.now(),
    }
    this.dmCards.set(flow.userId, cardRecord)
    await this.domain?.table('dm_cards').put(cardRecord.key, cardRecord)
  }

  private async pollFlow(flow: ActiveLoginFlow, signal: AbortSignal): Promise<void> {
    const { metadata, clientId, device } = flow
    if (metadata === undefined || clientId === undefined || device === undefined) return

    const lifetimeMs = Math.min(this.config.pollTimeoutMs, device.expiresIn * 1000)
    const deadline = this.now() + lifetimeMs
    let intervalMs = Math.max(this.config.pollIntervalFloorMs, device.intervalSeconds * 1000)

    try {
      while (!signal.aborted && this.now() < deadline) {
        try {
          await sleep(intervalMs, signal)
        } catch {
          return
        }
        if (signal.aborted) return

        const outcome = await pollDeviceCodeOnce(metadata, clientId, device.deviceCode, this.fetchImpl, signal)
        if (outcome.kind === 'pending') continue
        if (outcome.kind === 'slow_down') {
          intervalMs += this.config.pollIntervalFloorMs >= 1000 ? 5000 : this.config.pollIntervalFloorMs
          continue
        }
        if (outcome.kind === 'token') {
          const cred = await this.saveCredential(flow.userId, flow.userName, clientId, outcome.token)
          await this.updateDmCard(
            flow.userId,
            flow.bot,
            buildAuthenticatedCard(this.host, flow.userId, cred.expiresAt),
            'authenticated',
          )
          if (this.pendingFlows.get(flow.userId) === flow) {
            this.pendingFlows.delete(flow.userId)
          }
          await this.imAuth?.notifyUserReauthenticated(CAPABILITY_ID, flow.userId)
          await this.settleWaiters(flow.waiters, { ok: true, message: '飞书项目登录并授权成功' })
          return
        }

        const failureReason = outcome.message
        await this.updateDmCard(
          flow.userId,
          flow.bot,
          buildFailedCard(this.host, flow.userId, failureReason),
          'failed',
          failureReason,
        )
        if (this.pendingFlows.get(flow.userId) === flow) {
          this.pendingFlows.delete(flow.userId)
        }
        await this.settleWaiters(flow.waiters, { ok: false, error: failureReason })
        return
      }

      if (!signal.aborted) {
        const timeoutMsg = '登录授权已超时，请点击下方按钮重新发起'
        await this.updateDmCard(
          flow.userId,
          flow.bot,
          buildFailedCard(this.host, flow.userId, timeoutMsg),
          'failed',
          timeoutMsg,
        )
        if (this.pendingFlows.get(flow.userId) === flow) {
          this.pendingFlows.delete(flow.userId)
        }
        await this.settleWaiters(flow.waiters, { ok: false, error: timeoutMsg })
      }
    } catch (error) {
      if (isAbortError(error, signal)) return
      const errMsg = error instanceof Error ? error.message : String(error)
      await this.updateDmCard(
        flow.userId,
        flow.bot,
        buildFailedCard(this.host, flow.userId, errMsg),
        'failed',
        errMsg,
      )
      if (this.pendingFlows.get(flow.userId) === flow) {
        this.pendingFlows.delete(flow.userId)
      }
      await this.settleWaiters(flow.waiters, { ok: false, error: errMsg })
    }
  }

  private async settleWaiters(
    waiters: Array<CapabilityAcquireContext['complete']>,
    result: { ok: true; message?: string } | { ok: false; error: string },
  ): Promise<void> {
    const snapshot = waiters.splice(0, waiters.length)
    for (const complete of snapshot) {
      try {
        await complete(result)
      } catch (error) {
        this.ctx.logger.warn('feishu-project-auth waiter settle failed: %s', String(error))
      }
    }
  }

  private async updateDmCard(
    userId: string,
    preferredBot: Bot | undefined,
    content: Element<'message'>,
    status: DmLoginCardRecord['status'],
    statusMessage?: string,
  ): Promise<void> {
    const existingRecord = this.dmCards.get(userId)
    const bot = preferredBot ?? this.resolveBot(undefined, existingRecord?.botId)
    let handle = this.dmHandles.get(userId)
    if (handle === undefined && existingRecord !== undefined && existingRecord.messageId && bot !== undefined && typeof bot.handleOf === 'function') {
      handle = bot.handleOf(
        { id: existingRecord.messageId, chat: { id: existingRecord.chatId, type: 'direct' } },
        'card',
        'card-inline',
      )
    }

    try {
      if (bot !== undefined && handle !== undefined) {
        const edited = await bot.edit(handle, content, { strategy: 'in-place' })
        if (edited?.handle !== undefined) handle = edited.handle
        this.dmHandles.set(userId, handle)
      } else if (bot !== undefined) {
        const sent = await bot.send({ chat: { id: userId, type: 'direct' } }, content)
        handle = sent.handle
        this.dmHandles.set(userId, handle)
      }
    } catch {
      if (bot !== undefined) {
        try {
          const sent = await bot.send({ chat: { id: userId, type: 'direct' } }, content)
          handle = sent.handle
          this.dmHandles.set(userId, handle)
        } catch (sendError) {
          this.ctx.logger.warn('feishu-project-auth could not update DM card for %s: %s', userId, String(sendError))
        }
      }
    }

    if (existingRecord !== undefined || handle !== undefined) {
      const nextRecord: DmLoginCardRecord = {
        key: scopedUserKey(this.host, userId),
        host: this.host,
        userId,
        botId: handle?.bot ?? existingRecord?.botId ?? bot?.id ?? '',
        chatId: handle?.target.chat.id ?? existingRecord?.chatId ?? userId,
        messageId: handle?.parts[0]?.id ?? existingRecord?.messageId ?? '',
        ...existingRecord?.verificationUrl === undefined ? {} : { verificationUrl: existingRecord.verificationUrl },
        ...existingRecord?.userCode === undefined ? {} : { userCode: existingRecord.userCode },
        status,
        ...statusMessage === undefined ? {} : { statusMessage },
        updatedAt: this.now(),
      }
      this.dmCards.set(userId, nextRecord)
      await this.domain?.table('dm_cards').put(nextRecord.key, nextRecord)
    }
  }

  // ---------------------------------------------------------------------------------------------------------------
  // DM card button handling

  private markSeenButton(raw: ButtonEvent | undefined, fallbackKey: string): boolean {
    if (raw !== undefined) {
      if (this.seenRawButtons.has(raw)) return false
      this.seenRawButtons.add(raw)
    }
    if (this.seenButtonKeys.has(fallbackKey)) return false
    if (this.seenButtonKeys.size >= MAX_SEEN_KEYS) {
      const oldest = this.seenButtonKeys.values().next().value
      if (oldest !== undefined) this.seenButtonKeys.delete(oldest)
    }
    this.seenButtonKeys.add(fallbackKey)
    return true
  }

  private async handleRawButton(button: ButtonEvent): Promise<void> {
    if (!button.id.startsWith(CLEAR_BUTTON_PREFIX) && !button.id.startsWith(RETRY_BUTTON_PREFIX)) return
    const key = `${button.bot.id}:${button.message?.id ?? ''}:${button.id}:${button.time}`
    if (!this.markSeenButton(button, key)) return
    await this.dispatchDmButton(button.id, button.user.id, button.user.name, button.bot.id, button)
  }

  private async handleImButton(event: ImButtonEvent): Promise<void> {
    if (!event.id.startsWith(CLEAR_BUTTON_PREFIX) && !event.id.startsWith(RETRY_BUTTON_PREFIX)) return
    const msgId = event.raw?.message?.id ?? event.message?.key ?? ''
    const key = `${event.bot.id}:${msgId}:${event.id}:${event.time}`
    if (!this.markSeenButton(event.raw, key)) return
    await this.dispatchDmButton(event.id, event.user.id, event.user.name, event.bot.id, event.raw)
  }

  private async dispatchDmButton(
    buttonId: string,
    actorId: string,
    actorName: string | undefined,
    botId: string,
    raw?: ButtonEvent,
  ): Promise<void> {
    if (buttonId.startsWith(CLEAR_BUTTON_PREFIX)) {
      const targetUserId = buttonId.slice(CLEAR_BUTTON_PREFIX.length)
      if (actorId !== targetUserId) {
        await raw?.respond?.({ toast: { type: 'error', content: '仅本人可管理此飞书项目凭据' } })
        return
      }
      const pending = this.pendingFlows.get(targetUserId)
      if (pending !== undefined) {
        pending.abort.abort(new Error('Credentials cleared by user'))
        this.pendingFlows.delete(targetUserId)
        await this.settleWaiters(pending.waiters, { ok: false, error: '用户清除了飞书项目登录凭据' })
      }
      await this.deleteCredential(targetUserId)
      await this.imAuth?.revokeUserCapability(
        CAPABILITY_ID,
        targetUserId,
        '用户在私聊中清除了已保存的飞书项目凭据',
      )
      await this.updateDmCard(
        targetUserId,
        this.resolveBot(undefined, botId),
        buildClearedCard(this.host, targetUserId),
        'failed',
        '凭据已清除',
      )
      await raw?.respond?.({ toast: { type: 'success', content: '已清除保存的飞书项目凭据' } })
      return
    }

    if (buttonId.startsWith(RETRY_BUTTON_PREFIX)) {
      const targetUserId = buttonId.slice(RETRY_BUTTON_PREFIX.length)
      if (actorId !== targetUserId) {
        await raw?.respond?.({ toast: { type: 'error', content: '仅本人可重新发起此登录流程' } })
        return
      }
      const started = await this.startOrJoinDmLogin({
        userId: targetUserId,
        ...actorName === undefined ? {} : { userName: actorName },
        preferredBotId: botId,
        forceNew: true,
      })
      if (!started.ok) {
        await raw?.respond?.({ toast: { type: 'error', content: started.error } })
        return
      }
      await raw?.respond?.({ toast: { type: 'info', content: '已重新发送飞书项目登录链接，请点击卡片按钮完成授权' } })
    }
  }
}
