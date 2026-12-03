/**
 * The panel page: full-width top header + horizontal tab bar (core tabs + extension tabs),
 * scrollable centered content canvas, stable extension tab props across background polls,
 * and automatic snapshot polling.
 *
 * @module dsh-im-panel/client/Page
 */

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import {
  Button, Toast,
  IconBranchOutlineRegular, IconChecklistOutlineRegular, IconClockOutlineRegular,
  IconCordisPluginOutlineRegular, IconDataOutlineRegular, IconEditOutlineRegular, IconNewChatOutlineRegular,
  IconRefreshOutlineRegular, IconSlidersTwoOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  ImPanelChat, ImPanelClientTab, ImPanelCommand, ImPanelQuery, ImPanelState, ImPanelTabProps,
} from '../protocol.ts'
import { ago, bodyOf, formatCount, formatTime, readState, reason, send, tabUrl } from './api.ts'
import { copy } from './copy.ts'
import type { TabRegistry } from './registry.ts'
import { useRoute } from './route.ts'
import { Chats } from './tabs/Chats.tsx'
import { Chronicle } from './tabs/Chronicle.tsx'
import { Overview } from './tabs/Overview.tsx'
import { Prompts } from './tabs/Prompts.tsx'
import { Rules } from './tabs/Rules.tsx'
import { Sessions } from './tabs/Sessions.tsx'
import { Tasks } from './tabs/Tasks.tsx'
import { PageProvider } from './ui.tsx'

const REFRESH_MS = 10_000
const EMPTY_CHATS: readonly ImPanelChat[] = []
const BOT_STATUS_TEXT = [copy.offline, copy.online, copy.connecting, copy.disconnected, copy.reconnecting] as const

type Icon = (props: { size?: number; className?: string }) => ReactNode

interface NavEntry {
  readonly id: string
  readonly label: string
  readonly order: number
  readonly icon: Icon
  readonly title: string
  readonly description: string
  readonly isBuiltin: boolean
  readonly count?: (state: ImPanelState) => number | undefined
  readonly builtin?: () => ReactNode
  readonly extension?: ImPanelClientTab | undefined
}

const BUILTIN: readonly NavEntry[] = [
  { id: 'overview', label: copy.navOverview, order: 10, icon: IconDataOutlineRegular, title: copy.titleOverview, description: copy.descOverview, isBuiltin: true, builtin: () => <Overview /> },
  { id: 'sessions', label: copy.navSessions, order: 20, icon: IconNewChatOutlineRegular, title: copy.titleSessions, description: copy.descSessions, isBuiltin: true, count: state => state.sessions.length, builtin: () => <Sessions /> },
  { id: 'tasks', label: copy.navTasks, order: 30, icon: IconChecklistOutlineRegular, title: copy.titleTasks, description: copy.descTasks, isBuiltin: true, count: state => state.tasks.length, builtin: () => <Tasks /> },
  { id: 'rules', label: copy.navRules, order: 40, icon: IconBranchOutlineRegular, title: copy.titleRules, description: copy.descRules, isBuiltin: true, count: state => state.rules.length, builtin: () => <Rules /> },
  { id: 'chats', label: copy.navChats, order: 50, icon: IconSlidersTwoOutlineRegular, title: copy.titleChats, description: copy.descChats, isBuiltin: true, count: state => state.chats.filter(chat => chat.wakeMode !== undefined).length, builtin: () => <Chats /> },
  { id: 'prompts', label: copy.navPrompts, order: 55, icon: IconEditOutlineRegular, title: copy.titlePrompts, description: copy.descPrompts, isBuiltin: true, builtin: () => <Prompts /> },
  { id: 'chronicle', label: copy.navChronicle, order: 60, icon: IconClockOutlineRegular, title: copy.titleChronicle, description: copy.descChronicle, isBuiltin: true, count: state => state.chronicle?.entries, builtin: () => <Chronicle /> },
]

/** What the page is given by its registrant. */
export interface PageProps {
  readonly openSession: (sessionId: string) => void
  readonly registry: TabRegistry
}

interface StableActions {
  readonly toast: (text: string) => void
  readonly openSession: (sessionId: string) => void
  readonly refresh: () => void
}

/**
 * Stable transport methods for one extension tab.
 * Deliberately decoupled from `state` so 10s snapshot polling never changes function identity
 * and never triggers spurious refetches or wipes out unsaved form input in extension tabs.
 */
