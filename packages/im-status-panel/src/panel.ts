/**
 * The session pages, and the collapsible status/control panel inside the message a turn publishes.
 *
 * The pages belong to this plugin: it runs the read-only page origin, so it
 * alone knows the address a person's browser opens. A turn's chat message is
 * published by whichever output renderer the session names (`spec.output`), and
 * the one that streams the work into the chat (`summary`) offers its content
 * through the `im/streaming-message` waterfall — {@link withPageLink} adds the
 * collapsible status/control panel to the running card and to its collapsed
 * `process` card (or to the single card when no process card was opened),
 * omitting it from a separate settled message so the panel appears once per turn.
 *
 * Inside that panel live:
 * - the trigger source (and route-rule deletion button when matched by a rule),
 * - session overview (model, context pressure, task/ACL/plan/queue state),
 * - the relocated global stop button (claimed from `im-output-summary` via `claimStop`),
 * - background jobs (each expandable to inspect the full command line, with manual stop),
 * - subagents (clickable web page links with back navigation, live tool status, and manual stop),
 * - optional active todos, goal controls (pause/resume), and active schedules (pause/delete).
 *
 * @module dsh-im-status-panel/panel
 */

import {
  GOAL_PAUSE_BUTTON_ID,
  GOAL_RESUME_BUTTON_ID,
  JOB_KILL_BUTTON_ID,
  SCHEDULE_DELETE_BUTTON_ID,
  SCHEDULE_PAUSE_BUTTON_ID,
  SUBAGENT_STOP_BUTTON_ID,
  type GoalStatusEntry,
  type JobStatusEntry,
  type ScheduleStatusEntry,
  type SessionStatusSnapshot,
  type SubagentStatusEntry,
  type TodoStatusEntry,
} from './status.ts'
import type {
  DeliveryCause, DispatchServiceLike, ImActivityLike, ImButtonEventLike, Logger, SessionEventLike, StreamingMessageLike,
} from './types.ts'

/** Label of the link when a read-only session page origin is mounted. */
const STREAMED_LINK_LABEL = '🔗 查看工作过程'
/** Plain summary header label when no read-only session page origin is mounted. */
const STREAMED_PLAIN_LABEL = '📊 工作过程'

/**
 * Button id prefix of the "delete rule" control this plugin rendered before `dsh-im-dispatch` took the control over
 * (`ctx.imDispatch.ruleButton`, prefix `im-dispatch:delete-rule:`). Cards already in chats still carry it, so clicks on
 * it are still honoured, through the dispatch service.
 */
export const DELETE_RULE_BUTTON_PREFIX = 'toc:delete-rule:'

/** Name the streamed-message waterfall is dispatched under. */
export const STREAMING_MESSAGE_EVENT = 'im/streaming-message'

/** Maximum live / settled items rendered per section to stay well within Feishu Card 2.0 limits. */
const MAX_LIVE_JOBS = 8
const MAX_SETTLED_JOBS = 4
const MAX_LIVE_SUBAGENTS = 8
const MAX_SETTLED_SUBAGENTS = 4
const MAX_TODOS = 15
const MAX_SCHEDULES = 4
const MAX_COMMAND_CHARS = 1500

/** What one state of a streamed message tells this plugin. */
export type { StreamingMessageLike }

/** Recorded origin of a turn that had no IM trigger message. */
export interface TurnSource {
  kind: string
  isCard?: boolean
}

const MAX_TURN_SOURCES = 2000

/** Context-injection `ContextForm` values that accompany a step rather than starting a turn. */
const NON_TRIGGER_FORMS = new Set(['instructions', 'catalog', 'snapshot', 'recall'])

/** Producer kinds that inject ambient context or reminders rather than triggering a turn. */
const NON_TRIGGER_KINDS = new Set([
  'skill-catalog',
  'runtime-context',
  'agent-instructions',
  'time-context',
  'tmux-context',
  'repeat-tool-reminder',
  'model-selection',
  'plan-mode',
])

/**
 * Tracks the `user/message` source behind each turn from `session/event` so
 * turns without an IM `trigger` — or carrying a card/anchor `trigger` (card
 * callbacks, self-notify, schedules, auto-resume) — still report an accurate
 * trigger reason.
 */
