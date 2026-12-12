/**
 * Interactive Feishu card builders and button ID conventions for `dsh-im-whitelist`.
 *
 * Uses `@deepseek-ai/cordis-plugin-im-core`'s native v4 element vocabulary with `EXPRESSIVE_DIRECTIVE`
 * so `adapter-lark` always renders Card JSON 2.0 with colored headers, `<at>` mentions, and callback buttons
 * that support in-place updates via `bot.edit(..., { strategy: 'in-place' })`.
 *
 * @module dsh-im-whitelist/cards
 */
import { directive, EXPRESSIVE_DIRECTIVE, h, type Child, type Element } from '@deepseek-ai/cordis-plugin-im-core'
import type { ActorRef, ApprovalRequestRecord, WhitelistChatType } from './domain.ts'

/** Button ID prefix: submit a whitelist request for `<chatKey>`. */
export const APPLY_BUTTON_PREFIX = 'im-whitelist:apply:'
/** Button ID prefix: admin approves request `#<requestId>`. */
export const APPROVE_BUTTON_PREFIX = 'im-whitelist:approve:'
/** Button ID prefix: admin rejects request `#<requestId>`. */
export const REJECT_BUTTON_PREFIX = 'im-whitelist:reject:'
/** Button ID prefix: admin revokes an approved request `#<requestId>`. */
export const REVOKE_BUTTON_PREFIX = 'im-whitelist:revoke:'

const LEGACY_APPLY_BUTTON_PREFIX = 'toc-whitelist:apply:'
const LEGACY_APPROVE_BUTTON_PREFIX = 'toc-whitelist:approve:'
const LEGACY_REJECT_BUTTON_PREFIX = 'toc-whitelist:reject:'
const LEGACY_REVOKE_BUTTON_PREFIX = 'toc-whitelist:revoke:'

/** Parsed whitelist button action (accepts both current `im-whitelist:*` and legacy `toc-whitelist:*` cards). */
export function parseWhitelistButtonId(id: string): {
  action: 'apply' | 'approve' | 'reject' | 'revoke'
  payload: string
} | undefined {
  for (const prefix of [APPLY_BUTTON_PREFIX, LEGACY_APPLY_BUTTON_PREFIX]) {
    if (id.startsWith(prefix)) return { action: 'apply', payload: id.slice(prefix.length) }
  }
  for (const prefix of [APPROVE_BUTTON_PREFIX, LEGACY_APPROVE_BUTTON_PREFIX]) {
    if (id.startsWith(prefix)) return { action: 'approve', payload: id.slice(prefix.length) }
  }
  for (const prefix of [REJECT_BUTTON_PREFIX, LEGACY_REJECT_BUTTON_PREFIX]) {
    if (id.startsWith(prefix)) return { action: 'reject', payload: id.slice(prefix.length) }
  }
  for (const prefix of [REVOKE_BUTTON_PREFIX, LEGACY_REVOKE_BUTTON_PREFIX]) {
    if (id.startsWith(prefix)) return { action: 'revoke', payload: id.slice(prefix.length) }
  }
  return undefined
}

/** Ephemeral markers so `dsh-im-dispatch` skips whitelist cards in router/chronicle context. */
export const WHITELIST_CARD_MARKERS = [
  '白名单内',
  '白名单申请中',
  '白名单审批',
  '白名单已授权',
  '白名单已拒绝',
  '白名单已撤销',
  '白名单权限已撤销',
  '白名单申请未通过',
] as const

/** Strip a redundant trailing `(userId)` suffix (added by `dsh-im-user-names` when `includeId: true`). */
export function pureDisplayName(name: string | undefined, id: string): string | undefined {
  if (name === undefined) return undefined
  const trimmed = name.trim()
  if (!trimmed || trimmed === id) return undefined
  const suffix = `(${id})`
  const stripped = trimmed.endsWith(suffix) ? trimmed.slice(0, -suffix.length).trim() : trimmed
  return stripped || undefined
}

/** Human-readable chat type label in Chinese. */
export function chatTypeLabel(type: WhitelistChatType): string {
  switch (type) {
    case 'direct': return '私聊'
    case 'topic': return '话题群'
    case 'group': return '群聊'
    default: return '群/私聊'
  }
}

