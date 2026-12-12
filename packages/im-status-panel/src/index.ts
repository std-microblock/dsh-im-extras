/**
 * `dsh-im-status-panel` — Collapsible live status & control panel inside `dsh-im-output-summary` cards.
 *
 * Contributes the bottom collapsible `<details>` panel via `im/streaming-message` (which also enables
 * `im-output-summary`'s process-card collapse + separate final-answer card flow!), tracks live jobs,
 * subagents, todos, goals, and schedules with debounced `im/streaming-refresh` redraws, and handles
 * interactive control buttons (stop job, stop subagent, pause/resume goal, pause/delete schedule).
 *
 * Works standalone without any web server (`📊 工作过程`), and automatically adds clickable session
 * and subagent links (`🔗 查看工作过程`) when `dsh-im-session-pages` (`ctx.imPages`) is mounted.
 *
 * @module dsh-im-status-panel
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-im'
import { Config } from './config.ts'
import {
  DELETE_RULE_BUTTON_PREFIX, STREAMING_MESSAGE_EVENT, TurnSourceTracker,
  handleDeleteRuleButton, pageUrl, subagentPageUrl, withStatusPanel,
  type StatusPanelSource,
} from './panel.ts'
import {
  GOAL_PAUSE_BUTTON_ID, GOAL_RESUME_BUTTON_ID, JOB_KILL_BUTTON_ID,
  SCHEDULE_DELETE_BUTTON_ID, SCHEDULE_PAUSE_BUTTON_ID, SUBAGENT_STOP_BUTTON_ID,
  SessionStatusTracker,
  type GoalStatusEntry, type JobStatusEntry, type ScheduleStatusEntry,
  type SessionStatusDeps, type SessionStatusSnapshot, type SubagentStatusEntry, type TodoStatusEntry,
} from './status.ts'
import type {
  AgentsServiceLike, DispatchServiceLike, GoalsServiceLike, ImButtonEventLike,
  ImPagesServiceLike, ImServiceLike, ImTasksLike, JobEventLike, JobsServiceLike,
  LiveAgentLike, ScheduleServiceLike, SessionAuthLike, SessionEventLike,
  SessionProjectionsLike, SessionStoreLike, StreamingMessageLike,
  SubagentRunEndInfoLike, SubagentRunInfoLike, SubagentsServiceLike,
} from './types.ts'

export { Config }
export {
  DELETE_RULE_BUTTON_PREFIX, STREAMING_MESSAGE_EVENT, TurnSourceTracker,
  handleDeleteRuleButton, pageUrl, subagentPageUrl, withStatusPanel,
  type StatusPanelSource,
}
export {
  GOAL_PAUSE_BUTTON_ID, GOAL_RESUME_BUTTON_ID, JOB_KILL_BUTTON_ID,
  SCHEDULE_DELETE_BUTTON_ID, SCHEDULE_PAUSE_BUTTON_ID, SUBAGENT_STOP_BUTTON_ID,
  SessionStatusTracker,
  type GoalStatusEntry, type JobStatusEntry, type ScheduleStatusEntry,
  type SessionStatusDeps, type SessionStatusSnapshot, type SubagentStatusEntry, type TodoStatusEntry,
}
export type * from './types.ts'

export const name = 'im-status-panel'
export const inject = ['im'] as const

function isOwnStatusLine(text: string): boolean {
  return text.startsWith('🔗 查看工作过程') || text === '查看工作过程'
    || text.startsWith('📊 工作过程') || text === '工作过程'
}

export function apply(ctx: Context, config: Partial<Config> = {}): void {
  const enabled = config.enabled ?? true
  if (!enabled) return
  const logger = ctx.logger('im-status-panel')
  const configuredBaseUrl = config.pageBaseUrl?.trim().replace(/\/+$/, '') || ''
  const linkPages = config.linkPages ?? true

  const dispatch = (): DispatchServiceLike | undefined => ctx.get('imDispatch') as DispatchServiceLike | undefined
  const pages = (): ImPagesServiceLike | undefined => ctx.get('imPages') as ImPagesServiceLike | undefined

  const resolvePageBaseUrl = (): string | undefined => {
    if (!linkPages) return undefined
    if (configuredBaseUrl !== '') return configuredBaseUrl
    const svc = pages()
    if (svc === undefined || svc.linkReplies === false) return undefined
    return svc.baseUrl.replace(/\/+$/, '')
  }

  ctx.inject(['imDispatch'], (scoped) => {
    const svc = scoped.get('imDispatch') as DispatchServiceLike | undefined
    if (svc?.ephemeral !== undefined) {
      const off = svc.ephemeral(isOwnStatusLine)
      scoped.effect(() => off, 'im-status-panel: ephemeral markers')
    }
  })

  const turnSources = new TurnSourceTracker()
  const emitter = ctx as unknown as {
    emit(event: string, ...args: unknown[]): void
    on(event: string, listener: (...args: unknown[]) => unknown, options?: { global?: boolean }): () => void
  }
  const statusTracker = new SessionStatusTracker({
    im: ctx.im as unknown as ImServiceLike,
    jobs: () => ctx.get('jobs') as JobsServiceLike | undefined,
    subagents: () => ctx.get('subagents') as SubagentsServiceLike | undefined,
    agents: () => ctx.get('agents') as AgentsServiceLike | undefined,
    sessions: () => ctx.get('sessions') as SessionStoreLike | undefined,
    projections: () => ctx.get('sessionProjections') as SessionProjectionsLike | undefined,
    goals: () => ctx.get('goals') as GoalsServiceLike | undefined,
    schedule: () => ctx.get('schedule') as ScheduleServiceLike | undefined,
    tasks: () => ctx.get('imTasks') as ImTasksLike | undefined,
    auth: () => ctx.get('imAuth') as SessionAuthLike | undefined,
    onRefresh: (sessionId) => { emitter.emit('im/streaming-refresh', sessionId) },
    logger,
  })
  ctx.effect(() => () => { statusTracker.dispose() }, 'im-status-panel: status tracker')

  emitter.on('session/event', (session, event) => {
    const s = session as { id: string }
    const e = event as SessionEventLike
    turnSources.record(s.id, e)
    statusTracker.onSessionEvent(s.id, e)
  })
  emitter.on('subagent/start', (info) => { statusTracker.onSubagentStart(info as SubagentRunInfoLike) }, { global: true })
  emitter.on('subagent/end', (info) => { statusTracker.onSubagentEnd(info as SubagentRunEndInfoLike) }, { global: true })
  emitter.on('agent/status', (payload) => {
    const p = payload as { agent: LiveAgentLike; status: string }
    statusTracker.onAgentStatus(p.agent.id, p.status)
  }, { global: true })
  emitter.on('im-dispatch/rule', (_change, rule) => {
    statusTracker.onRuleChanged((rule as { taskId: number }).taskId)
  })
  ctx.inject(['jobs'], (scoped) => {
    const jobs = scoped.get('jobs') as JobsServiceLike | undefined
    if (jobs?.events === undefined) return
    scoped.effect(() => jobs.events!.subscribe({ owners: 'all' }, (event: JobEventLike) => {
      statusTracker.onJobEvent(event)
    }), 'im-status-panel: jobs status feed')
  })
  ctx.inject(['schedule'], (scoped) => {
    void statusTracker.syncSchedules()
    ;(scoped as unknown as { on(event: string, listener: () => void): () => void }).on('schedule/changed', () => {
      void statusTracker.syncSchedules()
    })
  })

  const source: StatusPanelSource = {
    deliveryCause: (sessionId, key) => dispatch()?.deliveryCause(sessionId, key),
    turnSource: (sessionId, turn) => turnSources.get(sessionId, turn),
    ruleButton: (ruleId) => dispatch()?.ruleButton(ruleId),
    sessionStatus: (sessionId) => statusTracker.snapshot(sessionId),
  }

  emitter.on(STREAMING_MESSAGE_EVENT, (message, next) => {
    return withStatusPanel(
      message as StreamingMessageLike,
      next as () => unknown[],
      resolvePageBaseUrl(),
      source,
    )
  })

  emitter.on('im/button', (event) => {
    const btn = event as ImButtonEventLike
    void handleDeleteRuleButton(btn, dispatch(), logger)
    void statusTracker.handleButton(btn)
  })
}