export class TurnSourceTracker {
  private readonly pending = new Map<string, TurnSource>()
  private readonly activeTurn = new Map<string, number>()
  private readonly byTurn = new Map<string, TurnSource>()

  record(sessionId: string, event: SessionEventLike): void {
    if (event.type === 'user/message') {
      const kind = event.data?.source?.kind
      if (typeof kind !== 'string' || !kind) return
      const form = event.data?.source?.form
      if (NON_TRIGGER_KINDS.has(kind) || (typeof form === 'string' && NON_TRIGGER_FORMS.has(form))) return
      const firstText = event.data?.content?.find(b => b.type === 'text')?.text
      const isCard = typeof firstText === 'string' && firstText.startsWith('<im-card ')
      const src: TurnSource = { kind, ...isCard ? { isCard: true } : {} }
      const turn = this.activeTurn.get(sessionId)
      if (turn !== undefined) {
        const key = `${sessionId}\0${turn}`
        if (!this.byTurn.has(key)) {
          this.putTurn(key, src)
          return
        }
      }
      if (this.pending.size >= MAX_TURN_SOURCES) {
        const oldest = this.pending.keys().next().value
        if (oldest !== undefined) this.pending.delete(oldest)
      }
      this.pending.set(sessionId, src)
      return
    }
    if (event.type === 'turn/start' && typeof event.data?.turn === 'number') {
      const turn = event.data.turn
      this.activeTurn.set(sessionId, turn)
      const src = this.pending.get(sessionId)
      if (src === undefined) return
      this.pending.delete(sessionId)
      this.putTurn(`${sessionId}\0${turn}`, src)
      return
    }
    if (event.type === 'turn/end') {
      this.activeTurn.delete(sessionId)
    }
  }

  get(sessionId: string, turn: number): TurnSource | undefined {
    return this.byTurn.get(`${sessionId}\0${turn}`) ?? this.pending.get(sessionId)
  }

  private putTurn(key: string, src: TurnSource): void {
    this.byTurn.delete(key)
    if (this.byTurn.size >= MAX_TURN_SOURCES) {
      const oldest = this.byTurn.keys().next().value
      if (oldest !== undefined) this.byTurn.delete(oldest)
    }
    this.byTurn.set(key, src)
  }
}

/** Lookup of why a message was delivered and live session status for the collapsible panel. */
export interface StatusPanelSource {
  deliveryCause?(sessionId: string, messageKey: string): DeliveryCause | undefined
  turnSource?(sessionId: string, turn: number): TurnSource | undefined
  /** The "delete route rule" control (`ctx.imDispatch.ruleButton`); absent = no control. */
  ruleButton?(ruleId: number): unknown
  /** Live session runtime status (jobs, subagents, todos, goal, schedules, overview). */
  sessionStatus?(sessionId: string): SessionStatusSnapshot | undefined
  /** Clock hook for deterministic duration formatting in tests. */
  now?(): number
}

/** Alias for {@link StatusPanelSource}. */
export type PageLinkSource = StatusPanelSource

/**
 * Where one session's page lives.
 * @param baseUrl - origin of the page origin, as a browser reaches it.
 * @param sessionId - id of the hosted session.
 * @returns the absolute page address.
 */
export function pageUrl(baseUrl: string, sessionId: string): string {
  return `${baseUrl}/sessions/${encodeURIComponent(sessionId)}`
}

/**
 * Where a subagent session's page lives, carrying its direct parent id as a query hint so opening
 * the link directly in a fresh browser tab immediately enables the back button to the parent session.
 */
export function subagentPageUrl(baseUrl: string, childSessionId: string, parentSessionId?: string): string {
  const url = pageUrl(baseUrl, childSessionId)
  return parentSessionId ? `${url}?parent=${encodeURIComponent(parentSessionId)}` : url
}

// ---------------------------------------------------------------------------------------------------------------
// Element constructors (plain v4 element nodes compatible with `@deepseek-ai/satori-element` `normalize()`).

interface RawElement {
  type: string
  key?: string
  attrs: Record<string, unknown>
  children: unknown[]
}

function el(type: string, attrs: Record<string, unknown>, children: unknown[] = [], key?: string): RawElement {
  return key === undefined ? { type, attrs, children } : { type, key, attrs, children }
}

