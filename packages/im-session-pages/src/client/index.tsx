/**
 * Browser half of `dsh-im-session-pages`:
 * When the document was served by the read-only session page origin (`window.__DSH_IM_PAGE__`),
 * hides sidebars/composer/operator controls, opens the target session, keeps parent/subagent
 * navigation working with browser history (`pushState` / `popstate`), and injects a back button
 * into `conversation.header.leading`. Does nothing on the complete operator GUI.
 *
 * @module dsh-im-session-pages/client
 */

import { useSyncExternalStore, type ReactNode } from 'react'

interface WorkspaceLike {
  openSession(sessionId: string): void
}

interface SessionListSnapshotLike {
  readonly byId?: Readonly<Record<string, {
    readonly id: string
    readonly origin?: string
    readonly parentId?: string
    readonly displayTitle?: string
  }>>
  readonly projectionsBySession?: Readonly<Record<string, {
    readonly values?: {
      readonly subagentCatalog?: readonly { readonly id: string }[]
    }
  }>>
}

interface SlotsServiceLike {
  inject(slotName: string, factory: () => (() => void) | void): () => void
  register(
    options: { readonly name: string; readonly priority?: number },
    component: (props: {
      readonly useSessions?: <T>(selector: (state: SessionListSnapshotLike) => T) => T
    }) => ReactNode,
  ): () => void
}

interface ClientContext {
  readonly uiWorkspace: WorkspaceLike
  get(name: string): unknown
  inject(services: readonly string[], callback: (scoped: ClientContext) => void): unknown
  effect(disposer: () => (() => void) | void, label: string): void
}

const ATTEMPTS = 60
const RETRY_MS = 250
const SESSION_PATH = /^\/sessions\/([^/]+)\/?$/

declare global {
  interface Window {
    readonly __DSH_IM_PAGE__?: boolean
    readonly __DSH_IM_SESSION__?: string
  }
}

function reduceToSession(): () => void {
  const style = document.createElement('style')
  style.dataset.dshImPages = 'read-only'
  style.textContent = [
    'div:has(> [class*="sidebarCol"]){grid-template-columns:0 minmax(0,1fr) 0!important}',
    'div:has(> [class*="sidebarCol"]) > [class*="sidebarCol"]{visibility:hidden!important;border-right:0!important}',
    'div:has(> [class*="sidebarCol"]) > [class*="handle"]{display:none!important}',
    '[data-slot="shell.leading"]{display:none!important}',
    '[data-slot="conversation.header"] [class*="headerActions"]{display:none!important}',
    '[data-slot="conversation.header"] [class*="headerUtilities"]{display:none!important}',
    '[data-slot="conversation.header"] [data-conversation-header-corner]{display:none!important}',
    '[data-slot="conversation.header"] [class*="tabs"]{display:none!important}',
    '[data-slot="conversation.header"] header{min-height:0!important;padding:8px 20px!important}',
    '[data-composer-seat]{display:none!important}',
    '[data-composer-dock]{display:none!important}',
    '.im-readonly-back-btn{display:inline-flex;align-items:center;gap:4px;height:28px;padding:0 10px;margin-right:6px;border:1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.28));border-radius:var(--dsw-radius-md, 6px);background:transparent;color:var(--dsw-alias-label-primary, inherit);font-size:13px;font-weight:500;line-height:1;cursor:pointer;white-space:nowrap;transition:background-color 120ms ease}',
    '.im-readonly-back-btn:hover{background:var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.12))}',
  ].join('\n')
  document.head.appendChild(style)
  return () => { style.remove() }
}

function follow(): void {
  const scroller = document.querySelector('[data-conversation-scroll]')
  if (scroller !== null) scroller.scrollTop = scroller.scrollHeight
}

function currentDomSession(): string | undefined {
  const host = document.querySelector('[data-conversation-session]')
  const id = host?.getAttribute('data-conversation-session')
  return id && id !== '' ? id : undefined
}

