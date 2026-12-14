import assert from 'node:assert/strict'
import test from 'node:test'
import { subagentPageUrl, withPageLink, type PageLinkSource } from '../src/panel.ts'
import {
  GOAL_PAUSE_BUTTON_ID,
  GOAL_RESUME_BUTTON_ID,
  JOB_KILL_BUTTON_ID,
  SCHEDULE_DELETE_BUTTON_ID,
  SCHEDULE_PAUSE_BUTTON_ID,
  SUBAGENT_STOP_BUTTON_ID,
  SessionStatusTracker,
  type SessionStatusSnapshot,
} from '../src/status.ts'
import type { StreamingMessageLike } from '../src/types.ts'

const BASE = 'http://bot.example.com'
const CHAT = 'lark:cli_test|oc_group1'
const SESSION = 'im-root-1'

interface Node {
  type: string
  key?: string
  attrs: Record<string, unknown>
  children: Node[]
}

function walk(node: unknown): Node[] {
  if (Array.isArray(node)) return node.flatMap(walk)
  if (typeof node !== 'object' || node === null || typeof (node as { type?: unknown }).type !== 'string') return []
  const el = node as Node
  return [el, ...(Array.isArray(el.children) ? el.children.flatMap(walk) : [])]
}

function textOf(node: unknown): string {
  return walk(node).flatMap(n => (n.type === 'text' && typeof n.attrs?.content === 'string' ? [n.attrs.content] : [])).join('')
}

function fakeStopControl(id = `dsh:auth-stop:${SESSION}`): Node {
  return {
    type: 'fallback',
    attrs: {},
    children: [
      {
        type: 'case',
        attrs: {},
        children: [{
          type: 'button',
          attrs: { type: 'action', id },
          children: [{ type: 'text', attrs: { content: '停止' }, children: [] }],
        }],
      },
      {
        type: 'case',
        attrs: {},
        children: [{ type: 'text', attrs: { content: '回复 /stop 停止' }, children: [] }],
      },
    ],
  }
}

function sampleStatus(): SessionStatusSnapshot {
  return {
    jobs: [
      {
        id: 'bash-a1b2',
        kind: 'bash',
        label: 'python3 scripts/train.py \\\n  --epochs 50 \\\n  --lr 1e-4',
        owner: SESSION,
        status: 'running',
        progress: 'epoch 12/50',
        startedAt: 1_000,
      },
      {
        id: 'bash-c3d4',
        kind: 'bash',
        label: 'git status --short',
        owner: 'sub-1',
        subagentName: 'code-reviewer',
        status: 'completed',
        exitCode: 0,
        startedAt: 2_000,
        finishedAt: 3_500,
      },
    ],
    subagents: [
      {
        id: 'sub-1',
        parentId: SESSION,
        depth: 1,
        name: 'code-reviewer',
        label: '检查 MR diff 与单测',
        mode: 'continuable',
        local: true,
        status: 'running',
        currentTool: 'read_file',
        durationMs: 28_000,
        createdAt: 5_000,
      },
      {
        id: 'sub-2',
        parentId: 'sub-1',
        depth: 2,
        name: 'nested-helper',
        label: '拉取日志',
        mode: 'continuable',
        local: true,
        status: 'done',
        durationMs: 12_000,
        createdAt: 4_000,
      },
    ],
    model: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high' },
    context: { usedTokens: 42_300, contextWindow: 128_000 },
    todos: [
      { content: '实现状态面板', status: 'completed' },
      { content: '修复返回按钮', status: 'in_progress' },
      { content: '线上部署验证', status: 'pending' },
    ],
    goal: {
      id: 'g-1',
      revision: 3,
      objective: '完成全部巡检并输出报告',
      phase: 'active',
      roundsStarted: 2,
      maxGoalRounds: 10,
    },
    planMode: true,
    queuedMessages: 2,
    task: { id: 530, title: '流式卡片升级', followThread: true },
    acl: { exclusive: true, ownerName: '张三', activeGrants: ['飞书项目', 'Grafana'] },
    schedules: [
      {
        id: 'sched-1',
        title: '每半小时检查进度',
        kind: 'every',
        timing: '每 30 分钟',
        scheduledAt: '2026-12-04T09:00:00Z',
      },
    ],
  }
}

