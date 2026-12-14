/**
 * Live session status aggregation and interactive control handlers for the streamed card's collapsible panel.
 *
 * Reads live state synchronously from the harness services mounted in the process (`jobs`, `subagents`, `agents`,
 * `sessions`, `sessionProjections`, `goals`, `schedule`, `imTasks`, `imAuth`) and maps lifecycle events to debounced
 * `im/streaming-refresh` notifications so both running streaming cards and post-turn collapsed `process` cards stay
 * up to date when background jobs, subagents, todos, goals, or schedules change.
 *
 * @module dsh-im-status-panel/status
 */

import type {
  AgentsServiceLike,
  GoalsServiceLike,
  ImButtonEventLike,
  ImServiceLike,
  ImTasksLike,
  JobEventLike,
  JobsServiceLike,
  JobViewLike,
  LiveSessionLike,
  Logger,
  ScheduleCatalogEntryLike,
  ScheduleServiceLike,
  SessionAuthLike,
  SessionEventLike,
  SessionProjectionsLike,
  SessionStoreLike,
  SubagentCatalogEntryLike,
  SubagentRunEndInfoLike,
  SubagentRunInfoLike,
  SubagentsServiceLike,
} from './types.ts'

/** Action button ids owned by the status panel. */
export const JOB_KILL_BUTTON_ID = 'im-status:job:kill'
export const SUBAGENT_STOP_BUTTON_ID = 'im-status:subagent:stop'
export const GOAL_PAUSE_BUTTON_ID = 'im-status:goal:pause'
export const GOAL_RESUME_BUTTON_ID = 'im-status:goal:resume'
export const SCHEDULE_PAUSE_BUTTON_ID = 'im-status:schedule:pause'
export const SCHEDULE_DELETE_BUTTON_ID = 'im-status:schedule:delete'

/** Canonical + legacy (`toc:*`) button id mapping so cards sent prior to migration remain interactive. */
const LEGACY_BUTTON_ID_MAP: Readonly<Record<string, string>> = {
  'toc:job:kill': JOB_KILL_BUTTON_ID,
  'toc:subagent:stop': SUBAGENT_STOP_BUTTON_ID,
  'toc:goal:pause': GOAL_PAUSE_BUTTON_ID,
  'toc:goal:resume': GOAL_RESUME_BUTTON_ID,
  'toc:schedule:pause': SCHEDULE_PAUSE_BUTTON_ID,
  'toc:schedule:delete': SCHEDULE_DELETE_BUTTON_ID,
}

const STATUS_BUTTON_IDS = new Set([
  JOB_KILL_BUTTON_ID,
  SUBAGENT_STOP_BUTTON_ID,
  GOAL_PAUSE_BUTTON_ID,
  GOAL_RESUME_BUTTON_ID,
  SCHEDULE_PAUSE_BUTTON_ID,
  SCHEDULE_DELETE_BUTTON_ID,
])

function canonicalButtonId(rawId: string): string {
  return LEGACY_BUTTON_ID_MAP[rawId] ?? rawId
}

const PROJECTION_KEYS = [
  'subagentCatalog',
  'todos',
  'goal',
  'plan',
  'inbox',
  'modelSelection',
  'contextPressure',
] as const

const REFRESH_COALESCE_MS = 250
const MAX_TRACKED_SUBAGENTS = 2000

/** One background job owned by the session or one of its descendant subagents. */
export interface JobStatusEntry {
  readonly id: string
  readonly kind: string
  readonly label: string
  readonly owner: string
  readonly subagentName?: string
  readonly status: JobViewLike['status']
  readonly progress?: string
  readonly detail?: string
  readonly exitCode?: number
  readonly startedAt: number
  readonly finishedAt?: number
}

/** One subagent in the session's delegation tree. */
export interface SubagentStatusEntry {
  readonly id: string
  readonly parentId: string
  readonly depth: number
  readonly name?: string
  readonly label?: string
  readonly mode: SubagentCatalogEntryLike['mode']
  readonly local: boolean
  readonly status: 'running' | 'idle' | 'done' | 'stopped' | 'error'
  readonly currentTool?: string
  readonly durationMs?: number
  readonly createdAt: number
}

/** One active scheduled reminder targeting this session. */
export interface ScheduleStatusEntry {
  readonly id: string
  readonly title: string
  readonly kind: string
  readonly timing: string
  readonly scheduledAt: string
}

/** One todo item of the session. */
export interface TodoStatusEntry {
  readonly content: string
  readonly status: 'pending' | 'in_progress' | 'completed'
}

