/**
 * Browser half of `dsh-im-whitelist`: mounts the「白名单权限」tab into `dsh-im-panel`.
 *
 * @module dsh-im-whitelist/client
 */
import { IconShieldOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ClientContext, PanelClientLike } from './context.ts'
import sheet from './style.css'
import { WhitelistTab } from './WhitelistTab.tsx'

const STYLE_ID = 'dsh-im-whitelist/style.css'

function ensureStyle(): void {
  const existing = document.querySelector<HTMLStyleElement>(`style[data-plugin-css="${STYLE_ID}"]`)
  if (existing !== null) {
    existing.textContent = sheet
    return
  }
  const tag = document.createElement('style')
  tag.dataset.plugin = 'dsh-im-whitelist'
  tag.dataset.pluginCss = STYLE_ID
  tag.textContent = sheet
  document.head.appendChild(tag)
}

export const name = 'dsh-im-whitelist'

export function apply(ctx: ClientContext): void {
  ensureStyle()
  ctx.inject(['imPanel'], (scoped) => {
    const panel = scoped.get('imPanel') as PanelClientLike | undefined
    if (panel === undefined) return
    scoped.effect(() => panel.tab({
      id: 'whitelist',
      title: '白名单权限',
      description: '管理群聊/私聊白名单、审批记录、管理员及按会话维度的使用统计',
      order: 65,
      icon: IconShieldOutlineRegular,
      component: WhitelistTab,
    }), 'im-whitelist: panel tab')
  })
}