function sessionIdFromPath(pathname: string): string | undefined {
  const match = SESSION_PATH.exec(pathname)
  if (match === null) return undefined
  try {
    return decodeURIComponent(match[1] as string)
  } catch {
    return match[1] as string
  }
}

function parentOfFromList(state: SessionListSnapshotLike | undefined, sessionId: string | undefined): string | undefined {
  if (state === undefined || sessionId === undefined) return undefined
  const summary = state.byId?.[sessionId]
  if (summary?.origin === 'subagent' && summary.parentId) return summary.parentId
  const projections = state.projectionsBySession
  if (projections !== undefined) {
    for (const [parentId, entry] of Object.entries(projections)) {
      if (entry.values?.subagentCatalog?.some(child => child.id === sessionId)) return parentId
    }
  }
  return undefined
}

interface NavState {
  readonly current: string | undefined
  readonly stack: readonly string[]
}

function createPageNavigation(ctx: ClientContext, initialSession: string | undefined, queryParent: string | undefined) {
  let state: NavState = { current: initialSession, stack: [] }
  let suppressPushFor: string | undefined
  let pendingUpTarget: string | undefined
  let ascendedAboveInitial = false
  let initialSeen = initialSession === undefined
  const listeners = new Set<() => void>()

  const notify = (): void => {
    for (const listener of listeners) listener()
  }

  const updateCurrent = (nextId: string): void => {
    if (nextId === state.current) return
    const prev = state.current
    const fromPop = suppressPushFor === nextId
    if (fromPop) suppressPushFor = undefined
    const goingUp = pendingUpTarget === nextId
    if (goingUp) pendingUpTarget = undefined

    let nextStack = state.stack
    if (fromPop || goingUp) {
      const idx = nextStack.lastIndexOf(nextId)
      nextStack = idx >= 0 ? nextStack.slice(0, idx) : nextStack.slice(0, -1)
      if (goingUp && prev === initialSession) ascendedAboveInitial = true
    } else if (prev !== undefined && prev !== nextId) {
      const idx = nextStack.lastIndexOf(nextId)
      nextStack = idx >= 0 ? nextStack.slice(0, idx) : [...nextStack, prev]
    }
    state = { current: nextId, stack: nextStack }

    if (!fromPop && initialSeen) {
      const targetPath = `/sessions/${encodeURIComponent(nextId)}`
      if (window.location.pathname !== targetPath) {
        try {
          window.history.pushState({ imSession: nextId }, '', targetPath)
        } catch {
          // Ignore history restrictions in sandboxed iframes.
        }
      }
    }
    notify()
  }

  if (initialSession !== undefined) {
    try {
      window.history.replaceState({ imSession: initialSession }, '', window.location.pathname + window.location.search)
    } catch {
      // Ignore history restrictions.
    }
  }

  const syncFromDom = (): void => {
    const domId = currentDomSession()
    if (domId === undefined) return
    if (domId === initialSession) initialSeen = true
    updateCurrent(domId)
  }

  const observer = new MutationObserver(() => { syncFromDom() })
  const startObserving = (): void => {
    if (document.body !== null) {
      observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-conversation-session'] })
      syncFromDom()
    }
  }
  if (document.body !== null) startObserving()
  else window.addEventListener('DOMContentLoaded', startObserving, { once: true })

  const onPopState = (event: PopStateEvent): void => {
    const fromState = (event.state as { imSession?: unknown } | null)?.imSession
    const target = typeof fromState === 'string' && fromState !== ''
      ? fromState
      : sessionIdFromPath(window.location.pathname)
    if (target === undefined || target === state.current) return
    suppressPushFor = target
    try {
      ctx.uiWorkspace.openSession(target)
    } catch (error: unknown) {
      console.error('im-session-pages: popstate could not open session', target, error)
    }
  }
  window.addEventListener('popstate', onPopState)

  const navigateTo = (targetId: string, goingUp = false): void => {
    if (goingUp) pendingUpTarget = targetId
    try {
      ctx.uiWorkspace.openSession(targetId)
    } catch (error: unknown) {
      if (pendingUpTarget === targetId) pendingUpTarget = undefined
      console.error('im-session-pages: back navigation could not open session', targetId, error)
    }
  }

  const dispose = (): void => {
    observer.disconnect()
    window.removeEventListener('popstate', onPopState)
    listeners.clear()
  }

  const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }

  const getSnapshot = (): NavState => state

  const resolveBackTarget = (
    listParentId: string | undefined,
    isKnownRoot: boolean,
  ): { id: string; label: string; goingUp: boolean } | undefined => {
    const current = state.current
    if (listParentId !== undefined && listParentId !== current) {
      return { id: listParentId, label: '返回上级', goingUp: true }
    }
    if (isKnownRoot) return undefined
    const previous = state.stack.at(-1)
    if (previous !== undefined && previous !== current) {
      return { id: previous, label: '返回', goingUp: true }
    }
    if (!ascendedAboveInitial && queryParent !== undefined && current === initialSession && queryParent !== current) {
      return { id: queryParent, label: '返回上级', goingUp: true }
    }
    if (!ascendedAboveInitial && initialSession !== undefined && current !== undefined && current !== initialSession) {
      return { id: initialSession, label: '返回主会话', goingUp: true }
    }
    return undefined
  }

  return { subscribe, getSnapshot, navigateTo, resolveBackTarget, dispose }
}

