/**
 * Host half of the「白名单权限」tab registered into `dsh-im-panel` (`/api/im-panel/tab?id=whitelist`).
 *
 * @module dsh-im-whitelist/panel
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ActorRef, WhitelistChatType } from './domain.ts'
import type { ImWhitelistHost } from './host.ts'
import type { PanelCommandResult } from './panel-types.ts'
import type { PanelServiceLike } from './types.ts'

export const WHITELIST_PANEL_TAB = 'whitelist'

const PANEL_ACTOR: ActorRef = { id: 'panel', name: '后台运维', kind: 'panel' }

function asString(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`缺少有效参数 ${field}`)
  return value.trim()
}

function asOptionalString(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new Error('参数格式不正确，需要字符串')
  const trimmed = value.trim()
  return trimmed || undefined
}

function asPositiveInt(value: unknown, field: string): number {
  const num = typeof value === 'number' ? value : Number(value)
  if (!Number.isInteger(num) || num <= 0) throw new Error(`参数 ${field} 必须是正整数`)
  return num
}

function asOptionalChatType(value: unknown): WhitelistChatType | undefined {
  if (value === undefined || value === null || value === '') return undefined
  if (value === 'group' || value === 'topic' || value === 'direct' || value === 'unknown') return value
  throw new Error('chatType 只能是 group、topic 或 direct')
}

export async function handlePanelRead(
  host: ImWhitelistHost,
  path: string,
  query: URLSearchParams,
): Promise<unknown> {
  if (path === 'sessions') {
    const chat = query.get('chat')?.trim()
    if (!chat) throw new Error('缺少 chat 参数')
    return await host.buildChatSessions(chat)
  }
  if (path === 'users') {
    return await host.buildUserCandidates()
  }
  return await host.buildPanelOverview()
}

export async function handlePanelCommand(
  host: ImWhitelistHost,
  body: unknown,
): Promise<PanelCommandResult> {
  if (typeof body !== 'object' || body === null) {
    throw new Error('请求体必须是一个 JSON 对象')
  }
  const payload = body as Record<string, unknown>
  const action = payload.action

  switch (action) {
    case 'whitelist-add': {
      const chat = asString(payload.chat, 'chat')
      const name = asOptionalString(payload.name)
      const chatType = asOptionalChatType(payload.chatType)
      const note = asOptionalString(payload.note)
      const res = await host.addWhitelistFromPanel({
        chat,
        ...name ? { name } : {},
        ...chatType ? { chatType } : {},
        ...note ? { note } : {},
      })
      return { ok: res.ok, text: res.text }
    }
    case 'whitelist-remove': {
      const chatKey = asString(payload.chatKey ?? payload.chat, 'chatKey')
      const note = asOptionalString(payload.note)
      return await host.removeWhitelistFromPanel(chatKey, note)
    }
    case 'request-approve': {
      const requestId = asPositiveInt(payload.requestId, 'requestId')
      const note = asOptionalString(payload.note)
      const res = await host.approveRequestInternal(requestId, PANEL_ACTOR, note)
      return { ok: res.ok, text: res.message }
    }
    case 'request-reject': {
      const requestId = asPositiveInt(payload.requestId, 'requestId')
      const note = asOptionalString(payload.note)
      const res = await host.rejectRequestInternal(requestId, PANEL_ACTOR, note)
      return { ok: res.ok, text: res.message }
    }
    case 'request-revoke': {
      const requestId = asPositiveInt(payload.requestId, 'requestId')
      const note = asOptionalString(payload.note)
      const res = await host.revokeRequestInternal(requestId, PANEL_ACTOR, note)
      return { ok: res.ok, text: res.message }
    }
    case 'admin-add': {
      const userId = asString(payload.userId, 'userId')
      const name = asOptionalString(payload.name)
      const note = asOptionalString(payload.note)
      return await host.addAdminFromPanel({
        userId,
        ...name ? { name } : {},
        ...note ? { note } : {},
      })
    }
    case 'admin-remove': {
      const userId = asString(payload.userId, 'userId')
      return await host.removeAdminFromPanel(userId)
    }
    default:
      throw new Error(`未知命令：${String(action)}`)
  }
}

export function registerPanelTab(ctx: Context, host: ImWhitelistHost): void {
  ctx.inject(['imPanel'], (scoped) => {
    const panel = scoped.get('imPanel') as PanelServiceLike | undefined
    if (panel === undefined) return
    panel.tab({
      id: WHITELIST_PANEL_TAB,
      title: '白名单权限',
      order: 65,
      badge: () => {
        const pending = host.pendingRequestCount()
        return pending > 0 ? pending : undefined
      },
      read: async ({ path, query }) => await handlePanelRead(host, path, query),
      command: async ({ body }) => await handlePanelCommand(host, body),
    })
  })
}
