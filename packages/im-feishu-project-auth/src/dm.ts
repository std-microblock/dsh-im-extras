/**
 * Proactive IM direct-message card builders and button ID conventions for Feishu Project OAuth login.
 *
 * @module dsh-feishu-project-auth/dm
 */
import { directive, EXPRESSIVE_DIRECTIVE, h, type Element } from '@deepseek-ai/cordis-plugin-im-core'

/** Capability ID registered in `dsh-im-session-auth`. */
export const CAPABILITY_ID = 'feishu-project'

/** DM card button ID prefix for clearing saved credentials (`<prefix><userId>`). */
export const CLEAR_BUTTON_PREFIX = 'dsh:feishu-project:clear:'

/** DM card button ID prefix for retrying login (`<prefix><userId>`). */
export const RETRY_BUTTON_PREFIX = 'dsh:feishu-project:retry:'

function formatExpiry(expiresAt: number): string {
  try {
    return new Date(expiresAt).toLocaleString('zh-CN', {
      hour12: false,
      timeZone: 'Asia/Shanghai',
    })
  } catch {
    return new Date(expiresAt).toISOString()
  }
}

/** Build the DM card sent while waiting for the user to complete browser OAuth login. */
export function buildPendingLoginCard(
  host: string,
  userCode: string,
  verificationUrl: string,
  reasonText?: string,
): Element<'message'> {
  return h('message',
    directive(EXPRESSIVE_DIRECTIVE),
    h('title', '飞书项目 (Meegle) 登录授权'),
    h('p', reasonText ?? `请点击下方按钮打开浏览器完成飞书项目 (${host}) 登录授权：`),
    ...userCode ? [h('p', '确认码：', h('code', userCode))] : [],
    h('button', { type: 'link', href: verificationUrl, variant: 'primary' }, '打开飞书项目授权登录'),
    h('small', '授权成功后将自动继续群聊中的任务，无需手动复制凭据。'),
  )
}

/** Build the updated DM card shown after Feishu Project login succeeds. */
export function buildAuthenticatedCard(host: string, userId: string, expiresAt: number): Element<'message'> {
  return h('message',
    directive(EXPRESSIVE_DIRECTIVE),
    h('title', '✅ 飞书项目登录成功'),
    h('p', `已保存您在 `, h('code', host), ` 的访问凭据，相关群聊任务将自动继续执行。`),
    h('small', `访问令牌有效期至：${formatExpiry(expiresAt)}（到期前会自动静默续期）`),
    h('button', { type: 'action', id: `${CLEAR_BUTTON_PREFIX}${userId}`, variant: 'danger' }, '清除已存凭据'),
  )
}

/** Build the updated DM card shown after a Device Code login expires, fails, or is denied. */
export function buildFailedCard(host: string, userId: string, reasonText: string): Element<'message'> {
  return h('message',
    directive(EXPRESSIVE_DIRECTIVE),
    h('title', '❌ 飞书项目登录未完成'),
    h('p', `站点 `, h('code', host), ` 授权失败：${reasonText}`),
    h('button', { type: 'action', id: `${RETRY_BUTTON_PREFIX}${userId}`, variant: 'primary' }, '重新发起登录'),
  )
}

/** Build the updated DM card shown after the user explicitly clears their stored credential. */
export function buildClearedCard(host: string, userId: string): Element<'message'> {
  return h('message',
    directive(EXPRESSIVE_DIRECTIVE),
    h('title', '飞书项目凭据已清除'),
    h('p', `已删除您本地保存的 `, h('code', host), ` 凭据；此前授予的群聊任务已撤销该能力（会话仍保持独占）。`),
    h('button', { type: 'action', id: `${RETRY_BUTTON_PREFIX}${userId}`, variant: 'primary' }, '重新登录飞书项目'),
  )
}
