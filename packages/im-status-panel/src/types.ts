/**
 * Structural interfaces read by `dsh-im-status-panel`.
 *
 * @module dsh-im-status-panel/types
 */

export interface Logger {
  info(format: string, ...args: unknown[]): void
  warn(format: string, ...args: unknown[]): void
  error(format: string, ...args: unknown[]): void
}

export interface ImChatLike {
  readonly key: string
  readonly parent?: string
}

export interface ImSessionRecordLike {
  sessionId: string
  key: string
  owner: string
  chat?: string
  parent?: string
  output?: string
  composition?: { provider: string; model: string }
}

export interface ImMessageLike {
  key: string
  seq?: number
  chat?: unknown
  sender?: { id: string; name?: string; self?: boolean }
}

export interface ImActivityLike {
  session: ImSessionRecordLike
  turn: number
  status: 'running' | 'done' | 'cancelled' | 'error'
  disposed?: boolean
  trigger?: ImMessageLike
}

export type StreamingPart = 'progress' | 'process' | 'settled' | 'closing'

export interface StreamingMessageLike {
  activity: ImActivityLike
  part: StreamingPart
  hasProcessMessage?: boolean
  claimStop?: () => unknown
}

export interface ImButtonEventLike {
  id: string
  data?: string
  chat?: { key: string }
  session?: string
  user: { id: string; name?: string }
  raw?: {
    respond?: (reply: { toast?: { type: 'info' | 'success' | 'warning' | 'error'; content: string } }) => Promise<void>
  }
}

export interface SessionEventLike {
  type: string
  data?: {
    turn?: number
    name?: string
    callId?: string
    source?: { kind?: string; form?: string }
    content?: readonly { type?: string; text?: string }[]
  }
}

export type DeliveryCause =
  | { kind: 'rule'; rules: { id: number; mode: 'copy' | 'cut'; match: string; note?: string; taskId: number }[] }
  | { kind: 'dispatch'; taskId: number }
  | { kind: 'thread'; taskId: number }

export interface DispatchServiceLike {
  deliveryCause(sessionId: string, messageKey: string): DeliveryCause | undefined
  removeRule(id: number, options?: { user?: string }): Promise<unknown>
  ruleButton(id: number): unknown
  ephemeral?(matcher: (text: string) => boolean): () => void
}

export interface ImPagesServiceLike {
  readonly baseUrl: string
  readonly linkReplies?: boolean
}

export interface ImServiceLike {
  readonly sessions: {
    get?(keyOrId: string): ImSessionRecordLike | undefined
  }
  chat?(key: string): ImChatLike | undefined
}

export interface LiveSessionLike {
  readonly id: string
}

export interface SessionStoreLike {
  get(id: string): LiveSessionLike | undefined
}

export interface ImTaskLike {
  id: number
  title: string
  followThread?: boolean
  session: string
}

export interface ImTasksLike {
  get(id: number): ImTaskLike | undefined
  of(session: string): ImTaskLike | undefined
}

export interface SessionAuthLike {
  canInteract(sessionId: string, userId: string): boolean
  aclOf(sessionId: string): {
    exclusive: boolean
    owner?: { id: string; name?: string }
    grants: readonly { title: string; status: string }[]
  } | undefined
}

export interface JobViewLike {
  readonly id: string
  readonly kind: string
  readonly label: string
  readonly owner?: string
  readonly status: 'running' | 'stopping' | 'completed' | 'killed' | 'failed'
  readonly progress?: string
  readonly detail?: string
  readonly exitCode?: number
  readonly startedAt: number
  readonly finishedAt?: number
}

export type JobEventLike =
  | { readonly type: 'registered' | 'progress' | 'stopping' | 'removed' | 'settled'; readonly job: JobViewLike }
  | { readonly type: 'output'; readonly id: string; readonly owner?: string }

