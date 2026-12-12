/**
 * Structural interfaces shared across `dsh-im-session-pages`.
 *
 * @module dsh-im-session-pages/types
 */

export interface Logger {
  info(format: string, ...args: unknown[]): void
  warn(format: string, ...args: unknown[]): void
  error(format: string, ...args: unknown[]): void
}

export interface ChatRefLike {
  id: string
  type: string
}

export interface ImChatLike {
  key: string
  bot: string
  ref: ChatRefLike
  source: string
}

export interface ImMessageLike {
  key: string
  seq: number
  chat: ImChatLike
  thread?: { id: string; root?: string }
  sender: { id: string; name?: string; self: boolean }
}

export interface ImBindingLike {
  chat: string
  writable: boolean
  home?: boolean
  thread?: string
}

export interface ImSessionRecordLike {
  sessionId: string
  key: string
  owner: string
  bindings: readonly ImBindingLike[]
  parent?: string
  output?: string
}

export type ImActivityStatus = 'running' | 'done' | 'cancelled' | 'error'
export type ImActivityChange = 'start' | 'delta' | 'tool' | 'end'

export interface ImActivityLike {
  session: ImSessionRecordLike
  turn: number
  status: ImActivityStatus
  disposed?: boolean
  trigger?: ImMessageLike
}

export interface ImSendOptionsLike {
  session?: string
  quote?: string
  thread?: string | true
  operationId?: string
  signal?: AbortSignal
}

export interface ImSendResultLike {
  status: 'confirmed' | 'failed' | 'uncertain' | 'partial'
  handle?: unknown
  message?: ImMessageLike
  error?: string
}

export interface BotLike {
  status?: number
  delete(handle: unknown): Promise<void>
  supports?(key: string, target?: { chat: ChatRefLike; thread?: string }): boolean
}

export interface ImOutputRendererLike {
  readonly id: string
  readonly streamsMessage?: boolean
}

export interface ImServiceLike {
  send(chat: string, content: unknown, options?: ImSendOptionsLike): Promise<ImSendResultLike>
  bot(chat: string): BotLike
  chat?(chat: string): ImChatLike | undefined
  readonly outputs?: { get(id: string): ImOutputRendererLike | undefined }
}

export interface EphemeralMarker {
  mark(messageKey: string | undefined): void
}

export interface DispatchServiceLike {
  ephemeral?(predicate: (text: string) => boolean): () => void
  markEphemeral?(messageKey: string | undefined): void
}

export interface ConnectionLike {
  browserPeer: unknown
  createSharedFetchHandler(channel: '/api'): { fetch(request: Request, peer: unknown): Promise<Response> }
  authenticatedUrl?(baseUrl: string): string
}

export interface WebServerLike {
  readResource(request: Request, peer: unknown): Promise<Response>
}

export function pageUrl(baseUrl: string, sessionId: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/sessions/${encodeURIComponent(sessionId)}`
}

export function subagentPageUrl(baseUrl: string, childSessionId: string, parentSessionId?: string): string {
  const url = pageUrl(baseUrl, childSessionId)
  return parentSessionId ? `${url}?parent=${encodeURIComponent(parentSessionId)}` : url
}

export function homeBinding(session: { bindings: readonly ImBindingLike[] }): ImBindingLike | undefined {
  const writable = session.bindings.filter(binding => binding.writable)
  return writable.find(binding => binding.home === true) ?? writable[0]
}