function openPageSession(ctx: ClientContext, sessionId: string, attempt: number): void {
  const shown = (): boolean => currentDomSession() === sessionId
  try {
    if (!shown()) ctx.uiWorkspace.openSession(sessionId)
  } catch (error: unknown) {
    if (attempt <= 1) {
      console.error('im-session-pages: the page could not open session', sessionId, error)
      return
    }
  }
  if (shown()) {
    follow()
    return
  }
  if (attempt <= 1) return
  setTimeout(() => { openPageSession(ctx, sessionId, attempt - 1) }, RETRY_MS)
}

export const inject = ['uiWorkspace']
export const name = 'dsh-im-session-pages'

export function apply(ctx: ClientContext): void {
  if (window.__DSH_IM_PAGE__ !== true) return
  const removeStyle = reduceToSession()
  ctx.effect(() => removeStyle, 'im-session-pages: readonly styles')

  const session = window.__DSH_IM_SESSION__
  const initialSession = typeof session === 'string' && session !== '' ? session : undefined
  const rawParent = new URLSearchParams(window.location.search).get('parent')
  const queryParent = rawParent && rawParent !== '' ? rawParent : undefined
  const nav = createPageNavigation(ctx, initialSession, queryParent)
  ctx.effect(() => nav.dispose, 'im-session-pages: readonly page navigation')

  ctx.inject(['slots'], (scoped) => {
    const slots = scoped.get('slots') as SlotsServiceLike | undefined
    if (slots === undefined) return
    const BackButton = ({ useSessions }: {
      readonly useSessions?: <T>(selector: (state: SessionListSnapshotLike) => T) => T
    }) => {
      const navState = useSyncExternalStore(nav.subscribe, nav.getSnapshot)
      const listParentId = useSessions?.(s => parentOfFromList(s, navState.current))
      const isKnownRoot = useSessions?.((s) => {
        const summary = navState.current === undefined ? undefined : s.byId?.[navState.current]
        return summary !== undefined && summary.origin !== 'subagent' && summary.origin !== 'side'
      }) ?? false
      const target = nav.resolveBackTarget(listParentId, isKnownRoot)
      if (target === undefined) return null
      return (
        <button
          type="button"
          className="im-readonly-back-btn"
          aria-label={target.label}
          title={target.label}
          onClick={() => { nav.navigateTo(target.id, target.goingUp) }}
        >
          <span aria-hidden="true">←</span>
          <span>{target.label}</span>
        </button>
      )
    }
    scoped.effect(
      () => slots.inject('conversation.header.leading', () => slots.register({
        name: 'conversation.header.leading',
        priority: 100,
      }, BackButton)),
      'im-session-pages: readonly back button',
    )
  })

  if (initialSession !== undefined) {
    openPageSession(ctx, initialSession, ATTEMPTS)
  }
}
