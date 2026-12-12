import assert from 'node:assert/strict'
import test from 'node:test'
import { h, readDirectives, type Child, type Element, type Fragment, type MessageHandle, type MessageStream, type SendResult } from '@deepseek-ai/cordis-plugin-im-core'
import { ImFenceRegistry, type ImActivity, type ImFenceSession, type ImOutputIO, type ImSegment } from '@deepseek-ai/dsh-im'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { apply as applySummary } from '../src/index.ts'
import type { SummaryConfig } from '../src/config.ts'
import type { TurnCardService, TurnCards } from '../src/cards.ts'
import type { MessageComposer } from '../src/renderer.ts'
import { SummaryRenderer } from '../src/renderer.ts'
import { NO_OUTPUT_TOOL } from '../src/tools.ts'
import { AUTH_STOP_BUTTON_PREFIX, LEGACY_STOP_BUTTON_PREFIX, STOP_BUTTON_PREFIX } from '../src/view.ts'

/** The hosted session every turn of these tests belongs to. */
const SESSION = 'im-s1' as SessionId

/** Chat key the fake host publishes into. */
const CHAT = 'lark:cli_test|oc_123' as const

/** Where a test's page link points. */
const PAGE = 'http://127.0.0.1:3242/sessions/im-s1'

/**
 * Operator configuration of the renderer under test.
 * @param overrides - fields this test changes.
 * @returns the complete configuration.
 */
function config(overrides: Partial<SummaryConfig> = {}): SummaryConfig {
  return {
    locale: 'zh',
    maxChars: 4000,
    intervalMs: 1200,
    firstOutput: 'immediate',
    showStop: true,
    progress: false,
    progressFirstDelayMs: 5000,
    progressIntervalMs: 20_000,
    progressMinSteps: 0,
    progressTimeoutMs: 120_000,
    progressMaxChars: 600,
    ...overrides,
  }
}

/** One node of a published element tree. */
interface Node {
  type: string
  attrs: Record<string, unknown>
  children: Node[]
}

/**
 * One activity snapshot of the turn under test.
 * @param segments - the segments the turn produced so far.
 * @param status - the settled state of the turn.
 * @returns the activity as `im/activity` reports one.
 */
function activity(
  segments: ImSegment[] = [], status: ImActivity['status'] = 'running', error?: string, turn = 1,
): ImActivity {
  return {
    session: {
      sessionId: SESSION,
      key: 'task:1',
      owner: 'task',
      composition: { agentPreset: 'im-dispatch-worker', cwd: '/work', provider: 'deepseek-official', model: 'deepseek-flash' },
      bindings: [{ chat: CHAT, writable: true, home: true }],
      output: 'summary',
      generation: 1,
      createdAt: 0,
      lastActiveAt: 0,
    },
    turn,
    status,
    segments,
    ...error === undefined ? {} : { error },
    startedAt: 0,
    updatedAt: 1000,
  }
}

/** A text segment of the turn's answer. */
function text(value: string): ImSegment {
  return { kind: 'text', text: value }
}

/** A finished tool call of the turn. */
function tool(name: string): ImSegment {
  return { kind: 'tool', callId: `call-${name}`, name, args: '{}', status: 'done', result: '' }
}

/** The tool call the turn is running right now. */
function runningTool(name: string): ImSegment {
  return { kind: 'tool', callId: `call-${name}`, name, args: '{}', status: 'running' }
}

/** The stream one turn opened, as this fake host drives it. */
class FakeStream implements MessageStream {
  readonly strategy = 'patch'
  /** Every state the turn published while it ran. */
  readonly updates: Node[] = []
  /** The state the turn closed with, if it closed. */
  closedWith: Node | undefined
  /** The abort the turn requested, if it aborted. */
  aborted: { recall?: boolean; reason?: string } | undefined
  state: MessageStream['state'] = 'idle'
  handle: MessageHandle | undefined
  readonly done: Promise<SendResult>
  /** Whether the platform allows the published message to be recalled. */
  recallable = true

  constructor() {
    this.done = Promise.resolve({ status: 'confirmed' })
  }

  update(content: Fragment): void {
    this.updates.push(content as Node)
    this.state = 'open'
  }

  async close(final?: Fragment): Promise<SendResult> {
    this.closedWith = final as Node | undefined
    this.state = 'closed'
    this.handle ??= { parts: [], edits: 0, state: 'closed', content: this.closedWith } as MessageHandle
    return { status: 'confirmed', handle: this.handle }
  }

  async abort(options: { recall?: boolean; reason?: string } = {}): Promise<boolean> {
    this.aborted = options
    this.state = 'closed'
    return options.recall === true && this.recallable
  }
}

/**
 * The IM output sink of one turn: the streams it opened and the plain messages it sent.
 * @returns the sink and what it received.
 */
function sink() {
  const streams: FakeStream[] = []
  const sent: Node[] = []
  const io: ImOutputIO = {
    chat: CHAT,
    stream: async () => {
      const stream = new FakeStream()
      streams.push(stream)
      return stream
    },
    send: async (content) => {
      sent.push(content as Node)
      return { status: 'confirmed', handle: { parts: [], edits: 0, state: 'confirmed', content: content as Node } as MessageHandle }
    },
  }
  return { io, streams, sent }
}

/**
 * Every node of a published tree, depth first.
 * @param node - the root.
 * @returns the root and all of its descendants.
 */