/** Format Unix ms timestamp in `YYYY-MM-DD HH:mm:ss` (Asia/Shanghai). */
export function formatShanghaiTime(at: number): string {
  try {
    const parts = new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).formatToParts(new Date(at))
    const get = (type: string): string => parts.find(p => p.type === type)?.value ?? '00'
    return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}:${get('second')}`
  } catch {
    return new Date(at).toISOString().replace('T', ' ').slice(0, 19)
  }
}

function actorChildren(actor: ActorRef): Child[] {
  const cleanName = pureDisplayName(actor.name, actor.id)
  if (actor.kind === 'panel') {
    return [cleanName ? `${cleanName}（后台运维）` : '后台运维']
  }
  if (actor.kind === 'system') {
    return [cleanName ?? '系统默认']
  }
  if (actor.id) {
    const atNode = h('at', { type: 'user', id: actor.id, ...cleanName ? { name: cleanName } : {} })
    return [atNode, ' ', h('code', actor.id)]
  }
  return [cleanName ?? '未知用户']
}

export function actorText(actor: ActorRef): string {
  const cleanName = pureDisplayName(actor.name, actor.id)
  if (actor.kind === 'panel') return cleanName ? `${cleanName}（后台运维）` : '后台运维'
  if (actor.kind === 'system') return cleanName ?? '系统默认'
  return cleanName ? `${cleanName} (${actor.id})` : actor.id
}

function fieldRow(label: string, ...value: Child[]): Element<'p'> {
  return h('p', h('b', label), '：', ...value)
}

export interface NoticeCardOptions {
  agentName: string
  approvalChatName: string
  noticeDescription?: string
  chatKey: string
  chatId: string
  chatType: WhitelistChatType
  chatName?: string
  previousStatus?: 'rejected' | 'revoked'
}

function descriptionPrefix(desc: string | undefined): string {
  const trimmed = desc?.trim()
  if (!trimmed) return ''
  return /[，。！？,.!?]$/.test(trimmed) ? trimmed : `${trimmed}，`
}

/** Card sent to a non-whitelisted group/DM when triggered and no request is currently pending. */
export function buildUnwhitelistedNoticeCard(opts: NoticeCardOptions): Element<'message'> {
  const kind = chatTypeLabel(opts.chatType)
  const display = opts.chatName?.trim() || opts.chatId
  const prefix = descriptionPrefix(opts.noticeDescription)
  const priorNote = opts.previousStatus === 'rejected'
    ? '（此前申请已被拒绝，可重新发起申请）'
    : opts.previousStatus === 'revoked'
      ? '（原白名单权限已被撤销，需重新申请）'
      : ''

  return h('message',
    directive(EXPRESSIVE_DIRECTIVE),
    h('title', { theme: 'warning' }, `⚠️ 未在 ${opts.agentName} 白名单内`),
    h('p',
      `${prefix}当前${kind}（`,
      h('b', display),
      `）不在 ${opts.agentName} 白名单内，暂无法使用。`,
    ),
    fieldRow('当前状态', `需要申请${priorNote}`),
    h('button', {
      type: 'action',
      id: `${APPLY_BUTTON_PREFIX}${opts.chatKey}`,
      variant: 'primary_filled',
    }, '申请加入白名单'),
    h('small', `点击申请后将在「${opts.approvalChatName}」发送审批卡片，由管理员审核通过后即可使用。`),
  )
}

/** Card sent (or updated in place) while a whitelist request for this chat is pending approval. */
export function buildPendingNoticeCard(
  opts: Pick<NoticeCardOptions, 'agentName' | 'approvalChatName' | 'noticeDescription'>,
  req: ApprovalRequestRecord,
): Element<'message'> {
  const kind = chatTypeLabel(req.chatType)
  const display = req.chatName?.trim() || req.chatId
  const prefix = descriptionPrefix(opts.noticeDescription)

  return h('message',
    directive(EXPRESSIVE_DIRECTIVE),
    h('title', { theme: 'info', subtitle: `单号 #${String(req.id)}` }, `⏳ ${opts.agentName} 白名单申请中`),
    h('p',
      `${prefix}当前${kind}（`,
      h('b', display),
      `）不在 ${opts.agentName} 白名单内。`,
    ),
    fieldRow('当前状态', '申请中，待通过'),
    fieldRow('申请人', ...actorChildren(req.applicant)),
    fieldRow('申请时间', formatShanghaiTime(req.requestedAt)),
    h('small', `审批卡片已发送至「${opts.approvalChatName}」，请等待管理员审批，无需重复申请。`),
  )
}

