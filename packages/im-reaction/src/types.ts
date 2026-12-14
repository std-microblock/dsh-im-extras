/**
 * Structural types and trigger helpers for `dsh-im-reaction`.
 *
 * @module dsh-im-reaction/types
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

export interface MessageRefLike {
  id: string
  chat: ChatRefLike
}

export interface ImChatLike {
  key: string
  bot: string
  ref: ChatRefLike
  parent?: string
  rootMessage?: string
  source: string
}

export interface ImMessageLike {
  key: string
  seq: number
  chat: ImChatLike
  sender: { id: string; name?: string; self: boolean }
}

export interface ImSessionRecordLike {
  sessionId: string
  key: string
  owner: string
  chat?: string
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

export interface BotLike {
  status?: number
  createReaction?(message: MessageRefLike, emoji: string): Promise<void>
  deleteReaction?(message: MessageRefLike, emoji: string): Promise<void>
}

export interface ImServiceLike {
  bot(chat: string): BotLike
}

export function platformId(key: string): string {
  const at = key.indexOf('|')
  return at < 0 ? key : key.slice(at + 1)
}

export function messageRef(message: ImMessageLike): MessageRefLike {
  return { id: platformId(message.key), chat: message.chat.ref }
}