function buildStableMethods(id: string, actions: StableActions): Omit<ImPanelTabProps, 'chats' | 'snapshot'> {
  const request = async (path = '', init: RequestInit & { query?: ImPanelQuery } = {}): Promise<Response> => {
    const { query, ...rest } = init
    return await fetch(tabUrl(id, path, query), rest)
  }
  return {
    id,
    url: (path, query) => tabUrl(id, path, query),
    fetch: request,
    read: async <T,>(path?: string, query?: ImPanelQuery): Promise<T> => await bodyOf<T>(await request(path, {
      ...query === undefined ? {} : { query }, headers: { accept: 'application/json' },
    })),
    command: async <T,>(body: unknown, path?: string): Promise<T> => await bodyOf<T>(await request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
    })),
    upload: async <T,>(path: string, files: readonly Blob[], fields?: Readonly<Record<string, string>>): Promise<T> => {
      const form = new FormData()
      for (const [key, value] of Object.entries(fields ?? {})) form.append(key, value)
      for (const file of files) form.append('file', file)
      return await bodyOf<T>(await request(path, { method: 'POST', body: form, headers: { accept: 'application/json' } }))
    },
    toast: actions.toast,
    openSession: actions.openSession,
    refresh: actions.refresh,
  }
}

/** Keep the `chats` prop referentially stable when the chat list's keys/names did not change. */
function useStableChats(chats: readonly ImPanelChat[] | undefined): readonly ImPanelChat[] {
  const ref = useRef<{ sig: string; value: readonly ImPanelChat[] }>({ sig: '', value: EMPTY_CHATS })
  const source = chats ?? EMPTY_CHATS
  const sig = source.map(c => `${c.chat}\0${c.name ?? ''}\0${c.platform}`).join('\n')
  if (sig !== ref.current.sig) {
    ref.current = { sig, value: source }
  }
  return ref.current.value
}

/** The extension tab body, with referentially stable transport callbacks. */
function Extension({ entry, state, chats, actions }: {
  readonly entry: NavEntry
  readonly state: ImPanelState | undefined
  readonly chats: readonly ImPanelChat[]
  readonly actions: StableActions
}): ReactNode {
  const methods = useMemo(() => buildStableMethods(entry.id, actions), [entry.id, actions])
  const Component = entry.extension?.component as ((props: ImPanelTabProps) => ReactNode) | undefined
  if (Component === undefined) return <p className="im-placeholder">{copy.noComponent}</p>
  return <Component {...methods} chats={chats} snapshot={state} />
}