function textNode(content: string): RawElement {
  return el('text', { content })
}

function smallText(content: string): RawElement {
  return el('small', {}, [textNode(content)])
}

function smallInline(children: unknown[]): RawElement {
  return el('small', {}, children)
}

function hrNode(): RawElement {
  return el('hr', {})
}

function actionButtonFallback(
  options: {
    key: string
    id: string
    data: Record<string, unknown>
    label: string
    variant?: 'default' | 'primary' | 'danger' | 'danger_filled'
    disabled?: boolean
    confirm?: { title: string; text: string }
    fallbackText: string
  },
): RawElement {
  const attrs: Record<string, unknown> = {
    type: 'action',
    id: options.id,
    data: JSON.stringify(options.data),
    size: 'small',
    ...options.variant === undefined ? {} : { variant: options.variant },
    ...options.disabled ? { disabled: true } : {},
    ...options.confirm === undefined ? {} : { confirm: options.confirm },
  }
  return el('fallback', {}, [
    el('button', attrs, [textNode(options.label)], options.key),
    smallText(options.fallbackText),
  ])
}

// ---------------------------------------------------------------------------------------------------------------
// Formatting helpers

function truncateChars(value: string, max: number): string {
  const chars = Array.from(value)
  if (chars.length <= max) return value
  return `${chars.slice(0, max).join('').trimEnd()}…`
}

function commandPreview(command: string, max = 44): string {
  const firstLine = command
    .split(/\r?\n/u)
    .map(line => line.trim())
    .find(line => line.length > 0) ?? command.trim()
  const singleSpace = firstLine.replace(/\s+/gu, ' ')
  return truncateChars(singleSpace || '(empty command)', max)
}

function boundedCommand(command: string, max = MAX_COMMAND_CHARS): string {
  const trimmed = command.replace(/\r\n/gu, '\n').trimEnd()
  const chars = Array.from(trimmed)
  if (chars.length <= max) return trimmed || '(empty)'
  return `${chars.slice(0, max).join('')}\n…（命令行已截断，共 ${chars.length} 字符）`
}

function formatDuration(ms: number): string {
  const clamped = Math.max(0, ms)
  if (clamped < 60_000) return `${(clamped / 1000).toFixed(clamped < 10_000 ? 1 : 0)}s`
  const totalSec = Math.floor(clamped / 1000)
  const hours = Math.floor(totalSec / 3600)
  const mins = Math.floor((totalSec % 3600) / 60)
  const secs = totalSec % 60
  if (hours > 0) return `${hours}h${mins}m`
  return `${mins}m${secs}s`
}

function formatTokens(tokens: number): string {
  if (tokens < 1_000) return String(Math.round(tokens))
  if (tokens < 1_000_000) {
    const k = tokens / 1_000
    return `${k >= 100 ? Math.round(k) : Number(k.toFixed(1))}k`
  }
  const m = tokens / 1_000_000
  return `${m >= 100 ? Math.round(m) : Number(m.toFixed(1))}M`
}

function fenceLangForJob(kind: string): string {
  switch (kind) {
    case 'bash':
    case 'sh':
      return 'bash'
    case 'pwsh':
    case 'powershell':
      return 'powershell'
    default:
      return 'text'
  }
}

function jobStatusMeta(job: JobStatusEntry): { icon: string; label: string } {
  switch (job.status) {
    case 'running':
      return { icon: '🟢', label: '运行中' }
    case 'stopping':
      return { icon: '🟡', label: '停止中' }
    case 'completed':
      return job.exitCode !== undefined && job.exitCode !== 0
        ? { icon: '⚠️', label: `已结束 (exit ${job.exitCode})` }
        : { icon: '✅', label: '已完成' }
    case 'killed':
      return { icon: '⏹', label: '已停止' }
    case 'failed':
      return { icon: '❌', label: '失败' }
  }
}

function subagentStatusMeta(sub: SubagentStatusEntry): { icon: string; label: string } {
  switch (sub.status) {
    case 'running':
      return { icon: '🟢', label: sub.currentTool ? `运行中 · 调用 ${sub.currentTool}` : '运行中' }
    case 'idle':
      return { icon: '⏸', label: '待命' }
    case 'done':
      return { icon: '✅', label: '已完成' }
    case 'stopped':
      return { icon: '⏹', label: '已停止' }
    case 'error':
      return { icon: '❌', label: '出错' }
  }
}

