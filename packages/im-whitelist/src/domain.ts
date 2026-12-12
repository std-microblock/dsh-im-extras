/**
 * Durable storage domain for allowed chats/DMs, admins, approval requests,
 * audit log records, and per-chat usage statistics.
 *
 * @module dsh-im-whitelist/domain
 */
import { z } from 'zod'
import { defineDomain, domainTable, type Domain } from '@deepseek-ai/dsh-storage-domain'

export type WhitelistChatType = 'group' | 'topic' | 'direct' | 'unknown'

export interface ActorRef {
  id: string
  name?: string
  kind?: 'user' | 'panel' | 'system'
}

export interface CardLocation {
  botId: string
  chatKey: string
  chatId: string
  chatType: WhitelistChatType
  messageId: string
  sentAt?: number
}

export interface WhitelistGlobalState {
  nextRequestId: number
  nextAuditId: number
  /** Canonical chat keys already seeded from `config.defaultAllowedChats` (prevents re-adding after revoke). */
  seededChats: string[]
}

export interface WhitelistEntry {
  chatKey: string
  botId: string
  chatId: string
  chatType: WhitelistChatType
  name?: string
  source: 'default' | 'approval' | 'panel'
  addedBy: ActorRef
  addedAt: number
  note?: string
  requestId?: number
  approvalCard?: CardLocation
  updatedAt: number
}

export interface AdminRecord {
  userId: string
  name?: string
  source: 'config' | 'panel'
  addedBy: string
  addedAt: number
  note?: string
}

export type RequestStatus = 'pending' | 'approved' | 'rejected' | 'revoked'

export interface ApprovalRequestRecord {
  id: number
  chatKey: string
  botId: string
  chatId: string
  chatType: WhitelistChatType
  chatName?: string
  applicant: ActorRef
  requestedAt: number
  status: RequestStatus
  approvalCard?: CardLocation
  noticeCards: CardLocation[]
  decidedBy?: ActorRef
  decidedAt?: number
  decisionNote?: string
  revokedBy?: ActorRef
  revokedAt?: number
  revokeNote?: string
  updatedAt: number
}

export type AuditAction =
  | 'request'
  | 'approve'
  | 'reject'
  | 'revoke'
  | 'panel_add'
  | 'panel_remove'
  | 'admin_add'
  | 'admin_remove'

export interface AuditEntry {
  id: number
  at: number
  action: AuditAction
  chatKey?: string
  chatId?: string
  chatName?: string
  chatType?: WhitelistChatType
  requestId?: number
  applicant?: ActorRef
  actor: ActorRef
  targetUser?: ActorRef
  note?: string
}

export interface DailyBucket {
  messages: number
  triggers: number
  turns: number
}

export interface ChatUsageStats {
  chatKey: string
  totalMessages: number
  addressedTriggers: number
  blockedTriggers: number
  turnsCompleted: number
  turnsErrored: number
  recentUsers: string[]
  daily: Record<string, DailyBucket>
  lastMessageAt?: number
  lastTriggerAt?: number
  lastTurnAt?: number
  lastBlockedAt?: number
  updatedAt: number
}

const chatTypeSchema = z.enum(['group', 'topic', 'direct', 'unknown'])

const actorRefSchema = z.looseObject({
  id: z.string(),
  name: z.exactOptional(z.string()),
  kind: z.exactOptional(z.enum(['user', 'panel', 'system'])),
})

const cardLocationSchema = z.looseObject({
  botId: z.string(),
  chatKey: z.string(),
  chatId: z.string(),
  chatType: chatTypeSchema,
  messageId: z.string(),
  sentAt: z.exactOptional(z.number()),
})

const globalStateSchema = z.object({
  nextRequestId: z.number(),
  nextAuditId: z.number(),
  seededChats: z.array(z.string()),
})

const whitelistEntrySchema = z.looseObject({
  chatKey: z.string(),
  botId: z.string(),
  chatId: z.string(),
  chatType: chatTypeSchema,
  name: z.exactOptional(z.string()),
  source: z.enum(['default', 'approval', 'panel']),
  addedBy: actorRefSchema,
  addedAt: z.number(),
  note: z.exactOptional(z.string()),
  requestId: z.exactOptional(z.number()),
  approvalCard: z.exactOptional(cardLocationSchema),
  updatedAt: z.number(),
})

