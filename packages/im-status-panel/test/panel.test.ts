import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DELETE_RULE_BUTTON_PREFIX, TurnSourceTracker, handleDeleteRuleButton, withPageLink, type PageLinkSource,
} from '../src/panel.ts'
import type { StreamingMessageLike, StreamingPart } from '../src/types.ts'

/** An `ImError` as `dsh-im-dispatch` throws it (recognized by name and code). */
function imError(code: string, message: string): Error {
  return Object.assign(new Error(message), { name: 'ImError', code })
}

/** What `ctx.imDispatch.ruleButton(id)` renders. */
function ruleButton(id: number): Node {
  return {
    type: 'fallback',
    attrs: {},
    children: [{
      type: 'button',
      attrs: { type: 'action', id: `im-dispatch:delete-rule:${String(id)}` },
      children: [{ type: 'text', attrs: { content: `删除规则 #${String(id)}` }, children: [] }],
    }],
  }
}

/** Where the page origin of these tests answers. */
const BASE = 'http://127.0.0.1:3242'

/** One state of a turn's message. */
interface Node {
  type: string
  attrs: Record<string, unknown>
  children: Node[]
}

/**
 * One state of a turn's streamed message.
 * @param part - which state of the turn the message shows.
 * @param sessionId - the session whose turn it is.
 * @returns the message as `im/streaming-message` reports it.
 */
function message(
  part: StreamingPart,
  sessionId = 'im-s1',
  trigger?: StreamingMessageLike['activity']['trigger'],
): StreamingMessageLike {
  return {
    activity: {
      session: { sessionId, key: 'task:1', owner: 'task', bindings: [] },
      turn: 1,
      status: 'running',
      ...trigger === undefined ? {} : { trigger },
    },
    part,
  }
}

/**
 * The content the renderer built, as a contributing plugin receives it.
 * @returns the children of a message that carries some text.
 */
function built(): Node[] {
  return [{ type: 'markdown', attrs: { content: '答案' }, children: [] }]
}

test('the link is added as a collapsible details panel, keeping what the renderer built', () => {
  for (const part of ['progress', 'process', 'settled', 'closing'] as const) {
    const content = withPageLink(message(part), built, BASE) as Node[]
    assert.equal(content.length, 2, part)
    assert.deepEqual(content[0], built()[0], `${part} keeps the renderer's own content`)
    const panel = content[1]!
    assert.equal(panel.type, 'details')
    const summary = panel.children[0]!
    assert.equal(summary.type, 'summary')
    const link = summary.children[0]!
    assert.equal(link.type, 'a')
    assert.equal(link.attrs.href, `${BASE}/sessions/im-s1`)
    assert.equal(link.children[0]!.attrs.content, '🔗 查看工作过程')
    assert.equal(panel.children[1]!.type, 'small')
  }
})

test('a settled or closing message skips the link panel when the turn kept a collapsed process card', () => {
  const settled = withPageLink({ ...message('settled'), hasProcessMessage: true }, built, BASE) as Node[]
  assert.deepEqual(settled, built())
  const closing = withPageLink({ ...message('closing'), hasProcessMessage: true }, built, BASE) as Node[]
  assert.deepEqual(closing, built())
})

test('the link points at the page of the turn that is streaming', () => {
  const content = withPageLink(message('progress', 'im-task-9'), built, BASE) as Node[]
  const summary = content[1]!.children[0]!
  assert.equal(summary.children[0]!.attrs.href, `${BASE}/sessions/im-task-9`)
})

test('a contribution adds the panel to the content as it is, adding nothing else', () => {
  // A message with no content of its own (a renderer that published nothing yet) still gets exactly one panel.
  const content = withPageLink(message('progress'), () => [], BASE) as Node[]
  assert.equal(content.length, 1)
  assert.equal(content[0]!.type, 'details')
})