function goalPhaseLabel(phase: GoalStatusEntry['phase']): string {
  switch (phase) {
    case 'active': return '进行中'
    case 'paused': return '已暂停'
    case 'blocked': return '已阻塞'
    case 'complete': return '已完成'
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Stop control relocation

function isRawElement(value: unknown): value is RawElement {
  return typeof value === 'object' && value !== null && typeof (value as { type?: unknown }).type === 'string'
}

/**
 * Restyle the renderer's claimed stop control so it fits cleanly inside the collapsible status panel
 * while preserving its exact button `id` (including `dsh:auth-stop:` / `summary:stop:`) and text fallback.
 */
function restyleStopControl(node: unknown): unknown {
  if (!isRawElement(node)) return node
  if (node.type === 'button') {
    const rawLabel = Array.isArray(node.children)
      ? node.children.map(c => (isRawElement(c) && c.type === 'text' ? String(c.attrs?.content ?? '') : '')).join('')
      : ''
    const nextLabel = rawLabel === 'Stop' ? 'Stop current run' : '停止当前运行'
    return {
      ...node,
      key: 'im-status-stop-main',
      attrs: {
        ...node.attrs,
        theme: 'danger',
        size: 'small',
      },
      children: [textNode(nextLabel)],
    }
  }
  if (Array.isArray(node.children) && (node.type === 'fallback' || node.type === 'case')) {
    return {
      ...node,
      children: node.children.map(child => restyleStopControl(child)),
    }
  }
  return node
}

// ---------------------------------------------------------------------------------------------------------------
// Trigger attribution & status sections

function describeTurnSource(turnSource: TurnSource | undefined): string {
  if (turnSource === undefined) return '触发原因：内部延续或系统事件触发'
  switch (turnSource.kind) {
    case 'schedule':
      return '触发原因：定时任务触发'
    case 'session-auto-resume':
      return '触发原因：Harness 重启后自动恢复触发'
    case 'im':
      return turnSource.isCard ? '触发原因：交互卡片回调触发' : '触发原因：IM 内部投递触发'
    case 'user':
      return '触发原因：Web GUI 消息触发'
    case 'self-notify':
      return '触发原因：自投递回调（self-notify）触发'
    default:
      return `触发原因：内部事件触发（${turnSource.kind}）`
  }
}

function triggerDetails(activity: ImActivityLike, source?: PageLinkSource): unknown[] {
  const trigger = activity.trigger
  const turnSource = source?.turnSource?.(activity.session.sessionId, activity.turn)
  if (trigger === undefined) {
    return [smallText(describeTurnSource(turnSource))]
  }
  if (turnSource?.kind === 'im' && turnSource.isCard) {
    return [smallText(describeTurnSource(turnSource))]
  }
  const cause = source?.deliveryCause?.(activity.session.sessionId, trigger.key)
  if (cause?.kind === 'rule') {
    const items: unknown[] = []
    for (const rule of cause.rules) {
      const note = rule.note ? ` — ${rule.note}` : ''
      items.push(smallText(`触发原因：命中路由规则 #${rule.id}（${rule.mode}）${note}`))
      items.push(smallText(`表达式：${rule.match}`))
      const control = source?.ruleButton?.(rule.id)
      if (control !== undefined) items.push(control)
    }
    return items
  }
  if (cause?.kind === 'thread') {
    return [smallText(`触发原因：任务 #${cause.taskId} 所在话题自动跟进`)]
  }
  if (cause?.kind === 'dispatch') {
    return [smallText('触发原因：由 Router 派发到此任务')]
  }
  if (turnSource !== undefined && turnSource.kind !== 'im') {
    return [smallText(describeTurnSource(turnSource))]
  }
  if (activity.session.key.startsWith('task:')) {
    return [smallText('触发原因：由 Router 派发到此任务')]
  }
  return [smallText('触发原因：收到消息直接触发')]
}

function overviewLines(status: SessionStatusSnapshot): unknown[] {
  const lines: unknown[] = []
  const row1: string[] = []
  if (status.model !== undefined) {
    const effort = status.model.reasoningEffort ? ` (${status.model.reasoningEffort})` : ''
    row1.push(`模型：${status.model.model}${effort}`)
  }
  if (status.context !== undefined) {
    const used = formatTokens(status.context.usedTokens)
    if (status.context.contextWindow !== undefined && status.context.contextWindow > 0) {
      const total = formatTokens(status.context.contextWindow)
      const pct = Math.min(100, Math.round((status.context.usedTokens / status.context.contextWindow) * 100))
      row1.push(`上下文：${used} / ${total} (${pct}%)`)
    } else {
      row1.push(`上下文：${used}`)
    }
  }
  if (status.planMode) row1.push('模式：计划模式')
  if (status.queuedMessages !== undefined && status.queuedMessages > 0) {
    row1.push(`待处理队列：${status.queuedMessages} 条`)
  }
  if (row1.length > 0) lines.push(smallText(row1.join(' · ')))

  const row2: string[] = []
  if (status.task !== undefined) {
    const follow = status.task.followThread === undefined
      ? ''
      : status.task.followThread ? '（话题跟进开）' : '（话题跟进关）'
    row2.push(`任务 #${status.task.id}${follow}`)
  }
  if (status.acl !== undefined) {
    if (status.acl.exclusive) {
      row2.push(`独占：${status.acl.ownerName ?? '已开启'}`)
    }
    if (status.acl.activeGrants.length > 0) {
      row2.push(`已授权：${status.acl.activeGrants.join('、')}`)
    }
  }
  if (row2.length > 0) lines.push(smallText(row2.join(' · ')))
  return lines
}

function jobsSection(
  sessionId: string,
  jobs: readonly JobStatusEntry[],
  interactive: boolean,
  now: number,
): unknown[] {
  if (jobs.length === 0) return []
  const live = jobs.filter(j => j.status === 'running' || j.status === 'stopping')
  const settled = jobs.filter(j => j.status !== 'running' && j.status !== 'stopping')
  const shownLive = live.slice(0, MAX_LIVE_JOBS)
  const shownSettled = settled.slice(0, MAX_SETTLED_JOBS)
  const hiddenCount = (live.length - shownLive.length) + (settled.length - shownSettled.length)

  const headerParts: string[] = []
  if (live.length > 0) headerParts.push(`运行中 ${live.length}`)
  if (settled.length > 0) headerParts.push(`已结束 ${settled.length}`)

  const items: unknown[] = [
    hrNode(),
    smallInline([el('b', {}, [textNode('后台任务')]), textNode(`（${headerParts.join(' · ')}）`)]),
  ]

  for (const job of [...shownLive, ...shownSettled]) {
    const meta = jobStatusMeta(job)
    const isLive = job.status === 'running' || job.status === 'stopping'
    const elapsed = formatDuration((isLive ? now : (job.finishedAt ?? now)) - job.startedAt)
    const preview = commandPreview(job.label)
    const subTag = job.subagentName ? ` [${truncateChars(job.subagentName, 16)}]` : ''
    const progressTag = isLive && job.progress ? ` · ${truncateChars(job.progress, 24)}` : ''

    const detailParts = [
      `状态：${meta.label}`,
      `类型：${job.kind}`,
      `耗时：${elapsed}`,
      ...job.subagentName ? [`来源子代理：${job.subagentName}`] : [],
      ...isLive && job.progress ? [`进度：${truncateChars(job.progress, 80)}`] : [],
      ...!isLive && job.detail ? [truncateChars(job.detail, 120)] : [],
    ]

    items.push(el('details', {}, [
      el('summary', {}, [
        textNode(`${meta.icon} `),
        el('code', {}, [textNode(job.id)]),
        textNode(` · ${preview}${subTag}（${elapsed}${progressTag}）`),
      ]),
      smallText(detailParts.join(' · ')),
      el('pre', { lang: fenceLangForJob(job.kind) }, [textNode(boundedCommand(job.label))]),
    ], `im-status-job-${job.id}`))

    if (isLive && interactive) {
      items.push(actionButtonFallback({
        key: `im-status-job-kill-${job.id}`,
        id: JOB_KILL_BUTTON_ID,
        data: { session: sessionId, owner: job.owner, jobId: job.id },
        label: job.status === 'stopping' ? `停止中 ${job.id}…` : `停止 ${job.id}`,
        variant: 'danger',
        disabled: job.status === 'stopping',
        fallbackText: `后台任务 ${job.id} 正在运行`,
      }))
    }
  }

  if (hiddenCount > 0) {
    items.push(smallText(`另有 ${hiddenCount} 个后台任务未展示，请打开工作过程页查看`))
  }
  return items
}

function subagentsSection(
  sessionId: string,
  subagents: readonly SubagentStatusEntry[],
  baseUrl: string | undefined,
  interactive: boolean,
): unknown[] {
  if (subagents.length === 0) return []
  const live = subagents.filter(s => s.status === 'running')
  const settled = subagents.filter(s => s.status !== 'running')
  const shownLive = live.slice(0, MAX_LIVE_SUBAGENTS)
  const shownSettled = settled.slice(0, MAX_SETTLED_SUBAGENTS)
  const hiddenCount = (live.length - shownLive.length) + (settled.length - shownSettled.length)

  const headerParts: string[] = []
  if (live.length > 0) headerParts.push(`运行中 ${live.length}`)
  headerParts.push(`共 ${subagents.length}`)

  const items: unknown[] = [
    hrNode(),
    smallInline([el('b', {}, [textNode('子代理')]), textNode(`（${headerParts.join(' · ')}）`)]),
  ]

  for (const sub of [...shownLive, ...shownSettled]) {
    const meta = subagentStatusMeta(sub)
    const displayName = sub.name ?? truncateChars(sub.id, 14)
    const indent = sub.depth > 1 ? '↳ ' : ''
    const labelPart = sub.label ? ` — ${truncateChars(sub.label.replace(/\s+/gu, ' ').trim(), 40)}` : ''
    const elapsedPart = sub.durationMs !== undefined && sub.durationMs > 0
      ? ` · ${formatDuration(sub.durationMs)}`
      : ''

    const nameNode = sub.local && baseUrl !== undefined
      ? el('a', { href: subagentPageUrl(baseUrl, sub.id, sub.parentId) }, [textNode(displayName)])
      : textNode(displayName)

    items.push(smallInline([
      textNode(`${indent}${meta.icon} `),
      nameNode,
      textNode(`${labelPart}（${meta.label}${elapsedPart}）`),
    ]))

    if (sub.status === 'running' && interactive) {
      items.push(actionButtonFallback({
        key: `im-status-sub-stop-${sub.id}`,
        id: SUBAGENT_STOP_BUTTON_ID,
        data: { session: sessionId, childId: sub.id, name: displayName },
        label: `停止 ${truncateChars(displayName, 20)}`,
        variant: 'danger',
        fallbackText: `子代理 ${displayName} 正在运行`,
      }))
    }
  }

  if (hiddenCount > 0) {
    items.push(smallText(`另有 ${hiddenCount} 个子代理未展示`))
  }
  return items
}

function todosSection(todos: readonly TodoStatusEntry[] | undefined): unknown[] {
  if (todos === undefined || todos.length === 0) return []
  const done = todos.filter(t => t.status === 'completed').length
  const active = todos.find(t => t.status === 'in_progress')
  const activeHint = active ? ` · 进行中：${truncateChars(active.content, 28)}` : ''
  const shown = todos.slice(0, MAX_TODOS)
  const lines = shown.map((item) => {
    const icon = item.status === 'completed' ? '✅' : item.status === 'in_progress' ? '🔄' : '⬜'
    return `${icon} ${truncateChars(item.content, 100)}`
  })
  if (todos.length > shown.length) {
    lines.push(`… 另有 ${todos.length - shown.length} 项待办`)
  }
  return [
    hrNode(),
    el('details', {}, [
      el('summary', {}, [textNode(`📝 待办清单（${done}/${todos.length}${activeHint}）`)]),
      smallText(lines.join('\n')),
    ], 'im-status-todos'),
  ]
}

function goalSection(
  sessionId: string,
  goal: GoalStatusEntry | undefined,
  interactive: boolean,
): unknown[] {
  if (goal === undefined) return []
  const blocked = goal.blockedReason ? `（阻塞：${truncateChars(goal.blockedReason, 60)}）` : ''
  const items: unknown[] = [
    hrNode(),
    smallText(`🎯 目标（${goalPhaseLabel(goal.phase)} · 第 ${goal.roundsStarted}/${goal.maxGoalRounds} 轮）：${truncateChars(goal.objective, 120)}${blocked}`),
  ]
  if (interactive) {
    if (goal.phase === 'active') {
      items.push(actionButtonFallback({
        key: 'im-status-goal-pause',
        id: GOAL_PAUSE_BUTTON_ID,
        data: { session: sessionId, goalId: goal.id, revision: goal.revision },
        label: '暂停目标',
        variant: 'danger',
        fallbackText: '目标自动续行中',
      }))
    } else if (goal.phase === 'paused' || goal.phase === 'blocked') {
      items.push(actionButtonFallback({
        key: 'im-status-goal-resume',
        id: GOAL_RESUME_BUTTON_ID,
        data: { session: sessionId, goalId: goal.id, revision: goal.revision },
        label: '恢复目标',
        variant: 'primary',
        fallbackText: '目标当前未续行',
      }))
    }
  }
  return items
}

function schedulesSection(
  sessionId: string,
  schedules: readonly ScheduleStatusEntry[],
  interactive: boolean,
): unknown[] {
  if (schedules.length === 0) return []
  const shown = schedules.slice(0, MAX_SCHEDULES)
  const items: unknown[] = [
    hrNode(),
    smallInline([el('b', {}, [textNode('定时任务')]), textNode(`（启用中 ${schedules.length}）`)]),
  ]
  for (const sched of shown) {
    const title = truncateChars(sched.title, 48)
    items.push(smallText(`⏰ ${title}（${sched.timing}）`))
    if (interactive) {
      items.push(el('fallback', {}, [
        el('button-group', {}, [
          el('button', {
            type: 'action',
            id: SCHEDULE_PAUSE_BUTTON_ID,
            data: JSON.stringify({ session: sessionId, scheduleId: sched.id }),
            size: 'small',
          }, [textNode('暂停')], `im-status-sched-pause-${sched.id}`),
          el('button', {
            type: 'action',
            id: SCHEDULE_DELETE_BUTTON_ID,
            data: JSON.stringify({ session: sessionId, scheduleId: sched.id }),
            variant: 'danger',
            size: 'small',
            confirm: { title: '删除定时任务', text: `确定删除定时任务「${title}」吗？` },
          }, [textNode('删除')], `im-status-sched-del-${sched.id}`),
        ]),
        smallText(`定时任务：${title}`),
      ]))
    }
  }
  if (schedules.length > shown.length) {
    items.push(smallText(`另有 ${schedules.length - shown.length} 个定时任务未展示`))
  }
  return items
}

function summaryBadges(
  isRunningTurn: boolean,
  hasStopControl: boolean,
  status: SessionStatusSnapshot | undefined,
): string[] {
  const badges: string[] = []
  const liveJobs = status?.jobs.filter(j => j.status === 'running' || j.status === 'stopping').length ?? 0
  const liveSubs = status?.subagents.filter(s => s.status === 'running').length ?? 0
  if (liveJobs > 0) badges.push(isRunningTurn ? `后台任务 ${liveJobs}` : `后台任务 ${liveJobs} 运行中`)
  if (liveSubs > 0) badges.push(isRunningTurn ? `子代理 ${liveSubs}` : `子代理 ${liveSubs} 运行中`)
  if (status?.planMode) badges.push('计划模式')
  if (status?.goal?.phase === 'active') badges.push(`目标 ${status.goal.roundsStarted}/${status.goal.maxGoalRounds}`)
  if (hasStopControl) {
    badges.push(badges.length === 0 ? '状态与停止' : '停止')
  }
  return badges
}

/**
 * The page link and status/control center as a collapsible panel in a streamed message:
 * the header holds the clickable session link (plus concise live status badges), and expanding it shows
 * the trigger source, session overview, relocated global stop button, background tasks (with expandable
 * full command line and stop buttons), subagents (with clickable links and stop buttons), todos, goal,
 * and schedules.
 */
function statusPanelElement(
  baseUrl: string | undefined,
  message: StreamingMessageLike,
  claimedStop: unknown,
  source?: StatusPanelSource,
): RawElement {
  const { activity, part } = message
  const sessionId = activity.session.sessionId
  const interactive = !activity.disposed
  const isRunningTurn = part === 'progress' && interactive
  const status = source?.sessionStatus?.(sessionId)
  const now = source?.now?.() ?? Date.now()

  const summaryChildren: unknown[] = baseUrl !== undefined
    ? [el('a', { href: pageUrl(baseUrl, sessionId) }, [textNode(STREAMED_LINK_LABEL)])]
    : [textNode(STREAMED_PLAIN_LABEL)]
  const badges = summaryBadges(isRunningTurn, claimedStop !== undefined, status)
  if (badges.length > 0) {
    summaryChildren.push(textNode(` · ${badges.join(' · ')}`))
  }

  const body: unknown[] = [
    ...triggerDetails(activity, source),
  ]

  if (status !== undefined) {
    body.push(...overviewLines(status))
  }

  if (claimedStop !== undefined && interactive) {
    body.push(restyleStopControl(claimedStop))
  }

  if (status !== undefined) {
    body.push(...jobsSection(sessionId, status.jobs, interactive, now))
    body.push(...subagentsSection(sessionId, status.subagents, baseUrl, interactive))
    body.push(...todosSection(status.todos))
    body.push(...goalSection(sessionId, status.goal, interactive))
    body.push(...schedulesSection(sessionId, status.schedules, interactive))
  }

  return el('details', {}, [
    el('summary', {}, summaryChildren),
    ...body,
  ], 'im-status-panel')
}

/**
 * Add the collapsible status/control panel (with optional session page link, trigger source,
 * relocated stop button, background tasks, subagents, todos, goal, and schedules) to the message
 * a turn streams (`im/streaming-message`).
 *
 * When the turn already kept a collapsed `process` message (`hasProcessMessage`), the separate settled
 * result keeps only what `next()` built so the panel is not repeated.
 */
export function withStatusPanel(
  message: StreamingMessageLike,
  next: () => unknown[],
  baseUrl?: string,
  source?: StatusPanelSource,
): unknown[] {
  if (message.hasProcessMessage) return next()
  const claimedStop = message.part === 'progress' && !message.activity.disposed
    ? message.claimStop?.()
    : undefined
  const base = next()
  return [...base, statusPanelElement(baseUrl, message, claimedStop, source)]
}

/** Alias kept for compatibility with existing callers/tests. */
export const withPageLink = withStatusPanel

/**
 * Handle clicks on a legacy "删除规则 #<id>" button (prefix {@link DELETE_RULE_BUTTON_PREFIX}) of a card published
 * before `dsh-im-dispatch` rendered the control itself. The removal goes through `ctx.imDispatch.removeRule` on the
 * clicking user's behalf, which refuses it when `ctx.imAuth` locks the rule's task to other people.
 * @param event - the IM button event.
 * @param dispatch - the dispatch service, or undefined when it is not mounted.
 * @param logger - optional plugin logger.
 */
export async function handleDeleteRuleButton(
  event: ImButtonEventLike,
  dispatch: Pick<DispatchServiceLike, 'removeRule'> | undefined,
  logger?: Logger,
): Promise<void> {
  if (!event.id.startsWith(DELETE_RULE_BUTTON_PREFIX)) return
  const id = Number(event.id.slice(DELETE_RULE_BUTTON_PREFIX.length))
  if (dispatch === undefined || !Number.isInteger(id) || id <= 0) {
    await event.raw?.respond?.({ toast: { type: 'error', content: '当前无法删除该规则' } })
    return
  }
  try {
    await dispatch.removeRule(id, { user: event.user.id })
    await event.raw?.respond?.({ toast: { type: 'success', content: `已删除规则 #${id}` } })
  } catch (error: unknown) {
    const code = error instanceof Error ? (error as { code?: unknown }).code : undefined
    if (error instanceof Error && error.name === 'ImError' && code === 'access') {
      const gone = error.message.startsWith('No route rule')
      await event.raw?.respond?.({ toast: { type: gone ? 'info' : 'error', content: gone ? `规则 #${id} 已不存在` : error.message } })
      return
    }
    logger?.warn('im-status-panel: failed to delete rule #%d from button: %s', id, error)
    await event.raw?.respond?.({ toast: { type: 'error', content: `删除规则 #${id} 失败` } })
  }
}
