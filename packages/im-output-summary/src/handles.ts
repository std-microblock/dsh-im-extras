/**
 * Durable store of active streamed progress card handles and sticky output silences (domain `im_output_summary`),
 * keyed by session id.
 *
 * When a turn opens an `edit`-capable message stream (e.g. a Feishu card patched via `PATCH /im/v1/messages/:id`),
 * its minimal `MessageHandle` is saved here. Normal settlement clears the row; a crash or graceful shutdown
 * (`activity.disposed`) leaves it behind so the resumed turn can pass `resumeHandle` and keep streaming in place on
 * the original message instead of posting a fresh card.
 *
 * A session that once called `no_output` stays silent across later turns and process restarts until a real person
 * speaks in it: that state is the presence of a row in `silences` (`{ since }`), with no expiry.
 */
import { z } from 'zod'
import type { Context } from '@deepseek-ai/cordis'
import { h, type ChatRef, type MessageHandle, type SentPart, type Target } from '@deepseek-ai/cordis-plugin-im-core'
import type { ImChatKey } from '@deepseek-ai/dsh-im'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { defineDomain, domainTable, type Domain } from '@deepseek-ai/dsh-storage-domain'

/** Default maximum age (30 minutes) of a stored handle eligible for in-place resume. */
export const RESUME_HANDLE_MAX_AGE_MS = 30 * 60_000

/** Minimal serializable snapshot of one active streamed message handle. */
export interface StoredStreamHandle {
  chat: ImChatKey
  bot: string
  target: Target
  mode: string
  parts: Array<{
    id: string
    kind: string
    time: number
    referrer?: unknown
  }>
  createdAt: number
  edits: number
  state?: unknown
  updatedAt: number
}

/** A session whose automatic output stays suppressed until a person writes in it (presence is the state). */
export interface StoredSilence {
  /** Epoch milliseconds when the session was first silenced. */
  since: number
}

const storedChatKey = z.string().transform((value): ImChatKey => value as ImChatKey)

const storedBaseChatSchema = z.looseObject({
  id: z.string(),
  type: z.string().transform((value): ChatRef['type'] => value as ChatRef['type']),
  name: z.exactOptional(z.string()),
})

const storedChatRefSchema = z.looseObject({
  id: z.string(),
  type: z.string().transform((value): ChatRef['type'] => value as ChatRef['type']),
  name: z.exactOptional(z.string()),
  parent: z.exactOptional(storedBaseChatSchema),
  rootMessageId: z.exactOptional(z.string()),
})

const storedPartSchema = z.looseObject({
  id: z.string(),
  kind: z.string(),
  time: z.number(),
  referrer: z.unknown().optional(),
})

const storedTargetSchema = z.looseObject({
  chat: storedChatRefSchema,
  referrer: z.unknown().optional(),
})

const streamHandleSchema = z.looseObject({
  chat: storedChatKey,
  bot: z.string(),
  target: storedTargetSchema,
  mode: z.string(),
  parts: z.array(storedPartSchema).min(1),
  createdAt: z.number(),
  edits: z.number().int().nonnegative(),
  state: z.unknown().optional(),
  updatedAt: z.number(),
})

const storedSilenceSchema = z.object({
  since: z.number(),
})

/**
 * The `im_output_summary` storage domain: one active stream handle per session id, plus the sticky silence row.
 *
 * Version stays 1: `silences` is an added table, the existing `streams` records are unchanged, and an older snapshot
 * without the new table loads as an empty silence table. Do not bump it — older readers must stay compatible during
 * an HMR rollback.
 */
export const imOutputSummaryDomain = defineDomain({
  name: 'im_output_summary',
  version: 1,
  tables: {
    streams: domainTable<string, StoredStreamHandle>(streamHandleSchema),
    silences: domainTable<string, StoredSilence>(storedSilenceSchema),
  },
})

export type ImOutputSummaryDomain = Domain<typeof imOutputSummaryDomain>

