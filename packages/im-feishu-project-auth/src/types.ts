/**
 * Structural interfaces matching `dsh-im-session-auth` without creating a cross-package runtime dependency.
 *
 * @module dsh-feishu-project-auth/types
 */
import type { ImChatKey } from '@deepseek-ai/dsh-im'
import type { SessionId } from '@deepseek-ai/dsh-session'

/** Platform user identity as tracked by session auth. */
export interface SessionUser {
  id: string
  name?: string
}

/** Lifecycle status of one capability grant on a session. */
export type GrantStatus = 'pending' | 'active' | 'reauth_required' | 'revoked'

/** Durable grant record owned by `dsh-im-session-auth`. */
export interface SessionGrantRecord {
  key: string
  sessionId: SessionId
  capabilityId: string
  status: GrantStatus
  grantor: SessionUser
  chat?: ImChatKey
  cardId?: string
  statusMessage?: string
  meta?: Record<string, unknown>
  createdAt: number
  updatedAt: number
}

/** Context handed to {@link CapabilityProvider.acquire}. */
export interface CapabilityAcquireContext {
  sessionId: SessionId
  grantor: SessionUser
  chat: ImChatKey
  cardId: string
  reason?: string
  complete(result: { ok: true; message?: string; meta?: Record<string, unknown> } | { ok: false; error: string }): Promise<void>
}

/** Initial outcome returned by {@link CapabilityProvider.acquire}. */
export type AcquireOutcome =
  | { status: 'granted'; message?: string; meta?: Record<string, unknown> }
  | { status: 'pending'; message?: string; meta?: Record<string, unknown> }
  | { status: 'failed'; error: string }

/** Readiness outcome returned by {@link CapabilityProvider.ensureReady}. */
export type EnsureReadyOutcome =
  | { status: 'ready'; meta?: Record<string, unknown> }
  | { status: 'reauth_required'; message: string }
  | { status: 'revoked'; message: string }

/** Environment variables contributed for sessions with an active grant. */
export interface CapabilityExecEnv {
  readonly variables: Readonly<Record<string, { description: string }>>
  resolve(grant: SessionGrantRecord, agent: unknown): Readonly<Record<string, string | undefined>>
}

/** Provider interface expected by `ctx.imAuth.registerProvider`. */
export interface CapabilityProvider {
  readonly id: string
  readonly title: string
  readonly description: string
  readonly requestGuidance?: string
  readonly activeGuidance?: string
  readonly execEnv?: CapabilityExecEnv
  acquire(context: CapabilityAcquireContext): AcquireOutcome | Promise<AcquireOutcome>
  tryAutoAcquire?(context: {
    sessionId: SessionId
    grantor: SessionUser
    chat: ImChatKey
    reason?: string
  }): { status: 'granted'; message?: string; meta?: Record<string, unknown> } | undefined
    | Promise<{ status: 'granted'; message?: string; meta?: Record<string, unknown> } | undefined>
  ensureReady?(grant: SessionGrantRecord, signal: AbortSignal): EnsureReadyOutcome | Promise<EnsureReadyOutcome>
  onRevoke?(grant: SessionGrantRecord, reason: string): void | Promise<void>
}

/** Structural slice of `ctx.imAuth` consumed by `dsh-feishu-project-auth`. */
export interface ImAuthLike {
  registerProvider(provider: CapabilityProvider): () => void
  revokeUserCapability(capabilityId: string, userId: string, reason: string): Promise<number>
  notifyUserReauthenticated(capabilityId: string, userId: string): Promise<number>
}
