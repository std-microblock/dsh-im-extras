/**
 * The pieces every view of the management page shares: the page context, card and list shells,
 * copyable identifiers, and reusable form fields.
 *
 * @module dsh-im-panel/client/ui
 */

import { createContext, useContext, type ReactNode } from 'react'
import { IconCopyOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ImPanelCommand, ImPanelState } from '../protocol.ts'
import { copyText } from './api.ts'
import { copy } from './copy.ts'

/** What one view is given: the snapshot, commands, navigation, and toast channel. */
export interface PageContextValue {
  /** The deployment as the host last reported it. */
  readonly state: ImPanelState
  /** Whether a command is in flight. */
  readonly busy: boolean
  /** Run one command; the shell reports its outcome. */
  readonly run: (command: ImPanelCommand) => void
  /** Show one session in the conversation column. */
  readonly openSession: (sessionId: string) => void
  /** Switch to another tab inside IM 运维. */
  readonly navigate: (tab: string) => void
  /** Report one line to the operator. */
  readonly toast: (text: string) => void
}

const PageContext = createContext<PageContextValue | undefined>(undefined)

/** The provider the shell wraps the page in. */
export const PageProvider = PageContext.Provider

/**
 * Read the page context.
 * @returns the context value; throws outside the page.
 */
export function usePage(): PageContextValue {
  const value = useContext(PageContext)
  if (value === undefined) throw new Error('im-panel: a page view rendered outside the management page')
  return value
}

/**
 * One titled card.
 */
export function Card({ title, hint, actions, padded = false, children }: {
  readonly title?: string
  readonly hint?: string
  readonly actions?: ReactNode
  readonly padded?: boolean
  readonly children: ReactNode
}): ReactNode {
  const head = title !== undefined || hint !== undefined || actions !== undefined
  return (
    <section className="im-card">
      {head ? (
        <header className="im-card-head">
          <div className="im-card-head-text">
            {title === undefined ? null : <h2 className="im-card-title">{title}</h2>}
            {hint === undefined ? null : <p className="im-card-hint">{hint}</p>}
          </div>
          {actions === undefined ? null : <div className="im-card-actions">{actions}</div>}
        </header>
      ) : null}
      {padded ? <div className="im-card-body">{children}</div> : children}
    </section>
  )
}

/**
 * One headline KPI tile, optionally clickable to jump to a tab.
 */
export function Stat({ label, value, hint, onClick }: {
  readonly label: string
  readonly value: ReactNode
  readonly hint?: string
  readonly onClick?: () => void
}): ReactNode {
  if (onClick !== undefined) {
    return (
      <button type="button" className="im-stat" onClick={onClick}>
        <span className="im-stat-label">{label}</span>
        <span className="im-stat-value">{value}</span>
        {hint === undefined ? null : <span className="im-stat-hint">{hint}</span>}
      </button>
    )
  }
  return (
    <div className="im-stat">
      <span className="im-stat-label">{label}</span>
      <span className="im-stat-value">{value}</span>
      {hint === undefined ? null : <span className="im-stat-hint">{hint}</span>}
    </div>
  )
}

/**
 * A definition list of key/value rows.
 */
export function KeyValues({ rows }: { readonly rows: readonly (readonly [string, ReactNode])[] }): ReactNode {
  return (
    <dl className="im-kv">
      {rows.map(([label, value]) => (
        <div className="im-kv-row" key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  )
}

/**
 * Clickable monospace snippet that copies its full raw text on click.
 */
export function CopyCode({ label, raw, onCopied }: {
  readonly label: string
  readonly raw: string
  readonly onCopied?: (text: string) => void
}): ReactNode {
  return (
    <button
      type="button"
      className="im-copyable"
      title={`${raw}\n点击复制`}
      onClick={() => {
        void copyText(raw).then((ok) => {
          if (ok) onCopied?.(`${copy.copied}：${label}`)
        })
      }}
    >
      <span>{label}</span>
      <IconCopyOutlineRegular size={11} />
    </button>
  )
}

/**
 * A table whose rows the caller builds.
 */
export function Table({ head, count, empty, children }: {
  readonly head: readonly string[]
  readonly count: number
  readonly empty: string
  readonly children: ReactNode
}): ReactNode {
  if (count === 0) return <p className="im-empty">{empty}</p>
  return (
    <div className="im-table-wrap">
      <table className="im-table">
        <thead>
          <tr>
            {head.map(column => <th key={column}>{column}</th>)}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  )
}

/**
 * The line a view shows when it has nothing to draw.
 */
export function Empty({ text }: { readonly text: string }): ReactNode {
  return <p className="im-empty">{text}</p>
}

/**
 * A labelled form field.
 */
export function Field({ label, hint, children }: {
  readonly label: string
  readonly hint?: string
  readonly children: ReactNode
}): ReactNode {
  return (
    <label className="im-field">
      <span className="im-field-label">
        <span>{label}</span>
        {hint === undefined ? null : <span className="im-field-hint">{hint}</span>}
      </span>
      {children}
    </label>
  )
}