test('withPageLink relocates the stop button into the collapsible panel and renders jobs, subagents, todos, goal, schedules', () => {
  let claimed = false
  const msg: StreamingMessageLike = {
    activity: {
      session: { sessionId: SESSION, key: 'task:530', owner: 'task', chat: CHAT },
      turn: 1,
      status: 'running',
    },
    part: 'progress',
    claimStop: () => {
      claimed = true
      return fakeStopControl()
    },
  }
  const status = sampleStatus()
  const source: PageLinkSource = {
    sessionStatus: () => status,
    now: () => 65_000,
  }
  const content = withPageLink(msg, () => [{ type: 'small', attrs: {}, children: [{ type: 'text', attrs: { content: '⏳ 思考中' }, children: [] }] }], BASE, source) as Node[]
  assert.equal(claimed, true)
  assert.equal(content.length, 2)

  // No top-level button outside the collapsible panel.
  assert.equal(content[0]!.type, 'small')
  const panel = content[1]!
  assert.equal(panel.type, 'details')
  assert.equal(panel.key, 'im-status-panel')

  // Summary carries link + live badges (jobs, subagents, plan, goal, stop).
  const summary = panel.children[0]!
  assert.equal(summary.type, 'summary')
  assert.equal(summary.children[0]!.attrs.href, `${BASE}/sessions/${SESSION}`)
  const summaryText = textOf(summary)
  assert.match(summaryText, /^🔗 查看工作过程/)
  assert.match(summaryText, /后台任务 1/)
  assert.match(summaryText, /子代理 1/)
  assert.match(summaryText, /计划模式/)
  assert.match(summaryText, /停止/)

  // Relocated global stop button preserves exact auth-stop id and is styled inside the panel.
  const allButtons = walk(panel).filter(n => n.type === 'button')
  const mainStop = allButtons.find(b => b.attrs.id === `dsh:auth-stop:${SESSION}`)
  assert.ok(mainStop)
  assert.equal(mainStop.key, 'im-status-stop-main')
  assert.equal(mainStop.attrs.theme, 'danger')
  assert.equal(mainStop.attrs.size, 'small')
  assert.equal(textOf(mainStop), '停止当前运行')

  // Background jobs: nested details with full multiline command in <pre>, plus stop button ONLY for running job.
  const jobPanels = walk(panel).filter(n => n.type === 'details' && typeof n.key === 'string' && n.key.startsWith('im-status-job-'))
  assert.equal(jobPanels.length, 2)
  const runningJobPanel = jobPanels.find(p => p.key === 'im-status-job-bash-a1b2')!
  assert.ok(runningJobPanel)
  const pre = walk(runningJobPanel).find(n => n.type === 'pre')!
  assert.equal(pre.attrs.lang, 'bash')
  assert.match(textOf(pre), /--epochs 50/)
  assert.match(textOf(pre), /--lr 1e-4/)

  const jobKillButtons = allButtons.filter(b => b.attrs.id === JOB_KILL_BUTTON_ID)
  assert.equal(jobKillButtons.length, 1)
  assert.deepEqual(JSON.parse(String(jobKillButtons[0]!.attrs.data)), {
    session: SESSION,
    owner: SESSION,
    jobId: 'bash-a1b2',
  })

  // Subagents: clickable links with ?parent= hint, active tool status, stop button ONLY for running subagent.
  const links = walk(panel).filter(n => n.type === 'a')
  const sub1Link = links.find(a => a.attrs.href === subagentPageUrl(BASE, 'sub-1', SESSION))
  const sub2Link = links.find(a => a.attrs.href === subagentPageUrl(BASE, 'sub-2', 'sub-1'))
  assert.ok(sub1Link)
  assert.equal(textOf(sub1Link), 'code-reviewer')
  assert.ok(sub2Link)
  assert.equal(textOf(sub2Link), 'nested-helper')
  assert.match(textOf(panel), /调用 read_file/)

  const subStopButtons = allButtons.filter(b => b.attrs.id === SUBAGENT_STOP_BUTTON_ID)
  assert.equal(subStopButtons.length, 1)
  assert.deepEqual(JSON.parse(String(subStopButtons[0]!.attrs.data)), {
    session: SESSION,
    childId: 'sub-1',
    name: 'code-reviewer',
  })

  // Overview, todos nested panel, goal pause button, schedule pause & delete buttons.
  const panelText = textOf(panel)
  assert.match(panelText, /deepseek-flash \(high\)/)
  assert.match(panelText, /42\.3k \/ 128k \(33%\)/)
  assert.match(panelText, /独占：张三/)
  assert.match(panelText, /已授权：飞书项目、Grafana/)
  assert.match(panelText, /待处理队列：2 条/)
  assert.ok(walk(panel).some(n => n.type === 'details' && n.key === 'im-status-todos'))
  assert.ok(allButtons.some(b => b.attrs.id === GOAL_PAUSE_BUTTON_ID))
  assert.ok(allButtons.some(b => b.attrs.id === SCHEDULE_PAUSE_BUTTON_ID))
  assert.ok(allButtons.some(b => b.attrs.id === SCHEDULE_DELETE_BUTTON_ID))
})

