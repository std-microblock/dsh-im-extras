/**
 * The tasks view: searchable, chat-filterable list of background tasks with clean card-row layout,
 * readable description/notes, compact chat pills, and quick open/unlock/stop controls.
 *
 * @module dsh-im-panel/client/tabs/Tasks
 */

import { useMemo, useState, type ReactNode } from 'react'
import { Button, IconSearchOutlineRegular, Input, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import { ago, shortChat, shortId } from '../api.ts'
import { copy } from '../copy.ts'
import { Card, CopyCode, usePage } from '../ui.tsx'

const PAGE_SIZE = 30

/** The tasks view. */
export function Tasks(): ReactNode {
  const { state, busy, run, openSession, toast } = usePage()
  const [chatFilter, setChatFilter] = useState('')
  const [query, setQuery] = useState('')
  const [visible, setVisible] = useState(PAGE_SIZE)

  const chatOptions = useMemo(() => {
    const map = new Map<string, string>()
    for (const chat of state.chats) map.set(chat.chat, shortChat(chat.chat, chat.name))
    for (const task of state.tasks) {
      if (!map.has(task.chat)) map.set(task.chat, shortChat(task.chat, task.chatName))
    }
    return [...map.entries()]
  }, [state.chats, state.tasks])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return state.tasks.filter((task) => {
      if (chatFilter !== '' && task.chat !== chatFilter) return false
      if (q === '') return true
      const hay = [
        `#${String(task.id)}`,
        task.title,
        task.description ?? '',
        task.note ?? '',
        task.session,
        task.chat,
        task.chatName ?? '',
        ...(task.wantedTopics ?? []),
      ].join(' ').toLowerCase()
      return hay.includes(q)
    })
  }, [state.tasks, chatFilter, query])

  const shown = filtered.slice(0, visible)

  return (
    <div className="im-stack">
      <div className="im-toolbar">
        <select
          className="im-select"
          value={chatFilter}
          onChange={(event) => { setChatFilter(event.target.value); setVisible(PAGE_SIZE) }}
        >
          <option value="">{copy.allChats}</option>
          {chatOptions.map(([key, label]) => (
            <option key={key} value={key}>{label}</option>
          ))}
        </select>
        <Input
          className="im-search-grow"
          icon={<IconSearchOutlineRegular size={14} />}
          placeholder={copy.searchTasks}
          value={query}
          onChange={(event) => { setQuery(event.target.value); setVisible(PAGE_SIZE) }}
        />
        {chatFilter !== '' || query !== '' ? (
          <Button size="sm" variant="ghost" onClick={() => { setChatFilter(''); setQuery(''); setVisible(PAGE_SIZE) }}>
            {copy.clearFilter}
          </Button>
        ) : null}
      </div>

      <Card hint={`共 ${String(filtered.length)} 个任务；停止会取消正在运行的轮次并向任务记录一条运维备注`}>
        {shown.length === 0 ? (
          <p className="im-empty">{state.tasks.length === 0 ? copy.emptyTasks : copy.emptyFilter}</p>
        ) : (
          <div className="im-list">
            {shown.map(task => (
              <div className="im-list-row" key={task.id}>
                <div className="im-row-main">
                  <div className="im-row-top">
                    <span className="im-code">{`#${String(task.id)}`}</span>
                    <span className="im-row-title">{task.title}</span>
                    {task.topicScope === 'all' ? <Tag tone="info">跨群话题</Tag> : null}
                    {task.followThread === true ? <Tag tone="info">自动跟贴</Tag> : null}
                    {task.wantedTopics?.map(topic => <Tag key={topic} tone="neutral">{topic}</Tag>)}
                    {task.auth === undefined ? null : (
                      <>
                        {task.auth.exclusive
                          ? <Tag tone="warning">{`${copy.exclusiveTag}：${task.auth.owner?.name ?? task.auth.owner?.id ?? '?'}`}</Tag>
                          : null}
                        {task.auth.collaborators.length === 0
                          ? null
                          : <Tag tone="quiet">{`协作 ${String(task.auth.collaborators.length)} 人`}</Tag>}
                        {task.auth.grants.map(grant => (
                          <Tag key={grant.capabilityId} tone={grant.status === 'active' ? 'success' : 'warning'}>
                            {grant.title}
                          </Tag>
                        ))}
                      </>
                    )}
                  </div>

                  {task.description !== undefined && task.description.trim() !== '' ? (
                    <div className="im-row-body">{task.description}</div>
                  ) : null}
                  {task.note !== undefined && task.note.trim() !== '' ? (
                    <div className="im-note">{`备注：${task.note}`}</div>
                  ) : null}

                  <div className="im-row-meta">
                    <CopyCode
                      label={shortChat(task.chat, task.chatName)}
                      raw={task.chat}
                      onCopied={toast}
                    />
                    <CopyCode
                      label={shortId(task.session, 10, 6)}
                      raw={task.session}
                      onCopied={toast}
                    />
                    <span>{`更新于 ${ago(task.updatedAt, state.now)}`}</span>
                  </div>
                </div>

                <div className="im-row-side">
                  <div className="im-row-actions">
                    <Button size="sm" variant="outline" onClick={() => { openSession(task.session) }}>
                      {copy.openSession}
                    </Button>
                    {task.auth !== undefined && (task.auth.exclusive || task.auth.grants.length > 0) ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        onClick={() => { run({ action: 'session-unlock', sessionId: task.session }) }}
                      >
                        {copy.unlock}
                      </Button>
                    ) : null}
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => { run({ action: 'task-stop', id: task.id }) }}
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
            <span>{`已显示 ${String(shown.length)} / ${String(filtered.length)} 个任务`}</span>
            <Button size="sm" variant="outline" onClick={() => { setVisible(v => v + PAGE_SIZE) }}>
              {`${copy.showMore}（+${String(Math.min(PAGE_SIZE, filtered.length - shown.length))}）`}
            </Button>
          </div>
        ) : null}
      </Card>
    </div>
  )
}
