/**
 * Durable storage domain (`feishu_project_auth`) for user OAuth credentials, dynamic client registrations,
 * and proactive DM login cards.
 *
 * @module dsh-feishu-project-auth/domain
 */
import { z } from 'zod'
import { defineDomain, domainTable, type Domain } from '@deepseek-ai/dsh-storage-domain'

/** Per-user stored OAuth token set for one Feishu Project host. */
export interface FeishuProjectCredential {
  /** Composite key `${host}\u0000${userId}`. */
  key: string
  host: string
  userId: string
  userName?: string
  clientId: string
  accessToken: string
  refreshToken?: string
  expiresAt: number
  scope?: string
  tokenType?: string
  updatedAt: number
}

/** Dynamically registered public OAuth client for one Feishu Project host. */
export interface OAuthClientRecord {
  host: string
  clientId: string
  updatedAt: number
}

/** Latest DM login card handle sent to one user on one host. */
export interface DmLoginCardRecord {
  /** Composite key `${host}\u0000${userId}`. */
  key: string
  host: string
  userId: string
  botId: string
  chatId: string
  messageId: string
  verificationUrl?: string
  userCode?: string
  status: 'pending' | 'authenticated' | 'failed'
  statusMessage?: string
  updatedAt: number
}

const credentialSchema = z.looseObject({
  key: z.string(),
  host: z.string(),
  userId: z.string(),
  userName: z.exactOptional(z.string()),
  clientId: z.string(),
  accessToken: z.string(),
  refreshToken: z.exactOptional(z.string()),
  expiresAt: z.number(),
  scope: z.exactOptional(z.string()),
  tokenType: z.exactOptional(z.string()),
  updatedAt: z.number(),
})

const oauthClientSchema = z.looseObject({
  host: z.string(),
  clientId: z.string(),
  updatedAt: z.number(),
})

const dmCardSchema = z.looseObject({
  key: z.string(),
  host: z.string(),
  userId: z.string(),
  botId: z.string(),
  chatId: z.string(),
  messageId: z.string(),
  verificationUrl: z.exactOptional(z.string()),
  userCode: z.exactOptional(z.string()),
  status: z.enum(['pending', 'authenticated', 'failed']),
  statusMessage: z.exactOptional(z.string()),
  updatedAt: z.number(),
})

/** The `feishu_project_auth` storage domain. */
export const feishuProjectAuthDomain = defineDomain({
  name: 'feishu_project_auth',
  version: 1,
  tables: {
    credentials: domainTable<string, FeishuProjectCredential>(credentialSchema),
    oauth_clients: domainTable<string, OAuthClientRecord>(oauthClientSchema),
    dm_cards: domainTable<string, DmLoginCardRecord>(dmCardSchema),
  },
})

/** Typed handle of `feishu_project_auth`. */
export type FeishuProjectAuthDomain = Domain<typeof feishuProjectAuthDomain>

/** Composite storage key for per-host, per-user records. */
export function scopedUserKey(host: string, userId: string): string {
  return `${host}\u0000${userId}`
}