function nodesOf(node: Node | undefined): Node[] {
  if (node === undefined) return []
  return [node, ...node.children.flatMap(child => nodesOf(child))]
}

/**
 * All text a published tree carries: element text and the markdown blocks of the answer.
 * @param node - the root.
 * @returns the concatenated text.
 */
function textOf(node: Node | undefined): string {
  return nodesOf(node).flatMap((entry) => {
    if (entry.type === 'text') return [String(entry.attrs.content ?? '')]
    if (entry.type === 'markdown') return [String(entry.attrs.content ?? '')]
    return []
  }).join('')
}

/**
 * The page link a contributing plugin added, as the message carries it.
 * @param node - the root.
 * @returns the href of its anchor, or `undefined` when it holds none.
 */
function linkOf(node: Node | undefined): string | undefined {
  return nodesOf(node).find(entry => entry.type === 'a')?.attrs.href as string | undefined
}

/** What a contributing plugin adds to the message: one line holding a link. */
function pageLine(): Element<'small'> {
  return h('small', h('a', { href: PAGE }, h.text('查看工作过程')))
}

/**
 * Open one turn on a renderer and keep what the fake host received.
 * @param options - the renderer configuration, whether a plugin contributes, and the first activity.
 * @returns the renderer, the turn, the sink, and the composer the renderer was given.
 */
function turnHarness(options: {
  config?: Partial<SummaryConfig>
  contribute?: boolean
  first?: ImActivity
  cards?: () => TurnCardService | undefined
} = {}) {
  const compose: MessageComposer | undefined = options.contribute === true
    ? (message, next) => (message.hasProcessMessage ? next() : [...next(), pageLine()])
    : undefined
  const renderer = new SummaryRenderer(config(options.config), undefined, undefined, options.cards, compose)
  const { io, streams, sent } = sink()
  const first = options.first ?? activity()
  const output = renderer.begin(first, io)
  return { renderer, output, io, streams, sent }
}

/** Let the renderer's own promise chain settle. */
function settled(): Promise<void> {
  return new Promise(resolve => { setImmediate(resolve) })
}

test('a turn publishes its progress message as soon as it starts', async () => {
  const { streams, sent } = turnHarness()
  await settled()
  assert.equal(streams.length, 1)
  assert.equal(streams[0]!.updates.length, 1)
  assert.match(textOf(streams[0]!.updates[0]), /思考中/)
  assert.deepEqual(sent, [])
})

test('first-tool keeps the message back until the turn calls a tool', async () => {
  const { output, streams } = turnHarness({ config: { firstOutput: 'first-tool' }, first: activity([text('先想一下')]) })
  await settled()
  assert.deepEqual(streams, [])
  output.update(activity([text('先想一下'), runningTool('read_file')]), 'tool')
  await settled()
  assert.equal(streams.length, 1)
  assert.match(textOf(streams[0]!.updates.at(-1)), /read_file/)
})

test('first-tool still delivers the answer of a turn that called no tool', async () => {
  const { output, streams, sent } = turnHarness({ config: { firstOutput: 'first-tool' }, first: activity([text('直接回答')]) })
  await settled()
  assert.deepEqual(streams, [])
  await output.end(activity([text('直接回答')], 'done'))
  assert.equal(streams.length, 0)
  assert.equal(sent.length, 1)
  assert.match(textOf(sent[0]), /直接回答/)
  assert.match(textOf(sent[0]), /0 次工具调用/)
})

test('the silencing call is not the tool call the message waits for', async () => {
  const segments = [tool(NO_OUTPUT_TOOL)]
  const { output, streams } = turnHarness({ config: { firstOutput: 'first-tool' }, first: activity([text('看一眼')]) })
  output.update(activity(segments), 'tool')
  await settled()
  assert.deepEqual(streams, [])
})

test('a silenced turn that published nothing leaves the chat untouched', async () => {
  const { renderer, output, streams, sent } = turnHarness({ config: { firstOutput: 'first-tool' } })
  assert.equal(await renderer.silence(SESSION), false)
  await output.end(activity([text('只更新卡片')], 'done'))
  assert.deepEqual(streams, [])
  assert.deepEqual(sent, [])
})

test('silencing a turn that already published withdraws its message and posts nothing more', async () => {
  const { renderer, output, streams, sent } = turnHarness()
  await settled()
  assert.equal(streams.length, 1)
  assert.equal(await renderer.silence(SESSION), true)
  assert.deepEqual(streams[0]!.aborted, { recall: true, reason: 'no_output' })
  await output.end(activity([text('只更新卡片')], 'done'))
  assert.equal(streams[0]!.closedWith, undefined)
  assert.deepEqual(sent, [])
})

test('a silenced turn stays silent when the same turn is recreated, and a newer turn publishes normally', async () => {
  const { renderer, output, io, streams, sent } = turnHarness({ config: { firstOutput: 'first-tool' } })
  assert.equal(await renderer.silence(SESSION, 1), false)
  await output.end(activity([], 'done'))
  // A stale old-turn event can close and recreate the current turn; the recreated turn must keep the silence.
  const recreated = renderer.begin(activity([], 'running', undefined, 1), io)
  recreated.update(activity([tool('bash')], 'running', undefined, 1), 'tool')
  await settled()
  await recreated.end(activity([tool('bash'), text('只更新卡片')], 'done', undefined, 1))
  assert.deepEqual(streams, [])
  assert.deepEqual(sent, [])

  const next = renderer.begin(activity([], 'running', undefined, 2), io)
  next.update(activity([tool('bash')], 'running', undefined, 2), 'tool')
  await settled()
  assert.equal(streams.length, 1)
})