/** Synchronous lookup + durable persistence for resumable stream handles. */
export interface StreamHandleStore {
  /** Resumable handle for `sessionId` in `chat` (undefined if absent, wrong chat, or expired). */
  get(sessionId: SessionId, chat: ImChatKey): MessageHandle | undefined
  /** Persist or update the active handle for `sessionId`. */
  save(sessionId: SessionId, chat: ImChatKey, handle: MessageHandle): void
  /** Remove any stored handle for `sessionId`. */
  clear(sessionId: SessionId): void
}

/** Sticky per-session output silence: presence suppresses every turn until a person unsilences the session. */
export interface SilenceStore {
  /** Whether automatic output is currently suppressed for `sessionId`. */
  isSilenced(sessionId: SessionId): boolean
  /**
   * Mark `sessionId` silent and durably persist it. Idempotent; implemented stores resolve after the write is durable
   * (or has failed and been logged) and never reject.
   */
  silence(sessionId: SessionId): Promise<void>
  /** Clear the silence for `sessionId`. Idempotent; resolves after the persistent delete is attempted. */
  unsilence(sessionId: SessionId): Promise<void>
  /** Drop any record for a session that no longer exists (for example after `im/session/reset`). */
  forget?(sessionId: SessionId): Promise<void>
}

function serializeChatRef(ref: ChatRef): ChatRef {
  return {
    id: ref.id,
    type: ref.type,
    ...ref.name === undefined ? {} : { name: ref.name },
    ...ref.parent === undefined ? {} : { parent: serializeChatRef(ref.parent) },
    ...ref.rootMessageId === undefined ? {} : { rootMessageId: ref.rootMessageId },
  }
}

/** Convert a live `MessageHandle` into a compact, JSON-serializable record (stripping `raw` and `content`). */
export function serializeHandle(chat: ImChatKey, handle: MessageHandle, now = Date.now()): StoredStreamHandle {
  return {
    chat,
    bot: handle.bot,
    target: {
      chat: serializeChatRef(handle.target.chat),
      ...handle.target.referrer === undefined ? {} : { referrer: handle.target.referrer },
    },
    mode: handle.mode,
    parts: handle.parts.map(part => ({
      id: part.id,
      kind: part.kind,
      time: part.time,
      ...part.referrer === undefined ? {} : { referrer: part.referrer },
    })),
    createdAt: handle.createdAt,
    edits: handle.edits,
    ...handle.state === undefined ? {} : { state: handle.state },
    updatedAt: now,
  }
}

/** Reconstruct a `MessageHandle` suitable for `StreamOptions.resumeHandle` from a stored record. */
export function deserializeHandle(stored: StoredStreamHandle): MessageHandle {
  return {
    bot: stored.bot,
    target: {
      chat: serializeChatRef(stored.target.chat),
      ...stored.target.referrer === undefined ? {} : { referrer: stored.target.referrer },
    },
    mode: stored.mode,
    parts: stored.parts.map((part): SentPart => ({
      id: part.id,
      kind: part.kind,
      time: part.time,
      ...part.referrer === undefined ? {} : { referrer: part.referrer },
    })),
    createdAt: stored.createdAt,
    edits: stored.edits,
    content: h('message'),
    ...stored.state === undefined ? {} : { state: stored.state },
  }
}

/**
 * Durable store for both resumable stream handles and sticky silences, backed by one `ctx.storageDomain` handle with
 * in-memory read mirrors. A single class owns the domain because the storage facility allows only one open per domain
 * name; the handle and silence maps share that lifecycle and write chain.
 */
export class PersistentOutputSummaryStore implements StreamHandleStore, SilenceStore {
  private readonly cache = new Map<string, StoredStreamHandle>()
  private readonly silences = new Map<string, StoredSilence>()
  /** Sessions changed locally while startup may still be loading their persisted row. */
  private readonly touched = new Set<string>()
  private domain: ImOutputSummaryDomain | undefined
  private starting: Promise<void> | undefined
  private loaded = false
  private writes: Promise<void> = Promise.resolve()
  private closed = false

  constructor(
    private readonly ctx: Context,
    private readonly maxAgeMs = RESUME_HANDLE_MAX_AGE_MS,
    private readonly now = () => Date.now(),
  ) {}