/** Updated notice card shown in the requesting chat after approval. */
export function buildApprovedNoticeCard(
  opts: Pick<NoticeCardOptions, 'agentName'>,
  req: ApprovalRequestRecord,
): Element<'message'> {
  const kind = chatTypeLabel(req.chatType)
  const display = req.chatName?.trim() || req.chatId

  return h('message',
    directive(EXPRESSIVE_DIRECTIVE),
    h('title', { theme: 'success', subtitle: `单号 #${String(req.id)}` }, `✅ 已通过 ${opts.agentName} 白名单审批`),
    h('p', `当前${kind}（`, h('b', display), `）已加入 ${opts.agentName} 白名单，现在可以正常使用了。`),
    ...req.decidedBy ? [fieldRow('审批人', ...actorChildren(req.decidedBy))] : [],
    ...req.decidedAt ? [fieldRow('审批时间', formatShanghaiTime(req.decidedAt))] : [],
    h('small', '群聊请 @机器人 触发，私聊直接发送消息即可。'),
  )
}

/** Updated notice card shown in the requesting chat after rejection (offers re-apply). */
export function buildRejectedNoticeCard(
  opts: Pick<NoticeCardOptions, 'agentName' | 'approvalChatName'>,
  req: ApprovalRequestRecord,
): Element<'message'> {
  const kind = chatTypeLabel(req.chatType)
  const display = req.chatName?.trim() || req.chatId

  return h('message',
    directive(EXPRESSIVE_DIRECTIVE),
    h('title', { theme: 'danger', subtitle: `单号 #${String(req.id)}` }, `❌ ${opts.agentName} 白名单申请未通过`),
    h('p', `当前${kind}（`, h('b', display), `）的白名单申请未获通过，暂无法使用 ${opts.agentName}。`),
    ...req.decidedBy ? [fieldRow('审批人', ...actorChildren(req.decidedBy))] : [],
    ...req.decidedAt ? [fieldRow('审批时间', formatShanghaiTime(req.decidedAt))] : [],
    ...req.decisionNote ? [fieldRow('说明', req.decisionNote)] : [],
    h('button', {
      type: 'action',
      id: `${APPLY_BUTTON_PREFIX}${req.chatKey}`,
      variant: 'default',
    }, '重新申请加入白名单'),
    h('small', `如有疑问请联系「${opts.approvalChatName}」管理员。`),
  )
}

/** Updated notice card shown in the requesting chat after revocation (offers re-apply). */
export function buildRevokedNoticeCard(
  opts: Pick<NoticeCardOptions, 'agentName' | 'approvalChatName'>,
  req: ApprovalRequestRecord,
): Element<'message'> {
  const kind = chatTypeLabel(req.chatType)
  const display = req.chatName?.trim() || req.chatId

  return h('message',
    directive(EXPRESSIVE_DIRECTIVE),
    h('title', { theme: 'warning', subtitle: `单号 #${String(req.id)}` }, `🚫 ${opts.agentName} 白名单权限已撤销`),
    h('p', `当前${kind}（`, h('b', display), `）的 ${opts.agentName} 白名单权限已被撤销。`),
    ...req.revokedBy ? [fieldRow('撤销人', ...actorChildren(req.revokedBy))] : [],
    ...req.revokedAt ? [fieldRow('撤销时间', formatShanghaiTime(req.revokedAt))] : [],
    h('button', {
      type: 'action',
      id: `${APPLY_BUTTON_PREFIX}${req.chatKey}`,
      variant: 'primary_filled',
    }, '重新申请加入白名单'),
    h('small', `如需恢复使用，请重新发起申请并由「${opts.approvalChatName}」管理员审批。`),
  )
}

/**
 * Approval card published into the designated approval chat and updated in-place across the lifecycle:
 * `pending` (同意授权 / 拒绝授权) → `approved` (撤销权限 Revoke) / `rejected` / `revoked`.
 */
