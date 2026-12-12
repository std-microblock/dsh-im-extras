/**
 * Shared JSON payload types exchanged between the host (`src/panel.ts`) and browser (`src/client/`) halves
 * of the `whitelist` tab in `dsh-im-panel`. Types only — safe to import from browser bundles.
 *
 * @module dsh-im-whitelist/panel-types
 */

export type WhitelistChatType = 'group' | 'topic' | 'direct' | 'unknown'

export interface PanelActor {
  readonly id: string
  readonly name?: string
  readonly kind?: 'user' | 'panel' | 'system'
}

export interface PanelChatStats {
  readonly totalSessions: number
  readonly routerSessions: number
  readonly taskSessions: number
  readonly activeSessions24h: number
  readonly totalTasks: number
  readonly tasks7d: number
  readonly totalMessages: number
  readonly storedMessageSeq: number
  readonly addressedTriggers: number
  readonly blockedTriggers: number
  readonly turnsCompleted: number
  readonly turnsErrored: number
  readonly triggers7d: number
  readonly turns7d: number
  readonly uniqueUsers: number
  readonly lastActiveAt?: number
}

export interface PanelWhitelistItem {
  readonly chatKey: string
  readonly botId: string
  readonly chatId: string
  readonly chatType: WhitelistChatType
  readonly name?: string
  readonly source: 'default' | 'approval' | 'panel'
  readonly addedBy: PanelActor
  readonly addedAt: number
  readonly note?: string
  readonly requestId?: number
  readonly stats: PanelChatStats
}

export interface PanelKnownChatCandidate {
  readonly chatKey: string
  readonly botId: string
  readonly chatId: string
  readonly chatType: WhitelistChatType
  readonly name?: string
  readonly whitelisted: boolean
  readonly pendingRequestId?: number
  readonly totalSessions: number
  readonly blockedTriggers: number
  readonly lastActiveAt?: number
}

export interface PanelAdminItem {
  readonly userId: string
  readonly name?: string
  readonly source: 'config' | 'panel'
  readonly addedBy: string
  readonly addedAt: number
  readonly note?: string
}

export interface PanelUserCandidate {
  readonly userId: string
  readonly name?: string
  readonly source: 'approval-chat' | 'known'
  readonly isAdmin: boolean
}

export type PanelRequestStatus = 'pending' | 'approved' | 'rejected' | 'revoked'

export interface PanelApprovalRequest {
  readonly id: number
  readonly chatKey: string
  readonly botId: string
  readonly chatId: string
  readonly chatType: WhitelistChatType
  readonly chatName?: string
  readonly applicant: PanelActor
  readonly requestedAt: number
  readonly status: PanelRequestStatus
  readonly decidedBy?: PanelActor
  readonly decidedAt?: number
  readonly decisionNote?: string
  readonly revokedBy?: PanelActor
  readonly revokedAt?: number
  readonly revokeNote?: string
  readonly updatedAt: number
}

export interface PanelAuditEntry {
  readonly id: number
  readonly at: number
  readonly action:
    | 'request'
    | 'approve'
    | 'reject'
    | 'revoke'
    | 'panel_add'
    | 'panel_remove'
    | 'admin_add'
    | 'admin_remove'
  readonly chatKey?: string
  readonly chatId?: string
  readonly chatName?: string
  readonly chatType?: WhitelistChatType
  readonly requestId?: number
  readonly applicant?: PanelActor
  readonly actor: PanelActor
  readonly targetUser?: PanelActor
  readonly note?: string
}

export interface PanelChatSession {
  readonly sessionId: string
  readonly key: string
  readonly title?: string
  readonly role: 'router' | 'task' | 'other'
  readonly owner: string
  readonly output?: string
  readonly generation: number
  readonly createdAt: number
  readonly lastActiveAt: number
  readonly taskId?: number
  readonly taskTitle?: string
  readonly pageUrl?: string
  readonly auth?: {
    readonly exclusive: boolean
    readonly owner?: { readonly id: string; readonly name?: string }
    readonly collaborators: readonly { readonly id: string; readonly name?: string }[]
    readonly grants: readonly { readonly capabilityId: string; readonly title: string; readonly status: string }[]
  }
}

export interface PanelChatSessionsResponse {
  readonly chatKey: string
  readonly chatId: string
  readonly chatName?: string
  readonly chatType: WhitelistChatType
  readonly whitelisted: boolean
  readonly stats: PanelChatStats
  readonly sessions: readonly PanelChatSession[]
}

export interface PanelWhitelistOverview {
  readonly now: number
  readonly enabled: boolean
  readonly agentName: string
  readonly approvalChatKey?: string
  readonly approvalChatId?: string
  readonly approvalChatName: string
  readonly defaultBotId?: string
  readonly summary: {
    readonly whitelistedTotal: number
    readonly whitelistedGroups: number
    readonly whitelistedDirects: number
    readonly pendingRequests: number
    readonly adminCount: number
    readonly totalSessions: number
    readonly totalTasks: number
    readonly totalTriggers: number
    readonly totalBlocked: number
  }
  readonly whitelist: readonly PanelWhitelistItem[]
  readonly knownChats: readonly PanelKnownChatCandidate[]
  readonly requests: readonly PanelApprovalRequest[]
  readonly admins: readonly PanelAdminItem[]
  readonly audit: readonly PanelAuditEntry[]
}

export interface PanelUserCandidatesResponse {
  readonly users: readonly PanelUserCandidate[]
  readonly approvalChatError?: string
}

export interface PanelCommandResult {
  readonly ok: boolean
  readonly text: string
}