const adminRecordSchema = z.looseObject({
  userId: z.string(),
  name: z.exactOptional(z.string()),
  source: z.enum(['config', 'panel']),
  addedBy: z.string(),
  addedAt: z.number(),
  note: z.exactOptional(z.string()),
})

const approvalRequestSchema = z.looseObject({
  id: z.number(),
  chatKey: z.string(),
  botId: z.string(),
  chatId: z.string(),
  chatType: chatTypeSchema,
  chatName: z.exactOptional(z.string()),
  applicant: actorRefSchema,
  requestedAt: z.number(),
  status: z.enum(['pending', 'approved', 'rejected', 'revoked']),
  approvalCard: z.exactOptional(cardLocationSchema),
  noticeCards: z.array(cardLocationSchema),
  decidedBy: z.exactOptional(actorRefSchema),
  decidedAt: z.exactOptional(z.number()),
  decisionNote: z.exactOptional(z.string()),
  revokedBy: z.exactOptional(actorRefSchema),
  revokedAt: z.exactOptional(z.number()),
  revokeNote: z.exactOptional(z.string()),
  updatedAt: z.number(),
})

const auditEntrySchema = z.looseObject({
  id: z.number(),
  at: z.number(),
  action: z.enum([
    'request',
    'approve',
    'reject',
    'revoke',
    'panel_add',
    'panel_remove',
    'admin_add',
    'admin_remove',
  ]),
  chatKey: z.exactOptional(z.string()),
  chatId: z.exactOptional(z.string()),
  chatName: z.exactOptional(z.string()),
  chatType: z.exactOptional(chatTypeSchema),
  requestId: z.exactOptional(z.number()),
  applicant: z.exactOptional(actorRefSchema),
  actor: actorRefSchema,
  targetUser: z.exactOptional(actorRefSchema),
  note: z.exactOptional(z.string()),
})

const dailyBucketSchema = z.looseObject({
  messages: z.number(),
  triggers: z.number(),
  turns: z.number(),
})

const chatUsageStatsSchema = z.looseObject({
  chatKey: z.string(),
  totalMessages: z.number(),
  addressedTriggers: z.number(),
  blockedTriggers: z.number(),
  turnsCompleted: z.number(),
  turnsErrored: z.number(),
  recentUsers: z.array(z.string()),
  daily: z.record(z.string(), dailyBucketSchema),
  lastMessageAt: z.exactOptional(z.number()),
  lastTriggerAt: z.exactOptional(z.number()),
  lastTurnAt: z.exactOptional(z.number()),
  lastBlockedAt: z.exactOptional(z.number()),
  updatedAt: z.number(),
})

/** Build a durable storage domain definition for the configured domain name. */
export function createWhitelistDomain(name = 'im_whitelist') {
  return defineDomain({
    name,
    version: 1,
    global: {
      schema: globalStateSchema,
      initial: { nextRequestId: 1, nextAuditId: 1, seededChats: [] } satisfies WhitelistGlobalState,
    },
    tables: {
      whitelist: domainTable<string, WhitelistEntry>(whitelistEntrySchema),
      admins: domainTable<string, AdminRecord>(adminRecordSchema),
      requests: domainTable<string, ApprovalRequestRecord>(approvalRequestSchema),
      audit: domainTable<string, AuditEntry>(auditEntrySchema),
      stats: domainTable<string, ChatUsageStats>(chatUsageStatsSchema),
    },
  })
}

/** The default `im_whitelist` durable storage domain. */
export const imWhitelistDomain = createWhitelistDomain()

/** Typed handle of the whitelist storage domain. */
export type ImWhitelistDomain = Domain<typeof imWhitelistDomain>

/** Format a zero-padded audit table key so chronological ordering stays lexical. */
export function auditKey(id: number): string {
  return String(id).padStart(10, '0')
}

/** Format a Unix ms timestamp into `YYYY-MM-DD` in Asia/Shanghai for daily stats bucketing. */
export function shanghaiDayKey(at: number): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date(at))
    const year = parts.find(p => p.type === 'year')?.value ?? '1970'
    const month = parts.find(p => p.type === 'month')?.value ?? '01'
    const day = parts.find(p => p.type === 'day')?.value ?? '01'
    return `${year}-${month}-${day}`
  } catch {
    return new Date(at).toISOString().slice(0, 10)
  }
}
