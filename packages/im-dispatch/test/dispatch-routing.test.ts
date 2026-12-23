/**
 * Dispatch routing strategy tests:
 * - per-chat routers (including first-class Thread Chats & topic threads) with cursor-based deltas & `/clear` resets
 * - QuickJS route rules (`copy` / `cut`)
 * - Thread-as-Chat worker derivation (`im.threadChat`), opt-in `followThread`, and parent group relaxation
 * - unified `im/resolve-chat` waterfall policy (routers, regular-group workers, topic-mode isolation, DM & isolateChats, extraChats)
 * - 5-step router guardrail (`agent/pre-step`) & ACL exclusivity
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DISPATCHER_CHAT_PREFIX, DispatchHost,
} from '../src/index.ts'
import { applyTools } from '../src/tools.ts'
import { splitKey } from '../src/im.ts'
import type { PreStepDecisionLike } from '../src/types.ts'
import { BOT, CHAT_KEY, COMPOSITION, FakeTools, OTHER_KEY, boot, quiet, threadChatOf, type Harness } from './dispatch-fakes.ts'

const signal = () => new AbortController().signal

async function watching(
  harness: Harness,
  msgRef = '#1',
): Promise<{ main: ReturnType<Harness['agent']>; worker: ReturnType<Harness['agent']>; session: string }> {
  const main = harness.agent(harness.router().sessionId)
  const task = await harness.host.startTask(main, { title: 'Watch', messages: [msgRef] }, `watch-${msgRef}`)
  return { main, worker: harness.worker(task.id), session: task.session }
}

function all(harness: Harness, session: string): string {
  return harness.im.texts(session).join('\n')
}

test('per-chat routers use single chat attribution, isolate chats, and retain seen chats across restarts', async () => {
  const first = boot()
  const msg1 = await first.receive('first message')
  const router1 = first.router(CHAT_KEY)
  assert.equal(router1.key, `${DISPATCHER_CHAT_PREFIX}${CHAT_KEY}`)
  assert.equal(router1.owner, 'dispatch')
  assert.equal(router1.output, 'none')
  assert.equal(router1.chat, CHAT_KEY)
  assert.equal('bindings' in router1, false)
  assert.deepEqual(first.outcomes.get(msg1.key), { kind: 'handled', by: 'dispatch', sessions: [router1.sessionId] })
  assert.match(all(first, router1.sessionId), new RegExp(`<im-chat key="${CHAT_KEY.replace('|', '\\|')}"`))
  assert.match(all(first, router1.sessionId), /first message/)
  assert.equal(first.im.logs.get(router1.sessionId)?.[0]?.delivery.mode, 'steer')

  const quietMsg = await first.receive('just chatting', quiet({ chatKey: OTHER_KEY }))
  assert.deepEqual(first.outcomes.get(quietMsg.key), { kind: 'ignored' })
  assert.equal(first.router(OTHER_KEY).chat, OTHER_KEY)
  assert.deepEqual(first.im.texts(first.router(OTHER_KEY).sessionId), [])
  await first.host.dispose()

  // Seed legacy topic cursor fields onto a stored chat record to verify tolerant loading & stripping.
  const storedChat = first.storage.media.get('im_rules')!.tables.get('chats')!.get(CHAT_KEY) as Record<string, unknown>
  storedChat.topicCursors = { old_topic: 5 }
  storedChat.topicTaskCursors = { old_topic: { '1': 100 } }
  storedChat.topicTaskFloorIds = { old_topic: 1 }

  const restarted = boot({}, first.storage.media)
  const quietRestart = await restarted.receive('just chatting', quiet({ chatKey: OTHER_KEY }))
  assert.deepEqual(restarted.outcomes.get(quietRestart.key), { kind: 'ignored' })
  assert.equal(restarted.router(CHAT_KEY).chat, CHAT_KEY)
  assert.equal(restarted.router(OTHER_KEY).chat, OTHER_KEY)
  const reloadedChat = restarted.storage.media.get('im_rules')!.tables.get('chats')!.get(CHAT_KEY) as Record<string, unknown>
  assert.equal('topicCursors' in reloadedChat, false)
  assert.equal('topicTaskCursors' in reloadedChat, false)
  assert.equal('topicTaskFloorIds' in reloadedChat, false)

  const wakeOther = await restarted.receive('wake other chat', { chatKey: OTHER_KEY })
  assert.match(all(restarted, restarted.router(OTHER_KEY).sessionId), /just chatting[\s\S]*wake other chat/)
  assert.equal(wakeOther.chat.key, OTHER_KEY)
  assert.equal(restarted.storage.media.get('im_rules')?.tables.get('chats')?.size, 2)
  await restarted.host.dispose()
})

test('per-chat full-context delta includes unaddressed chatter and resets cleanly on onSessionReset', async () => {
  const harness = boot({ freshContextMessages: 2 })
  await harness.receive('历史0', quiet())
  await harness.receive('历史1', quiet())
  await harness.receive('历史2', quiet())
  await harness.receive('@bot 每次发版帮我发一个卡片')
  const { main, session } = await watching(harness, '#4')
  await harness.tasks.describe(session, {
    description: 'release 每次发版卡片生成',
    wantedTopics: ['发版卡片'],
    topicScope: 'chat',
  })

  const routerId = harness.router().sessionId
  const wake1 = all(harness, routerId)
  // Initial wake only backfilled 2 prior messages (`历史1`, `历史2`), skipping `历史0`.
  assert.doesNotMatch(wake1, /历史0/)
  assert.match(wake1, /历史1[\s\S]*历史2[\s\S]*每次发版帮我发一个卡片/)

  // Unaddressed group discussion happens before another @bot request (distinct feature request).
  await harness.receive('群友A：顺便觉得应该支持自定义快捷键', quiet({ sender: { id: 'u2', name: '群友A', self: false } }))
  await harness.receive('群友B：+1 快捷键很好用', quiet({ sender: { id: 'u3', name: '群友B', self: false } }))
  // Ephemeral working stub must NOT pollute router context delta.
  harness.im.store('🔗 查看工作过程', quiet({ sender: { id: 'bot-user', name: 'Bot', isBot: true, self: true } }))
  await harness.receive('@bot 帮我实现群友提的功能')

  const deliveries = harness.im.logs.get(routerId)!
  const wake2Text = deliveries[deliveries.length - 1]!.text
  assert.match(wake2Text, /支持自定义快捷键/)
  assert.match(wake2Text, /帮我实现群友提的功能/)
  assert.doesNotMatch(wake2Text, /查看工作过程/)
  assert.match(wake2Text, /<tasks-delta>[\s\S]*change="new"[\s\S]*release 每次发版卡片生成[\s\S]*发版卡片/)
  assert.ok(main.session.id === routerId)

  // `/clear` resets message & task cursors so next wake backfills freshContextMessages (2) and <tasks-snapshot>.
  const freshRecord = await harness.im.sessions.ensure({
    key: harness.router().key,
    owner: 'dispatch',
    composition: COMPOSITION,
    chat: harness.router().chat,
  })
  await harness.host.onSessionReset(freshRecord)
  await harness.receive('@bot 清空后再来一句')
  const wake3Text = harness.im.logs.get(routerId)!.at(-1)!.text
  assert.match(wake3Text, /帮我实现群友提的功能[\s\S]*清空后再来一句/)
  assert.match(wake3Text, /<tasks-snapshot>[\s\S]*release 每次发版卡片生成/)
})

test('topic-mode Thread Chats naturally isolate router sessions and cursors per Thread Chat', async () => {
  const harness = boot()
  const topicParent = { key: `${BOT}|topic-grp`, bot: BOT, ref: { id: 'topic-grp', type: 'topic' }, source: 'team' }
  const topicA = threadChatOf(topicParent, 'th-A')
  const topicB = threadChatOf(topicParent, 'th-B')
  await harness.receive('topic A quiet', quiet({ chat: topicA }))
  await harness.receive('topic B quiet', quiet({ chat: topicB }))
  await harness.receive('@bot ask A', { chat: topicA })
  await harness.receive('@bot ask B', { chat: topicB })

  const routerA = harness.router(topicA.key)
  const routerB = harness.router(topicB.key)
  assert.equal(routerA.key, `${DISPATCHER_CHAT_PREFIX}${topicA.key}`)
  assert.equal(routerB.key, `${DISPATCHER_CHAT_PREFIX}${topicB.key}`)
  assert.match(all(harness, routerA.sessionId), /topic A quiet[\s\S]*ask A/)
  assert.doesNotMatch(all(harness, routerA.sessionId), /topic B quiet/)
  assert.match(all(harness, routerB.sessionId), /topic B quiet[\s\S]*ask B/)
  assert.doesNotMatch(all(harness, routerB.sessionId), /topic A quiet/)
})

test('invalid composition fails loudly', () => {
  const harness = boot()
  assert.throws(() => new DispatchHost({
    im: harness.im, tasks: harness.tasks, storage: harness.storage, logger: harness.logger,
    config: { ...harness.config, worker: { ...COMPOSITION, cwd: 'relative/path' } },
  }), /absolute cwd/)
})

test('autoThread derives a Thread Chat via im.threadChat (not on DM/threadless platforms) and supports opt-in followThread', async () => {
  const harness = boot({ autoThread: true })
  const request = await harness.receive('open a main-timeline task')
  const rootMsgId = splitKey(request.key).id
  const expectedThreadKey = `${CHAT_KEY}#${rootMsgId}`
  const main = harness.agent(harness.router().sessionId)
  const task = await harness.host.startTask(main, { title: 'AutoThreaded' }, 'call-1')
  assert.deepEqual(harness.tasks.starts[0]?.placement, {
    chat: expectedThreadKey,
    trigger: request,
  })
  assert.equal(harness.im.triggers.get(task.session), request)
  assert.equal(task.chat, expectedThreadKey)
  assert.equal(harness.im.sessions.get(task.session)?.chat, expectedThreadKey)
  // Idempotent replay.
  assert.equal((await harness.host.startTask(main, { title: 'AutoThreaded' }, 'call-1')).id, task.id)
  assert.equal(harness.tasks.starts.length, 1)

  const threadChat = harness.im.chat(expectedThreadKey)!
  assert.equal(threadChat.ref.type, 'thread')
  assert.equal(threadChat.parent, CHAT_KEY)
  assert.equal(threadChat.rootMessage, request.key)

  // By default (followThread not enabled), unaddressed follow-up inside the Thread Chat is ignored.
  const ignoredFollow = await harness.receive('未开启跟贴时的消息', quiet({ chat: threadChat }))
  assert.deepEqual(harness.outcomes.get(ignoredFollow.key), { kind: 'ignored' })

  // Opting into `followThread: true` delivers unaddressed follow-ups inside the Thread Chat directly.
  await harness.tasks.describe(task.session, { followThread: true })
  const follow = await harness.receive('把按钮颜色改绿', quiet({ chat: threadChat }))
  assert.deepEqual(harness.outcomes.get(follow.key), { kind: 'handled', by: 'dispatch', sessions: [task.session] })
  assert.equal(harness.host.deliveryCause(task.session, follow.key)?.kind, 'thread')
  assert.match(all(harness, task.session), /把按钮颜色改绿/)
  assert.doesNotMatch(all(harness, harness.router().sessionId), /把按钮颜色改绿/)

  // `@bot` inside the Thread Chat goes through the Thread Chat router with `<thread-context>`.
  await harness.receive('@bot 顺便帮我查一下别的问题', { chat: threadChat })
  const latestThreadRouterWake = harness.im.logs.get(harness.router(threadChat.key).sessionId)!.at(-1)!.text
  assert.match(latestThreadRouterWake, /<thread-context task="#1" title="AutoThreaded"/)

  // Disabling `followThread` stops Tier-2 automatic unaddressed delivery.
  await harness.tasks.describe(task.session, { followThread: false })
  const afterClose = await harness.receive('无关闲聊', quiet({ chat: threadChat }))
  assert.deepEqual(harness.outcomes.get(afterClose.key), { kind: 'ignored' })
  assert.doesNotMatch(all(harness, task.session), /无关闲聊/)

  // Direct chats and groups of a threadless platform (`qq` is in the default `threadlessPlatforms`) do NOT derive Thread Chats.
  const dm = await harness.receive('@bot dm question', {
    chatKey: `${BOT}|dm1`,
    chat: { key: `${BOT}|dm1`, bot: BOT, ref: { id: 'dm1', type: 'direct' }, source: 'team' },
  })
  const dmTask = await harness.host.startTask(harness.agent(harness.router(`${BOT}|dm1`).sessionId), {
    title: 'DM', messages: [dm.key],
  }, 'dm-1')
  assert.equal(dmTask.chat, `${BOT}|dm1`)
  assert.equal(harness.im.sessions.get(dmTask.session)?.chat, `${BOT}|dm1`)

  const qqBot = 'qq:10001'
  const qqChatKey = `${qqBot}|grp9`
  const qqMsg = await harness.receive('@bot qq question', {
    key: `${qqBot}|qm1`,
    chatKey: qqChatKey,
    chat: { key: qqChatKey, bot: qqBot, ref: { id: 'grp9', type: 'group' }, source: 'team' },
  })
  const qqTask = await harness.host.startTask(harness.agent(harness.router(qqChatKey).sessionId), {
    title: 'QQ', messages: [qqMsg.key],
  }, 'qq-1')
  assert.equal(qqTask.chat, qqChatKey)
  assert.equal(harness.im.sessions.get(qqTask.session)?.chat, qqChatKey)
})

test('explicit QuickJS route rules deliver copies or cut messages from router', async () => {
  const harness = boot({ autoThread: false })
  await harness.receive('watch alice')
  const { main, worker, session } = await watching(harness)
  const routerId = harness.router().sessionId
  assert.deepEqual(await harness.host.addRule(worker, { match: 'im.sender.id === \'user-1\'', mode: 'copy', note: 'Alice asked' }),
    { id: 1, task: 1, match: 'im.sender.id === \'user-1\'', mode: 'copy', note: 'Alice asked' })
  assert.match(all(harness, routerId), /Task #1 \(Watch\) added route rule #1 \(copy\)/)

  const muted = await harness.receive('a muted message', quiet())
  const loud = await harness.receive('a loud message')
  await harness.receive('a stranger speaks', quiet({ sender: { id: 'user-2', name: 'Bob', self: false } }))
  await harness.receive('another chat', quiet({ chatKey: OTHER_KEY }))
  const taskTexts = all(harness, session)
  assert.match(taskTexts, /a muted message/)
  assert.match(taskTexts, /a loud message/)
  assert.doesNotMatch(taskTexts, /a stranger speaks/)
  assert.doesNotMatch(taskTexts, /another chat/)
  assert.deepEqual(harness.outcomes.get(muted.key), { kind: 'handled', by: 'dispatch', sessions: [session] })
  assert.deepEqual(harness.outcomes.get(loud.key), { kind: 'handled', by: 'dispatch', sessions: [routerId, session] })
  assert.equal(harness.im.triggers.get(session), loud)

  assert.equal((await harness.host.updateRule(worker, 1, { mode: 'cut' })).mode, 'cut')
  await harness.receive('a cut message')
  assert.match(all(harness, session), /a cut message/)
  assert.doesNotMatch(all(harness, routerId), /a cut message/)

  await harness.tasks.note(session, 'Watched.')
  const rules = await harness.host.listRules(main)
  assert.equal(rules[0]?.note, 'Alice asked')
})

test('im/resolve-chat policy: router restrictions, Feishu group parent relaxation, topic isolation, and persistent extraChats', async () => {
  const first = boot({ autoThread: true, isolateChats: false })
  const req = await first.receive('@bot 帮我看一下日志')
  const mainRecord = first.router(CHAT_KEY)
  const task = await first.host.startTask(first.agent(mainRecord.sessionId), { title: 'Log Check', messages: ['#1'] }, 't-1')
  const workerRecord = first.im.sessions.get(task.session)!
  const threadChatKey = task.chat
  assert.equal(threadChatKey, `${CHAT_KEY}#${splitKey(req.key).id}`)

  // 1. Router im/resolve-chat gates:
  await assert.rejects(
    first.im.resolveChat({ session: mainRecord, kind: 'output', purpose: 'output' }),
    { name: 'ImError', code: 'access', message: /automatic output/ },
  )
  for (const purpose of ['im_send', 'im_reply', 'im_send_file']) {
    await assert.rejects(
      first.im.resolveChat({ session: mainRecord, kind: 'write', purpose }),
      { name: 'ImError', code: 'access' },
    )
  }
  assert.equal((await first.im.resolveChat({ session: mainRecord, kind: 'write', purpose: 'router_reply' })).key, CHAT_KEY)
  assert.equal((await first.im.resolveChat({ session: mainRecord, kind: 'write', purpose: 'send_sticker' })).key, CHAT_KEY)
  assert.equal((await first.im.resolveChat({ session: mainRecord, kind: 'read', purpose: 'im_history', requested: threadChatKey })).key, threadChatKey)

  await first.receive('@bot check OTHER_KEY', { chatKey: OTHER_KEY })
  await assert.rejects(
    first.im.resolveChat({ session: mainRecord, kind: 'read', purpose: 'im_search', requested: OTHER_KEY }),
    { name: 'ImError', code: 'access' },
  )
  await assert.rejects(
    first.im.resolveChat({ session: mainRecord, kind: 'write', purpose: 'router_reply', requested: OTHER_KEY }),
    { name: 'ImError', code: 'access' },
  )

  // 2. Feishu regular group worker: omitted requested hits Thread Chat; explicit parent regular group allows BOTH read & write.
  assert.equal((await first.im.resolveChat({ session: workerRecord, kind: 'output', purpose: 'output' })).key, threadChatKey)
  assert.equal((await first.im.resolveChat({ session: workerRecord, kind: 'write', purpose: 'im_send' })).key, threadChatKey)
  assert.equal((await first.im.resolveChat({ session: workerRecord, kind: 'read', purpose: 'im_history', requested: CHAT_KEY })).key, CHAT_KEY)
  assert.equal((await first.im.resolveChat({ session: workerRecord, kind: 'write', purpose: 'im_send', requested: 'chat' })).key, CHAT_KEY)
  // Unrouted OTHER_KEY is denied before routing.
  await assert.rejects(
    first.im.resolveChat({ session: workerRecord, kind: 'read', purpose: 'im_history', requested: OTHER_KEY }),
    { name: 'ImError', code: 'access' },
  )

  // 3. Cross-chat routeToTask from a thread inside OTHER_KEY persists extraChats and grants access to that thread AND its regular-group parent OTHER_KEY.
  const otherParent = first.im.chat(OTHER_KEY)!
  const otherThread = threadChatOf(otherParent, 'om_other_root')
  const elsewhere = await first.receive('@bot 跨群追问', { chat: otherThread })
  const otherThreadRouter = first.agent(first.router(otherThread.key).sessionId)
  const routed = await first.host.routeToTask(otherThreadRouter, task.id, [{ message: `#${elsewhere.seq}` }])
  assert.deepEqual(routed.messages, [elsewhere])
  assert.equal(first.im.triggers.get(task.session), elsewhere)
  assert.equal((await first.im.resolveChat({ session: workerRecord, kind: 'write', purpose: 'im_reply', requested: otherThread.key })).key, otherThread.key)
  assert.equal((await first.im.resolveChat({ session: workerRecord, kind: 'read', purpose: 'im_history', requested: OTHER_KEY })).key, OTHER_KEY)

  // 4. Topic-mode worker is STRICTLY isolated to its own Thread Chat (parent 'topic' & other chats denied).
  const topicParent = { key: `${BOT}|topic-grp`, bot: BOT, ref: { id: 'topic-grp', type: 'topic' }, source: 'team' }
  const topicThread = threadChatOf(topicParent, 'om_topic_1')
  const topicMsg = await first.receive('@bot 话题任务', { chat: topicThread })
  const topicTask = await first.host.startTask(
    first.agent(first.router(topicThread.key).sessionId),
    { title: 'Topic Task', messages: [topicMsg.key] },
    'topic-t1',
  )
  const topicWorker = first.im.sessions.get(topicTask.session)!
  assert.equal(topicTask.chat, topicThread.key)
  assert.equal((await first.im.resolveChat({ session: topicWorker, kind: 'write', purpose: 'im_send' })).key, topicThread.key)
  await assert.rejects(
    first.im.resolveChat({ session: topicWorker, kind: 'read', purpose: 'im_history', requested: topicParent.key }),
    { name: 'ImError', code: 'access' },
  )
  await assert.rejects(
    first.im.resolveChat({ session: topicWorker, kind: 'write', purpose: 'im_send', requested: topicParent.key }),
    { name: 'ImError', code: 'access' },
  )
  await assert.rejects(
    first.im.resolveChat({ session: topicWorker, kind: 'read', purpose: 'im_history', requested: OTHER_KEY }),
    { name: 'ImError', code: 'access' },
  )
  await first.host.dispose()

  // 5. Persisted extraChats survives restart!
  const restarted = boot({ autoThread: true, isolateChats: false }, first.storage.media)
  restarted.im.registerChat(first.im.chat(CHAT_KEY)!)
  restarted.im.registerChat(first.im.chat(threadChatKey)!)
  restarted.im.registerChat(otherParent)
  restarted.im.registerChat(otherThread)
  const restoredRouter = await restarted.im.sessions.ensure({
    key: `${DISPATCHER_CHAT_PREFIX}${CHAT_KEY}`,
    owner: 'dispatch',
    composition: COMPOSITION,
    chat: CHAT_KEY,
  })
  const restoredTask = await restarted.tasks.start({
    owner: restoredRouter.sessionId,
    title: 'Log Check',
    brief: 'reloaded',
    placement: { chat: threadChatKey },
  })
  // Match persisted session id key (`im-task:1` === `task.session`).
  assert.equal(restoredTask.session, task.session)
  await restarted.host.whenReady()
  const restoredWorker = restarted.im.sessions.get(restoredTask.session)!
  assert.equal((await restarted.im.resolveChat({ session: restoredWorker, kind: 'write', purpose: 'im_reply', requested: otherThread.key })).key, otherThread.key)
  assert.equal((await restarted.im.resolveChat({ session: restoredWorker, kind: 'read', purpose: 'im_history', requested: OTHER_KEY })).key, OTHER_KEY)
  await restarted.host.dispose()
})

test('configured extraChats grants a group task worker write access to another regular group on startup', async () => {
  // A legacy task worker whose home chat is a regular group (no Thread Chat) cannot reach another group until an
  // operator grants it explicitly, e.g. a scheduled report task created in one group but posted to another.
  const harness = boot({ autoThread: false, isolateChats: false, extraChats: { 'im-task:1': [OTHER_KEY] } })
  await harness.receive('hello', quiet({ chatKey: OTHER_KEY }))
  await harness.receive('@bot 每日看板巡检')
  const mainRecord = harness.router(CHAT_KEY)
  const task = await harness.host.startTask(harness.agent(mainRecord.sessionId), { title: 'Audit', messages: ['#1'] }, 'audit-1')
  const workerRecord = harness.im.sessions.get(task.session)!
  assert.equal(workerRecord.sessionId, 'im-task:1')
  assert.equal(task.chat, CHAT_KEY)
  assert.equal((await harness.im.resolveChat({ session: workerRecord, kind: 'write', purpose: 'im_send_card', requested: CHAT_KEY })).key, CHAT_KEY)
  assert.equal((await harness.im.resolveChat({ session: workerRecord, kind: 'write', purpose: 'im_send_card', requested: OTHER_KEY })).key, OTHER_KEY)
  await harness.host.dispose()

  // isolateChats still wins over the configured grant, and a direct chat stays forbidden.
  const isolated = boot({ autoThread: false, isolateChats: true, extraChats: { 'im-task:1': [OTHER_KEY] } })
  await isolated.receive('hello', quiet({ chatKey: OTHER_KEY }))
  await isolated.receive('@bot 每日看板巡检')
  const isolatedMain = isolated.router(CHAT_KEY)
  const isolatedTask = await isolated.host.startTask(isolated.agent(isolatedMain.sessionId), { title: 'Audit', messages: ['#1'] }, 'audit-1')
  const isolatedWorker = isolated.im.sessions.get(isolatedTask.session)!
  await assert.rejects(
    isolated.im.resolveChat({ session: isolatedWorker, kind: 'write', purpose: 'im_send_card', requested: OTHER_KEY }),
    { name: 'ImError', code: 'access' },
  )
  await isolated.host.dispose()
})

test('5-step router guardrail warns on maxRouterSteps, forces wrap-up at +1, and rejects further steps', async () => {
  const harness = boot({ maxRouterSteps: 5 })
  await harness.receive('@bot hello')
  const routerAgent = harness.agent(harness.router().sessionId)
  const worker = (await watching(harness)).worker
  const baseMsg = { role: 'user' as const, content: [{ type: 'text' as const, text: 'hi' }] }
  const passNext = (): Promise<PreStepDecisionLike> => Promise.resolve({ kind: 'enter', messages: [baseMsg] })

  // Steps 1-4 pass untouched.
  for (let s = 1; s <= 4; s++) {
    const res = await harness.host.beforeStep({ agent: routerAgent, messages: [baseMsg], turn: 1, step: s, signal: signal() }, passNext)
    assert.equal(res.kind, 'enter')
    if (res.kind === 'enter') assert.equal(res.messages.length, 1)
  }

  // Step 5 appends soft warning.
  const step5 = await harness.host.beforeStep({ agent: routerAgent, messages: [baseMsg], turn: 1, step: 5, signal: signal() }, passNext)
  assert.equal(step5.kind, 'enter')
  if (step5.kind === 'enter') {
    assert.equal(step5.messages.length, 2)
    assert.match(String(step5.messages[1]?.content[0]?.text), /第 5\/5 步/)
    // The notice is a real user message: a later `agent/pre-step` listener reads `source.kind` on every message,
    // so a bare `{ role, content }` fails the whole turn.
    assert.equal(typeof step5.messages[1]?.id, 'string')
    assert.equal((step5.messages[1]?.source as { kind?: string } | undefined)?.kind, 'im-dispatch')
  }

  // Step 6 appends hard wrap-up order.
  const step6 = await harness.host.beforeStep({ agent: routerAgent, messages: [baseMsg], turn: 1, step: 6, signal: signal() }, passNext)
  assert.equal(step6.kind, 'enter')
  if (step6.kind === 'enter') {
    assert.match(String(step6.messages[1]?.content[0]?.text), /硬上限 6/)
  }

  // Step 7 rejects to prevent infinite loops.
  const step7 = await harness.host.beforeStep({ agent: routerAgent, messages: [baseMsg], turn: 1, step: 7, signal: signal() }, passNext)
  assert.deepEqual(step7, { kind: 'reject' })

  // A new turn resets step count, and workers are never constrained by router guardrails.
  const turn2 = await harness.host.beforeStep({ agent: routerAgent, messages: [baseMsg], turn: 2, step: 1, signal: signal() }, passNext)
  assert.equal(turn2.kind, 'enter')
  if (turn2.kind === 'enter') assert.equal(turn2.messages.length, 1)

  const workerStep = await harness.host.beforeStep({ agent: worker, messages: [baseMsg], turn: 1, step: 99, signal: signal() }, passNext)
  assert.equal(workerStep.kind, 'enter')
  if (workerStep.kind === 'enter') assert.equal(workerStep.messages.length, 1)
})

test('rules are validated, bounded per task, and report their evaluation failures', async () => {
  const harness = boot({ maxRulesPerTask: 3, ruleTimeoutMs: 500 })
  await harness.receive('watch')
  const { main, worker } = await watching(harness)
  await assert.rejects(harness.host.addRule(worker, { match: 'im.content.includes(', mode: 'copy' }), /does not compile: SyntaxError/)
  await assert.rejects(harness.host.addRule(worker, { match: '  ', mode: 'copy' }), /must not be empty/)
  await assert.rejects(harness.host.addRule(worker, { match: 'x'.repeat(2001), mode: 'copy' }), /exceeds 2000 characters/)
  await assert.rejects(harness.host.addRule(worker, { mode: 'copy', note: 'n'.repeat(2001) }), /note exceeds/)
  await assert.rejects(harness.host.addRule(main, { mode: 'copy' }), /Only a worker of a dispatch task/)
  await harness.host.addRule(worker, { match: 'im.thread_id.length > 0', mode: 'copy' })
  await harness.host.addRule(worker, { match: '(() => { while (true) {} })()', mode: 'cut', note: '   ' })
  await harness.host.addRule(worker, { mode: 'copy' })
  await assert.rejects(harness.host.addRule(worker, { mode: 'copy' }), /already holds 3 route rules/)

  await harness.receive('a message for every rule', quiet())
  const rules = await harness.host.listRules(worker)
  assert.deepEqual(rules.map(rule => [rule.id, rule.errors, rule.lastError?.split(':')[0]]),
    [[1, 1, 'TypeError'], [2, 1, 'InternalError'], [3, undefined, undefined]])
  assert.equal('note' in rules[1]!, false)
  assert.equal(rules[2]?.match, 'true')
  assert.deepEqual(await harness.host.updateRule(worker, 1, { match: 'im.thread_id === null', note: 'Plain messages' }),
    { id: 1, task: 1, match: 'im.thread_id === null', mode: 'copy', note: 'Plain messages' })
  assert.equal((await harness.host.listRules(worker))[0]?.errors, undefined)
  await assert.rejects(harness.host.updateRule(worker, 9, { mode: 'cut' }), /holds no route rule #9/)
})

test('routers oversee every rule across tasks and either side removes one', async () => {
  const harness = boot()
  await harness.receive('watch')
  const { main, worker, session } = await watching(harness)
  await harness.host.addRule(worker, { match: 'im.at_me', mode: 'cut' })
  await harness.host.addRule(worker, { match: 'im.chat.direct', mode: 'copy' })
  assert.deepEqual((await harness.host.listRules(main)).map(rule => rule.id), [1, 2])
  assert.equal((await harness.host.removeRule(main, 1)).id, 1)
  assert.match(all(harness, session), /The router removed your route rule #1 \(cut\) of task #1/)
  assert.equal((await harness.host.removeRule(worker, 2)).id, 2)
  assert.match(all(harness, harness.router().sessionId), /Task #1 \(Watch\) removed its route rule #2/)
  assert.deepEqual(harness.storage.media.get('im_rules')?.global, { nextRule: 3 })
})

test('a committed rule stands when its notice cannot be delivered', async () => {
  const harness = boot()
  await harness.receive('watch')
  const { worker } = await watching(harness)
  harness.im.failDeliver = new Error('offline')
  assert.equal((await harness.host.addRule(worker, { mode: 'copy' })).id, 1)
  const line = harness.logger.lines.find(entry => entry.level === 'error')
  assert.match(line?.format ?? '', /was not delivered/)
  assert.equal(line?.args[0], 'rule #1 added')
})

test('history search scans a chat newest first and continues from a cursor', async () => {
  const harness = boot({ searchPageSize: 2 })
  await harness.receive('first')
  await harness.receive('second', quiet({ sender: { id: 'user-2', name: 'Bob', self: false } }))
  await harness.receive('third', quiet())
  const main = harness.agent(harness.router().sessionId)

  const found = await harness.host.search(main, { match: 'im.sender.id === \'user-1\'', pages: 1 }, signal())
  assert.deepEqual(found.messages.map(message => message.text), ['third'])
  assert.equal(found.scanned, 2)
  assert.equal(found.next, '2')
  const older = await harness.host.search(main, { match: 'true', pages: 1, cursor: '2' }, signal())
  assert.deepEqual(older.messages.map(message => message.text), ['first'])
  assert.equal(older.next, undefined)

  await harness.receive('elsewhere', quiet({ chatKey: OTHER_KEY }))
  // Routers are confined to their own chat (+ child threads) via im/resolve-chat.
  await assert.rejects(
    harness.host.search(main, { match: 'false', pages: 1, chat: 'other' }, signal()),
    { name: 'ImError', code: 'access' },
  )
  const otherRouter = harness.agent(harness.router(OTHER_KEY).sessionId)
  assert.deepEqual(await harness.host.search(otherRouter, { match: 'false', pages: 1, chat: 'other' }, signal()),
    { messages: [], scanned: 1 })
})

test('a caller outside the IM host or outside dispatch is refused', async () => {
  const harness = boot()
  await assert.rejects(harness.host.addRule(undefined as never, { mode: 'copy' }),
    { name: 'ImError', code: 'ownership', message: 'Dispatch tools require a session that the IM host serves.' })
  await harness.im.sessions.ensure({ key: 'stranger', owner: 'nobody', composition: COMPOSITION })
  await assert.rejects(harness.host.listRules(harness.agent('stranger')),
    /Only a router or a dispatch task worker can do this\./)
})

test('each side gets its own guidance, regular-group thread workers advertise parent group chat, and topic/DM workers do not', async () => {
  const harness = boot()
  await harness.receive('first message')
  assert.match(harness.host.prompt(harness.agent(harness.router().sessionId)), /前台 Router 会话/)
  const { worker, session } = await watching(harness)
  const text = harness.host.prompt(worker)
  assert.match(text, /task_describe/)
  assert.match(text, /最多做 2–3 次快速只读查看/)
  assert.match(text, /必须再调用 `task_describe` 覆盖更新/)
  assert.match(text, /output=none/)
  // Feishu regular-group Thread Chat worker clearly states Thread Chat default + parent group `chat: "<parentChatKey>"`.
  const workerChat = harness.tasks.of(session)!.chat
  assert.ok(text.includes(workerChat))
  assert.ok(text.includes(`chat: "${CHAT_KEY}"`))

  // Topic-mode group worker MUST NOT advertise parent group access.
  const topicParent = { key: `${BOT}|topic-p`, bot: BOT, ref: { id: 'topic-p', type: 'topic' }, source: 'team' }
  const topicThread = threadChatOf(topicParent, 'om_t1')
  const topicMsg = await harness.receive('@bot topic work', { chat: topicThread })
  const topicTask = await harness.host.startTask(
    harness.agent(harness.router(topicThread.key).sessionId),
    { title: 'Topic', messages: [topicMsg.key] },
    'prompt-topic',
  )
  const topicText = harness.host.prompt(harness.worker(topicTask.id))
  assert.doesNotMatch(topicText, /在主群公开发言/)
  assert.equal(topicText.includes(`chat: "${topicParent.key}"`), false)

  // DM worker MUST NOT advertise parent group access.
  const dmKey = `${BOT}|dm-prompt`
  const dmMsg = await harness.receive('@bot dm work', {
    chat: { key: dmKey, bot: BOT, ref: { id: 'dm-prompt', type: 'direct' }, source: 'team' },
  })
  const dmTask = await harness.host.startTask(
    harness.agent(harness.router(dmKey).sessionId),
    { title: 'DM', messages: [dmMsg.key] },
    'prompt-dm',
  )
  assert.doesNotMatch(harness.host.prompt(harness.worker(dmTask.id)), /在主群公开发言/)

  await harness.im.sessions.ensure({ key: 'stranger', owner: 'nobody', composition: COMPOSITION })
  assert.equal(harness.host.prompt(harness.agent('stranger')), '')
  assert.equal(harness.host.prompt(), '')

  const custom = boot({ prompts: { main: 'Route only.', worker: 'Subscribe only.' }, workerOutput: 'summary' })
  await custom.receive('first message')
  assert.equal(custom.host.prompt(custom.agent(custom.router().sessionId)), 'Route only.')
  const started = await watching(custom)
  assert.equal(custom.host.prompt(started.worker), 'Subscribe only.')
  assert.equal(custom.im.sessions.get('task:1')?.output, 'summary')

  const streaming = boot({ workerOutput: 'summary' })
  await streaming.receive('first message')
  assert.match(streaming.host.prompt((await watching(streaming)).worker), /自动流式发布/)
})

test('exclusive tasks withhold unauthorized thread messages (both rule & Tier-2), refuse @bot with throttle, and reject routeToTask', async () => {
  const base = boot()
  const sentReplies: Array<{ chat: string; content: unknown; options: unknown }> = []
  let clock = 1_000_000
  const imWithSend = Object.assign(base.im, {
    send: async (chat: string, content: unknown, options: unknown) => {
      sentReplies.push({ chat, content, options })
      return { status: 'confirmed' as const }
    },
  })

  let exclusiveSession = ''
  const auth = {
    isExclusive: (sid: string) => sid === exclusiveSession,
    canInteract: (sid: string, uid: string) => sid !== exclusiveSession || uid === 'user-1',
    aclOf: (sid: string) => sid === exclusiveSession
      ? {
          sessionId: sid,
          exclusive: true,
          owner: { id: 'user-1', name: 'Alice' },
          allowedUsers: [{ id: 'user-1', name: 'Alice', addedAt: 1 }],
          grants: [],
        }
      : undefined,
    operatorUnlock: async () => true,
  }

  const host = new DispatchHost({
    im: imWithSend,
    tasks: base.tasks,
    storage: base.storage,
    logger: base.logger,
    config: base.config,
    auth: () => auth,
    now: () => clock,
  })

  const receive = async (text: string, patch: Parameters<Harness['receive']>[1] = {}) => {
    const message = imWithSend.store(text, patch)
    const outcome = await host.handle({
      message,
      deliver: (target, options) => imWithSend.sessions.deliver(target, {
        ...options,
        id: options.id ?? message.key,
        content: options.content ?? [message],
        trigger: options.trigger ?? message,
      }),
    }, () => Promise.resolve({ kind: 'ignored' }))
    return { message, outcome }
  }

  const groupChat = { key: CHAT_KEY, bot: BOT, ref: { id: 'chat', type: 'group' }, source: 'team' }
  const thrChat = threadChatOf(groupChat, 'thr_1')
  const { message: first } = await receive('owner start', { chat: thrChat })
  const main = base.agent(base.router(thrChat.key).sessionId)
  const task = await host.startTask(main, { title: 'Exclusive task', messages: [first.key] }, 'start-1')
  exclusiveSession = task.session
  const worker = base.worker(task.id)
  const rule = await host.addRule(worker, { match: 'im.root_id === "thr_1"', mode: 'cut' })
  assert.equal((await host.taskOfRule(rule.id))?.id, task.id)

  const dispatcherId = base.router(thrChat.key).sessionId
  const dispatcherCountBefore = imWithSend.texts(dispatcherId).length
  const workerCountBefore = imWithSend.texts(task.session).length

  await receive('owner followup', { chat: thrChat, addressed: false, sender: { id: 'user-1', name: 'Alice', self: false } })
  assert.equal(imWithSend.texts(task.session).length, workerCountBefore + 1)

  const quietBob = await receive('bob chatter', {
    chat: thrChat,
    addressed: false,
    sender: { id: 'user-2', name: 'Bob', self: false },
  })
  assert.deepEqual(quietBob.outcome, { kind: 'handled', by: 'dispatch', sessions: [] })
  assert.equal(imWithSend.texts(task.session).length, workerCountBefore + 1)
  assert.equal(imWithSend.texts(dispatcherId).length, dispatcherCountBefore)
  assert.equal(sentReplies.length, 0)

  const pingBob1 = await receive('@bot help', {
    chat: thrChat,
    addressed: true,
    mentions: { self: true, all: false, users: [] },
    sender: { id: 'user-2', name: 'Bob', self: false },
  })
  assert.deepEqual(pingBob1.outcome, { kind: 'handled', by: 'dispatch', sessions: [] })
  assert.equal(sentReplies.length, 1)

  clock += 16_000
  await receive('@bot help later', {
    chat: thrChat,
    addressed: true,
    mentions: { self: true, all: false, users: [] },
    sender: { id: 'user-2', name: 'Bob', self: false },
  })
  assert.equal(sentReplies.length, 2)

  await assert.rejects(
    host.routeToTask(main, task.id, [{ message: pingBob1.message.key }]),
    { name: 'ImError', code: 'access', message: /exclusive to Alice/ },
  )

  await host.dispose()
})

test('routeToTask filters unauthorized senders and handles ambient/mid-turn wakes while blocking stale replays', async () => {
  const base = boot({ autoThread: false, ambientDebounceMs: 25 })
  const alice = { id: 'user-1', name: 'Alice', self: false }
  const bob = { id: 'user-2', name: 'Bob', self: false }
  const reika = { id: 'user-3', name: 'Reika', self: false }
  let exclusiveSession = ''
  const auth = {
    isExclusive: (sid: string) => sid === exclusiveSession,
    canInteract: (sid: string, uid: string) => sid !== exclusiveSession || uid === alice.id,
    aclOf: (sid: string) => sid === exclusiveSession
      ? {
          sessionId: sid,
          exclusive: true,
          owner: { id: alice.id, name: alice.name },
          allowedUsers: [{ id: alice.id, name: alice.name, addedAt: 1 }],
          grants: [],
        }
      : undefined,
    operatorUnlock: async () => true,
  }
  const host = new DispatchHost({
    im: base.im,
    tasks: base.tasks,
    storage: base.storage,
    logger: base.logger,
    config: base.config,
    auth: () => auth,
  })
  const tools = new FakeTools()
  applyTools(tools, host, base.config)
  const receive = async (text: string, patch: Parameters<Harness['receive']>[1] = {}) => {
    const message = base.im.store(text, patch)
    await host.handle({
      message,
      deliver: (target, options) => base.im.sessions.deliver(target, {
        ...options,
        id: options.id ?? message.key,
        content: options.content ?? [message],
        trigger: options.trigger ?? message,
      }),
    }, () => Promise.resolve({ kind: 'ignored' }))
    return message
  }
  const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

  const startMsg = await receive('@bot 买棉拖鞋', { sender: alice })
  const routerId = base.router(CHAT_KEY).sessionId
  const main = base.agent(routerId)
  const task = await host.startTask(main, { title: 'Buy slippers', messages: [startMsg.key] }, 'start-1')
  exclusiveSession = task.session

  // 1. Mention-only group: Bob's @bot (even if a reaction timer is pending) cannot replay Alice's unaddressed chat.
  const aliceSide = await receive('同意', quiet({ sender: alice }))
  await host.onReaction({
    id: 'rx-1',
    action: 'added',
    emoji: 'THUMBSUP',
    user: bob,
    message: startMsg,
  })
  await receive('@bot 把上面同意转给任务1', { sender: bob })
  assert.match(base.im.texts(routerId).at(-1)!, /exclusive-owner="Alice \(user-1\)"/)
  await assert.rejects(
    host.routeToTask(main, task.id, [{ message: `#${aliceSide.seq}` }]),
    { name: 'ImError', code: 'access', message: /exclusive to Alice/ },
  )

  // 2. Enable ambient auto+proactive: Alice's message followed by Bob's chatter in the same debounce window still routes.
  await host.configureChat(main, { wakeMode: 'auto', replyMode: 'proactive' })
  const aliceSize = await receive('还有42', quiet({ sender: alice }))
  const bobJoke = await receive('把42踩在脚下', quiet({ sender: bob }))
  await wait(50)
  const ambientWake = base.im.texts(routerId).at(-1)!
  assert.match(ambientWake, /route_messages_to_task/)

  const routedAmbient = FakeTools.value(await tools.call('route_messages_to_task', {
    id: task.id,
    messages: [{ message: `#${aliceSize.seq}` }],
  }, main))
  assert.deepEqual((routedAmbient.messages as Array<{ seq: number }>).map(m => m.seq), [aliceSize.seq])
  assert.equal(routedAmbient.skipped, undefined)
  assert.equal((routedAmbient.task as { exclusiveOwner?: string }).exclusiveOwner, 'Alice (user-1)')

  // 3. Mixed batch with Reika + Alice: Reika is filtered out (no error, no retry) and Alice's messages are delivered.
  const reikaMsg = await receive('脚这么小？', quiet({ sender: reika }))
  const aliceMeasure = await receive('现场量一下', quiet({ sender: alice }))
  await wait(50)
  const routedMixed = FakeTools.value(await tools.call('route_messages_to_task', {
    id: task.id,
    messages: [
      { message: `#${reikaMsg.seq}` },
      { message: `#${aliceMeasure.seq}` },
    ],
  }, main))
  assert.deepEqual((routedMixed.messages as Array<{ seq: number }>).map(m => m.seq), [aliceMeasure.seq])
  assert.deepEqual(routedMixed.skipped, [
    { seq: reikaMsg.seq, from: 'Reika', reason: 'unauthorized sender' },
  ])
  const workerTranscript = all(base, task.session)
  assert.doesNotMatch(workerTranscript, /脚这么小/)
  assert.match(workerTranscript, /现场量一下/)

  // 4. All-unauthorized batch (including from another chat) still rejects without adding extraChats.
  await assert.rejects(
    host.routeToTask(main, task.id, [{ message: `#${bobJoke.seq}` }]),
    { name: 'ImError', code: 'access', message: /exclusive to Alice/ },
  )
  const otherBob = await receive('@bot 跨群起哄', { chatKey: OTHER_KEY, sender: bob })
  const otherMain = base.agent(base.router(OTHER_KEY).sessionId)
  await assert.rejects(
    host.routeToTask(otherMain, task.id, [{ message: `#${otherBob.seq}` }]),
    { name: 'ImError', code: 'access', message: /exclusive to Alice/ },
  )
  assert.equal(base.storage.media.get('im_rules')?.tables.get('task_chats')?.get(task.session), undefined)

  // 5. Pending ambient timer interrupted by Bob's @bot: Alice's pending ambient message still routes, Bob's is skipped.
  const alicePending = await receive('咖啡 38-39吧', quiet({ sender: alice }))
  const bobInterrupt = await receive('@bot 买最贵的', { sender: bob })
  const routedInterrupted = await host.routeToTask(main, task.id, [
    { message: `#${aliceSide.seq}` },
    { message: `#${alicePending.seq}` },
    { message: `#${bobInterrupt.seq}` },
  ])
  assert.deepEqual(routedInterrupted.messages.map(m => m.seq), [alicePending.seq])
  assert.deepEqual(routedInterrupted.skipped, [
    { seq: bobInterrupt.seq, from: 'Bob', reason: 'unauthorized sender' },
    { seq: aliceSide.seq, from: 'Alice', reason: 'outside current wake' },
  ])

  // 6. Mid-turn direct wake from Bob keeps Alice's current-turn direct message routable, and resets step budget;
  // once the turn ends, Bob cannot replay Alice's older message.
  const aliceDirect = await receive('@bot 换发货快的', { sender: alice })
  const directWakeText = base.im.texts(routerId).at(-1)!
  host.onSessionEvent({ id: routerId }, { type: 'turn/start', data: { turn: 10 } })
  const pass = (messages: PreStepDecisionLike extends never ? never : Array<{ role: 'user'; content: Array<{ type: 'text'; text: string }> }>) =>
    (): Promise<PreStepDecisionLike> => Promise.resolve({ kind: 'enter', messages })
  for (let s = 1; s <= 5; s++) {
    const msgs = s === 1
      ? [{ role: 'user' as const, content: [{ type: 'text' as const, text: directWakeText }] }]
      : [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'tool result' }] }]
    await host.beforeStep({ agent: main, messages: msgs, turn: 10, step: s, signal: signal() }, pass(msgs))
  }
  await receive('@bot 买一块金属钨', { sender: bob })
  const bobWakeMsgs = [{ role: 'user' as const, content: [{ type: 'text' as const, text: base.im.texts(routerId).at(-1)! }] }]
  const afterReset = await host.beforeStep({ agent: main, messages: bobWakeMsgs, turn: 10, step: 6, signal: signal() }, pass(bobWakeMsgs))
  assert.equal(afterReset.kind, 'enter')
  if (afterReset.kind === 'enter') assert.equal(afterReset.messages.length, 1)

  const routedMidTurn = await host.routeToTask(main, task.id, [{ message: `#${aliceDirect.seq}` }])
  assert.deepEqual(routedMidTurn.messages.map(m => m.seq), [aliceDirect.seq])

  host.onSessionEvent({ id: routerId }, { type: 'turn/end', data: { turn: 10 } })
  await receive('@bot 重放上一轮的换发货快的', { sender: bob })
  await assert.rejects(
    host.routeToTask(main, task.id, [{ message: `#${aliceDirect.seq}` }]),
    { name: 'ImError', code: 'access', message: /exclusive to Alice/ },
  )

  await host.dispose()
})

test('per-router incremental task delta only sends new or updated tasks across chats and survives restarts', async () => {
  const first = boot()
  await first.receive('@bot 先建一个本群任务')
  const routerA = first.agent(first.router(CHAT_KEY).sessionId)
  const task1 = await first.host.startTask(routerA, { title: '本群初始任务' }, 't1')

  // Subsequent wake on Chat A sees Task #1 once as <tasks-delta change="new">.
  await first.receive('@bot 本群再问一句')
  const wakeA2 = first.im.logs.get(routerA.session.id)!.at(-1)!.text
  assert.match(wakeA2, /<tasks-delta>[\s\S]*id="#1" change="new" title="本群初始任务"/)
  assert.doesNotMatch(wakeA2, /<tasks-snapshot>/)

  // With no new or updated tasks, Wake 3 on Chat A emits neither <tasks-snapshot> nor <tasks-delta>.
  await first.receive('@bot 没有新任务的时候再问一句')
  const wakeA3 = first.im.logs.get(routerA.session.id)!.at(-1)!.text
  assert.doesNotMatch(wakeA3, /<tasks-snapshot>|<tasks-delta>/)

  // Meanwhile Chat B starts Task #2 (even with empty wantedTopics) and Task #1 gets updated.
  await first.receive('@bot B 群也起一个任务', { chatKey: OTHER_KEY })
  const routerB = first.agent(first.router(OTHER_KEY).sessionId)
  const task2 = await first.host.startTask(routerB, { title: 'B 群跨群新任务' }, 't2')
  await first.tasks.describe(task2.session, { description: 'B 群任务详情', wantedTopics: [] })
  await first.tasks.note(task1.session, '本群任务刚刚更新了进度')

  // Chat A wakes up later (e.g. 30 minutes later): receives ONLY Task #2 (new) and Task #1 (updated).
  await first.receive('@bot 30 分钟后回来问一句')
  const wakeA4 = first.im.logs.get(routerA.session.id)!.at(-1)!.text
  assert.match(wakeA4, /<tasks-delta>[\s\S]*id="#2" change="new" title="B 群跨群新任务"/)
  assert.match(wakeA4, /id="#1" change="updated" title="本群初始任务"[\s\S]*本群任务刚刚更新了进度/)

  // And after that, repeating without changes emits no task block again.
  await first.receive('@bot 紧接着再问一句')
  const wakeA5 = first.im.logs.get(routerA.session.id)!.at(-1)!.text
  assert.doesNotMatch(wakeA5, /<tasks-snapshot>|<tasks-delta>/)
  await first.host.dispose()

  // Persisted deliveredTasks survives restart without re-sending <tasks-snapshot>.
  const restarted = boot({}, first.storage.media)
  await restarted.receive('@bot 重启后再问一句')
  const postRestartWake = restarted.im.logs.get(restarted.router(CHAT_KEY).sessionId)!.at(-1)!.text
  assert.doesNotMatch(postRestartWake, /<tasks-snapshot>/)

  const chatRecord = restarted.storage.media.get('im_rules')!.tables.get('chats')!.get(CHAT_KEY) as {
    deliveredTasks?: Record<string, number>
  }
  assert.equal(typeof chatRecord.deliveredTasks?.['1'], 'number')
  assert.equal(typeof chatRecord.deliveredTasks?.['2'], 'number')

  const restartedRouterB = restarted.agent(restarted.router(OTHER_KEY).sessionId)
  const storedTask = await restarted.tasks.start({
    owner: restartedRouterB.session.id,
    title: '重启后的新增任务',
  })
  assert.equal(storedTask.id, 1)
  await restarted.host.dispose()
})

test('wakeMode and replyMode separate debounced ambient router wakes from proactive chat replies', async () => {
  let clock = 20_000_000
  const base = boot({ ambientDebounceMs: 15, maxAutoRepliesPerHour: 2 })
  const host = new DispatchHost({
    im: base.im,
    tasks: base.tasks,
    storage: base.storage,
    logger: base.logger,
    config: base.config,
    now: () => clock,
  })
  base.im.onResolveChat((req, next) => host.resolveChat(req, next))
  const receive = async (text: string, patch: Parameters<Harness['receive']>[1] = {}) => {
    const message = base.im.store(text, patch)
    const outcome = await host.handle({
      message,
      deliver: (target, options) => base.im.sessions.deliver(target, {
        ...options,
        id: options.id ?? message.key,
        content: options.content ?? [message],
        trigger: options.trigger ?? message,
      }),
    }, () => Promise.resolve({ kind: 'ignored' }))
    return { message, outcome }
  }

  // Default mention mode ignores unaddressed chatter completely.
  const quietDefault = await receive('随便聊聊', quiet())
  assert.deepEqual(quietDefault.outcome, { kind: 'ignored' })

  // Direct mention establishes router; configure silent watch mode (`mention_only` reply).
  const initialDirect = await receive('@bot 帮忙盯住支付网关 502 告警')
  const main = base.agent(base.router().sessionId)
  const routerId = base.router().sessionId
  await host.configureChat(main, {
    wakeMode: 'watch',
    replyMode: 'mention_only',
    watchTopics: ['支付网关 502 告警'],
    watchNote: '出现 502 告警时后台建任务排查，不要闲聊回复',
  })

  // Burst unaddressed messages coalesce into ONE debounced ambient wake.
  const b1 = await receive('今天天气真好', quiet())
  const b2 = await receive('【监控告警】支付网关 502 告警 instance=gw-03', quiet({ sender: { id: 'alert-bot', name: '告警机器人', isBot: true, self: false } }))
  assert.deepEqual(b1.outcome, { kind: 'handled', by: 'dispatch', sessions: [] })
  assert.deepEqual(b2.outcome, { kind: 'handled', by: 'dispatch', sessions: [] })
  const countBeforeAmbient = base.im.logs.get(routerId)!.length
  await new Promise(resolve => setTimeout(resolve, 40))
  const logsAfterAmbient = base.im.logs.get(routerId)!
  assert.equal(logsAfterAmbient.length, countBeforeAmbient + 1)
  const ambientText = logsAfterAmbient.at(-1)!.text
  assert.match(ambientText, /trigger="ambient" wake-mode="watch" reply-mode="mention_only"/)
  assert.match(ambientText, /<watch-topics>支付网关 502 告警<\/watch-topics>/)
  assert.match(ambientText, /<ambient-notice>[\s\S]*禁止在此模式下调用 router_reply/)
  assert.match(ambientText, /今天天气真好[\s\S]*支付网关 502 告警/)

  // `routerReply` is hard-blocked in ambient + mention_only, while `startTask` succeeds using ambient message (not old @bot trigger).
  await assert.rejects(
    host.routerReply(main, { text: '收到告警' }, 'r-block'),
    { name: 'ImError', code: 'access', message: /mention_only/ },
  )
  const spawned = await host.startTask(main, { title: '排查支付网关 502' }, 'ambient-spawn')
  assert.equal(base.tasks.starts.at(-1)?.placement?.trigger?.key, b2.message.key)
  assert.notEqual(base.tasks.starts.at(-1)?.placement?.trigger?.key, initialDirect.message.key)
  assert.equal(spawned.id, 1)

  // `wakeMode: 'mention'` cancels pending ambient timer and ignores future unaddressed chatter even with watchTopics intact.
  await receive('又来一条消息', quiet())
  await host.configureChat(main, { wakeMode: 'mention' })
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(base.im.logs.get(routerId)!.length, countBeforeAmbient + 1)
  const mentionOnlyIgnored = await receive('不被唤醒的消息', quiet())
  assert.deepEqual(mentionOnlyIgnored.outcome, { kind: 'ignored' })

  // `wakeMode: 'watch'` + `replyMode: 'proactive'` (even with empty watchTopics!) ALSO wakes ambiently so topic auto-reply works.
  await host.configureChat(main, { wakeMode: 'watch', replyMode: 'proactive', watchTopics: [], replyPolicy: '有人聊到 SQL 慢查询时简要补充' })
  await receive('感觉这个 SQL 慢查询有索引问题', quiet())
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(base.im.logs.get(routerId)!.length, countBeforeAmbient + 2)
  const proactiveText = base.im.logs.get(routerId)!.at(-1)!.text
  assert.match(proactiveText, /<ambient-notice>[\s\S]*默认保持沉默/)
  assert.doesNotMatch(proactiveText, /简单闲聊/)
  assert.equal((await host.routerReply(main, { text: '可以 EXPLAIN 看看走没走联合索引' }, 'p1')).status, 'confirmed')

  // Switching to `wakeMode: 'auto'` keeps proactive cap intact (`maxAutoRepliesPerHour: 2`).
  await host.configureChat(main, { wakeMode: 'auto', replyMode: 'proactive' })
  await receive('慢查询阈值一般配多少', quiet())
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal((await host.routerReply(main, { text: '也可以看下慢查询日志阈值' }, 'p2')).status, 'confirmed')
  await assert.rejects(
    host.routerReply(main, { text: '第三条超限' }, 'p3'),
    { name: 'ImError', code: 'capacity', message: /2 次\/小时/ },
  )

  // Own self messages arriving alone never loop ambient wakes, even in `auto` mode.
  const countBeforeSelf = base.im.logs.get(routerId)!.length
  const selfIgnored = await receive('机器人自己的播报', quiet({ sender: { id: 'bot-user', name: 'Bot', isBot: true, self: true } }))
  assert.deepEqual(selfIgnored.outcome, { kind: 'ignored' })
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(base.im.logs.get(routerId)!.length, countBeforeSelf)

  await host.dispose()
})

test('maxAutoRepliesPerHour: 0 removes the hourly proactive cap and continuous ambient chatter hits the max-wait cap', async () => {
  const base = boot({ ambientDebounceMs: 25, maxAutoRepliesPerHour: 0 })
  const host = new DispatchHost({
    im: base.im,
    tasks: base.tasks,
    storage: base.storage,
    logger: base.logger,
    config: base.config,
  })
  base.im.onResolveChat((req, next) => host.resolveChat(req, next))
  const receive = async (text: string, patch?: Parameters<typeof base.im.store>[1]) => {
    const message = base.im.store(text, patch)
    const outcome = await host.handle({
      message,
      deliver: (target, options) => base.im.sessions.deliver(target, {
        ...options,
        id: options.id ?? message.key,
        content: options.content ?? [message],
        trigger: options.trigger ?? message,
      }),
    }, () => Promise.resolve({ kind: 'ignored' }))
    return { message, outcome }
  }

  await receive('hello')
  const routerId = base.im.sessions.get(`${DISPATCHER_CHAT_PREFIX}${CHAT_KEY}`)!.sessionId
  const main = base.agent(routerId)
  await host.configureChat(main, { wakeMode: 'auto', replyMode: 'proactive' })
  const before = base.im.logs.get(routerId)!.length

  // Send messages every 10ms (< 25ms debounce) for 80ms; max-wait (2 * 25ms = 50ms) must prevent starvation.
  for (let i = 0; i < 6; i++) {
    await receive(`burst ${i}`, quiet())
    await new Promise(resolve => setTimeout(resolve, 12))
  }
  await new Promise(resolve => setTimeout(resolve, 40))
  const logs = base.im.logs.get(routerId)!
  assert.ok(logs.length > before, 'expected max-wait cap to wake router during continuous chatter')
  const latestNotice = logs.at(-1)!.text
  assert.doesNotMatch(latestNotice, /上限 0 次\/小时/)

  // Unlimited proactive replies: multiple calls succeed without hourly rejection.
  for (let i = 1; i <= 4; i++) {
    const res = await host.routerReply(main, { text: `主动回复 ${i}` }, `u-${i}`)
    assert.equal(res.status, 'confirmed')
  }

  await host.dispose()
})

test('direct/private chat tasks never leak to groups, and isolateChats: true isolates groups from each other', async () => {
  // 1. Default (`isolateChats: false`): DM tasks MUST still never leak into a group router.
  const dmKey = `${BOT}|user:owner-1`
  const base = boot({ isolateChats: false })
  await base.receive('@bot 群里先聊一句')
  const groupRouter = base.agent(base.router(CHAT_KEY).sessionId)

  await base.receive('帮我看个私聊作业链接', {
    chatKey: dmKey,
    chat: { key: dmKey, bot: BOT, ref: { id: 'user:owner-1', type: 'direct' }, source: 'qq' },
    addressed: true,
  })
  const dmRouter = base.agent(base.router(dmKey).sessionId)
  const dmTask = await base.host.startTask(dmRouter, { title: '私聊作业提交表单' }, 'dm-task-1')
  await base.tasks.describe(dmTask.session, { description: '私人实验报告与学号信息', wantedTopics: ['实验报告'], topicScope: 'all' })
  const dmWorker = base.worker(dmTask.id)
  const dmRule = await base.host.addRule(dmWorker, { match: 'true', mode: 'copy', note: 'dm rule' })

  // Group router wake must NOT receive <tasks-delta> or <tasks-snapshot> for the DM task.
  await base.receive('@bot 群里再问一句')
  const groupWake = base.im.logs.get(groupRouter.session.id)!.at(-1)!.text
  assert.doesNotMatch(groupWake, /私聊作业提交表单|私人实验报告/)

  // Group router tools must NOT see or touch the DM task, its rules, or DM history.
  assert.equal((await base.host.listTasks(groupRouter)).some(t => t.id === dmTask.id), false)
  assert.equal((await base.host.listRules(groupRouter)).some(r => r.id === dmRule.id), false)
  await assert.rejects(
    base.host.steerTask(groupRouter, dmTask.id, '跨群偷看', undefined, 's-block'),
    { name: 'ImError', code: 'access' },
  )
  await assert.rejects(
    base.host.removeRule(groupRouter, dmRule.id),
    { name: 'ImError', code: 'access' },
  )
  await assert.rejects(
    base.host.search(groupRouter, { match: 'true', chat: dmKey, pages: 1 }, new AbortController().signal),
    { name: 'ImError', code: 'access' },
  )

  // DM worker cannot resolve group chat, and group worker cannot resolve DM chat.
  const groupTask = await base.host.startTask(groupRouter, { title: '群任务' }, 'g-task-1')
  const groupWorkerRecord = base.im.sessions.get(groupTask.session)!
  const dmWorkerRecord = base.im.sessions.get(dmTask.session)!
  await assert.rejects(
    base.im.resolveChat({ session: dmWorkerRecord, kind: 'read', purpose: 'im_history', requested: CHAT_KEY }),
    { name: 'ImError', code: 'access' },
  )
  await assert.rejects(
    base.im.resolveChat({ session: groupWorkerRecord, kind: 'read', purpose: 'im_history', requested: dmKey }),
    { name: 'ImError', code: 'access' },
  )

  // DM router itself STILL sees its own task.
  assert.equal((await base.host.listTasks(dmRouter)).some(t => t.id === dmTask.id), true)
  await base.host.dispose()

  // 2. Strict isolation (`isolateChats: true`): Group B tasks NEVER leak into Group A,
  // while Group A's own Thread Chat worker can still access its enclosing regular group CHAT_KEY.
  const strict = boot({ isolateChats: true })
  await strict.receive('@bot A 群打个招呼')
  const routerA = strict.agent(strict.router(CHAT_KEY).sessionId)
  const taskA = await strict.host.startTask(routerA, { title: 'A 群任务' }, 'a-task-1')
  await strict.receive('@bot B 群起一个任务', { chatKey: OTHER_KEY })
  const routerB = strict.agent(strict.router(OTHER_KEY).sessionId)
  const taskB = await strict.host.startTask(routerB, { title: 'B 群内部任务' }, 'b-task-1')
  await strict.tasks.describe(taskB.session, { description: 'B 群私密信息', wantedTopics: ['机密'], topicScope: 'all' })

  await strict.receive('@bot A 群再次唤醒')
  const wakeA = strict.im.logs.get(routerA.session.id)!.at(-1)!.text
  assert.doesNotMatch(wakeA, /B 群内部任务|B 群私密信息/)
  assert.equal((await strict.host.listTasks(routerA)).some(t => t.id === taskA.id), true)
  assert.equal((await strict.host.listTasks(routerA)).some(t => t.id === taskB.id), false)
  // Group A worker may access its own regular group CHAT_KEY, but NEVER Group B OTHER_KEY.
  const strictWorkerA = strict.im.sessions.get(taskA.session)!
  assert.equal((await strict.im.resolveChat({ session: strictWorkerA, kind: 'write', purpose: 'im_send', requested: CHAT_KEY })).key, CHAT_KEY)
  await assert.rejects(
    strict.im.resolveChat({ session: strictWorkerA, kind: 'read', purpose: 'im_history', requested: OTHER_KEY }),
    { name: 'ImError', code: 'access' },
  )
  await assert.rejects(
    strict.host.steerTask(routerA, taskB.id, '跨群干预', undefined, 'sb-block'),
    { name: 'ImError', code: 'access' },
  )
  await assert.rejects(
    strict.host.search(routerA, { match: 'true', chat: OTHER_KEY, pages: 1 }, new AbortController().signal),
    { name: 'ImError', code: 'access' },
  )
  await strict.host.dispose()
})

test('a thread follow-up the bot was not addressed in reaches the worker marked as overheard', async () => {
  const harness = boot({ autoThread: true })
  await harness.receive('@bot 盯一下这个告警')
  const main = harness.agent(harness.router().sessionId)
  const task = await harness.host.startTask(main, { title: 'Overhear' }, 'overhear-1')
  await harness.tasks.describe(task.session, { followThread: true })

  const threadChat = harness.im.chat(task.chat)!
  const chatter = await harness.receive('@运维机器人 你直接去集群里看看', quiet({
    chat: threadChat,
    mentions: { self: false, all: false, users: [{ id: 'ou_sre', name: '运维机器人' }] },
  }))
  assert.equal(harness.host.deliveryCause(task.session, chatter.key)?.kind, 'thread')
  const followUp = harness.im.texts(task.session).at(-1)!
  assert.match(followUp, /<im-thread-followup chat="[^"]+" message="#\d+" mentioned="运维机器人">/)
  assert.match(followUp, /这条消息没有 @ 你，也不是对你的回复（它 @ 的是 运维机器人）/)
  assert.match(followUp, /你直接去集群里看看/)

  // A message handed over on purpose is the task's work, so it carries no overheard marker.
  const directed = await harness.receive('这台机器重启一下', quiet())
  const directedTask = await harness.host.startTask(main, { title: 'Directed', messages: [`#${directed.seq}`] }, 'directed-1')
  assert.doesNotMatch(all(harness, directedTask.session), /<im-thread-followup/)
})

test('direct router wakes include <direct-notice> and turn-stopping nudges once when no outward tool was called', async () => {
  const harness = boot({ ambientDebounceMs: 15 })
  await harness.receive('@bot 在吗')
  const routerId = harness.router().sessionId
  const wakeText = harness.im.texts(routerId).at(-1)!
  assert.match(wakeText, /<direct-notice>[\s\S]*router_reply/)

  const steered: Array<{ text: string; summary?: string }> = []
  const routerAgent = {
    session: { id: routerId },
    steer(msg: { content: Array<{ type: string; text?: string }>; source?: unknown }) {
      const text = msg.content.map(b => b.text ?? '').join('\n')
      const summary = (msg.source as { summary?: string } | undefined)?.summary
      steered.push({ text, summary })
    },
  }
  const signal = new AbortController().signal
  const stepEnter = (messages: Array<{ role: 'user'; content: Array<{ type: 'text'; text: string }>; source?: unknown }>, turn: number, step: number) =>
    harness.host.beforeStep(
      { agent: routerAgent, messages, turn, step, signal },
      () => Promise.resolve({ kind: 'enter' as const, messages }),
    )

  // Turn 1: direct wake stops without any outward tool -> steered ONCE.
  await stepEnter([{ role: 'user', content: [{ type: 'text', text: wakeText }] }], 1, 1)
  harness.host.onTurnStopping({ agent: routerAgent, turn: 1, signal })
  assert.equal(steered.length, 1)
  assert.match(steered[0]!.text, /纯文本输出不会发给用户/)
  // Step 2 receives our own guardrail notice; if the router intentionally stays silent, it must NOT loop.
  await stepEnter([{
    role: 'user',
    content: [{ type: 'text', text: steered[0]!.text }],
    source: { kind: 'im-dispatch', form: 'notice' },
  }], 1, 2)
  harness.host.onTurnStopping({ agent: routerAgent, turn: 1, signal })
  assert.equal(steered.length, 1)

  // Turn 2: direct wake that calls router_reply -> never steered.
  await stepEnter([{ role: 'user', content: [{ type: 'text', text: wakeText }] }], 2, 1)
  await harness.host.routerReply(routerAgent, { text: '在呢' }, 'reply-1')
  harness.host.onTurnStopping({ agent: routerAgent, turn: 2, signal })
  assert.equal(steered.length, 1)

  // Turn 3: direct wake that calls external send_sticker -> session/event marks acted, never steered.
  await stepEnter([{ role: 'user', content: [{ type: 'text', text: wakeText }] }], 3, 1)
  harness.host.onSessionEvent({ id: routerId }, {
    type: 'tool/call',
    data: { turn: 3, step: 1, name: 'send_sticker', callId: 'call-stk-1' },
  })
  harness.host.onSessionEvent({ id: routerId }, {
    type: 'tool/result',
    data: { turn: 3, step: 1, message: { isError: false, source: { callId: 'call-stk-1' } } },
  })
  harness.host.onTurnStopping({ agent: routerAgent, turn: 3, signal })
  assert.equal(steered.length, 1)

  // Turn 4: ambient wake stops silently -> never steered.
  await harness.host.configureChat(routerAgent, { wakeMode: 'auto', replyMode: 'proactive' })
  await harness.receive('闲聊一句', quiet())
  await new Promise(resolve => setTimeout(resolve, 40))
  const ambientText = harness.im.texts(routerId).at(-1)!
  assert.match(ambientText, /<ambient-notice>/)
  await stepEnter([{ role: 'user', content: [{ type: 'text', text: ambientText }] }], 4, 1)
  harness.host.onTurnStopping({ agent: routerAgent, turn: 4, signal })
  assert.equal(steered.length, 1)

  await harness.host.dispose()
})

test('backfills missing default chat on legacy router sessions on startup and on inbound delivery', async () => {
  const harness = boot()
  await harness.receive('hello')
  const routerKey = harness.router().key
  const chatKey = harness.router().chat!
  assert.ok(chatKey)

  // Simulate a pre-migration router record loaded without `chat`.
  await harness.im.sessions.setChat!(routerKey, undefined)
  assert.equal(harness.im.sessions.get(routerKey)?.chat, undefined)

  // Inbound message heals it immediately via learn().
  await harness.receive('wake again')
  assert.equal(harness.im.sessions.get(routerKey)?.chat, chatKey)

  // Clear again and simulate a cold restart: load() backfills it before handling traffic.
  await harness.im.sessions.setChat!(routerKey, undefined)
  assert.equal(harness.im.sessions.get(routerKey)?.chat, undefined)
  await harness.host.dispose()
  const restarted = new DispatchHost({
    im: harness.im,
    tasks: harness.tasks,
    storage: harness.storage,
    logger: harness.logger,
    config: harness.config,
  })
  await restarted.whenReady()
  assert.equal(harness.im.sessions.get(routerKey)?.chat, chatKey)
  await restarted.dispose()
})

test('route_messages_to_task derives a per-trigger reply thread, keeps follow-ups linked, persists across restarts, and isolates Tier-1 route rules', async () => {
  const first = boot({ autoThread: true, isolateChats: true })
  const msg1 = await first.receive('@bot 68 端口被占用最新版修了没有')
  const mainRouter = first.agent(first.router(CHAT_KEY).sessionId)
  const task = await first.host.startTask(mainRouter, { title: 'Port 68 DNS', messages: ['#1'] }, 'p68-1')
  const workerRecord = first.im.sessions.get(task.session)!
  const thread1Key = `${CHAT_KEY}#${splitKey(msg1.key).id}`
  assert.equal(task.chat, thread1Key)

  // A new top-level question on the same main timeline is routed to existing task #1.
  const msg2 = await first.receive('@bot macOS 内网 DNS 68 端口冲突详情')
  const thread2Key = `${CHAT_KEY}#${splitKey(msg2.key).id}`
  const routed = await first.host.routeToTask(mainRouter, task.id, [{ message: `#${msg2.seq}` }])
  assert.deepEqual(routed.messages, [msg2])

  const workerLog = first.im.logs.get(task.session)!
  const routedEntry = workerLog.at(-1)!
  assert.equal(routedEntry.delivery.mode, 'followup')
  assert.match(routedEntry.text, new RegExp(`<im-routed from-chat="${CHAT_KEY.replace('|', '\\|')}" reply-chat="${thread2Key.replace('|', '\\|')}"`))

  // Output and default writes for this turn resolve to the new thread anchored on msg2, NOT thread1!
  const thread2 = first.im.chat(thread2Key)!
  assert.equal(thread2.ref.type, 'thread')
  assert.equal(thread2.parent, CHAT_KEY)
  assert.equal(thread2.rootMessage, msg2.key)
  assert.equal((await first.im.resolveChat({ session: workerRecord, kind: 'output', purpose: 'output', trigger: msg2 })).key, thread2Key)
  assert.equal((await first.im.resolveChat({ session: workerRecord, kind: 'write', purpose: 'im_send', trigger: msg2 })).key, thread2Key)
  // Explicit access to the sibling thread stays allowed even under `isolateChats: true`.
  assert.equal((await first.im.resolveChat({ session: workerRecord, kind: 'read', purpose: 'im_history', requested: thread2Key })).key, thread2Key)
  // Original trigger still resolves to thread1.
  assert.equal((await first.im.resolveChat({ session: workerRecord, kind: 'output', purpose: 'output', trigger: msg1 })).key, thread1Key)

  // Follow-ups inside the newly derived thread2 carry `<thread-context task="#1">` for the router and support `followThread: true`.
  await first.receive('@bot 这个什么时候发版', { chat: thread2 })
  const thread2RouterWake = first.im.logs.get(first.router(thread2Key).sessionId)!.at(-1)!.text
  assert.match(thread2RouterWake, /<thread-context task="#1" title="Port 68 DNS"/)
  await first.tasks.describe(task.session, { followThread: true })
  const unaddressedInThread2 = await first.receive('补充一下我用的是 1.0.18', quiet({ chat: thread2 }))
  assert.deepEqual(first.outcomes.get(unaddressedInThread2.key), { kind: 'handled', by: 'dispatch', sessions: [task.session] })
  assert.equal(
    (await first.im.resolveChat({ session: workerRecord, kind: 'output', purpose: 'output', trigger: unaddressedInThread2 })).key,
    thread2Key,
  )

  // Tier-1 add_route_rule matches on the main timeline MUST still publish to home thread1 (never hijack into new main-timeline threads).
  await first.host.addRule(first.worker(task.id), { match: 'im.content.includes("ALERT68")', mode: 'copy', note: 'watch alerts' })
  const alertMsg = await first.receive('ALERT68 告警通知', quiet())
  assert.equal(first.host.deliveryCause(task.session, alertMsg.key)?.kind, 'rule')
  assert.equal(
    (await first.im.resolveChat({ session: workerRecord, kind: 'output', purpose: 'output', trigger: alertMsg })).key,
    thread1Key,
  )

  await first.host.dispose()

  // Cold restart: even without in-memory `routedReplyChats` or `deliveries`, persisted `extraChats` keeps msg2 bound to thread2 and alertMsg on thread1.
  const restarted = boot({ autoThread: true, isolateChats: true }, first.storage.media)
  restarted.im.registerChat(first.im.chat(CHAT_KEY)!)
  restarted.im.registerChat(first.im.chat(thread1Key)!)
  restarted.im.registerChat(thread2)
  const restoredRouter = await restarted.im.sessions.ensure({
    key: `${DISPATCHER_CHAT_PREFIX}${CHAT_KEY}`,
    owner: 'dispatch',
    composition: COMPOSITION,
    chat: CHAT_KEY,
  })
  const restoredTask = await restarted.tasks.start({
    owner: restoredRouter.sessionId,
    title: 'Port 68 DNS',
    brief: 'reloaded',
    placement: { chat: thread1Key },
  })
  assert.equal(restoredTask.session, task.session)
  await restarted.host.whenReady()
  const restoredWorker = restarted.im.sessions.get(restoredTask.session)!
  assert.equal(
    (await restarted.im.resolveChat({ session: restoredWorker, kind: 'output', purpose: 'output', trigger: msg2 })).key,
    thread2Key,
  )
  assert.equal(
    (await restarted.im.resolveChat({ session: restoredWorker, kind: 'output', purpose: 'output', trigger: alertMsg })).key,
    thread1Key,
  )
  await restarted.host.dispose()
})

test('active worker turn locks default write chat against queued cross-thread followup and chooses steer vs followup by target chat', async () => {
  const harness = boot({ autoThread: true, isolateChats: false })
  const msg1 = await harness.receive('@bot 先查第一个问题')
  const mainRouter = harness.agent(harness.router(CHAT_KEY).sessionId)
  const task = await harness.host.startTask(mainRouter, { title: 'Shared Worker', messages: ['#1'] }, 'sw-1')
  const workerRecord = harness.im.sessions.get(task.session)!
  const thread1Key = `${CHAT_KEY}#${splitKey(msg1.key).id}`

  // Turn 1 starts on thread1.
  harness.host.onSessionEvent({ id: task.session }, { type: 'turn/start', data: { turn: 1 } })
  assert.equal((await harness.im.resolveChat({ session: workerRecord, kind: 'output', purpose: 'output', trigger: msg1 })).key, thread1Key)

  // While Turn 1 is still running on thread1, a main-timeline msg2 is routed in -> queued as `followup`.
  const msg2 = await harness.receive('@bot 主群外面又问了一个相关问题')
  const thread2Key = `${CHAT_KEY}#${splitKey(msg2.key).id}`
  await harness.host.routeToTask(mainRouter, task.id, [{ message: `#${msg2.seq}` }])
  assert.equal(harness.im.logs.get(task.session)!.at(-1)!.delivery.mode, 'followup')
  assert.equal(harness.im.triggers.get(task.session), msg2)

  // Even though `im.triggers` was overwritten by queued msg2, Turn 1 default writes stay locked to thread1.
  assert.equal((await harness.im.resolveChat({ session: workerRecord, kind: 'write', purpose: 'im_send', trigger: msg2 })).key, thread1Key)

  // Once Turn 1 finishes and Turn 2 starts for msg2, output & write switch cleanly to thread2.
  harness.host.onSessionEvent({ id: task.session }, { type: 'turn/end', data: { turn: 1 } })
  harness.host.onSessionEvent({ id: task.session }, { type: 'turn/start', data: { turn: 2 } })
  assert.equal((await harness.im.resolveChat({ session: workerRecord, kind: 'output', purpose: 'output', trigger: msg2 })).key, thread2Key)
  assert.equal((await harness.im.resolveChat({ session: workerRecord, kind: 'write', purpose: 'im_send', trigger: msg2 })).key, thread2Key)

  // While Turn 2 runs on thread2: another message in thread2 uses `steer`, while a message back in thread1 queues as `followup`.
  const thread2 = harness.im.chat(thread2Key)!
  const followInThread2 = await harness.receive('@bot 补充 thread2 细节', { chat: thread2 })
  await harness.host.routeToTask(harness.agent(harness.router(thread2Key).sessionId), task.id, [{ message: `#${followInThread2.seq}` }])
  assert.equal(harness.im.logs.get(task.session)!.at(-1)!.delivery.mode, 'steer')

  const thread1 = harness.im.chat(thread1Key)!
  const followInThread1 = await harness.receive('@bot 回到 thread1 追问', { chat: thread1 })
  await harness.host.routeToTask(harness.agent(harness.router(thread1Key).sessionId), task.id, [{ message: `#${followInThread1.seq}` }])
  assert.equal(harness.im.logs.get(task.session)!.at(-1)!.delivery.mode, 'followup')

  harness.host.onSessionEvent({ id: task.session }, { type: 'turn/end', data: { turn: 2 } })
  await harness.host.dispose()
})

test('cross-group route_messages_to_task routes output to derived thread (thread-capable) or target group (threadless QQ)', async () => {
  const harness = boot({ autoThread: true, isolateChats: false })
  await harness.receive('@bot 群 A 调查')
  const task = await harness.host.startTask(harness.agent(harness.router(CHAT_KEY).sessionId), { title: 'Cross', messages: ['#1'] }, 'cg-1')
  const workerRecord = harness.im.sessions.get(task.session)!

  // Thread-capable group B -> derives thread under group B.
  const otherMsg = await harness.receive('@bot 群 B 同样的问题', { chatKey: OTHER_KEY })
  const otherThreadKey = `${OTHER_KEY}#${splitKey(otherMsg.key).id}`
  await harness.host.routeToTask(harness.agent(harness.router(OTHER_KEY).sessionId), task.id, [{ message: `#${otherMsg.seq}` }])
  assert.equal((await harness.im.resolveChat({ session: workerRecord, kind: 'output', purpose: 'output', trigger: otherMsg })).key, otherThreadKey)

  // Threadless platform (QQ): routes output directly to the other QQ group.
  const qqBot = 'qq:10001'
  const qq1 = `${qqBot}|grp1`
  const qq2 = `${qqBot}|grp2`
  const qm1 = await harness.receive('@bot qq1', {
    key: `${qqBot}|qm1`,
    chatKey: qq1,
    chat: { key: qq1, bot: qqBot, ref: { id: 'grp1', type: 'group' }, source: 'team' },
  })
  const qqTask = await harness.host.startTask(harness.agent(harness.router(qq1).sessionId), { title: 'QQ Cross', messages: [qm1.key] }, 'qq-cg')
  const qqWorker = harness.im.sessions.get(qqTask.session)!
  const qm2 = await harness.receive('@bot qq2 same topic', {
    key: `${qqBot}|qm2`,
    chatKey: qq2,
    chat: { key: qq2, bot: qqBot, ref: { id: 'grp2', type: 'group' }, source: 'team' },
  })
  await harness.host.routeToTask(harness.agent(harness.router(qq2).sessionId), qqTask.id, [{ message: `#${qm2.seq}` }])
  assert.equal((await harness.im.resolveChat({ session: qqWorker, kind: 'output', purpose: 'output', trigger: qm2 })).key, qq2)

  await harness.host.dispose()
})

test('resolveChat prefers the turn replyChat over a stale trigger and still enforces chat boundaries', async () => {
  const harness = boot({ autoThread: true, isolateChats: true, workerOutput: 'summary' })
  const msg1 = await harness.receive('@bot first turn target')
  const mainRouter = harness.agent(harness.router(CHAT_KEY).sessionId)
  const task = await harness.host.startTask(mainRouter, { title: 'Per-turn target', messages: ['#1'] }, 'turn-target')
  const worker = harness.im.sessions.get(task.session)!
  const msg2 = await harness.receive('@bot second turn target')
  const thread2 = (await harness.im.threadChat!(CHAT_KEY, msg2.key))!

  // The turn context is authoritative even though `trigger` still names the previous turn's message.
  assert.equal(
    (await harness.im.resolveChat({ session: worker, kind: 'output', purpose: 'output', trigger: msg1, replyChat: thread2.key })).key,
    thread2.key,
  )
  assert.equal(
    (await harness.im.resolveChat({ session: worker, kind: 'write', purpose: 'im_send', trigger: msg1, replyChat: thread2.key })).key,
    thread2.key,
  )
  // An explicit requested target keeps using the existing authorization path rather than the turn default.
  const other = await harness.receive('@bot another group', { chatKey: OTHER_KEY })
  const otherThread = (await harness.im.threadChat!(OTHER_KEY, other.key))!
  await assert.rejects(
    harness.im.resolveChat({ session: worker, kind: 'output', purpose: 'output', replyChat: otherThread.key }),
    /may not reply in chat/,
  )
  await harness.host.dispose()
})

test('steer_task carries trigger, replyChat and steer-or-followup mode for each target turn', async () => {
  const harness = boot({ autoThread: true, isolateChats: true, workerOutput: 'summary' })
  const msg1 = await harness.receive('@bot own the first thread')
  const mainRouter = harness.agent(harness.router(CHAT_KEY).sessionId)
  const task = await harness.host.startTask(mainRouter, { title: 'Steered target', messages: ['#1'] }, 'steer-target')
  const worker = harness.im.sessions.get(task.session)!
  const home = (await harness.im.resolveChat({ session: worker, kind: 'output', purpose: 'output', trigger: msg1 })).key

  // An idle worker steered into a same-group sibling thread answers its next turn there.
  const msg2 = await harness.receive('@bot sibling follow-up')
  const thread2 = (await harness.im.threadChat!(CHAT_KEY, msg2.key))!
  await harness.host.steerTask(mainRouter, task.id, 'please handle this in the sibling thread', thread2.key, 'steer-a')
  const first = harness.im.logs.get(task.session)!.at(-1)!
  assert.equal(first.delivery.mode, 'steer')
  assert.equal(first.delivery.trigger?.key, msg2.key)
  assert.equal(first.delivery.replyChat, thread2.key)
  assert.match(first.text, /<im-routed from-chat=/)
  assert.match(first.text, /reply-chat=/)
  assert.match(first.text, /no_output/)
  assert.equal(harness.host.deliveryCause(task.session, first.delivery.id)?.kind, 'dispatch')
  assert.equal((await harness.im.resolveChat({ session: worker, kind: 'output', purpose: 'output', replyChat: thread2.key })).key, thread2.key)
  assert.notEqual(thread2.key, home)

  // While that target's turn is active, steering another sibling thread queues a followup instead of hijacking it.
  harness.host.onSessionEvent({ id: task.session }, { type: 'turn/start', data: { turn: 1 } })
  const msg3 = await harness.receive('@bot one more sibling follow-up')
  const thread3 = (await harness.im.threadChat!(CHAT_KEY, msg3.key))!
  await harness.host.steerTask(mainRouter, task.id, 'separate question for another thread', thread3.key, 'steer-b')
  const second = harness.im.logs.get(task.session)!.at(-1)!
  assert.equal(second.delivery.mode, 'followup')
  assert.equal(second.delivery.replyChat, thread3.key)
  assert.equal(second.delivery.trigger?.key, msg3.key)
  assert.equal((await harness.im.resolveChat({ session: worker, kind: 'write', purpose: 'im_send', trigger: msg3, replyChat: thread2.key })).key, thread2.key)
  await harness.host.dispose()
})