test('a streamed turn collapses its process card to the link and sends the answer as a new message', async () => {
  const running = turnHarness({ contribute: true })
  assert.equal(running.renderer.streamsMessage, true)
  await settled()
  assert.equal(linkOf(running.streams[0]!.updates[0]), PAGE)
  await running.output.end(activity([tool('read_file'), text('最终答案')], 'done'))
  assert.equal(linkOf(running.streams[0]!.closedWith), PAGE)
  assert.doesNotMatch(textOf(running.streams[0]!.closedWith), /最终答案/)
  assert.equal(running.sent.length, 1)
  assert.match(textOf(running.sent[0]), /最终答案/)
  assert.match(textOf(running.sent[0]), /1 次工具调用/)
  assert.equal(linkOf(running.sent[0]), undefined)

  const noTool = turnHarness({
    config: { firstOutput: 'first-tool' },
    contribute: true,
    first: activity([text('直接回答')]),
  })
  await settled()
  await noTool.output.end(activity([text('直接回答')], 'done'))
  assert.equal(noTool.streams.length, 0)
  assert.equal(noTool.sent.length, 1)
  assert.match(textOf(noTool.sent[0]), /直接回答/)
  assert.match(textOf(noTool.sent[0]), /0 次工具调用/)
  assert.equal(linkOf(noTool.sent[0]), PAGE)

  const stopped = turnHarness({ contribute: true })
  await settled()
  await stopped.output.end(activity([], 'cancelled'))
  assert.equal(stopped.sent.length, 0)
  assert.match(textOf(stopped.streams[0]!.closedWith), /已取消/)
  assert.equal(linkOf(stopped.streams[0]!.closedWith), PAGE)
})

test('a streamed turn that fails without an answer collapses its process card and sends the error as a new message', async () => {
  const { output, streams, sent } = turnHarness({ contribute: true })
  await settled()
  await output.end(activity([tool('bash')], 'error', 'boom'))
  assert.equal(linkOf(streams[0]!.closedWith), PAGE)
  assert.doesNotMatch(textOf(streams[0]!.closedWith), /boom/)
  assert.equal(sent.length, 1)
  assert.match(textOf(sent[0]), /出错：boom/)
  assert.equal(linkOf(sent[0]), undefined)
})

test('a failed turn rewrites an infrastructure error and marks the text it managed to produce', async () => {
  const { output, streams, sent } = turnHarness({ contribute: true })
  await settled()
  await output.end(activity([text('Now update the two call sites:')], 'error', '/home/agent/work: connection closed'))
  assert.equal(linkOf(streams[0]!.closedWith), PAGE)
  assert.equal(sent.length, 1)
  // The reader's text stays, marked as unfinished, and the raw path never reaches the chat.
  assert.match(textOf(sent[0]), /Now update the two call sites/)
  assert.match(textOf(sent[0]), /部分内容/)
  assert.match(textOf(sent[0]), /执行环境的连接断开/)
  assert.doesNotMatch(textOf(sent[0]), /home\/agent/)
})

test('the same failure that follows an identical one is not posted again, and a success clears the memory', async () => {
  const h = turnHarness({ contribute: true })
  await settled()
  await h.output.end(activity([], 'error', '/home/agent/work: connection closed'))
  assert.equal(h.sent.length, 1)

  // A second turn that fails the same way says nothing new.
  const second = h.renderer.begin(activity(), h.io)
  await settled()
  await second.end(activity([], 'error', 'EnvError: CLOSED connection closed'))
  assert.equal(h.sent.length, 1)

  // A turn that settles fine clears it, so the next failure is worth saying again.
  const third = h.renderer.begin(activity(), h.io)
  await settled()
  await third.end(activity([text('好了')], 'done'))
  const fourth = h.renderer.begin(activity(), h.io)
  await settled()
  await fourth.end(activity([], 'error', '/home/agent/work: connection closed'))
  assert.equal(h.sent.length, 3)
})

test('a streamed turn that finishes with no answer keeps the collapsed process link card instead of recalling', async () => {
  const { output, streams, sent } = turnHarness({ contribute: true })
  await settled()
  await output.end(activity([tool('im_send_card')], 'done'))
  assert.equal(streams[0]!.aborted, undefined)
  assert.equal(linkOf(streams[0]!.closedWith), PAGE)
  assert.deepEqual(sent, [])
})

