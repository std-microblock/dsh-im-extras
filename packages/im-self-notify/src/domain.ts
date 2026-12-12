/**
 * Durable storage of self-notify links and keyed upserted sessions.
 *
 * The declaration is the plain descriptor `defineDomain` returns — the facility reads
 * `name`, `version`, and each table's `valueSchema.parse` — so the plugin needs no
 * runtime import of `@deepseek-ai/dsh-storage-domain`.
 *
 * @module dsh-im-self-notify/domain
 */

import { z } from 'zod'
import type { DomainLike, DomainSpecLike, KvTableLike } from './types.ts'

export interface SelfNotifyLink {
  /** The session every delivery through this handle lands in. */
  session: string
  /** When the handle was minted, Unix milliseconds. */
  createdAt: number
  /** When it last delivered, Unix milliseconds; absent until the first delivery. */
  lastUsedAt?: number
}

export interface SelfNotifySession {
  /** Hosted IM session id (`im-...`). */
  sessionId: string
  /** Hosted IM session key (`task:<id>` or `self-notify:<key>`). */
  sessionKey: string
  /** Task number in `ctx.imTasks`, when created through the task service. */
  taskId?: number
  /** Link handle that created this session. */
  createdByHandle: string
  /** Minting session that owned that handle. */
  createdBySession: string
  /** When the session was created, Unix milliseconds. */
  createdAt: number
  /** When it was last created, moved or steered, Unix milliseconds. */
  lastUsedAt: number
}

const linkSchema = z.object({
  session: z.string(),
  createdAt: z.number(),
  lastUsedAt: z.exactOptional(z.number()),
})

const sessionSchema = z.object({
  sessionId: z.string(),
  sessionKey: z.string(),
  taskId: z.exactOptional(z.number().int().positive()),
  createdByHandle: z.string(),
  createdBySession: z.string(),
  createdAt: z.number(),
  lastUsedAt: z.number(),
})

/** Build a self-notify storage domain descriptor for the configured domain name. */
export function createSelfNotifyDomain(name = 'im_self_notify'): DomainSpecLike {
  return {
    name,
    version: 1,
    tables: {
      links: { valueSchema: linkSchema },
      sessions: { valueSchema: sessionSchema },
    },
  }
}

/** Default self-notify storage domain (`im_self_notify`). */
export const selfNotifyDomain = createSelfNotifyDomain()

export type SelfNotifyLinks = KvTableLike<SelfNotifyLink>
export type SelfNotifySessions = KvTableLike<SelfNotifySession>

export interface SelfNotifyStore {
  links: SelfNotifyLinks
  sessions: SelfNotifySessions
  close(): Promise<void>
}

export function selfNotifyStore(domain: DomainLike): SelfNotifyStore {
  return {
    links: domain.table('links') as KvTableLike<SelfNotifyLink>,
    sessions: domain.table('sessions') as KvTableLike<SelfNotifySession>,
    close: () => domain.close(),
  }
}
