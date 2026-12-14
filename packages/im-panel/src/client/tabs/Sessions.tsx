/**
 * The sessions view: searchable, role-filterable, paginated list of all IM-hosted sessions
 * with compact non-overflowing binding chips and clear actions.
 *
 * @module dsh-im-panel/client/tabs/Sessions
 */

import { useMemo, useState, type ReactNode } from 'react'
import { Button, IconSearchOutlineRegular, Input, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import { ago, shortChat, shortId } from '../api.ts'
import { copy } from '../copy.ts'
import { Card, CopyCode, usePage } from '../ui.tsx'

type RoleFilter = 'all' | 'router' | 'task' | 'other'
const PAGE_SIZE = 30

/** The sessions view. */
export function Sessions(): ReactNode {
  const { state, busy, run, openSession, toast } = usePage()
  const [role, setRole] = useState<RoleFilter>('all')
  const [query, setQuery] = useState('')
  const [visible, setVisible] = useState(PAGE_SIZE)

  const chatNames = useMemo(() => new Map(state.chats.map(item => [item.chat, item.name])), [state.chats])

  const counts = useMemo(() => {
    let router = 0
    let task = 0
    let other = 0
    for (const s of state.sessions) {
      if (s.role === 'router') router += 1
      else if (s.role === 'task') task += 1
      else other += 1
    }
    return { all: state.sessions.length, router, task, other }
  }, [state.sessions])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return state.sessions.filter((session) => {
      if (role !== 'all' && session.role !== role) return false
      if (q === '') return true
      const hay = [
        session.title ?? '',
        session.key,
        session.sessionId,
        session.owner,
        session.chat ?? '',
        session.chat === undefined ? '' : (chatNames.get(session.chat) ?? ''),
        session.parentChat ?? '',
        session.parentChat === undefined ? '' : (chatNames.get(session.parentChat) ?? ''),
      ].join(' ').toLowerCase()
      return hay.includes(q)
    })
  }, [state.sessions, role, query, chatNames])

  const shown = filtered.slice(0, visible)

  return (
    <div className="im-stack">
      <div className="im-toolbar">
        <div className="im-filter-tabs" role="group" aria-label="按角色筛选">
          {([
            ['all', copy.allRoles, counts.all],
            ['router', copy.roleRouter, counts.router],
            ['task', copy.roleTask, counts.task],
            ['other', copy.roleOther, counts.other],
          ] as const).map(([id, label, count]) => (
            <button
              type="button"
              key={id}
              className="im-filter-tab"
              data-on={String(role === id)}
              onClick={() => { setRole(id); setVisible(PAGE_SIZE) }}
            >
              <span>{label}</span>
              <span className="im-muted">{count}</span>
            </button>
          ))}
        </div>
        <Input
          className="im-search-grow"
          icon={<IconSearchOutlineRegular size={14} />}
          placeholder={copy.searchSessions}
          value={query}
          onChange={(event) => { setQuery(event.target.value); setVisible(PAGE_SIZE) }}
        />
        {query !== '' || role !== 'all' ? (
          <Button size="sm" variant="ghost" onClick={() => { setRole('all'); setQuery(''); setVisible(PAGE_SIZE) }}>
            {copy.clearFilter}
          </Button>
        ) : null}
      </div>

      <Card hint={`显示 ${String(shown.length)} / ${String(filtered.length)} 个会话；点击编号可复制完整 key 或会话 ID`}>
        {shown.length === 0 ? (
          <p className="im-empty">{state.sessions.length === 0 ? copy.emptySessions : copy.emptyFilter}</p>
        ) : (
          <div className="im-list">
            {shown.map(session => (
              <div className="im-list-row" key={session.sessionId}>
                <div className="im-row-main">
                  <div className="im-row-top">
                    <span className="im-row-title">{session.title ?? session.key}</span>
                    {session.role === 'router'
                      ? <Tag tone="info">{copy.roleRouter}</Tag>
                      : session.role === 'task'
                        ? <Tag tone="neutral">{copy.roleTask}</Tag>
                        : <Tag tone="quiet">{session.owner}</Tag>}
                    {session.output === undefined ? null : <Tag tone="outline">{session.output}</Tag>}
                    {session.auth === undefined ? null : (
                      <>
                        {session.auth.exclusive
                          ? <Tag tone="warning">{`${copy.exclusiveTag}：${session.auth.owner?.name ?? session.auth.owner?.id ?? '?'}`}</Tag>
                          : null}
                        {session.auth.collaborators.length === 0
                          ? null
                          : <Tag tone="quiet">{`协作 ${String(session.auth.collaborators.length)} 人`}</Tag>}
                        {session.auth.grants.map(grant => (
                          <Tag key={grant.capabilityId} tone={grant.status === 'active' ? 'success' : 'warning'}>
                            {grant.title}
                          </Tag>
                        ))}
                      </>
                    )}
                  </div>

                  <div className="im-row-meta">
                    <CopyCode label={shortId(session.sessionId, 10, 6)} raw={session.sessionId} onCopied={toast} />
                    {session.title !== undefined ? (
                      <CopyCode label={shortChat(session.key)} raw={session.key} onCopied={toast} />
                    ) : null}
                    <span>{`持有者 ${session.owner}`}</span>
                    <span>{`${ago(session.lastActiveAt, state.now)} · 第 ${String(session.generation)} 代`}</span>
                  </div>

                  {session.chat !== undefined ? (
                    <div className="im-chips">
                      <span
                        className="im-chip"
                        title={session.parentChat === undefined ? session.chat : `${session.chat} ← ${session.parentChat}`}
                      >
                        {session.parentChat !== undefined ? (
                          <>
                            <span>{shortChat(session.parentChat, chatNames.get(session.parentChat))}</span>
                            <span className="im-muted">
                              {`· ${copy.threadChat} ${shortId(session.chat.includes('|') ? session.chat.slice(session.chat.indexOf('|') + 1) : session.chat, 8, 4)}`}
                            </span>
                          </>
                        ) : (
                          <span>{shortChat(session.chat, chatNames.get(session.chat))}</span>
                        )}
                      </span>
                    </div>
                  ) : null}
                </div>

                <div className="im-row-side">
                  <div className="im-row-actions">
                    <Button size="sm" variant="outline" onClick={() => { openSession(session.sessionId) }}>
                      {copy.openSession}
                    </Button>
                    {session.auth !== undefined && (session.auth.exclusive || session.auth.grants.length > 0) ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        onClick={() => { run({ action: 'session-unlock', sessionId: session.sessionId }) }}
                      >
                        {copy.unlock}
                      </Button>
                    ) : null}
                    {session.role === 'router' ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        onClick={() => {
                          if (window.confirm(`确定重置群路由会话「${session.title ?? session.key}」吗？这将清空该群路由的上下文并开启新一代会话。`)) {
                            run({ action: 'session-reset', sessionId: session.sessionId })
                          }
                        }}
                      >
                        {copy.reset}
                      </Button>
                    ) : null}
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => { run({ action: 'session-stop', sessionId: session.sessionId }) }}
                    >
                      {copy.stop}
                    </Button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}

        {filtered.length > shown.length ? (
          <div className="im-footer-bar">
            <span>{`已显示 ${String(shown.length)} / ${String(filtered.length)} 条`}</span>
            <Button size="sm" variant="outline" onClick={() => { setVisible(v => v + PAGE_SIZE) }}>
              {`${copy.showMore}（+${String(Math.min(PAGE_SIZE, filtered.length - shown.length))}）`}
            </Button>
          </div>
        ) : null}
      </Card>
    </div>
  )
}