test('an inline card in a streamed turn is adopted onto the newly sent result handle without repeating the link', async () => {
  const adopted: { handle: MessageHandle; slotted: Node }[] = []
  const fakeCards: TurnCards = {
    count: 1,
    render: () => [h('text', { content: '[card]' })],
    slot: index => h('text', { content: `[slot:${index}]` }),
    attach: () => {},
    settle: async () => {},
    dispose: () => {},
    adopt: async (handle, slotted) => {
      adopted.push({ handle, slotted: slotted as unknown as Node })
    },
  }
  const source = [
    '下面是结果：',
    '```satori-tsx',
    'export default () => <text>hi</text>',
    '```',
  ].join('\n')
  const { output, streams, sent } = turnHarness({
    contribute: true,
    cards: () => ({ turn: () => fakeCards }),
  })
  await settled()
  await output.end(activity([tool('read_file'), text(source)], 'done'))
  assert.equal(linkOf(streams[0]!.closedWith), PAGE)
  assert.equal(sent.length, 1)
  assert.equal(linkOf(sent[0]), undefined)
  assert.equal(adopted.length, 1)
  assert.equal(adopted[0]!.handle.content, sent[0])
  assert.equal(linkOf(adopted[0]!.slotted), undefined)
  assert.match(textOf(adopted[0]!.slotted), /\[slot:0\]/)
})

test('a deployment whose plugins contribute nothing publishes no link', async () => {
  const { output, streams } = turnHarness()
  await settled()
  await output.end(activity([text('完成')], 'done'))
  assert.equal(linkOf(streams[0]!.updates[0]), undefined)
  assert.equal(linkOf(streams[0]!.closedWith), undefined)
})

test('a turn that produced nothing posts nothing and is recalled', async () => {
  const { output, streams, sent } = turnHarness()
  await settled()
  await output.end(activity([], 'done'))
  assert.deepEqual(streams[0]!.aborted, { recall: true, reason: 'nothing to show' })
  assert.deepEqual(sent, [])
})

test('a cancelled turn closes with its footer', async () => {
  const { output, streams } = turnHarness()
  await settled()
  await output.end(activity([], 'cancelled'))
  assert.match(textOf(streams[0]!.closedWith), /已取消/)
})

test('a turn stopped from its own card names whoever pressed stop', async () => {
  const { renderer, output, streams } = turnHarness()
  await settled()
  renderer.stoppedBy({ id: `dsh:stop:${SESSION}`, user: { id: 'ou_9', name: '张三' } })
  await output.end(activity([], 'cancelled'))
  const mention = nodesOf(streams[0]!.closedWith).find(entry => entry.type === 'at')
  assert.deepEqual(mention?.attrs, { type: 'user', id: 'ou_9', name: '张三' })
  assert.match(textOf(streams[0]!.closedWith), /已由 /)
  assert.match(textOf(streams[0]!.closedWith), / 取消/)
})

test('a click that is not this turn\'s stop control attributes nothing', async () => {
  const { renderer, output, streams } = turnHarness()
  await settled()
  renderer.stoppedBy({ id: 'dsh:stop:im-other', user: { id: 'ou_9', name: '张三' } })
  renderer.stoppedBy({ id: 'card:approve', user: { id: 'ou_9', name: '张三' } })
  await output.end(activity([], 'cancelled'))
  assert.equal(nodesOf(streams[0]!.closedWith).some(entry => entry.type === 'at'), false)
  assert.match(textOf(streams[0]!.closedWith), /已取消/)
})

test('dsh:auth-stop button blocks unauthorized clicks with toast and allows authorized owner to stop', async () => {
  const listeners = new Map<string, ((...args: any[]) => any)[]>()
  const stoppedSessions: string[] = []
  let registeredRenderer: any

  const ctx: any = {
    logger: { info() {}, warn() {}, error() {} },
    get: (name: string) => name === 'imAuth'
      ? { canInteract: (_sid: string, uid: string) => uid === 'ou_owner' }
      : undefined,
    im: {
      outputs: { register: (r: any) => { registeredRenderer = r; return () => {} } },
      sessions: {
        get: (id: string) => id === SESSION
          ? { sessionId: SESSION, bindings: [{ chat: CHAT, writable: true }] }
          : undefined,
        stop: async (id: string) => { stoppedSessions.push(id) },
      },
    },
    on: (name: string, fn: any) => {
      const list = listeners.get(name) ?? []
      list.push(fn)
      listeners.set(name, list)
      return () => {}
    },
    inject: () => () => {},
    effect: (fn: () => any) => { fn(); return () => {} },
    waterfall: (_name: string, _msg: any, next: () => any) => next(),
  }

  applySummary(ctx, config())
  assert.ok(registeredRenderer)

  const streams: any[] = []
  const io: ImOutputIO = {
    chat: CHAT,
    stream: async () => {
      const updates: any[] = []
      const s = {
        strategy: 'edit' as const,
        updates,
        closedWith: undefined as any,
        update(content: any) { updates.push(content) },
        async close(content: any) { s.closedWith = content; return { handle: { parts: [{ id: 'om_1' }] } } },
        async abort() { return true },
      }
      streams.push(s)
      return s as any
    },
    send: async () => ({} as any),
  }

  const output = registeredRenderer.begin(activity([]), io)
  await settled()
  const buttons = nodesOf(streams[0].updates[0]).filter(n => n.type === 'button')
  assert.equal(buttons[0]?.attrs.id, `${AUTH_STOP_BUTTON_PREFIX}${SESSION}`)

  const toasts: any[] = []
  for (const fn of listeners.get('im/button') ?? []) {
    await fn({
      id: `${AUTH_STOP_BUTTON_PREFIX}${SESSION}`,
      chat: { key: CHAT },
      user: { id: 'ou_other', name: '路人' },
      raw: { respond: async (p: any) => { toasts.push(p) } },
    })
  }
  assert.equal(stoppedSessions.length, 0)
  assert.equal(toasts[0]?.toast?.type, 'warning')

  for (const fn of listeners.get('im/button') ?? []) {
    await fn({
      id: `${AUTH_STOP_BUTTON_PREFIX}${SESSION}`,
      chat: { key: CHAT },
      user: { id: 'ou_owner', name: '独占者' },
      raw: { respond: async () => {} },
    })
  }
  assert.deepEqual(stoppedSessions, [SESSION])
  await output.end(activity([], 'cancelled'))
  const mention = nodesOf(streams[0].closedWith).find(entry => entry.type === 'at')
  assert.deepEqual(mention?.attrs, { type: 'user', id: 'ou_owner', name: '独占者' })
})