  async start(): Promise<void> {
    if (this.starting !== undefined) {
      await this.starting
      return
    }
    const task = this.load()
    // Keep the chain alive for queued writes even when loading fails; `start()` itself still reports the failure.
    this.starting = task.catch(() => {})
    await task
  }

  private async load(): Promise<void> {
    const storage = this.ctx.get('storageDomain')
    if (storage === undefined) {
      this.loaded = true
      return
    }
    const domain = await storage.open(imOutputSummaryDomain)
    if (this.closed) {
      await domain.close()
      return
    }
    this.domain = domain
    const cutoff = this.now() - this.maxAgeMs
    for (const [sessionId, record] of domain.table('streams').entries()) {
      if (record.updatedAt < cutoff) {
        this.enqueue(d => d.table('streams').delete(sessionId))
      } else {
        this.cache.set(sessionId, record)
      }
    }
    for (const [sessionId, record] of domain.table('silences').entries()) {
      // A silence/unsilence recorded in this process while the table was loading is newer than the stored row.
      if (!this.touched.has(sessionId) && !this.silences.has(sessionId)) this.silences.set(sessionId, record)
    }
    this.loaded = true
  }

  get(sessionId: SessionId, chat: ImChatKey): MessageHandle | undefined {
    const record = this.cache.get(sessionId)
    if (record === undefined) return undefined
    if (record.chat !== chat) return undefined
    if (this.now() - record.updatedAt > this.maxAgeMs) {
      this.clear(sessionId)
      return undefined
    }
    return deserializeHandle(record)
  }

  save(sessionId: SessionId, chat: ImChatKey, handle: MessageHandle): void {
    if (handle.parts.length === 0) return
    const record = serializeHandle(chat, handle, this.now())
    this.cache.set(sessionId, record)
    this.enqueue(domain => domain.table('streams').put(sessionId, record))
  }

  clear(sessionId: SessionId): void {
    if (!this.cache.delete(sessionId)) return
    this.enqueue(domain => domain.table('streams').delete(sessionId))
  }

  isSilenced(sessionId: SessionId): boolean {
    return this.silences.has(sessionId)
  }

  async silence(sessionId: SessionId): Promise<void> {
    if (this.closed) return
    this.touched.add(sessionId)
    if (this.silences.has(sessionId)) {
      // A previous call may still be writing: do not resolve before that put is durable (or has failed).
      await this.writes
      return
    }
    const record: StoredSilence = { since: this.now() }
    // Memory first: even when the durable write fails, the current process keeps this session silent.
    this.silences.set(sessionId, record)
    await this.enqueue(domain => domain.table('silences').put(sessionId, record))
  }

  async unsilence(sessionId: SessionId): Promise<void> {
    this.touched.add(sessionId)
    const existed = this.silences.delete(sessionId)
    if (this.closed) return
    // After a successful start the cache mirrors the table, so an absent row means there is nothing to delete.
    // Before that, a human unsilence may arrive while persisted rows are still loading: queue the delete anyway
    // and make `load()` skip the stale row through `touched`.
    if (!existed && this.loaded) return
    await this.enqueue(domain => domain.table('silences').delete(sessionId))
  }

  async forget(sessionId: SessionId): Promise<void> {
    await this.unsilence(sessionId)
  }

  async dispose(): Promise<void> {
    this.closed = true
    await this.writes
    const domain = this.domain
    this.domain = undefined
    this.cache.clear()
    this.silences.clear()
    await domain?.close()
  }

  private enqueue(op: (domain: ImOutputSummaryDomain) => Promise<unknown>): Promise<void> {
    const attempt = this.writes.then(async () => {
      if (this.starting !== undefined) await this.starting
      if (this.domain === undefined) return
      await op(this.domain)
    })
    // One failing write only warns: it must never reject a `no_output` call or stop later writes from landing.
    this.writes = attempt.catch((error: unknown) => {
      this.ctx.logger.warn('IM output summary store write failed: %s', String(error))
    })
    return this.writes
  }
}

/**
 * Backwards-compatible name for the stream-handle view of {@link PersistentOutputSummaryStore}; it now also carries
 * the silence table of the same domain.
 */
export class PersistentStreamHandleStore extends PersistentOutputSummaryStore {}
