/**
 * Operator configuration schema and identifier helpers for `dsh-im-whitelist`.
 *
 * @module dsh-im-whitelist/config
 */
import z from '@deepseek-ai/schemastery'

/** Operator configuration of `dsh-im-whitelist`. */
export interface ImWhitelistConfig {
  /** Master switch; `false` disables message interception while keeping the panel readable. */
  enabled: boolean
  /** Bot ID owning the chats (e.g. `lark:cli_xxx`). Empty auto-resolves from the active Lark bot. */
  botId: string
  /** Target group chat (`oc_xxx` or `botId|oc_xxx`) where approval cards are sent. */
  approvalChat: string
  /** Display name of the approval chat shown in user-facing cards (default `'审批群'`). */
  approvalChatName: string
  /** Agent display name shown in cards (default `'IM Agent'`). */
  agentName: string
  /** Optional description prepended to refusal/pending notices (e.g. privilege explanation). */
  noticeDescription: string
  /** Chats seeded into the whitelist on first encounter (`oc_xxx` or `botId|oc_xxx`). */
  defaultAllowedChats: string[]
  /** Optional static seed admin open_ids; panel-managed admins are stored durably on top. */
  admins: string[]
  /** Minimum interval (ms) between duplicate refusal cards in the same chat (default 5 s). */
  noticeCooldownMs: number
  /** Block session-originated outbound sends (`im/resolve-chat` + `im/publish`) targeting non-whitelisted chats. */
  blockSessionSend: boolean
  /** Stop active sessions bound to a chat immediately when its whitelist permission is revoked. */
  stopSessionsOnRevoke: boolean
  /** Durable storage domain name (default `'im_whitelist'`). */
  storageDomain: string
  /** Optional base URL for read-only session pages; defaults to `ctx.imPages?.baseUrl` when mounted. */
  pageBaseUrl: string
}

/** Validated operator configuration schema. */
export const Config = z.object({
  enabled: z.boolean().default(true),
  botId: z.string().default(''),
  approvalChat: z.string().default(''),
  approvalChatName: z.string().default('审批群'),
  agentName: z.string().default('IM Agent'),
  noticeDescription: z.string().default(''),
  defaultAllowedChats: z.array(z.string()).default([]),
  admins: z.array(z.string()).default([]),
  noticeCooldownMs: z.natural().min(0).default(5_000),
  blockSessionSend: z.boolean().default(true),
  stopSessionsOnRevoke: z.boolean().default(true),
  storageDomain: z.string().default('im_whitelist'),
  pageBaseUrl: z.string().default(''),
})

/** Exported configuration type. */
export type Config = ImWhitelistConfig

/** Split a `botId|platformId` composite key. */
export function splitKey(key: string): { bot: string; id: string } {
  const idx = key.indexOf('|')
  return idx < 0 ? { bot: '', id: key.trim() } : { bot: key.slice(0, idx).trim(), id: key.slice(idx + 1).trim() }
}

/**
 * Normalize a chat identifier (`oc_xxx` or `lark:cli_xxx|oc_xxx`) into canonical `botId|chatId` form.
 * Returns `undefined` when `raw` is empty or cannot resolve a bot id.
 */
export function normalizeChatKey(raw: string, fallbackBotId?: string): { chatKey: string; botId: string; chatId: string } | undefined {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const parts = splitKey(trimmed)
  if (!parts.id) return undefined
  const botId = parts.bot || fallbackBotId?.trim() || ''
  if (!botId) return undefined
  return {
    chatKey: `${botId}|${parts.id}`,
    botId,
    chatId: parts.id,
  }
}

/** Normalize a platform user identifier (strips an optional `botId|` prefix). */
export function normalizeUserId(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  const idx = trimmed.indexOf('|')
  return idx < 0 ? trimmed : trimmed.slice(idx + 1).trim()
}