test('summary:stop and legacy dsh:stop clicks stop a session bound to the button\'s chat; failures are only logged', async () => {
  const listeners = new Map<string, ((...args: any[]) => any)[]>()
  const stopped: string[] = []
  const warnings: unknown[][] = []
  let registeredRenderer: any
  let failStop = false
  const ctx: any = {
    logger: { info() {}, warn(...args: unknown[]) { warnings.push(args) }, error() {} },
    get: () => undefined,
    im: {
      outputs: { register: (r: any) => { registeredRenderer = r; return () => {} } },
      sessions: {
        get: (id: string) => id === SESSION
          ? { sessionId: SESSION, bindings: [{ chat: CHAT, writable: true }] }
          : undefined,
        stop: async (id: string) => {
          if (failStop) throw new Error('boom')
          stopped.push(id)
        },
      },
    },
    on: (name: string, fn: any) => {
      listeners.set(name, [...listeners.get(name) ?? [], fn])
      return () => {}
    },
    inject: () => () => {},
    effect: (fn: () => any) => { fn(); return () => {} },
    waterfall: (_name: string, _msg: any, next: () => any) => next(),
  }
  applySummary(ctx, config())
  const click = async (id: string, chat: string = CHAT) => {
    for (const fn of listeners.get('im/button') ?? []) {
      await fn({ id, chat: { key: chat }, user: { id: 'ou_1', name: '甲' } })
    }
    await settled()
  }

  // The renderer's own button carries the plugin prefix.
  const streams: any[] = []
  const io: ImOutputIO = {
    chat: CHAT,
    stream: async () => {
      const s = {
        strategy: 'edit' as const, updates: [] as any[], closedWith: undefined as any,
        update(content: any) { s.updates.push(content) },
        async close(content: any) { s.closedWith = content; return { handle: { parts: [{ id: 'om_1' }] } } },
        async abort() { return true },
      }
      streams.push(s)
      return s as any
    },
    send: async () => ({} as any),
  }
  const output = registeredRenderer.begin(activity([]), io)
  await settled()
  const buttons = nodesOf(streams[0].updates[0]).filter(n => n.type === 'button')
  assert.equal(buttons[0]?.attrs.id, `${STOP_BUTTON_PREFIX}${SESSION}`)
  assert.equal(STOP_BUTTON_PREFIX, 'summary:stop:')

  await click(`${STOP_BUTTON_PREFIX}${SESSION}`, 'lark:other-chat')
  await click(`${STOP_BUTTON_PREFIX}im-unknown`)
  await click('card:approve')
  assert.deepEqual(stopped, [])

  await click(`${STOP_BUTTON_PREFIX}${SESSION}`)
  await click(`${LEGACY_STOP_BUTTON_PREFIX}${SESSION}`)
  assert.deepEqual(stopped, [SESSION, SESSION])

  // A QQ client that omits the button id reports the id's first segment and carries the whole id in the data.
  for (const fn of listeners.get('im/button') ?? []) {
    await fn({ id: 'summary', data: `${STOP_BUTTON_PREFIX}${SESSION}`, chat: { key: CHAT }, user: { id: 'ou_1', name: '甲' } })
  }
  await settled()
  assert.deepEqual(stopped, [SESSION, SESSION, SESSION])

  failStop = true
  await click(`${STOP_BUTTON_PREFIX}${SESSION}`)
  assert.equal(warnings.length, 1)
  assert.match(String(warnings[0]![0]), /could not stop/)

  await output.end(activity([], 'cancelled'))
  const mention = nodesOf(streams[0].closedWith).find(entry => entry.type === 'at')
  assert.deepEqual(mention?.attrs, { type: 'user', id: 'ou_1', name: '甲' })
})