export interface JobsServiceLike {
  readonly events?: {
    subscribe(filter: { readonly owners: 'all' } | { readonly owner: string }, listener: (event: JobEventLike) => void): () => void
  }
  list(caller?: string): JobViewLike[]
  kill(id: string, caller?: string, reason?: string): 'requested' | 'already-finished'
}

export interface SubagentRunInfoLike {
  readonly runId: string
  readonly provider: string
  readonly parentSessionId: string
  readonly id: string
  readonly local: boolean
}

export interface SubagentRunEndInfoLike extends SubagentRunInfoLike {
  readonly stopReason: string
}

export interface SubagentCatalogEntryLike {
  readonly id: string
  readonly createdAt: number
  readonly mode: 'one-shot' | 'continuable' | 'external' | 'unknown'
  readonly label?: string
  readonly name?: string
}

export interface SubagentTimingLike {
  readonly settledMs: number
  readonly active?: { readonly since: number; readonly through: number }
  readonly lastTurnCompleted?: boolean
}

export interface SubagentsServiceLike {
  interrupt(targetSessionId: string, authority: { readonly kind: 'user' }): void
  listDescendants?(rootSessionId: string): Promise<readonly { readonly id: string; readonly parentId: string; readonly depth: number; readonly kind: string; readonly name?: string; readonly label?: string; readonly mode?: string; readonly activity?: string }[]>
}

export interface LiveAgentLike {
  readonly id: string
  readonly status?: string
  readonly session?: LiveSessionLike
}

export interface AgentsServiceLike {
  get(sessionId: string): LiveAgentLike | undefined
}

export interface SessionProjectionsLike {
  snapshot(session: LiveSessionLike, keys?: readonly string[]): {
    readonly values: {
      readonly subagentCatalog?: readonly SubagentCatalogEntryLike[]
      readonly subagentTiming?: SubagentTimingLike
      readonly todos?: readonly { readonly content: string; readonly status: 'pending' | 'in_progress' | 'completed' }[] | null
      readonly goal?: {
        readonly goal: {
          readonly id: string
          readonly revision: number
          readonly objective: string
          readonly phase: 'active' | 'paused' | 'blocked' | 'complete'
          readonly blockedReason?: { readonly code: string; readonly message: string }
          readonly maxGoalRounds: number
        }
        readonly roundsStarted: number
        readonly createdAt: number
        readonly updatedAt: number
      } | null
      readonly plan?: { readonly active: boolean; readonly pending: boolean }
      readonly inbox?: { readonly 'next-turn': readonly unknown[]; readonly 'next-step': readonly unknown[] }
      readonly modelSelection?: {
        readonly lastUsed: { readonly provider: string; readonly model: string; readonly reasoningEffort?: string } | null
        readonly next: { readonly provider: string; readonly model: string; readonly reasoningEffort?: string } | null
      }
      readonly contextPressure?: {
        readonly pressureTokens?: number
        readonly projectedTokens?: number
        readonly contextWindow?: number
      }
    }
  }
}

export interface GoalsServiceLike {
  pause(agent: LiveAgentLike, ref: { readonly id: string; readonly revision: number }): unknown
  resume(agent: LiveAgentLike, ref: { readonly id: string; readonly revision: number }): unknown
}

export interface ScheduleCatalogEntryLike {
  readonly id: string
  readonly kind: string
  readonly title: string
  readonly status: 'active' | 'inactive' | string
  readonly scheduledAt: string
  readonly afterSeconds?: number
  readonly everySeconds?: number
  readonly time?: string
  readonly timeZone?: string
  readonly weekdays?: readonly number[]
  readonly expression?: string
  readonly rrule?: string
  readonly target: {
    readonly kind: string
    readonly sessionId?: string
  }
}

export interface ScheduleServiceLike {
  catalog(): Promise<readonly ScheduleCatalogEntryLike[]>
  edit(
    request:
      | { readonly id: string; readonly action: 'delete' }
      | { readonly id: string; readonly action: 'update'; readonly patch: { readonly active?: boolean } },
  ): Promise<unknown>
}