/** The panel body. */
export function PanelPage({ openSession, registry }: PageProps): ReactNode {
  const [route, go] = useRoute()
  const [state, setState] = useState<ImPanelState | undefined>(undefined)
  const [failure, setFailure] = useState<string | undefined>(undefined)
  const [toast, setToast] = useState<string | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const inFlight = useRef(new Set<AbortController>())
  const openSessionRef = useRef(openSession)
  openSessionRef.current = openSession
  const clientTabs = useSyncExternalStore(registry.subscribe, registry.snapshot)

  const load = useCallback(async (quiet = false): Promise<void> => {
    const controller = new AbortController()
    inFlight.current.add(controller)
    if (!quiet) setRefreshing(true)
    try {
      const next = await readState(controller.signal)
      if (controller.signal.aborted) return
      setState(next)
      setFailure(undefined)
    } catch (error: unknown) {
      if (!controller.signal.aborted && !quiet) setFailure(reason(error))
    } finally {
      inFlight.current.delete(controller)
      if (!quiet) setRefreshing(false)
    }
  }, [])

  useEffect(() => {
    void load()
    const timer = window.setInterval(() => { void load(true) }, REFRESH_MS)
    return () => {
      window.clearInterval(timer)
      for (const controller of inFlight.current) controller.abort()
      inFlight.current.clear()
    }
  }, [load])

  const run = useCallback((command: ImPanelCommand): void => {
    setBusy(true)
    void (async () => {
      try {
        const result = await send(command)
        setToast(result.text)
        await load(true)
      } catch (error: unknown) {
        setToast(reason(error))
      } finally {
        setBusy(false)
      }
    })()
  }, [load])

  const actions = useMemo<StableActions>(() => ({
    toast: (text: string) => { setToast(text) },
    openSession: (sessionId: string) => { openSessionRef.current(sessionId) },
    refresh: () => { void load(true) },
  }), [load])

  const stableChats = useStableChats(state?.chats)

  const { builtinNav, extensionNav, allNav } = useMemo(() => {
    const extensions = new Map<string, NavEntry>()
    for (const tab of state?.tabs ?? []) {
      extensions.set(tab.id, {
        id: tab.id,
        label: tab.title,
        order: tab.order,
        icon: IconCordisPluginOutlineRegular,
        title: tab.title,
        description: '',
        isBuiltin: false,
        count: current => current.tabs.find(item => item.id === tab.id)?.badge,
      })
    }
    for (const tab of clientTabs) {
      const host = extensions.get(tab.id)
      extensions.set(tab.id, {
        id: tab.id,
        label: tab.title,
        order: tab.order ?? host?.order ?? 100,
        icon: (tab.icon as Icon | undefined) ?? IconCordisPluginOutlineRegular,
        title: tab.title,
        description: tab.description ?? '',
        isBuiltin: false,
        ...host?.count === undefined ? {} : { count: host.count },
        extension: tab,
      })
    }
    const sortedExtensions = [...extensions.values()].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
    return {
      builtinNav: BUILTIN,
      extensionNav: sortedExtensions,
      allNav: [...BUILTIN, ...sortedExtensions],
    }
  }, [state?.tabs, clientTabs])

  const entry = allNav.find(candidate => candidate.id === route) ?? (allNav[0] as NavEntry)

  const renderTabButton = (item: NavEntry): ReactNode => {
    const NavIcon = item.icon
    const value = state === undefined ? undefined : item.count?.(state)
    const active = entry.id === item.id
    return (
      <button
        type="button"
        key={item.id}
        className="im-tab"
        role="tab"
        aria-selected={active}
        data-on={String(active)}
        onClick={() => { go(item.id) }}
      >
        <NavIcon size={14} className="im-tab-icon" />
        <span>{item.label}</span>
        {value === undefined ? null : <span className="im-tab-count">{formatCount(value)}</span>}
      </button>
    )
  }

  const body = state === undefined && entry.isBuiltin
    ? <p className="im-empty">{copy.loading}</p>
    : entry.builtin !== undefined && state !== undefined
      ? entry.builtin()
      : <Extension key={entry.id} entry={entry} state={state} chats={stableChats} actions={actions} />

  return (
    <div className="im-page">
      <header className="im-shell-head">
        <div className="im-shell-inner">
          <div className="im-topbar">
            <div className="im-topbar-left">
              <span className="im-brand-badge" aria-hidden="true">IM</span>
              <h1 className="im-brand-title">{copy.brand}</h1>
              {state?.transport !== undefined && state.transport.bots.length > 0 ? (
                <div className="im-bot-pills">
                  {state.transport.bots.map(bot => (
                    <span
                      className="im-bot-pill"
                      key={bot.id}
                      data-on={String(bot.status === 1)}
                      title={`${bot.id}（${bot.platform}）：${BOT_STATUS_TEXT[bot.status] ?? `状态 ${String(bot.status)}`}`}
                    >
                      <span
                        className="im-dot"
                        data-on={String(bot.status === 1)}
                        data-tone={bot.status === 2 || bot.status === 4 ? 'warn' : bot.status === 0 || bot.status === 3 ? 'danger' : undefined}
                      />
                      <span>{`${bot.platform} · ${BOT_STATUS_TEXT[bot.status] ?? copy.offline}`}</span>
                    </span>
                  ))}
                </div>
              ) : null}
            </div>

            <div className="im-topbar-right">
              <span className="im-sync-meta">
                {state === undefined ? copy.loading : `${copy.updatedAt} ${formatTime(state.now, false)} · ${ago(state.now, Date.now())}`}
              </span>
              <Button
                size="sm"
                variant="outline"
                icon={<IconRefreshOutlineRegular size={14} />}
                disabled={busy || refreshing}
                onClick={() => { void load() }}
              >
                {copy.refresh}
              </Button>
            </div>
          </div>

          <nav className="im-tabbar" role="tablist" aria-label={copy.brand}>
            {builtinNav.map(renderTabButton)}
            {extensionNav.length > 0 ? <span className="im-tabbar-sep" aria-hidden="true" /> : null}
            {extensionNav.map(renderTabButton)}
          </nav>
        </div>
      </header>

      <div className="im-scroll">
        <main className="im-container">
          <div className="im-view-head">
            <div>
              <h2 className="im-title">{entry.title}</h2>
              {entry.description === '' ? null : <p className="im-desc">{entry.description}</p>}
            </div>
          </div>

          {failure === undefined ? null : (
            <div className="im-error">
              <span>{`${copy.failed}：${failure}`}</span>
              <Button size="sm" variant="outline" onClick={() => { void load() }}>{copy.retry}</Button>
            </div>
          )}

          {state === undefined
            ? body
            : (
              <PageProvider value={{ state, busy, run, openSession: actions.openSession, navigate: go, toast: actions.toast }}>
                {body}
              </PageProvider>
            )}
        </main>
      </div>

      {toast === undefined ? null : <Toast text={toast} onDone={() => { setToast(undefined) }} />}
    </div>
  )
}