test('graceful restart keeps the handle and updates the card in place, then the next turn resumes on it', async () => {
  const stored = new Map<string, { chat: ImChatKey; handle: any }>()
  const handleStore = {
    get: (sid: SessionId, chat: ImChatKey) => {
      const hit = stored.get(sid)
      return hit?.chat === chat ? hit.handle : undefined
    },
    save: (sid: SessionId, chat: ImChatKey, handle: any) => { stored.set(sid, { chat, handle }) },
    clear: (sid: SessionId) => { stored.delete(sid) },
  }
  const renderer = new SummaryRenderer(
    config({ firstOutput: 'first-tool' }),
    undefined, undefined, undefined, undefined, undefined, handleStore,
  )
  const openedOptions: any[] = []
  const streams: any[] = []
  const sent: any[] = []
  const io: ImOutputIO = {
    chat: CHAT,
    stream: async (opts: any) => {
      openedOptions.push(opts)
      const handle = opts?.resumeHandle ?? {
        bot: 'lark:app',
        target: { chat: { id: 'oc_1', type: 'group' } },
        mode: 'card',
        parts: [{ id: 'om_orig', kind: 'card-inline', time: 1 }],
        createdAt: 1,
        edits: 0,
        content: h('message'),
      }
      const s: any = {
        strategy: 'edit' as const,
        handle,
        updates: [] as any[],
        closedWith: undefined as any,
        update(content: any) {
          s.updates.push(content)
          if (!opts?.resumeHandle && s.updates.length === 1) opts?.onOpen?.(handle)
        },
        async close(content: any) { s.closedWith = content; return { handle } },
        async abort() { return true },
      }
      streams.push(s)
      return s
    },
    send: async (content: any) => { sent.push(content); return {} as any },
  }

  // Turn 1 opens a card on first tool call, then host shuts down (`disposed: true`).
  const turn1 = renderer.begin(activity([]), io)
  turn1.update(activity([{ kind: 'tool', callId: 'c1', name: 'bash', args: '{}', status: 'running' }]), 'tool')
  await settled()
  assert.equal(streams.length, 1)
  assert.equal(stored.get(SESSION)?.handle.parts[0].id, 'om_orig')

  await turn1.end({ ...activity([{ kind: 'tool', callId: 'c1', name: 'bash', args: '{}', status: 'running' }], 'cancelled'), disposed: true })
  assert.match(textOf(streams[0].closedWith), /重启/)
  assert.equal(nodesOf(streams[0].closedWith).some(n => n.type === 'button'), false)
  assert.equal(sent.length, 0)
  // Handle is still persisted for the next process!
  assert.equal(stored.get(SESSION)?.handle.parts[0].id, 'om_orig')

  // Turn 2 after restart: even with `firstOutput: 'first-tool'`, immediately resumes on `om_orig`!
  const turn2 = renderer.begin(activity([]), io)
  await settled()
  assert.equal(streams.length, 2)
  assert.equal(openedOptions[1]?.resumeHandle?.parts[0]?.id, 'om_orig')
  assert.equal(streams[1].updates.length, 1)

  // Normal completion settles and clears the stored handle.
  await turn2.end(activity([{ kind: 'text', text: '全部完成了' }], 'done'))
  assert.equal(stored.has(SESSION), false)
  assert.match(textOf(streams[1].closedWith), /全部完成了/)
})

test('abandon closes a lingering persisted card and clears the store', async () => {
  const stored = new Map<string, { chat: ImChatKey; handle: any }>()
  const handle = {
    bot: 'lark:app',
    target: { chat: { id: 'oc_1', type: 'group' } },
    mode: 'card',
    parts: [{ id: 'om_stuck', kind: 'card-inline', time: 1 }],
    createdAt: 1,
    edits: 0,
    content: h('message'),
  }
  stored.set(SESSION, { chat: CHAT, handle })
  const handleStore = {
    get: (sid: SessionId, chat: ImChatKey) => stored.get(sid)?.chat === chat ? stored.get(sid)!.handle : undefined,
    save: (sid: SessionId, chat: ImChatKey, value: any) => { stored.set(sid, { chat, handle: value }) },
    clear: (sid: SessionId) => { stored.delete(sid) },
  }
  const renderer = new SummaryRenderer(config(), undefined, undefined, undefined, undefined, undefined, handleStore)
  let closedText = ''
  await renderer.abandon(SESSION, CHAT, async (_chat, resumeHandle) => {
    assert.equal(resumeHandle.parts[0]?.id, 'om_stuck')
    return {
      async close(content: any) { closedText = textOf(content); return { handle: resumeHandle } },
    } as any
  })
  assert.match(closedText, /多次重启中断/)
  assert.equal(stored.has(SESSION), false)
})

test('mid-turn unsilence restores output on first-tool turns while hiding prior silenced segments', async () => {
  const { renderer, output, streams, sent } = turnHarness({ config: { firstOutput: 'first-tool' }, contribute: true })
  const step1 = [text('第一段误静默文本'), tool(NO_OUTPUT_TOOL)]
  output.update(activity(step1), 'tool')
  assert.equal(await renderer.silence(SESSION), false)
  await settled()
  assert.equal(streams.length, 0)

  // A new steered IM message arrives mid-turn and re-enables output for subsequent steps.
  assert.equal(renderer.unsilence(SESSION), true)
  await settled()
  // Still first-tool: no tool called after unsilence yet, so no premature stream opens.
  assert.equal(streams.length, 0)

  const step2 = [...step1, runningTool('bash')]
  output.update(activity(step2), 'tool')
  await settled()
  assert.equal(streams.length, 1)
  assert.match(textOf(streams[0]!.updates.at(-1)), /bash/)

  const done = [...step1, tool('bash'), text('第二段正式答复')]
  await output.end(activity(done, 'done'))
  assert.equal(sent.length, 1)
  assert.match(textOf(sent[0]), /第二段正式答复/)
  assert.doesNotMatch(textOf(sent[0]), /第一段误静默文本/)
  assert.match(textOf(sent[0]), /1 次工具调用/)
})

