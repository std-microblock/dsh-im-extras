/**
 * Structural interfaces for optional sibling services (`ctx.imDispatch`, `ctx.imTasks`, `ctx.imAuth`,
 * `ctx.imUserNames`, `ctx.imPanel`, `ctx.imPages`) so `dsh-im-whitelist` stays loosely coupled and HMR-friendly.
 *
 * @module dsh-im-whitelist/types
 */

export interface DispatchServiceLike {
  chats?(): Promise<readonly {
    chat: string
    name?: string
    type: string
    firstSeenAt: number
  }[]>
  chatInfo?(chat: string): { name?: string; type?: string } | undefined
  isRouter?(key: string): boolean
  sessionTitle?(sessionId: string, record?: { key: string }): string | undefined
  ephemeral?(predicate: (text: string) => boolean): () => void
  markEphemeral?(messageKey: string | undefined): void
}

export interface ImTasksLike {
  list(filter?: { owner?: string; chat?: string }): readonly {
    id: number
    title: string
    note?: string
    session: string
    owner: string
    chat: string
    createdAt: number
    updatedAt: number
  }[]
}

export interface ImAuthLike {
  aclOf?(sessionId: string): {
    exclusive: boolean
    owner?: { id: string; name?: string }
    allowedUsers: readonly { id: string; name?: string }[]
    grants: readonly { capabilityId: string; title: string; status: 'pending' | 'active' | 'reauth_required' | 'revoked' }[]
  } | undefined
}

export interface ImUserNamesLike {
  lookup?(botId: string, userId: string): string | undefined
  format?(botId: string, userId: string): string | undefined
  resolve?(
    botId: string,
    userId: string,
    options?: { chatKey?: string; chatType?: string; isBot?: boolean; allowLive?: boolean; timeoutMs?: number },
  ): Promise<string | undefined>
}

export interface ImPagesLike {
  readonly baseUrl?: string
}

export interface PanelServiceLike {
  tab(definition: {
    id: string
    title: string
    order?: number
    badge?: () => number | undefined
    read?: (request: { path: string; query: URLSearchParams; request: Request }) => unknown
    command?: (request: { path: string; query: URLSearchParams; request: Request; body: unknown }) => unknown
  }): () => void
}