test('withPageLink suppresses interactive stop controls while host is restarting (disposed=true)', () => {
  let claimed = false
  const msg: StreamingMessageLike = {
    activity: {
      session: { sessionId: SESSION, key: 'task:530', owner: 'task', chat: CHAT },
      turn: 1,
      status: 'cancelled',
      disposed: true,
    },
    part: 'progress',
    claimStop: () => {
      claimed = true
      return fakeStopControl()
    },
  }
  const content = withPageLink(msg, () => [], BASE, { sessionStatus: sampleStatus }) as Node[]
  assert.equal(claimed, false)
  assert.equal(walk(content).some(n => n.type === 'button'), false)
})

test('SessionStatusTracker aggregates live jobs, subagents, projections, schedules and enforces ACL on actions', async () => {
  const refreshed: string[] = []
  const killedJobs: { id: string; owner?: string; reason?: string }[] = []
  const interruptedSubs: { id: string; authority: unknown }[] = []
  const goalOps: { action: string; id: string; revision: number }[] = []
  const scheduleOps: unknown[] = []

  let goalPhase: 'active' | 'paused' = 'active'
  let subRunning = true
  let schedules = [{
    id: 'sched-1',
    kind: 'every',
    title: '每小时巡检',
    status: 'active',
    everySeconds: 3600,
    scheduledAt: '2026-12-04T10:00:00Z',
    target: { kind: 'session', sessionId: SESSION },
  }]

  const liveSessions = new Map<string, { id: string }>([
    [SESSION, { id: SESSION }],
    ['sub-1', { id: 'sub-1' }],
  ])

  const THREAD_CHAT = 'lark:cli_test|omt_thread_1'
  const THREAD_SESSION = 'im-thread-1'

  const tracker = new SessionStatusTracker({
    im: {
      sessions: {
        get: (id) => {
          if (id === SESSION) {
            return {
              sessionId: SESSION,
              key: 'task:530',
              owner: 'task',
              chat: CHAT,
              composition: { agentPreset: 'worker', cwd: '/work', provider: 'deepseek', model: 'deepseek-flash' },
            }
          }
          if (id === THREAD_SESSION) {
            return {
              sessionId: THREAD_SESSION,
              key: 'task:531',
              owner: 'task',
              chat: THREAD_CHAT,
            }
          }
          return undefined
        },
      },
      chat: (key) => {
        if (key === CHAT) return { key: CHAT }
        if (key === THREAD_CHAT) return { key: THREAD_CHAT, parent: CHAT }
        return undefined
      },
    },
    jobs: () => ({
      list: (caller) => {
        if (caller === SESSION) {
          return [{
            id: 'bash-1', kind: 'bash', label: 'sleep 60', owner: SESSION, status: 'running', startedAt: 100,
          }]
        }
        if (caller === 'sub-1') {
          return [{
            id: 'bash-sub', kind: 'bash', label: 'npm test', owner: 'sub-1', status: 'running', startedAt: 200,
          }]
        }
        return []
      },
      kill: (id, caller, reason) => {
        killedJobs.push({ id, owner: caller, reason })
        return 'requested'
      },
    }),
    subagents: () => ({
      interrupt: (id, authority) => {
        interruptedSubs.push({ id, authority })
        subRunning = false
      },
    }),
    agents: () => ({
      get: (id) => {
        if (id === SESSION) return { id: SESSION, status: 'running' }
        if (id === 'sub-1') return { id: 'sub-1', status: subRunning ? 'running' : 'idle' }
        return undefined
      },
    }),
    sessions: () => ({
      get: (id) => liveSessions.get(id),
      list: () => [...liveSessions.values()],
    }),
    projections: () => ({
      snapshot: (session) => {
        if (session.id === SESSION) {
          return {
            values: {
              subagentCatalog: [{ id: 'sub-1', createdAt: 500, mode: 'continuable', name: 'worker-a', label: '跑单测' }],
              todos: [{ content: '步骤一', status: 'in_progress' }],
              goal: {
                goal: { id: 'g-1', revision: 2, objective: '完成迁移', phase: goalPhase, maxGoalRounds: 5 },
                roundsStarted: 1, createdAt: 10, updatedAt: 20,
              },
              plan: { active: false, pending: false },
              inbox: { 'next-turn': [{}], 'next-step': [] },
              modelSelection: { lastUsed: { provider: 'deepseek', model: 'deepseek-chat' }, next: null },
              contextPressure: { projectedTokens: 15_000, contextWindow: 128_000 },
            },
          }
        }
        return { values: { subagentCatalog: [], subagentTiming: { settledMs: 5000 } } }
      },
    }),
    goals: () => ({
      pause: (_agent, ref) => { goalOps.push({ action: 'pause', ...ref }); goalPhase = 'paused' },
      resume: (_agent, ref) => { goalOps.push({ action: 'resume', ...ref }); goalPhase = 'active' },
    }),
    schedule: () => ({
      catalog: async () => schedules,
      edit: async (req) => {
        scheduleOps.push(req)
        if (req.action === 'delete') schedules = []
        else schedules = schedules.map(s => ({ ...s, status: 'inactive' }))
        return { ok: true }
      },
    }),
    tasks: () => ({
      of: (sid) => sid === SESSION
        ? { id: 530, title: '测试任务', followThread: true, session: SESSION, owner: 'r1', chat: CHAT, createdAt: 0, updatedAt: 0 }
        : undefined,
      get: () => undefined,
      list: () => [],
      start: async () => { throw new Error('unused') },
      message: async () => { throw new Error('unused') },
      note: async () => { throw new Error('unused') },
      deliver: async () => { throw new Error('unused') },
    }),
    auth: () => ({
      isExclusive: () => true,
      canInteract: (_sid, uid) => uid === 'ou_owner',
      aclOf: () => ({
        sessionId: SESSION,
        exclusive: true,
        owner: { id: 'ou_owner', name: '独占者' },
        allowedUsers: [],
        grants: [],
      }),
      operatorUnlock: async () => true,
    }),
    onRefresh: (sid) => { refreshed.push(sid) },
    now: () => 10_000,
  })

  await tracker.syncSchedules()
  tracker.onSessionEvent('sub-1', { type: 'tool/call', data: { name: 'bash' } })

  // Snapshot gathers jobs from both root and child subagent, subagents, todos, goal, schedules.
  const snap = tracker.snapshot(SESSION)
  assert.equal(snap.jobs.length, 2)
  assert.equal(snap.jobs.find(j => j.id === 'bash-sub')?.subagentName, 'worker-a')
  assert.equal(snap.subagents.length, 1)
  assert.equal(snap.subagents[0]!.status, 'running')
  assert.equal(snap.schedules.length, 1)
  assert.equal(snap.schedules[0]!.timing, '每 1 小时')
  assert.equal(snap.queuedMessages, 1)

  const click = async (id: string, data: Record<string, unknown>, userId = 'ou_owner', chat = CHAT) => {
    const toasts: unknown[] = []
    const handled = await tracker.handleButton({
      id,
      data: JSON.stringify(data),
      chat: { key: chat },
      user: { id: userId },
      raw: { respond: async (r) => { toasts.push(r) } },
    })
    return { handled, toasts }
  }

  // Unauthorized user is rejected by imAuth ACL.
  const denied = await click(JOB_KILL_BUTTON_ID, { session: SESSION, owner: SESSION, jobId: 'bash-1' }, 'ou_stranger')
  assert.equal(denied.handled, true)
  assert.equal((denied.toasts[0] as any)?.toast?.type, 'warning')
  assert.equal(killedJobs.length, 0)

  // Wrong chat is rejected.
  const wrongChat = await click(JOB_KILL_BUTTON_ID, { session: SESSION, owner: SESSION, jobId: 'bash-1' }, 'ou_owner', 'lark:other|oc_2')
  assert.equal((wrongChat.toasts[0] as any)?.toast?.type, 'warning')
  assert.equal(killedJobs.length, 0)

  // Parent chat is allowed for a session whose chat is a child thread chat.
  const fromParentChat = await click(JOB_KILL_BUTTON_ID, { session: THREAD_SESSION, owner: THREAD_SESSION, jobId: 'bash-thread' }, 'ou_owner', CHAT)
  assert.equal((fromParentChat.toasts[0] as any)?.toast?.type, 'success')
  assert.equal(killedJobs.length, 1)
  assert.equal(killedJobs[0]!.id, 'bash-thread')
  killedJobs.length = 0

  // Unrelated chat is rejected for a thread-chat session too.
  const wrongForThread = await click(JOB_KILL_BUTTON_ID, { session: THREAD_SESSION, owner: THREAD_SESSION, jobId: 'bash-thread' }, 'ou_owner', 'lark:other|oc_2')
  assert.equal((wrongForThread.toasts[0] as any)?.toast?.type, 'warning')
  assert.equal(killedJobs.length, 0)

  // Foreign subagent cannot be stopped from this session's card.
  const foreignSub = await click(SUBAGENT_STOP_BUTTON_ID, { session: SESSION, childId: 'sub-unrelated', name: 'evil' })
  assert.equal((foreignSub.toasts[0] as any)?.toast?.type, 'warning')
  assert.equal(interruptedSubs.length, 0)

  // Authorized owner can stop root job, subagent-owned job, and running subagent.
  const okJob = await click(JOB_KILL_BUTTON_ID, { session: SESSION, owner: 'sub-1', jobId: 'bash-sub' })
  assert.equal((okJob.toasts[0] as any)?.toast?.type, 'success')
  assert.equal(killedJobs.length, 1)
  assert.equal(killedJobs[0]!.id, 'bash-sub')
  assert.equal(killedJobs[0]!.owner, 'sub-1')

  const okSub = await click(SUBAGENT_STOP_BUTTON_ID, { session: SESSION, childId: 'sub-1', name: 'worker-a' })
  assert.equal((okSub.toasts[0] as any)?.toast?.type, 'success')
  assert.equal(interruptedSubs.length, 1)
  assert.equal(interruptedSubs[0]!.id, 'sub-1')

  // Clicking stop on an already-finished subagent returns info toast instead of calling interrupt again.
  const alreadyStopped = await click(SUBAGENT_STOP_BUTTON_ID, { session: SESSION, childId: 'sub-1', name: 'worker-a' })
  assert.equal((alreadyStopped.toasts[0] as any)?.toast?.type, 'info')
  assert.equal(interruptedSubs.length, 1)

  // Pause & resume goal.
  const pausedGoal = await click(GOAL_PAUSE_BUTTON_ID, { session: SESSION, goalId: 'g-1', revision: 2 })
  assert.equal((pausedGoal.toasts[0] as any)?.toast?.type, 'success')
  const resumedGoal = await click(GOAL_RESUME_BUTTON_ID, { session: SESSION, goalId: 'g-1', revision: 2 })
  assert.equal((resumedGoal.toasts[0] as any)?.toast?.type, 'success')
  assert.deepEqual(goalOps.map(o => o.action), ['pause', 'resume'])

  // Pause & delete schedule.
  const pausedSched = await click(SCHEDULE_PAUSE_BUTTON_ID, { session: SESSION, scheduleId: 'sched-1' })
  assert.equal((pausedSched.toasts[0] as any)?.toast?.type, 'success')
  assert.equal(tracker.snapshot(SESSION).schedules.length, 0)
  assert.equal(scheduleOps.length, 1)
  assert.ok(refreshed.includes(SESSION))

  tracker.dispose()
})