/** Active/paused/blocked goal of the session. */
export interface GoalStatusEntry {
  readonly id: string
  readonly revision: number
  readonly objective: string
  readonly phase: 'active' | 'paused' | 'blocked' | 'complete'
  readonly roundsStarted: number
  readonly maxGoalRounds: number
  readonly blockedReason?: string
}

/** Complete status snapshot rendered into the collapsible panel. */
export interface SessionStatusSnapshot {
  readonly jobs: readonly JobStatusEntry[]
  readonly subagents: readonly SubagentStatusEntry[]
  readonly model?: { readonly provider: string; readonly model: string; readonly reasoningEffort?: string }
  readonly context?: { readonly usedTokens: number; readonly contextWindow?: number }
  readonly todos?: readonly TodoStatusEntry[]
  readonly goal?: GoalStatusEntry
  readonly planMode?: boolean
  readonly queuedMessages?: number
  readonly task?: { readonly id: number; readonly title?: string; readonly followThread?: boolean }
  readonly acl?: { readonly exclusive: boolean; readonly ownerName?: string; readonly activeGrants: readonly string[] }
  readonly schedules: readonly ScheduleStatusEntry[]
}

/** Dependencies injected into {@link SessionStatusTracker}. */
export interface SessionStatusDeps {
  readonly im: Pick<ImServiceLike, 'sessions' | 'chat'>
  readonly jobs: () => JobsServiceLike | undefined
  readonly subagents: () => SubagentsServiceLike | undefined
  readonly agents: () => AgentsServiceLike | undefined
  readonly sessions: () => SessionStoreLike | undefined
  readonly projections: () => SessionProjectionsLike | undefined
  readonly goals: () => GoalsServiceLike | undefined
  readonly schedule: () => ScheduleServiceLike | undefined
  readonly tasks: () => ImTasksLike | undefined
  readonly auth: () => SessionAuthLike | undefined
  readonly onRefresh: (sessionId: string) => void
  readonly logger?: Logger
  readonly now?: () => number
}

interface TrackedSubagentRun {
  readonly id: string
  readonly parentSessionId: string
  readonly provider: string
  readonly local: boolean
  readonly startedAt: number
  running: boolean
  stopReason?: string
  finishedAt?: number
}

const WEEKDAY_NAMES = ['', '周一', '周二', '周三', '周四', '周五', '周六', '周日']

function formatScheduleTiming(entry: ScheduleCatalogEntryLike): string {
  switch (entry.kind) {
    case 'after':
      return entry.afterSeconds !== undefined ? `${formatSeconds(entry.afterSeconds)}后单次` : '延时单次'
    case 'at':
      return '定时单次'
    case 'every':
      return entry.everySeconds !== undefined ? `每 ${formatSeconds(entry.everySeconds)}` : '周期重复'
    case 'daily':
      return entry.time ? `每天 ${entry.time.slice(0, 5)}` : '每天'
    case 'weekly': {
      const days = (entry.weekdays ?? []).map(d => WEEKDAY_NAMES[d] ?? String(d)).join('、')
      return `每${days || '周'} ${entry.time ? entry.time.slice(0, 5) : ''}`.trim()
    }
    case 'cron':
      return entry.expression ? `cron ${entry.expression}` : 'cron'
    case 'rrule':
      return 'rrule 重复'
    default:
      return entry.kind
  }
}

function formatSeconds(total: number): string {
  if (total < 60) return `${total} 秒`
  if (total < 3600) {
    const m = Math.floor(total / 60)
    const s = total % 60
    return s === 0 ? `${m} 分钟` : `${m} 分 ${s} 秒`
  }
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  return m === 0 ? `${h} 小时` : `${h} 小时 ${m} 分`
}

function safeParseData(raw: string | undefined): Record<string, unknown> | undefined {
  if (typeof raw !== 'string' || raw === '') return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined
  } catch {
    return undefined
  }
}

function boundedSet<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  map.delete(key)
  if (map.size >= max) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
  map.set(key, value)
}

/** Aggregates live session runtime state, propagates change refreshes, and handles status-panel actions. */
export class SessionStatusTracker {
  private readonly subagentRuns = new Map<string, TrackedSubagentRun>()
  private readonly parentByChild = new Map<string, string>()
  private readonly activeToolBySession = new Map<string, string>()
  private readonly refreshTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private schedulesBySession = new Map<string, ScheduleStatusEntry[]>()
  private disposed = false
  private readonly deps: SessionStatusDeps