test('mid-turn unsilence opens a fresh stream after an immediate card was recalled, and can be silenced again', async () => {
  const { renderer, output, streams, sent } = turnHarness()
  await settled()
  assert.equal(streams.length, 1)
  output.update(activity([text('旧草稿'), tool(NO_OUTPUT_TOOL)]), 'tool')
  assert.equal(await renderer.silence(SESSION), true)
  assert.deepEqual(streams[0]!.aborted, { recall: true, reason: 'no_output' })

  assert.equal(renderer.unsilence(SESSION), true)
  await settled()
  assert.equal(streams.length, 2)
  assert.equal(streams[0]!.closedWith, undefined)

  await output.end(activity([text('旧草稿'), tool(NO_OUTPUT_TOOL), text('新回复')], 'done'))
  assert.match(textOf(streams[1]!.closedWith), /新回复/)
  assert.doesNotMatch(textOf(streams[1]!.closedWith), /旧草稿/)
  assert.deepEqual(sent, [])

  // Re-silencing after an unsilence suppresses the rest of the turn again.
  const second = turnHarness({ config: { firstOutput: 'first-tool' } })
  second.output.update(activity([tool(NO_OUTPUT_TOOL)]), 'tool')
  assert.equal(await second.renderer.silence(SESSION), false)
  assert.equal(second.renderer.unsilence(SESSION), true)
  second.output.update(activity([tool(NO_OUTPUT_TOOL), tool(NO_OUTPUT_TOOL)]), 'tool')
  assert.equal(await second.renderer.silence(SESSION), false)
  await second.output.end(activity([tool(NO_OUTPUT_TOOL), tool(NO_OUTPUT_TOOL), text('再次静默')], 'done'))
  assert.deepEqual(second.streams, [])
  assert.deepEqual(second.sent, [])
})

test('applySummary unsilences on external user/message events only and no_output returns an explicit note', async () => {
  const listeners = new Map<string, ((...args: any[]) => any)[]>()
  const registeredTools = new Map<string, any>()
  let registeredRenderer: any
  const ctx: any = {
    logger: { info() {}, warn() {}, error() {} },
    get: () => undefined,
    im: {
      outputs: { register: (r: any) => { registeredRenderer = r; return () => {} } },
      sessions: {
        get: (id: string) => id === SESSION
          ? { sessionId: SESSION, bindings: [{ chat: CHAT, writable: true }] }
          : undefined,
        stop: async () => {},
      },
    },
    on: (name: string, fn: any) => {
      listeners.set(name, [...listeners.get(name) ?? [], fn])
      return () => {}
    },
    inject: (deps: string[], fn: (scoped: any) => void) => {
      if (deps.includes('tools')) {
        fn({
          effect: (run: () => any) => { run(); return () => {} },
          tools: { register: (def: any) => { registeredTools.set(def.name, def); return () => {} } },
        })
      }
      return () => {}
    },
    effect: (fn: () => any) => { fn(); return () => {} },
    waterfall: (_name: string, _msg: any, next: () => any) => next(),
  }

  applySummary(ctx, config({ firstOutput: 'first-tool' }))
  const noOutputTool = registeredTools.get(NO_OUTPUT_TOOL)
  assert.ok(noOutputTool)

  const { io, sent } = sink()
  const turn = registeredRenderer.begin(activity([]), io)
  turn.update(activity([text('静默前'), tool(NO_OUTPUT_TOOL)]), 'tool')

  const result = await noOutputTool.execute({}, { agent: { session: { id: SESSION } } })
  assert.equal(result.status, 'silent')
  assert.equal(result.withdrawn, false)
  assert.match(String(result.note), /im_send/)

  const emitSessionEvent = (sourceKind: string) => {
    for (const fn of listeners.get('session/event') ?? []) {
      fn({ id: SESSION }, { type: 'user/message', data: { role: 'user', content: [], source: { kind: sourceKind } } })
    }
  }

  // Internal context reminder must NOT unsilence the turn.
  emitSessionEvent('runtime-context')
  // External IM steer DOES unsilence the turn.
  emitSessionEvent('im')

  await turn.end(activity([text('静默前'), tool(NO_OUTPUT_TOOL), text('外部消息回复')], 'done'))
  assert.equal(sent.length, 1)
  assert.match(textOf(sent[0]), /外部消息回复/)
  assert.doesNotMatch(textOf(sent[0]), /静默前/)
})

test('a streaming-message contributor can claim the stop control and relocate it inside a details panel', async () => {
  // Claim before next()
  const before = new SummaryRenderer(config(), undefined, undefined, undefined, (message, next) => {
    const stop = message.claimStop?.()
    const rest = next()
    if (message.hasProcessMessage) return rest
    return [...rest, h('details', h('summary', h.text('面板')), ...(stop ? [stop] : []))]
  })
  const s1 = sink()
  before.begin(activity([]), s1.io)
  await settled()
  const root1 = s1.streams[0]!.updates[0]!
  assert.equal(root1.children.some(c => c.type === 'fallback' || c.type === 'button'), false)
  const details1 = root1.children.find(c => c.type === 'details')!
  assert.ok(details1)
  assert.equal(nodesOf(details1).some(n => n.type === 'button' && n.attrs.id === `${STOP_BUTTON_PREFIX}${SESSION}`), true)

  // Claim after next()
  const after = new SummaryRenderer(config(), undefined, undefined, undefined, (message, next) => {
    const rest = next()
    const stop = message.claimStop?.()
    if (message.hasProcessMessage) return rest
    return [...rest, h('details', h('summary', h.text('面板')), ...(stop ? [stop] : []))]
  })
  const s2 = sink()
  after.begin(activity([]), s2.io)
  await settled()
  const root2 = s2.streams[0]!.updates[0]!
  assert.equal(root2.children.some(c => c.type === 'fallback' || c.type === 'button'), false)
  const details2 = root2.children.find(c => c.type === 'details')!
  assert.equal(nodesOf(details2).some(n => n.type === 'button' && n.attrs.id === `${STOP_BUTTON_PREFIX}${SESSION}`), true)
})

