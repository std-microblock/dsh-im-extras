/**
 * Browser half of `dsh-im-artifacts`: registers the「公开产物」tab into `dsh-im-panel`.
 *
 * @module dsh-im-artifacts/client
 */

import type { ReactNode } from 'react'
import { IconFolderOpenOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import { ArtifactsTab, type PanelTabProps } from './Artifacts.tsx'

interface PanelClientLike {
  tab(tab: {
    id: string
    title: string
    description?: string
    order?: number
    icon?: (props: { size?: number; className?: string }) => ReactNode
    component: (props: PanelTabProps) => ReactNode
  }): () => void
}

interface ClientContext {
  get(name: string): unknown
  inject(services: readonly string[], callback: (scoped: ClientContext) => void): unknown
  effect(disposer: () => (() => void) | void, label: string): void
}

export const name = 'dsh-im-artifacts'

export function apply(ctx: ClientContext): void {
  ctx.inject(['imPanel'], (scoped) => {
    const panel = scoped.get('imPanel') as PanelClientLike | undefined
    if (panel === undefined) return
    scoped.effect(() => panel.tab({
      id: 'artifacts',
      title: '公开产物',
      description: '查看只读页面监听地址与对外发布的公共产物目录',
      order: 70,
      icon: IconFolderOpenOutlineRegular,
      component: ArtifactsTab,
    }), 'im-artifacts: panel tab')
  })
}
