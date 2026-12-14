/**
 * `dsh-im-whitelist` — Chat & DM whitelist access control for DSH IM bots.
 *
 * Provides `ctx.imWhitelist` ({@link ImWhitelistService}), registers an `im/message` waterfall gate
 * ahead of `im-session-commands` and `im-dispatch`, handles interactive request / approval / revoke
 * cards in a designated approval chat, records full audit trails & per-chat usage statistics, and
 * mounts the「白名单权限」tab in `dsh-im-panel`.
 *
 * @module dsh-im-whitelist
 */
import { Service, type Context } from '@deepseek-ai/cordis'
import type { ImChat, ImChatKey, ImMessageEvent, ImOutcome } from '@deepseek-ai/dsh-im'
import type {} from '@deepseek-ai/dsh-storage-domain'
import { Config } from './config.ts'
import { ImWhitelistHost } from './host.ts'
import { registerPanelTab, WHITELIST_PANEL_TAB } from './panel.ts'

export { Config, normalizeChatKey, normalizeUserId, splitKey, type ImWhitelistConfig } from './config.ts'
export {
  APPLY_BUTTON_PREFIX, APPROVE_BUTTON_PREFIX, REJECT_BUTTON_PREFIX, REVOKE_BUTTON_PREFIX,
  WHITELIST_CARD_MARKERS, actorText, buildApprovalCard, buildApprovedNoticeCard,
  buildPendingNoticeCard, buildRejectedNoticeCard, buildRevokedNoticeCard,
  buildUnwhitelistedNoticeCard, chatTypeLabel, formatShanghaiTime, parseWhitelistButtonId,
  pureDisplayName,
} from './cards.ts'
export {
  auditKey, createWhitelistDomain, imWhitelistDomain, shanghaiDayKey, type ActorRef, type AdminRecord,
  type ApprovalRequestRecord, type AuditAction, type AuditEntry, type CardLocation,
  type ChatUsageStats, type DailyBucket, type ImWhitelistDomain, type RequestStatus,
  type WhitelistChatType, type WhitelistEntry, type WhitelistGlobalState,
} from './domain.ts'
export { ImWhitelistHost, type WhitelistHostOptions } from './host.ts'
export { WHITELIST_PANEL_TAB, handlePanelCommand, handlePanelRead, registerPanelTab } from './panel.ts'
export type * from './panel-types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Chat/DM whitelist, approval workflow, admin registry, and usage statistics. */
    imWhitelist: ImWhitelistService
  }
}

export const name = 'im-whitelist'

/** Single-process Cordis service provided as `ctx.imWhitelist`. */
export class ImWhitelistService extends Service {
  static inject = ['im', 'storageDomain']
  static Config = Config

  readonly host: ImWhitelistHost
  private readonly home: Context

  constructor(ctx: Context, readonly config: Config) {
    super(ctx, 'imWhitelist')
    this.home = ctx
    this.host = new ImWhitelistHost({ ctx, im: ctx.im, config })
  }

  async* [Service.init](): AsyncGenerator<() => Promise<void>, void> {
    await this.host.open()
    this.home.on(
      'im/message',
      (event: ImMessageEvent, next: () => Promise<ImOutcome>) => this.host.handleMessage(event, next),
      { prepend: true },
    )
    registerPanelTab(this.home, this.host)
    yield async () => { await this.host.dispose() }
  }

  isWhitelisted(chatKey: string): boolean {
    return this.host.isWhitelisted(chatKey)
  }

  isChatAllowed(chat: ImChat | ImChatKey): boolean {
    return this.host.isChatAllowed(chat)
  }

  isAdmin(userId: string): boolean {
    return this.host.isAdmin(userId)
  }

  listWhitelist() {
    return this.host.listWhitelist()
  }

  listAdmins() {
    return this.host.listAdmins()
  }

  listRequests() {
    return this.host.listRequests()
  }

  listAudit(limit?: number) {
    return this.host.listAudit(limit)
  }
}

export default ImWhitelistService
