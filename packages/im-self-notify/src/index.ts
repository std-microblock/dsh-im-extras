/**
 * `dsh-im-self-notify` — Capability callback links (`self_notify_link` tool + loopback HTTP endpoints).
 *
 * Allows an agent session to mint a short unguessable handle and pass it to detached scripts,
 * cron jobs, CI pipelines, or webhooks to:
 * 1. Deliver a `[SELF-NOTIFY]` callback into the minting session (`POST /self-notify/<handle>`).
 * 2. Create, steer, or relocate key-addressed IM sessions (`POST /self-notify/<handle>/sessions/upsert`).
 * 3. Publish markdown messages or interactive IM cards, optionally opening a new thread on the spot
 *    (`POST /self-notify/<handle>/messages`).
 *
 * @module dsh-im-self-notify
 */

import type { Context } from '@deepseek-ai/cordis'
import { Config, resolveSettings, type ResolvedSelfNotifySettings, type SelfNotifyPluginConfig } from './config.ts'
import { applySelfNotify } from './mount.ts'
import type { DispatchServiceLike } from './types.ts'

export { Config, resolveSettings, type ResolvedSelfNotifySettings, type SelfNotifyPluginConfig } from './config.ts'
export {
  createSelfNotifyDomain, selfNotifyDomain, selfNotifyStore,
  type SelfNotifyLink, type SelfNotifyLinks, type SelfNotifySession, type SelfNotifySessions, type SelfNotifyStore,
} from './domain.ts'
export { isHandle, newHandle } from './handle.ts'
export { applySelfNotify } from './mount.ts'
export { createSelfNotifyRoute, type SelfNotifyRoute, type SelfNotifyRouteOptions } from './route.ts'
export {
  SELF_NOTIFY_MESSAGES_SUBPATH, SELF_NOTIFY_PATH, SELF_NOTIFY_UPSERT_SUBPATH,
  SelfNotify, selfNotifyText,
  type SelfNotifyAgent, type SelfNotifyCardPayload, type SelfNotifyConfig, type SelfNotifyDelivery,
  type SelfNotifyDeps, type SelfNotifyReceipt, type SelfNotifyRefusal, type SelfNotifySendMessage,
  type SelfNotifySendReceipt, type SelfNotifyStatus, type SelfNotifyUpsertReceipt, type SelfNotifyUpsertSession,
} from './service.ts'
export { applySelfNotifyTool, SELF_NOTIFY_TOOL } from './tool.ts'

export const name = 'im-self-notify'

const SELF_NOTIFY_GUIDANCE = '• 需要外部脚本/定时任务/webhook 事后通知你、按 key 创建/steer/迁移会话，或直接发 IM 消息/交互卡片（含现场建话题）时，调用 `self_notify_link` 获取回调 URL。'

export function apply(ctx: Context, config: Partial<SelfNotifyPluginConfig> = {}): void {
  const logger = ctx.logger('im-self-notify')
  const resolved = resolveSettings(config)
  if (!resolved.enabled) return
  applySelfNotify(ctx, resolved, logger)
  ctx.inject(['imDispatch'], (scoped) => {
    const dispatch = scoped.get('imDispatch') as DispatchServiceLike | undefined
    dispatch?.prompt?.('worker', SELF_NOTIFY_GUIDANCE)
  })
}