test('refresh redraws a running card immediately and updates a settled process card in place when content changes', async () => {
  let jobState = '后台任务运行中'
  const edited: { chat: string; content: Node }[] = []
  const renderer = new SummaryRenderer(
    config(),
    undefined,
    undefined,
    undefined,
    (message, next) => message.hasProcessMessage ? next() : [...next(), h('small', h.text(jobState))],
    undefined,
    undefined,
    async (chat, _handle, content) => {
      edited.push({ chat, content: content as unknown as Node })
    },
  )
  const s = sink()
  const turn = renderer.begin(activity([]), s.io)
  await settled()
  assert.equal(s.streams[0]!.updates.length, 1)
  assert.match(textOf(s.streams[0]!.updates[0]), /后台任务运行中/)

  jobState = '后台任务 2 个运行中'
  assert.equal(renderer.refresh(SESSION), true)
  await settled()
  assert.equal(s.streams[0]!.updates.length, 2)
  assert.match(textOf(s.streams[0]!.updates[1]), /后台任务 2 个运行中/)

  // End the turn so it collapses to a process card.
  await turn.end(activity([tool('bash'), text('已启动后台任务')], 'done'))
  assert.match(textOf(s.streams[0]!.closedWith), /后台任务 2 个运行中/)

  // Unchanged state does not trigger an edit.
  assert.equal(renderer.refresh(SESSION), true)
  await new Promise(resolve => { setTimeout(resolve, 400) })
  assert.equal(edited.length, 0)

  // Changed state edits the collapsed process card in place.
  jobState = '后台任务已停止'
  assert.equal(renderer.refresh(SESSION), true)
  await new Promise(resolve => { setTimeout(resolve, 400) })
  assert.equal(edited.length, 1)
  assert.match(textOf(edited[0]!.content), /后台任务已停止/)

  renderer.dispose()
})

test('streamed summary consumes generic ctx.im.fences across multiple fence languages (stateless mermaid + stateful satori-tsx)', async () => {
  const registry = new ImFenceRegistry()
  const adopted: { handle: MessageHandle; slotted: Node }[] = []
  const disposed: (boolean | undefined)[] = []

  registry.register({
    lang: 'mermaid',
    pending: (_ctx, state) => [h('small', h.text(state === 'writing' ? '[writing-mermaid]' : '[rendering-mermaid]'))],
    render: async source => [h('img', { src: `data:image/svg+xml,${encodeURIComponent(source)}` })],
  })
  registry.register({
    lang: 'satori-tsx',
    expressive: true,
    open: (): ImFenceSession => {
      let count = 0
      return {
        get adoptCount() { return count },
        render(_index, _source, complete) {
          if (!complete) return [h('small', h.text('[writing-card]'))]
          count = 1
          return [h('button', { type: 'action', id: 'card:btn' }, '确认')]
        },
        slot: index => h('text', { content: `[card-slot:${index}]` }),
        settle: async () => {},
        adopt: async (handle, slotted) => { adopted.push({ handle, slotted: slotted as unknown as Node }) },
        dispose: opts => { disposed.push(opts?.adopted) },
      }
    },
  })

  const renderer = new SummaryRenderer(
    config(),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    () => registry,
  )
  const s = sink()
  const turn = renderer.begin(activity([]), s.io)
  await settled()

  // Mid-stream: unclosed mermaid block shows writing placeholder.
  turn.update(activity([text('流程图如下：\n```mermaid\ngraph TD')]), 'delta')
  await settled()
  assert.match(textOf(s.streams[0]!.updates.at(-1)), /\[writing-mermaid\]/)

  // Complete answer with BOTH mermaid and satori-tsx blocks.
  const full = [
    '流程图如下：',
    '```mermaid',
    'graph TD; A-->B',
    '```',
    '是否继续？',
    '```satori-tsx',
    'export default <PromptChoices options={["确认"]} />',
    '```',
  ].join('\n')
  await turn.end(activity([text(full)], 'done'))

  const closed = s.streams[0]!.closedWith!
  assert.equal(readDirectives(closed as unknown as Child).preferExpressiveMode, true)
  const closedNodes = nodesOf(closed)
  assert.equal(closedNodes.some(n => n.type === 'img' && String(n.attrs.src).includes('graph%20TD')), true)
  assert.equal(closedNodes.some(n => n.type === 'button' && n.attrs.id === 'card:btn'), true)

  // Adopted slotted template keeps mermaid <img> inline and replaces satori-tsx with its slot placeholder.
  assert.equal(adopted.length, 1)
  const slottedNodes = nodesOf(adopted[0]!.slotted)
  assert.equal(slottedNodes.some(n => n.type === 'img' && String(n.attrs.src).includes('graph%20TD')), true)
  assert.match(textOf(adopted[0]!.slotted), /\[card-slot:0\]/)
  assert.deepEqual(disposed, [true])
})
