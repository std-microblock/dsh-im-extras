/**
 * The overview tab: clickable KPI tiles, operational notices, side-by-side transport & dispatch
 * configuration cards, and the latest cross-chat chronicle entries.
 *
 * @module dsh-im-panel/client/tabs/Overview
 */

import type { ReactNode } from 'react'
import { Button, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import { formatTime, shortChat } from '../api.ts'
import { copy } from '../copy.ts'
import { Card, KeyValues, Stat, usePage } from '../ui.tsx'

/** Bot connection states the IM core reports, as its protocol numbers them. */
const STATUS = ['离线', '在线', '连接中', '已断开', '重连中'] as const
const KIND_LABEL: Readonly<Record<string, { label: string; tone: 'info' | 'warning' | 'success' | 'quiet' }>> = {
  task_created: { label: '建任务', tone: 'info' },
  task_routed: { label: '转交', tone: 'warning' },
  bot_reply: { label: '回复', tone: 'success' },
}

const LIMIT_LABELS: Readonly<Record<string, (value: number | boolean) => string>> = {
  maxRulesPerTask: value => `${String(value)} 规则/任务`,
  ruleTimeoutMs: value => `规则超时 ${String(value)} ms`,
  ruleMemoryBytes: value => `规则内存 ${String(Number(value) / 1024 / 1024)} MB`,
  maxRuleChars: value => `规则 ≤${String(value)} 字符`,
  maxTaskMessages: value => `${String(value)} 消息/任务`,
  contextMessages: value => `${String(value)} 条上下文`,
  maxSearchPages: value => `搜索 ≤${String(value)} 页`,
  searchPageSize: value => `每页 ${String(value)} 条`,
  maxRouterSteps: value => `路由 ≤${String(value)} 步`,
  maxRouterDeltaMessages: value => `增量 ≤${String(value)} 条`,
  freshContextMessages: value => `初始回溯 ${String(value)} 条`,
  autoThread: value => (value === true ? '自动开话题' : '不自动开话题'),
  ambientDebounceMs: value => `旁听防抖 ${String(value)} ms`,
  maxAutoRepliesPerHour: value => `主动发言 ≤${String(value)} 次/小时`,
}

/** The overview tab. */
export function Overview(): ReactNode {
  const { state, navigate } = usePage()
  const recent = state.tasks.filter(task => state.now - task.updatedAt < 3_600_000).length
  const failing = state.rules.filter(rule => rule.errors > 0).length
  const routers = state.sessions.filter(session => session.role === 'router').length
  const workers = state.sessions.filter(session => session.role === 'task').length
  const chatNames = new Map(state.chats.map(item => [item.chat, item.name]))
  const pendingTotal = state.transport === undefined
    ? '—'
    : state.transport.pendingDeliveries + state.transport.pendingMessages

  return (
    <div className="im-stack">
      <div className="im-stats">
        <Stat
          label={copy.taskCount}
          value={state.tasks.length}
          hint={`${String(recent)} 个近一小时活跃`}
          onClick={() => { navigate('tasks') }}
        />
        <Stat
          label={copy.sessionCount}
          value={state.sessions.length}
          hint={`${String(routers)} 群路由 · ${String(workers)} 任务 Worker`}
          onClick={() => { navigate('sessions') }}
        />
        <Stat
          label={copy.ruleCount}
          value={state.rules.length}
          hint={failing === 0 ? '全部求值正常' : `${String(failing)} 条规则在报错`}
          onClick={() => { navigate('rules') }}
        />
        <Stat
          label={copy.pendingCount}
          value={pendingTotal}
          hint={state.transport === undefined
            ? 'IM 主机未报告'
            : `${String(state.transport.pendingDeliveries)} 投递 · ${String(state.transport.pendingMessages)} 消息`}
        />
      </div>

      {state.notices.length === 0 ? null : (
        <div className="im-stack" style={{ gap: 8 }}>
          {state.notices.map(notice => (
            <div className="im-banner" data-tone={notice.level === 'warning' ? 'warn' : 'info'} key={notice.text}>
              <span>{notice.text}</span>
            </div>
          ))}
        </div>
      )}

      <div className="im-two-col">
        <Card
          title={copy.transport}
          hint={state.transport === undefined ? '这个 harness 的 IM 主机不报告状态' : undefined}
          padded
        >
          {state.transport === undefined ? (
            <p className="im-note">当前 IM 主机未暴露传输快照。</p>
          ) : (
            <>
              <KeyValues rows={[
                [copy.bots, state.transport.bots.length === 0 ? (
                  <span className="im-muted">没有机器人</span>
                ) : (
                  <div className="im-chips">
                    {state.transport.bots.map(bot => (
                      <span className="im-chip" key={bot.id} title={bot.id}>
                        <span className="im-dot" data-on={String(bot.status === 1)} />
                        <span>{`${bot.id} · ${STATUS[bot.status] ?? `状态 ${String(bot.status)}`}`}</span>
                      </span>
                    ))}
                  </div>
                )],
                [copy.chats, `${String(state.transport.chats)} 个`],
                [copy.sources, `${String(state.transport.sources)} 个`],
                [copy.pending, `${String(state.transport.pendingDeliveries)} 投递 / ${String(state.transport.pendingMessages)} 消息`],
              ]}
              />
            </>
          )}
        </Card>

        {state.dispatch === undefined ? null : (
          <Card title={copy.dispatch} padded>
            <div className="im-comp-grid">
              <div className="im-comp-box">
                <span className="im-comp-label">{copy.router}</span>
                <span className="im-comp-model" title={`${state.dispatch.main.provider} / ${state.dispatch.main.model}`}>
                  {state.dispatch.main.model}
                </span>
                <span className="im-comp-sub" title={`${state.dispatch.main.agentPreset} · ${state.dispatch.main.provider}`}>
                  {`${state.dispatch.main.agentPreset} · ${state.dispatch.main.provider}`}
                </span>
              </div>
              <div className="im-comp-box">
                <span className="im-comp-label">{copy.worker}</span>
                <span className="im-comp-model" title={`${state.dispatch.worker.provider} / ${state.dispatch.worker.model}`}>
                  {state.dispatch.worker.model}
                </span>
                <span className="im-comp-sub" title={`${state.dispatch.worker.agentPreset} · ${state.dispatch.worker.provider} · output=${state.dispatch.workerOutput}`}>
                  {`${state.dispatch.worker.agentPreset} · 输出 ${state.dispatch.workerOutput}`}
                </span>
              </div>
            </div>

            {state.dispatch.tools.main.length > 0 ? (
              <div className="im-field">
                <span className="im-field-label">{`${copy.mainTools}（${String(state.dispatch.tools.main.length)}）`}</span>
                <div className="im-chips">
                  {state.dispatch.tools.main.map(tool => <span className="im-chip im-mono" key={tool}>{tool}</span>)}
                </div>
              </div>
            ) : null}

            {state.dispatch.tools.worker.length > 0 ? (
              <div className="im-field">
                <span className="im-field-label">{`${copy.workerTools}（${String(state.dispatch.tools.worker.length)}）`}</span>
                <div className="im-chips">
                  {state.dispatch.tools.worker.map(tool => <span className="im-chip im-mono" key={tool}>{tool}</span>)}
                </div>
              </div>
            ) : null}

            {Object.keys(state.dispatch.limits).length > 0 ? (
              <div className="im-field">
                <span className="im-field-label">{copy.limits}</span>
                <div className="im-chips">
                  {Object.entries(state.dispatch.limits).map(([key, value]) => (
                    <span className="im-chip" key={key}>
                      {LIMIT_LABELS[key]?.(value) ?? `${key}=${String(value)}`}
                    </span>
                  ))}
                </div>
              </div>
            ) : null}
          </Card>
        )}
      </div>

      {state.chronicle === undefined ? null : (
        <Card
          title={copy.chronicle}
          hint={`共 ${String(state.chronicle.entries)} 条记录 · ${String(state.chronicle.chunks)} 个封存块 · 最新 #${String(state.chronicle.latestId)}`}
          actions={(
            <Button size="sm" variant="ghost" onClick={() => { navigate('chronicle') }}>
              {`${copy.viewAll} →`}
            </Button>
          )}
        >
          {state.chronicle.recent.length === 0 ? (
            <p className="im-empty">{copy.emptyChronicle}</p>
          ) : (
            <div className="im-list">
              {state.chronicle.recent.slice(0, 8).map((entry) => {
                const kind = KIND_LABEL[entry.kind] ?? { label: entry.kind, tone: 'quiet' as const }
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
                      <div className="im-row-body">{entry.summary || entry.subject}</div>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </Card>
      )}
    </div>
  )
}
