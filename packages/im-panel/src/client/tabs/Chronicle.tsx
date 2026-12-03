/**
 * The chronicle tab: scannable full-width timeline of cross-chat log entries, filterable by chat and text.
 *
 * @module dsh-im-panel/client/tabs/Chronicle
 */

import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { Button, IconSearchOutlineRegular, Input, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ImPanelChronicleEntry } from '../../protocol.ts'
import { formatTime, readChronicle, reason, shortChat } from '../api.ts'
import { copy } from '../copy.ts'
import { Card, usePage } from '../ui.tsx'

const KIND_STYLE: Readonly<Record<string, { label: string; tone: 'info' | 'warning' | 'success' | 'quiet' }>> = {
  task_created: { label: '建任务', tone: 'info' },
  task_routed: { label: '转交', tone: 'warning' },
  bot_reply: { label: '回复', tone: 'success' },
}

/** The chronicle tab. */
export function Chronicle(): ReactNode {
  const { state } = usePage()
  const [chat, setChat] = useState('')
  const [text, setText] = useState('')
  const [query, setQuery] = useState('')
  const [entries, setEntries] = useState<readonly ImPanelChronicleEntry[]>([])
  const [total, setTotal] = useState(0)
  const [next, setNext] = useState<number | undefined>(undefined)
  const [error, setError] = useState<string | undefined>(undefined)
  const [loading, setLoading] = useState(false)

  const load = async (before?: number, signal?: AbortSignal): Promise<void> => {
    setLoading(true)
    setError(undefined)
    try {
      const page = await readChronicle({ chat: chat || undefined, query: query || undefined, before, limit: 50 }, signal)
      if (signal?.aborted === true) return
      setEntries(previous => (before === undefined ? page.entries : [...previous, ...page.entries]))
      setTotal(page.total)
      setNext(page.next)
    } catch (failure: unknown) {
      if (signal?.aborted !== true) setError(reason(failure))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    const controller = new AbortController()
    void load(undefined, controller.signal)
    return () => { controller.abort() }
  }, [chat, query])

  const chatNames = useMemo(() => new Map(state.chats.map(item => [item.chat, item.name])), [state.chats])

  return (
    <div className="im-stack">
      <form
        className="im-toolbar"
        onSubmit={(event) => {
          event.preventDefault()
          setQuery(text.trim())
        }}
      >
        <select className="im-select" value={chat} onChange={event => { setChat(event.target.value) }}>
          <option value="">{copy.allChats}</option>
          {state.chats.map(item => (
            <option key={item.chat} value={item.chat}>{shortChat(item.chat, item.name)}</option>
          ))}
        </select>
        <Input
          className="im-search-grow"
          icon={<IconSearchOutlineRegular size={14} />}
          value={text}
          placeholder={copy.searchChronicle}
          onChange={event => { setText(event.target.value) }}
        />
        <Button type="submit" size="sm" variant="outline" disabled={loading}>{copy.search}</Button>
        {chat !== '' || query !== '' ? (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => { setChat(''); setText(''); setQuery('') }}
          >
            {copy.clearFilter}
          </Button>
        ) : null}
      </form>

      {error === undefined ? null : (
        <div className="im-error"><span>{error}</span></div>
      )}

      <Card hint={state.chronicle === undefined ? '没有挂载 dsh-im-dispatch，没有跨群日志' : `共 ${String(total)} 条匹配，已加载 ${String(entries.length)} 条`}>
        {entries.length === 0 ? (
          <p className="im-empty">{loading ? copy.loading : copy.emptyChronicle}</p>
        ) : (
          <div className="im-list">
            {entries.map((entry) => {
              const kind = KIND_STYLE[entry.kind] ?? { label: entry.kind, tone: 'quiet' as const }
              return (
                <div className="im-list-row" key={entry.id}>
                  <div className="im-row-main">
                    <div className="im-row-top">
                      <span className="im-code">{`#${String(entry.id)}`}</span>
                      <Tag tone={kind.tone}>{kind.label}</Tag>
                      {entry.taskId === undefined ? null : <Tag tone="outline">{`任务 #${String(entry.taskId)}`}</Tag>}
                      <span className="im-chip" title={entry.chat}>{shortChat(entry.chat, chatNames.get(entry.chat))}</span>
                      <span className="im-muted im-nowrap">{formatTime(entry.time)}</span>
                    </div>
                    <div className="im-row-title">{entry.subject}</div>
                    {entry.summary !== '' && entry.summary !== entry.subject ? (
                      <div className="im-row-body">{entry.summary}</div>
                    ) : null}
                  </div>
                </div>
              )
            })}
          </div>
        )}

        {next === undefined ? null : (
          <div className="im-footer-bar">
            <span>{`已加载 ${String(entries.length)} / ${String(total)} 条`}</span>
            <Button size="sm" variant="outline" disabled={loading} onClick={() => { void load(next) }}>
              {loading ? copy.loading : copy.more}
            </Button>
          </div>
        )}
      </Card>
    </div>
  )
}