test('a rule-triggered turn shows the rule details and the dispatch plugin\'s delete-rule button', () => {
  const trigger = {
    key: 'lark:bot|om_1',
    chat: 'lark:bot|oc_1',
    sender: { id: 'ou_1', self: false },
  }
  const source: PageLinkSource = {
    deliveryCause: () => ({
      kind: 'rule',
      rules: [{
        id: 45,
        mode: 'copy',
        match: "im.chat.id === 'oc_1' && im.at_me",
        note: '测试规则',
        taskId: 530,
      }],
    }),
    ruleButton,
  }
  const content = withPageLink(message('settled', 'im-s1', trigger), built, BASE, source) as Node[]
  const panel = content[1]!
  assert.equal(panel.type, 'details')
  const texts = panel.children
    .filter(c => c.type === 'small')
    .map(c => c.children[0]!.attrs.content as string)
  assert.match(texts[0]!, /命中路由规则 #45（copy） — 测试规则/)
  assert.match(texts[1]!, /im\.chat\.id === 'oc_1' && im\.at_me/)
  const fallback = panel.children.find(c => c.type === 'fallback')!
  assert.ok(fallback)
  const btn = fallback.children[0]!
  assert.equal(btn.type, 'button')
  assert.equal(btn.attrs.type, 'action')
  assert.equal(btn.attrs.id, 'im-dispatch:delete-rule:45')
  assert.equal(btn.children[0]!.attrs.content, '删除规则 #45')

  // Without the dispatch service the panel explains the trigger but offers no control.
  const bare = withPageLink(message('settled', 'im-s1', trigger), built, BASE, { deliveryCause: source.deliveryCause! }) as Node[]
  assert.equal(bare[1]!.children.some(child => child.type === 'fallback'), false)
})

test('a legacy delete-rule button removes the rule through the dispatch service and responds with a toast', async () => {
  const removed: number[] = []
  const toasts: unknown[] = []
  await handleDeleteRuleButton({
    id: `${DELETE_RULE_BUTTON_PREFIX}45`,
    user: { id: 'ou_1' },
    raw: { respond: async (reply) => { toasts.push(reply) } },
  }, {
    removeRule: async (id, options) => { removed.push(id); assert.deepEqual(options, { user: 'ou_1' }) },
  })
  assert.deepEqual(removed, [45])
  assert.deepEqual(toasts, [{ toast: { type: 'success', content: '已删除规则 #45' } }])

  const missingToasts: unknown[] = []
  await handleDeleteRuleButton({
    id: `${DELETE_RULE_BUTTON_PREFIX}99`,
    user: { id: 'ou_1' },
    raw: { respond: async (reply) => { missingToasts.push(reply) } },
  }, {
    removeRule: async () => { throw imError('access', 'No route rule #99 exists.') },
  })
  assert.deepEqual(missingToasts, [{ toast: { type: 'info', content: '规则 #99 已不存在' } }])
})

test('TurnSourceTracker attributes turns without an IM trigger accurately', () => {
  const tracker = new TurnSourceTracker()
  const source: PageLinkSource = { turnSource: (s, t) => tracker.get(s, t) }

  tracker.record('im-s1', { type: 'user/message', data: { source: { kind: 'schedule' } } })
  tracker.record('im-s1', { type: 'turn/start', data: { turn: 2 } })
  const sched = withPageLink({
    activity: { session: { sessionId: 'im-s1', key: 'task:1', owner: 'task', bindings: [] }, turn: 2, status: 'running' },
    part: 'progress',
  }, built, BASE, source) as Node[]
  assert.equal(sched[1]!.children[1]!.children[0]!.attrs.content, '触发原因：定时任务触发')

  tracker.record('im-s1', { type: 'user/message', data: { source: { kind: 'session-auto-resume' } } })
  tracker.record('im-s1', { type: 'turn/start', data: { turn: 3 } })
  const resume = withPageLink({
    activity: { session: { sessionId: 'im-s1', key: 'task:1', owner: 'task', bindings: [] }, turn: 3, status: 'running' },
    part: 'progress',
  }, built, BASE, source) as Node[]
  assert.equal(resume[1]!.children[1]!.children[0]!.attrs.content, '触发原因：Harness 重启后自动恢复触发')

  tracker.record('im-s1', {
    type: 'user/message',
    data: { source: { kind: 'im' }, content: [{ type: 'text', text: '<im-card id="c1" user="u1" />' }] },
  })
  tracker.record('im-s1', { type: 'turn/start', data: { turn: 4 } })
  const card = withPageLink({
    activity: { session: { sessionId: 'im-s1', key: 'task:1', owner: 'task', bindings: [] }, turn: 4, status: 'running' },
    part: 'progress',
  }, built, BASE, source) as Node[]
  assert.equal(card[1]!.children[1]!.children[0]!.attrs.content, '触发原因：交互卡片回调触发')

  tracker.record('im-s1', { type: 'user/message', data: { source: { kind: 'self-notify' } } })
  tracker.record('im-s1', { type: 'turn/start', data: { turn: 5 } })
  const selfNotify = withPageLink({
    activity: { session: { sessionId: 'im-s1', key: 'task:1', owner: 'task', bindings: [] }, turn: 5, status: 'running' },
    part: 'progress',
  }, built, BASE, source) as Node[]
  assert.equal(selfNotify[1]!.children[1]!.children[0]!.attrs.content, '触发原因：自投递回调（self-notify）触发')
})

test('TurnSourceTracker ignores context injections and preserves card / self-notify attribution even with a trigger', () => {
  const tracker = new TurnSourceTracker()
  const source: PageLinkSource = { turnSource: (s, t) => tracker.get(s, t) }
  const cardTrigger = {
    key: 'lark:bot|om_card',
    seq: 12,
    chat: { key: 'lark:bot|oc_1', bot: 'lark:bot', ref: { id: 'oc_1', type: 'group' }, source: 's1' },
    thread: { id: 'omt_1', root: 'om_card' },
    sender: { id: 'ou_bot', self: true },
  }

  // Real agent-loop order: turn/start fires before the inbox user/message, followed by context injections
  // such as skill-catalog and runtime-context in the same step.
  tracker.record('im-s1', { type: 'turn/start', data: { turn: 6 } })
  tracker.record('im-s1', {
    type: 'user/message',
    data: {
      source: { kind: 'im', form: 'relay' },
      content: [{ type: 'text', text: '<im-card id="c1" chat="lark:bot|oc_1" message="lark:bot|om_card" thread="omt_1" user="u1" user-id="u1" />' }],
    },
  })
  tracker.record('im-s1', {
    type: 'user/message',
    data: { source: { kind: 'skill-catalog', form: 'catalog' }, content: [{ type: 'text', text: '<skills />' }] },
  })
  tracker.record('im-s1', {
    type: 'user/message',
    data: { source: { kind: 'runtime-context', form: 'snapshot' }, content: [{ type: 'text', text: '<ctx />' }] },
  })

  const cardWithTrigger = withPageLink({
    activity: {
      session: { sessionId: 'im-s1', key: 'task:320', owner: 'session-tasks', bindings: [] },
      turn: 6,
      status: 'running',
      trigger: cardTrigger,
    },
    part: 'settled',
  }, built, BASE, source) as Node[]
  assert.equal(cardWithTrigger[1]!.children[1]!.children[0]!.attrs.content, '触发原因：交互卡片回调触发')
  tracker.record('im-s1', { type: 'turn/end', data: { turn: 6 } })

  // A self-notify turn carrying a replacement anchor trigger (without a dispatch deliveryCause) still reports self-notify.
  tracker.record('im-s1', { type: 'turn/start', data: { turn: 7 } })
  tracker.record('im-s1', {
    type: 'user/message',
    data: { source: { kind: 'self-notify', form: 'notice' }, content: [{ type: 'text', text: 'check done' }] },
  })
  const selfNotifyWithAnchor = withPageLink({
    activity: {
      session: { sessionId: 'im-s1', key: 'task:320', owner: 'session-tasks', bindings: [] },
      turn: 7,
      status: 'running',
      trigger: cardTrigger,
    },
    part: 'settled',
  }, built, BASE, source) as Node[]
  assert.equal(selfNotifyWithAnchor[1]!.children[1]!.children[0]!.attrs.content, '触发原因：自投递回调（self-notify）触发')
  tracker.record('im-s1', { type: 'turn/end', data: { turn: 7 } })

  // A regular Router-dispatched IM message into a task session still reports Router dispatch.
  tracker.record('im-s1', { type: 'turn/start', data: { turn: 8 } })
  tracker.record('im-s1', {
    type: 'user/message',
    data: { source: { kind: 'im', form: 'relay' }, content: [{ type: 'text', text: '<im-message seq="1">hi</im-message>' }] },
  })
  const routerDispatched = withPageLink({
    activity: {
      session: { sessionId: 'im-s1', key: 'task:320', owner: 'session-tasks', bindings: [] },
      turn: 8,
      status: 'running',
      trigger: { ...cardTrigger, key: 'lark:bot|om_user', sender: { id: 'ou_u1', self: false } },
    },
    part: 'settled',
  }, built, BASE, source) as Node[]
  assert.equal(routerDispatched[1]!.children[1]!.children[0]!.attrs.content, '触发原因：由 Router 派发到此任务')
})

test('a legacy delete-rule button relays the dispatch service refusing an unauthorized user', async () => {
  const removed: number[] = []
  const toasts: unknown[] = []
  const remover = {
    removeRule: async (id: number, options?: { user?: string }) => {
      if (options?.user !== 'ou_owner') throw imError('access', '当前任务已被独占，仅独占者及已授权协作者可删除该规则')
      removed.push(id)
    },
  }

  await handleDeleteRuleButton({
    id: `${DELETE_RULE_BUTTON_PREFIX}12`,
    user: { id: 'ou_other' },
    raw: { respond: async (reply) => { toasts.push(reply) } },
  }, remover)

  assert.deepEqual(removed, [])
  assert.deepEqual(toasts, [{ toast: { type: 'error', content: '当前任务已被独占，仅独占者及已授权协作者可删除该规则' } }])

  await handleDeleteRuleButton({
    id: `${DELETE_RULE_BUTTON_PREFIX}12`,
    user: { id: 'ou_owner' },
    raw: { respond: async (reply) => { toasts.push(reply) } },
  }, remover)
  assert.deepEqual(removed, [12])
})
