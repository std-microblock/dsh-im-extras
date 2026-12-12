/**
 * Structural views of the browser services used by `dsh-im-whitelist/client`.
 *
 * @module dsh-im-whitelist/client/context
 */
import type { ReactNode } from 'react'

export interface PanelTabProps {
  readonly id: string
  read<T = unknown>(path?: string, query?: Readonly<Record<string, string | number | boolean | undefined>>): Promise<T>
  command<T = { ok: boolean; text: string }>(body: unknown, path?: string): Promise<T>
  toast(text: string): void
  openSession(sessionId: string): void
  refresh(): void
}

export interface PanelClientLike {
  tab(tab: {
    id: string
    title: string
    description?: string
    order?: number
    icon?: (props: { size?: number; className?: string }) => ReactNode
    component: (props: PanelTabProps) => ReactNode
  }): () => void
}

export interface ClientContext {
  get(name: string): unknown
  inject(services: readonly string[], callback: (scoped: ClientContext) => void): unknown
  effect(disposer: () => (() => void) | void, label: string): void
}