export function buildApprovalCard(agentName: string, req: ApprovalRequestRecord): Element<'message'> {
  const kind = chatTypeLabel(req.chatType)
  const display = req.chatName?.trim() || req.chatId

  const header = req.status === 'pending'
    ? h('title', { theme: 'info', subtitle: `单号 #${String(req.id)} · 待审批` }, `🔐 ${agentName} 白名单审批`)
    : req.status === 'approved'
      ? h('title', { theme: 'success', subtitle: `单号 #${String(req.id)} · 已授权` }, `✅ ${agentName} 白名单已授权`)
      : req.status === 'rejected'
        ? h('title', { theme: 'danger', subtitle: `单号 #${String(req.id)} · 已拒绝` }, `❌ ${agentName} 白名单已拒绝`)
        : h('title', { theme: 'default', subtitle: `单号 #${String(req.id)} · 已撤销` }, `🚫 ${agentName} 白名单已撤销`)

  const infoNodes: Child[] = [
    fieldRow('会话类型', kind),
    fieldRow('会话名称', display),
    fieldRow('会话 ID', h('code', req.chatId)),
    fieldRow('申请人', ...actorChildren(req.applicant)),
    fieldRow('申请时间', formatShanghaiTime(req.requestedAt)),
    h('hr'),
  ]

  if (req.status === 'pending') {
    return h('message',
      directive(EXPRESSIVE_DIRECTIVE),
      header,
      ...infoNodes,
      fieldRow('审批状态', '待管理员审批'),
      h('button-group',
        h('button', {
          type: 'action',
          id: `${APPROVE_BUTTON_PREFIX}${String(req.id)}`,
          variant: 'primary_filled',
        }, '同意授权'),
        h('button', {
          type: 'action',
          id: `${REJECT_BUTTON_PREFIX}${String(req.id)}`,
          variant: 'danger',
        }, '拒绝授权'),
      ),
      h('small', '仅管理员可操作；同意/拒绝人及时间将自动记录留档。'),
    )
  }

  if (req.status === 'approved') {
    return h('message',
      directive(EXPRESSIVE_DIRECTIVE),
      header,
      ...infoNodes,
      fieldRow('审批状态', '已同意授权'),
      ...req.decidedBy ? [fieldRow('审批人', ...actorChildren(req.decidedBy))] : [],
      ...req.decidedAt ? [fieldRow('审批时间', formatShanghaiTime(req.decidedAt))] : [],
      h('button', {
        type: 'action',
        id: `${REVOKE_BUTTON_PREFIX}${String(req.id)}`,
        variant: 'danger',
        confirm: {
          title: '确认撤销白名单权限',
          text: `撤销后「${display}」将立即无法触发 ${agentName}，并同步记录撤销人，确认继续吗？`,
        },
      }, '撤销权限 (Revoke)'),
      h('small', '已留档记录；如需收回权限，管理员可直接点击上方按钮撤销。'),
    )
  }

  if (req.status === 'rejected') {
    return h('message',
      directive(EXPRESSIVE_DIRECTIVE),
      header,
      ...infoNodes,
      fieldRow('审批状态', '已拒绝授权'),
      ...req.decidedBy ? [fieldRow('审批人', ...actorChildren(req.decidedBy))] : [],
      ...req.decidedAt ? [fieldRow('审批时间', formatShanghaiTime(req.decidedAt))] : [],
      ...req.decisionNote ? [fieldRow('拒绝原因', req.decisionNote)] : [],
      h('small', '已留档记录。'),
    )
  }

  return h('message',
    directive(EXPRESSIVE_DIRECTIVE),
    header,
    ...infoNodes,
    fieldRow('审批状态', '已撤销权限'),
    ...req.decidedBy ? [fieldRow('原审批人', ...actorChildren(req.decidedBy))] : [],
    ...req.decidedAt ? [fieldRow('原审批时间', formatShanghaiTime(req.decidedAt))] : [],
    ...req.revokedBy ? [fieldRow('撤销人', ...actorChildren(req.revokedBy))] : [],
    ...req.revokedAt ? [fieldRow('撤销时间', formatShanghaiTime(req.revokedAt))] : [],
    ...req.revokeNote ? [fieldRow('撤销原因', req.revokeNote)] : [],
    h('small', '权限已收回并留档记录。'),
  )
}