  constructor(deps: SessionStatusDeps) {
    this.deps = deps
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  /** Stop all pending debounce timers on plugin disposal. */
  dispose(): void {
    this.disposed = true
    for (const timer of this.refreshTimers.values()) clearTimeout(timer)
    this.refreshTimers.clear()
  }

  /** Observe a `ctx.jobs` event and refresh the owning hosted session's card. */
  onJobEvent(event: JobEventLike): void {
    if (event.type === 'output') return
    const owner = event.job.owner
    if (owner === undefined) return
    const root = this.resolveRoot(owner)
    if (root !== undefined) this.scheduleRefresh(root)
  }

  /** Observe `subagent/start`. */
  onSubagentStart(info: SubagentRunInfoLike): void {
    boundedSet(this.parentByChild, info.id, info.parentSessionId, MAX_TRACKED_SUBAGENTS)
    boundedSet(this.subagentRuns, info.id, {
      id: info.id,
      parentSessionId: info.parentSessionId,
      provider: info.provider,
      local: info.local,
      startedAt: this.now(),
      running: true,
    }, MAX_TRACKED_SUBAGENTS)
    const root = this.resolveRoot(info.parentSessionId)
    if (root !== undefined) this.scheduleRefresh(root)
  }

  /** Observe `subagent/end`. */
  onSubagentEnd(info: SubagentRunEndInfoLike): void {
    boundedSet(this.parentByChild, info.id, info.parentSessionId, MAX_TRACKED_SUBAGENTS)
    const existing = this.subagentRuns.get(info.id)
    boundedSet(this.subagentRuns, info.id, {
      id: info.id,
      parentSessionId: info.parentSessionId,
      provider: info.provider,
      local: info.local,
      startedAt: existing?.startedAt ?? this.now(),
      running: false,
      stopReason: info.stopReason,
      finishedAt: this.now(),
    }, MAX_TRACKED_SUBAGENTS)
    this.activeToolBySession.delete(info.id)
    const root = this.resolveRoot(info.parentSessionId)
    if (root !== undefined) this.scheduleRefresh(root)
  }

  /** Observe `agent/status` so subagent running/idle transitions refresh the parent card. */
  onAgentStatus(sessionId: string, status: string): void {
    if (status === 'idle') this.activeToolBySession.delete(sessionId)
    const parent = this.parentByChild.get(sessionId)
    if (parent === undefined) return
    const root = this.resolveRoot(parent)
    if (root !== undefined) this.scheduleRefresh(root)
  }

  /** Observe `session/event` for subagent active tools and status-relevant session events. */
  onSessionEvent(sessionId: string, event: SessionEventLike): void {
    if (event.type === 'tool/call' && typeof event.data?.name === 'string') {
      if (this.parentByChild.has(sessionId)) {
        this.activeToolBySession.set(sessionId, event.data.name)
        const root = this.resolveRoot(sessionId)
        if (root !== undefined) this.scheduleRefresh(root)
      }
      return
    }
    if (event.type === 'tool/result' || event.type === 'turn/end') {
      if (this.activeToolBySession.delete(sessionId)) {
        const root = this.resolveRoot(sessionId)
        if (root !== undefined) this.scheduleRefresh(root)
      }
      return
    }
    if (
      event.type === 'todo/write'
      || event.type === 'goal/change'
      || event.type === 'plan/mode'
      || event.type === 'subagent/catalog'
      || event.type === 'agent/inbox/spliced'
    ) {
      const root = this.resolveRoot(sessionId)
      if (root !== undefined) this.scheduleRefresh(root)
    }
  }

  /** Observe `im-dispatch/rule` changes to refresh the affected task's card. */
  onRuleChanged(taskId: number): void {
    const task = this.deps.tasks()?.get(taskId)
    if (task !== undefined) this.scheduleRefresh(task.session)
  }

  /** Pull the active schedule catalog and refresh any sessions whose schedule list changed. */
  async syncSchedules(): Promise<void> {
    const service = this.deps.schedule()
    if (service === undefined) return
    try {
      const entries = await service.catalog()
      if (this.disposed) return
      const next = new Map<string, ScheduleStatusEntry[]>()
      for (const entry of entries) {
        if (entry.status !== 'active') continue
        const targetId = (entry.target.kind === 'session' || entry.target.kind === 'new_once')
          ? entry.target.sessionId
          : undefined
        if (targetId === undefined) continue
        const list = next.get(targetId) ?? []
        list.push({
          id: entry.id,
          title: entry.title,
          kind: entry.kind,
          timing: formatScheduleTiming(entry),
          scheduledAt: entry.scheduledAt,
        })
        next.set(targetId, list)
      }
      const affected = new Set<string>()
      for (const [sid, prevList] of this.schedulesBySession) {
        const nextList = next.get(sid)
        if (JSON.stringify(prevList) !== JSON.stringify(nextList ?? [])) affected.add(sid)
      }
      for (const [sid, nextList] of next) {
        if (!this.schedulesBySession.has(sid) && nextList.length > 0) affected.add(sid)
      }
      this.schedulesBySession = next
      for (const sid of affected) {
        const root = this.resolveRoot(sid)
        if (root !== undefined) this.scheduleRefresh(root)
      }
    } catch (error: unknown) {
      this.deps.logger?.warn('im-status-panel: could not sync schedule catalog for status panel: %s', error)
    }
  }

  /** Read a synchronous status snapshot for one hosted session. */
  snapshot(sessionId: string): SessionStatusSnapshot {
    const sessions = this.deps.sessions()
    const projections = this.deps.projections()
    const liveSession = sessions?.get(sessionId)
    const values = liveSession !== undefined && projections !== undefined
      ? this.readProjections(projections, liveSession, PROJECTION_KEYS)
      : undefined

    const subagents = this.collectSubagents(sessionId, liveSession, values?.subagentCatalog)
    const jobs = this.collectJobs(sessionId, subagents)

    const modelSel = values?.modelSelection?.lastUsed ?? values?.modelSelection?.next
    const hosted = this.deps.im.sessions.get?.(sessionId)
    const model = modelSel !== null && modelSel !== undefined
      ? {
        provider: modelSel.provider,
        model: modelSel.model,
        ...modelSel.reasoningEffort === undefined ? {} : { reasoningEffort: modelSel.reasoningEffort },
      }
      : hosted?.composition
        ? { provider: hosted.composition.provider, model: hosted.composition.model }
        : undefined

    const pressure = values?.contextPressure
    const usedTokens = pressure?.projectedTokens ?? pressure?.pressureTokens
    const context = usedTokens !== undefined
      ? {
        usedTokens,
        ...pressure?.contextWindow === undefined ? {} : { contextWindow: pressure.contextWindow },
      }
      : undefined

    const todos = Array.isArray(values?.todos) && values.todos.length > 0 ? values.todos : undefined

    const goalProj = values?.goal
    const goal: GoalStatusEntry | undefined = goalProj !== null && goalProj !== undefined
      ? {
        id: goalProj.goal.id,
        revision: goalProj.goal.revision,
        objective: goalProj.goal.objective,
        phase: goalProj.goal.phase,
        roundsStarted: goalProj.roundsStarted,
        maxGoalRounds: goalProj.goal.maxGoalRounds,
        ...goalProj.goal.blockedReason?.message ? { blockedReason: goalProj.goal.blockedReason.message } : {},
      }
      : undefined

    const planMode = values?.plan?.active === true ? true : undefined

    const inbox = values?.inbox
    const queuedCount = (inbox?.['next-turn']?.length ?? 0) + (inbox?.['next-step']?.length ?? 0)
    const queuedMessages = queuedCount > 0 ? queuedCount : undefined

    const taskInfo = this.deps.tasks()?.of(sessionId)
    const task = taskInfo === undefined
      ? undefined
      : {
        id: taskInfo.id,
        ...taskInfo.title ? { title: taskInfo.title } : {},
        ...taskInfo.followThread === undefined ? {} : { followThread: taskInfo.followThread },
      }

    const aclRaw = this.deps.auth()?.aclOf(sessionId)
    const activeGrants = aclRaw?.grants.filter(g => g.status === 'active').map(g => g.title) ?? []
    const acl = aclRaw !== undefined && (aclRaw.exclusive || activeGrants.length > 0)
      ? {
        exclusive: aclRaw.exclusive,
        ...aclRaw.owner?.name ? { ownerName: aclRaw.owner.name } : {},
        activeGrants,
      }
      : undefined

    const schedules = this.schedulesBySession.get(sessionId) ?? []

    return {
      jobs,
      subagents,
      ...model === undefined ? {} : { model },
      ...context === undefined ? {} : { context },
      ...todos === undefined ? {} : { todos },
      ...goal === undefined ? {} : { goal },
      ...planMode === undefined ? {} : { planMode },
      ...queuedMessages === undefined ? {} : { queuedMessages },
      ...task === undefined ? {} : { task },
      ...acl === undefined ? {} : { acl },
      schedules,
    }
  }

  /**
   * Handle status-panel button clicks (`im-status:*`, plus legacy `toc:*` aliases).
   * @returns `true` if this handler owned the button id, `false` otherwise.
   */
  async handleButton(event: ImButtonEventLike): Promise<boolean> {
    const buttonId = canonicalButtonId(event.id)
    if (!STATUS_BUTTON_IDS.has(buttonId)) return false
    const respond = async (type: 'info' | 'success' | 'warning' | 'error', content: string): Promise<void> => {
      await event.raw?.respond?.({ toast: { type, content } })
    }
    const payload = safeParseData(event.data)
    const sessionId = typeof payload?.session === 'string' && payload.session ? payload.session : undefined
    if (sessionId === undefined) {
      await respond('error', '按钮参数无效，请重试')
      return true
    }

    // Security check 1: session must be hosted and bound to the chat (or a thread chat under it) the click came from.
    const record = this.deps.im.sessions.get?.(sessionId)
    const chatMatches = record !== undefined
      && event.chat !== undefined
      && (record.chat === event.chat.key
        || (record.chat !== undefined && this.deps.im.chat?.(record.chat)?.parent === event.chat.key))
    if (!chatMatches) {
      await respond('warning', '当前会话未绑定到此对话，无法操作')
      return true
    }

    // Security check 2: respect session exclusivity ACL when `imAuth` is mounted.
    const auth = this.deps.auth()
    if (auth !== undefined && !auth.canInteract(sessionId, event.user.id)) {
      await respond('warning', '当前会话已被独占，仅独占者及已授权协作者可操作')
      return true
    }

    switch (buttonId) {
      case JOB_KILL_BUTTON_ID:
        await this.handleJobKill(sessionId, payload!, respond)
        return true
      case SUBAGENT_STOP_BUTTON_ID:
        await this.handleSubagentStop(sessionId, payload!, respond)
        return true
      case GOAL_PAUSE_BUTTON_ID:
        await this.handleGoalToggle(sessionId, 'pause', payload!, respond)
        return true
      case GOAL_RESUME_BUTTON_ID:
        await this.handleGoalToggle(sessionId, 'resume', payload!, respond)
        return true
      case SCHEDULE_PAUSE_BUTTON_ID:
        await this.handleScheduleAction(sessionId, 'pause', payload!, respond)
        return true
      case SCHEDULE_DELETE_BUTTON_ID:
        await this.handleScheduleAction(sessionId, 'delete', payload!, respond)
        return true
      default:
        return false
    }
  }

  // -------------------------------------------------------------------------------------------------------------

  private async handleJobKill(
    sessionId: string,
    payload: Record<string, unknown>,
    respond: (type: 'info' | 'success' | 'warning' | 'error', content: string) => Promise<void>,
  ): Promise<void> {
    const jobId = typeof payload.jobId === 'string' ? payload.jobId : ''
    const owner = typeof payload.owner === 'string' && payload.owner ? payload.owner : sessionId
    if (!jobId) {
      await respond('error', '缺少后台任务 ID')
      return
    }
    if (owner !== sessionId && !(await this.isDescendant(sessionId, owner))) {
      await respond('warning', '该后台任务不属于当前会话')
      return
    }
    const jobs = this.deps.jobs()
    if (jobs === undefined) {
      await respond('error', '当前未启用后台任务服务')
      return
    }
    try {
      const outcome = jobs.kill(jobId, owner, 'stopped by user from IM card')
      if (outcome === 'requested') await respond('success', `已请求停止后台任务 ${jobId}`)
      else await respond('info', `后台任务 ${jobId} 已结束`)
    } catch {
      await respond('info', `后台任务 ${jobId} 已结束或不存在`)
    }
    this.scheduleRefresh(sessionId, true)
  }

  private async handleSubagentStop(
    sessionId: string,
    payload: Record<string, unknown>,
    respond: (type: 'info' | 'success' | 'warning' | 'error', content: string) => Promise<void>,
  ): Promise<void> {
    const childId = typeof payload.childId === 'string' ? payload.childId : ''
    const displayName = typeof payload.name === 'string' && payload.name ? payload.name : childId
    if (!childId) {
      await respond('error', '缺少子代理 ID')
      return
    }
    if (!(await this.isDescendant(sessionId, childId))) {
      await respond('warning', '该子代理不属于当前会话')
      return
    }
    const subagents = this.deps.subagents()
    if (subagents === undefined) {
      await respond('error', '当前未启用子代理服务')
      return
    }
    const liveAgent = this.deps.agents()?.get(childId)
    const run = this.subagentRuns.get(childId)
    const isRunning = liveAgent?.status === 'running' || (run?.running === true && !run.local)
    if (!isRunning) {
      await respond('info', `子代理 ${displayName} 已结束运行`)
      this.scheduleRefresh(sessionId, true)
      return
    }
    try {
      subagents.interrupt(childId, { kind: 'user' })
      await respond('success', `已请求停止子代理 ${displayName}`)
    } catch (error: unknown) {
      this.deps.logger?.warn('im-status-panel: failed to interrupt subagent %s: %s', childId, error)
      await respond('error', `停止子代理 ${displayName} 失败`)
    }
    this.scheduleRefresh(sessionId, true)
  }

  private async handleGoalToggle(
    sessionId: string,
    action: 'pause' | 'resume',
    payload: Record<string, unknown>,
    respond: (type: 'info' | 'success' | 'warning' | 'error', content: string) => Promise<void>,
  ): Promise<void> {
    const goals = this.deps.goals()
    const agent = this.deps.agents()?.get(sessionId)
    if (goals === undefined || agent === undefined) {
      await respond('warning', '当前会话未处于活跃状态，无法操作目标')
      return
    }
    const goalId = typeof payload.goalId === 'string' ? payload.goalId : ''
    const liveSession = this.deps.sessions()?.get(sessionId)
    const projections = this.deps.projections()
    const current = liveSession !== undefined && projections !== undefined
      ? this.readProjections(projections, liveSession, ['goal'])?.goal?.goal
      : undefined
    if (current === undefined || (goalId && current.id !== goalId)) {
      await respond('info', '当前目标已变更或已清除')
      this.scheduleRefresh(sessionId, true)
      return
    }
    try {
      if (action === 'pause') {
        goals.pause(agent, { id: current.id, revision: current.revision })
        await respond('success', '已暂停当前目标')
      } else {
        goals.resume(agent, { id: current.id, revision: current.revision })
        await respond('success', '已恢复当前目标')
      }
    } catch (error: unknown) {
      this.deps.logger?.warn('im-status-panel: failed to %s goal %s: %s', action, current.id, error)
      await respond('warning', action === 'pause' ? '目标当前无法暂停' : '目标当前无法恢复')
    }
    this.scheduleRefresh(sessionId, true)
  }

  private async handleScheduleAction(
    sessionId: string,
    action: 'pause' | 'delete',
    payload: Record<string, unknown>,
    respond: (type: 'info' | 'success' | 'warning' | 'error', content: string) => Promise<void>,
  ): Promise<void> {
    const scheduleId = typeof payload.scheduleId === 'string' ? payload.scheduleId : ''
    if (!scheduleId) {
      await respond('error', '缺少定时任务 ID')
      return
    }
    const schedule = this.deps.schedule()
    if (schedule === undefined) {
      await respond('error', '当前未启用定时任务服务')
      return
    }
    try {
      const catalog = await schedule.catalog()
      const target = catalog.find(entry => entry.id === scheduleId)
      if (target === undefined) {
        await respond('info', '该定时任务已不存在')
        await this.syncSchedules()
        return
      }
      const owns = (target.target.kind === 'session' || target.target.kind === 'new_once')
        && target.target.sessionId === sessionId
      if (!owns) {
        await respond('warning', '该定时任务不属于当前会话')
        return
      }
      if (action === 'pause') {
        await schedule.edit({ id: scheduleId, action: 'update', patch: { active: false } })
        await respond('success', `已暂停定时任务「${target.title}」`)
      } else {
        await schedule.edit({ id: scheduleId, action: 'delete' })
        await respond('success', `已删除定时任务「${target.title}」`)
      }
      await this.syncSchedules()
    } catch (error: unknown) {
      this.deps.logger?.warn('im-status-panel: failed to %s schedule %s: %s', action, scheduleId, error)
      await respond('error', action === 'pause' ? '暂停定时任务失败' : '删除定时任务失败')
    }
    this.scheduleRefresh(sessionId, true)
  }

  private collectSubagents(
    rootSessionId: string,
    rootSession: LiveSessionLike | undefined,
    rootCatalog: readonly SubagentCatalogEntryLike[] | undefined,
  ): SubagentStatusEntry[] {
    const sessions = this.deps.sessions()
    const projections = this.deps.projections()
    const agents = this.deps.agents()
    const now = this.now()
    const entries: SubagentStatusEntry[] = []
    const seen = new Set<string>([rootSessionId])

    const visit = (parentId: string, catalog: readonly SubagentCatalogEntryLike[] | undefined, depth: number): void => {
      if (catalog === undefined) return
      for (const item of catalog) {
        if (seen.has(item.id)) continue
        seen.add(item.id)
        boundedSet(this.parentByChild, item.id, parentId, MAX_TRACKED_SUBAGENTS)

        const childSession = item.mode !== 'external' ? sessions?.get(item.id) : undefined
        const childAgent = item.mode !== 'external' ? agents?.get(item.id) : undefined
        const tracked = this.subagentRuns.get(item.id)
        const childProj = childSession !== undefined && projections !== undefined
          ? this.readProjections(projections, childSession, ['subagentCatalog', 'subagentTiming'])
          : undefined

        const status = this.deriveSubagentStatus(item.mode, childAgent?.status, tracked, childProj?.subagentTiming)
        const timing = childProj?.subagentTiming
        let durationMs: number | undefined
        if (timing !== undefined) {
          if (timing.active !== undefined) {
            const end = status === 'running' ? now : timing.active.through
            durationMs = timing.settledMs + Math.max(0, end - timing.active.since)
          } else if (timing.settledMs > 0) {
            durationMs = timing.settledMs
          }
        } else if (tracked !== undefined) {
          const end = status === 'running' ? now : (tracked.finishedAt ?? now)
          durationMs = Math.max(0, end - tracked.startedAt)
        }

        const currentTool = status === 'running' ? this.activeToolBySession.get(item.id) : undefined
        entries.push({
          id: item.id,
          parentId,
          depth,
          ...item.name ? { name: item.name } : {},
          ...item.label ? { label: item.label } : {},
          mode: item.mode,
          local: item.mode !== 'external',
          status,
          ...currentTool === undefined ? {} : { currentTool },
          ...durationMs === undefined ? {} : { durationMs },
          createdAt: item.createdAt,
        })

        if (childProj?.subagentCatalog && childProj.subagentCatalog.length > 0 && depth < 4) {
          visit(item.id, childProj.subagentCatalog, depth + 1)
        }
      }
    }

    if (rootSession !== undefined && rootCatalog !== undefined) {
      visit(rootSessionId, rootCatalog, 1)
    }

    // Merge any live tracked subagent runs not yet reflected in the catalog snapshot.
    for (const run of this.subagentRuns.values()) {
      if (seen.has(run.id)) continue
      if (this.resolveRoot(run.parentSessionId) !== rootSessionId) continue
      seen.add(run.id)
      const childAgent = run.local ? agents?.get(run.id) : undefined
      const status = this.deriveSubagentStatus(run.local ? 'continuable' : 'external', childAgent?.status, run, undefined)
      const end = status === 'running' ? now : (run.finishedAt ?? now)
      const currentTool = status === 'running' ? this.activeToolBySession.get(run.id) : undefined
      entries.push({
        id: run.id,
        parentId: run.parentSessionId,
        depth: run.parentSessionId === rootSessionId ? 1 : 2,
        mode: run.local ? 'continuable' : 'external',
        local: run.local,
        status,
        ...currentTool === undefined ? {} : { currentTool },
        durationMs: Math.max(0, end - run.startedAt),
        createdAt: run.startedAt,
      })
    }

    entries.sort((a, b) => {
      const aRunning = a.status === 'running' ? 1 : 0
      const bRunning = b.status === 'running' ? 1 : 0
      if (aRunning !== bRunning) return bRunning - aRunning
      return b.createdAt - a.createdAt
    })
    return entries
  }

  private deriveSubagentStatus(
    mode: SubagentCatalogEntryLike['mode'],
    agentStatus: string | undefined,
    tracked: TrackedSubagentRun | undefined,
    timing: { readonly active?: unknown; readonly lastTurnCompleted?: boolean } | undefined,
  ): SubagentStatusEntry['status'] {
    if (agentStatus === 'running') return 'running'
    if (mode === 'external' && tracked?.running) return 'running'
    if (tracked !== undefined && !tracked.running) {
      if (tracked.stopReason === 'aborted') return 'stopped'
      if (tracked.stopReason === 'error' || tracked.stopReason === 'refusal') return 'error'
      if (agentStatus === 'idle') return 'idle'
      return 'done'
    }
    if (agentStatus === 'idle') return 'idle'
    if (timing?.active !== undefined && tracked?.running) return 'running'
    if (timing?.lastTurnCompleted === false) return 'stopped'
    return 'done'
  }

  private collectJobs(rootSessionId: string, subagents: readonly SubagentStatusEntry[]): JobStatusEntry[] {
    const jobsService = this.deps.jobs()
    if (jobsService === undefined) return []
    const out: JobStatusEntry[] = []
    const seen = new Set<string>()

    const addForOwner = (ownerId: string, subagentName?: string): void => {
      let list: JobViewLike[]
      try {
        list = jobsService.list(ownerId)
      } catch {
        return
      }
      for (const job of list) {
        if (job.owner !== ownerId || seen.has(job.id)) continue
        seen.add(job.id)
        out.push({
          id: job.id,
          kind: job.kind,
          label: job.label,
          owner: ownerId,
          ...subagentName === undefined ? {} : { subagentName },
          status: job.status,
          ...job.progress === undefined ? {} : { progress: job.progress },
          ...job.detail === undefined ? {} : { detail: job.detail },
          ...job.exitCode === undefined ? {} : { exitCode: job.exitCode },
          startedAt: job.startedAt,
          ...job.finishedAt === undefined ? {} : { finishedAt: job.finishedAt },
        })
      }
    }

    addForOwner(rootSessionId)
    for (const sub of subagents) {
      if (!sub.local) continue
      addForOwner(sub.id, sub.name ?? sub.id)
    }

    out.sort((a, b) => {
      const aLive = a.status === 'running' || a.status === 'stopping' ? 1 : 0
      const bLive = b.status === 'running' || b.status === 'stopping' ? 1 : 0
      if (aLive !== bLive) return bLive - aLive
      return (b.finishedAt ?? b.startedAt) - (a.finishedAt ?? a.startedAt)
    })
    return out
  }

  private readProjections(
    projections: SessionProjectionsLike,
    session: LiveSessionLike,
    keys: readonly string[],
  ): ReturnType<SessionProjectionsLike['snapshot']>['values'] | undefined {
    try {
      return projections.snapshot(session, keys).values
    } catch {
      return undefined
    }
  }

  /** Walk `parentByChild` up to the owning hosted IM session. */
  private resolveRoot(sessionId: string): string | undefined {
    const visited = new Set<string>()
    let cursor: string | undefined = sessionId
    while (cursor !== undefined && !visited.has(cursor)) {
      visited.add(cursor)
      if (this.deps.im.sessions.get?.(cursor) !== undefined) return cursor
      cursor = this.parentByChild.get(cursor)
    }
    return undefined
  }

  /** Verify whether `targetId` belongs to `rootSessionId`'s subagent tree. */
  private async isDescendant(rootSessionId: string, targetId: string): Promise<boolean> {
    if (targetId === rootSessionId) return false
    const visited = new Set<string>()
    let cursor: string | undefined = this.parentByChild.get(targetId)
    while (cursor !== undefined && !visited.has(cursor)) {
      if (cursor === rootSessionId) return true
      visited.add(cursor)
      cursor = this.parentByChild.get(cursor)
    }
    // Check live synchronous catalog tree (handles post-HMR subagents whose start event fired earlier).
    const liveSnapshot = this.snapshot(rootSessionId)
    if (liveSnapshot.subagents.some(entry => entry.id === targetId)) return true
    // Final fallback: durable descendant query.
    const subagents = this.deps.subagents()
    if (typeof subagents?.listDescendants === 'function') {
      try {
        const descendants = await subagents.listDescendants(rootSessionId)
        if (descendants.some(entry => entry.id === targetId)) return true
      } catch {
        // Ignore query error and deny.
      }
    }
    return false
  }

  private scheduleRefresh(sessionId: string, immediate = false): void {
    if (this.disposed) return
    if (immediate) {
      const existing = this.refreshTimers.get(sessionId)
      if (existing !== undefined) {
        clearTimeout(existing)
        this.refreshTimers.delete(sessionId)
      }
      this.deps.onRefresh(sessionId)
      return
    }
    if (this.refreshTimers.has(sessionId)) return
    const timer = setTimeout(() => {
      this.refreshTimers.delete(sessionId)
      if (!this.disposed) this.deps.onRefresh(sessionId)
    }, REFRESH_COALESCE_MS)
    timer.unref()
    this.refreshTimers.set(sessionId, timer)
  }
}
