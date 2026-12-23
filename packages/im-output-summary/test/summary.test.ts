import assert from 'node:assert/strict'
import test from 'node:test'
import {
  h, type Element, type Fragment, type MessageHandle, type SendResult,
} from '@deepseek-ai/cordis-plugin-im-core'
import {
  ImError,
  type ImActivity, type ImChat, type ImChatKey, type ImMarkdownApi, type ImMessageStream,
  type ImOutputIO, type ImSegment, type ImSourceId, type ImStreamFrameOptions,
} from '@deepseek-ai/dsh-im'
import type { SessionId } from '@deepseek-ai/dsh-session'
import {
  apply as applySummary, Config, deserializeHandle, imOutputSummaryDomain, MemorySilenceStore, serializeHandle,
  type SilenceStore, type StreamHandleStore,
} from '../src/index.ts'
import type { SummaryConfig } from '../src/config.ts'
import type { ProgressSource } from '../src/progress.ts'
import type { MessageComposer } from '../src/renderer.ts'
import { SummaryRenderer } from '../src/renderer.ts'
import { NO_OUTPUT_TOOL } from '../src/tools.ts'
import { AUTH_STOP_BUTTON_PREFIX, LEGACY_STOP_BUTTON_PREFIX, STOP_BUTTON_PREFIX } from '../src/view.ts'

// Load the real `ctx.im.markdown` implementation from the harness checkout.
// @ts-expect-error -- resolved via test-resolve.mjs from DSH_HARNESS_ROOT
const { markdownApi } = await import('@deepseek-ai/dsh-im/src/markdown.ts') as { markdownApi: ImMarkdownApi }

/** The hosted session every turn of these tests belongs to. */
const SESSION = 'im-s1' as SessionId

/** Chat key the fake host publishes into. */
const CHAT = 'lark:cli_test|oc_123' as ImChatKey
const THREAD_CHAT = 'lark:cli_test|oc_123#om_root' as ImChatKey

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
      chat: CHAT,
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
class FakeStream implements ImMessageStream {
  readonly strategy = 'patch' as const
  /** Every state the turn published while it ran. */
  readonly updates: Node[] = []
  /** Frame metadata passed alongside each `update()` call. */
  readonly frames: (ImStreamFrameOptions | undefined)[] = []
  /** The state the turn closed with, if it closed. */
  closedWith: Node | undefined
  /** Number of `close()` calls made. */
  closeCalls = 0
  /** Optional error thrown by `close()`. */
  closeError: unknown
  /** The abort the turn requested, if it aborted. */
  aborted: { recall?: boolean; reason?: string } | undefined
  state: ImMessageStream['state'] = 'idle'
  handle: MessageHandle | undefined
  readonly done: Promise<SendResult>
  /** Whether the platform allows the published message to be recalled. */
  recallable = true

  constructor() {
    this.done = Promise.resolve({ handle: { parts: [], edits: 0 } as unknown as MessageHandle, report: {} as any })
  }

  update(content: Fragment, frame?: ImStreamFrameOptions): void {
    this.updates.push(content as Node)
    this.frames.push(frame)
    this.state = 'open'
  }

  async close(final?: Fragment): Promise<SendResult> {
    this.closeCalls += 1
    if (this.closeError !== undefined) throw this.closeError
    this.closedWith = final as Node | undefined
    this.state = 'closed'
    this.handle ??= { parts: [], edits: 0, content: this.closedWith } as unknown as MessageHandle
    return { handle: this.handle, report: {} as any }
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
      return { status: 'confirmed', handle: { parts: [], edits: 0, content: content as Node } as unknown as MessageHandle }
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

/** Assert that a published element tree contains zero `<markdown>` nodes. */
function assertNoMarkdownNodes(node: Node | undefined): void {
  const mdNodes = nodesOf(node).filter(entry => entry.type === 'markdown')
  assert.equal(mdNodes.length, 0, 'output-summary must emit zero <markdown> nodes')
}

/**
 * All text a published tree carries (text elements only — zero `<markdown>` nodes exist).
 * @param node - the root.
 * @returns the concatenated text.
 */
function textOf(node: Node | undefined): string {
  return nodesOf(node).flatMap((entry) => {
    if (entry.type === 'text') return [String(entry.attrs.content ?? '')]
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
  progress?: ProgressSource
  handles?: StreamHandleStore
  silences?: SilenceStore
} = {}) {
  const compose: MessageComposer | undefined = options.contribute === true
    ? (message, next) => (message.hasProcessMessage ? next() : [...next(), pageLine()])
    : undefined
  const renderer = new SummaryRenderer(
    config(options.config),
    options.progress,
    undefined,
    compose,
    undefined,
    options.handles,
    undefined,
    markdownApi,
    options.silences,
  )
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
  assertNoMarkdownNodes(streams[0]!.updates[0])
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
  assertNoMarkdownNodes(streams[0]!.updates.at(-1))
  assert.match(textOf(streams[0]!.updates.at(-1)), /read_file/)
})

test('first-tool still delivers the answer of a turn that called no tool', async () => {
  const { output, streams, sent } = turnHarness({ config: { firstOutput: 'first-tool' }, first: activity([text('直接回答')]) })
  await settled()
  assert.deepEqual(streams, [])
  await output.end(activity([text('直接回答')], 'done'))
  assert.equal(streams.length, 0)
  assert.equal(sent.length, 1)
  assertNoMarkdownNodes(sent[0])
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
  const silences = new MemorySilenceStore()
  const { renderer, output, streams, sent } = turnHarness({ config: { firstOutput: 'first-tool' }, silences })
  assert.equal(await renderer.silence(SESSION), false)
  assert.equal(silences.isSilenced(SESSION), true)
  await output.end(activity([text('只更新卡片')], 'done'))
  assert.deepEqual(streams, [])
  assert.deepEqual(sent, [])
})

test('silencing a turn that already published withdraws its message and posts nothing more', async () => {
  const silences = new MemorySilenceStore()
  const { renderer, output, streams, sent } = turnHarness({ silences })
  await settled()
  assert.equal(streams.length, 1)
  assert.equal(await renderer.silence(SESSION), true)
  assert.equal(silences.isSilenced(SESSION), true)
  assert.deepEqual(streams[0]!.aborted, { recall: true, reason: 'no_output' })
  await output.end(activity([text('只更新卡片')], 'done'))
  assert.equal(streams[0]!.closedWith, undefined)
  assert.deepEqual(sent, [])
})

test('silence sticks to the session across recreated and newer turns until a person unsilences it', async () => {
  const silences = new MemorySilenceStore()
  const { renderer, output, io, streams, sent } = turnHarness({
    config: { firstOutput: 'first-tool' }, silences,
  })
  assert.equal(await renderer.silence(SESSION, 1), false)
  assert.equal(silences.isSilenced(SESSION), true)
  await output.end(activity([], 'done'))

  const recreated = renderer.begin(activity([], 'running', undefined, 1), io)
  recreated.update(activity([tool('bash')], 'running', undefined, 1), 'tool')
  await settled()
  await recreated.end(activity([tool('bash'), text('只更新卡片')], 'done', undefined, 1))
  assert.deepEqual(streams, [])
  assert.deepEqual(sent, [])

  // A newer turn (for example an auto-resume followup) inherits the sticky silence.
  const next = renderer.begin(activity([], 'running', undefined, 2), io)
  next.update(activity([tool('bash')], 'running', undefined, 2), 'tool')
  await settled()
  await next.end(activity([tool('bash'), text('自动续跑草稿')], 'done', undefined, 2))
  assert.equal(streams.length, 0)
  assert.deepEqual(sent, [])
  assert.equal(silences.isSilenced(SESSION), true)

  // A person's message arrives while the session is idle: unsilence() returns false (no active turn to reopen) but
  // the sticky flag is still cleared, so the next turn publishes normally.
  assert.equal(renderer.unsilence(SESSION), false)
  assert.equal(silences.isSilenced(SESSION), false)

  const afterHuman = renderer.begin(activity([], 'running', undefined, 3), io)
  afterHuman.update(activity([tool('bash')], 'running', undefined, 3), 'tool')
  await settled()
  assert.equal(streams.length, 1)
  await afterHuman.end(activity([tool('bash'), text('真人消息后的答复')], 'done', undefined, 3))
  assert.match(textOf(streams[0]!.closedWith), /真人消息后的答复/)
  assert.deepEqual(sent, [])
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
  assertNoMarkdownNodes(running.sent[0])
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
  assertNoMarkdownNodes(noTool.sent[0])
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
  assertNoMarkdownNodes(sent[0])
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

  const second = h.renderer.begin(activity(), h.io)
  await settled()
  await second.end(activity([], 'error', 'EnvError: CLOSED connection closed'))
  assert.equal(h.sent.length, 1)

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

test('process-card collapse and separate settled card emit standard <pre lang="satori-tsx"> without fence coupling', async () => {
  const source = [
    '下面是结果：',
    '',
    '```satori-tsx',
    'export default () => <message><p>hi</p></message>',
    '```',
  ].join('\n')
  const { output, streams, sent } = turnHarness({ contribute: true })
  await settled()
  await output.end(activity([tool('read_file'), text(source)], 'done'))
  assert.equal(linkOf(streams[0]!.closedWith), PAGE)
  assert.equal(sent.length, 1)
  assert.equal(linkOf(sent[0]), undefined)
  assertNoMarkdownNodes(sent[0])
  const pre = nodesOf(sent[0]).find(n => n.type === 'pre')
  assert.ok(pre, 'fenced satori-tsx block is preserved as standard <pre> for im/publish')
  assert.equal(pre.attrs.lang, 'satori-tsx')
  assert.match(textOf(pre), /export default/)
})

test('zero <markdown> nodes across running answers, progress summaries, and final answers; unclosedFences forwarded on stream.update', async () => {
  let emitSummary: ((s: string) => void) | undefined
  const fakeProgress: ProgressSource = {
    watch: (_sid, _turn, listener) => {
      emitSummary = listener
      return () => { emitSummary = undefined }
    },
  }
  const { output, streams } = turnHarness({
    config: { progress: true },
    progress: fakeProgress,
  })
  await settled()

  // 1. Mid-stream with an unclosed satori-tsx fence -> <pre lang="satori-tsx"> is inside both tree AND frame.unclosedFences!
  output.update(activity([text('请确认 **操作**：\n```satori-tsx\nexport default <PromptChoices options={["确定"')]), 'delta')
  await settled()
  const update1 = streams[0]!.updates.at(-1)!
  const frame1 = streams[0]!.frames.at(-1)
  assertNoMarkdownNodes(update1)
  const unclosedPre = nodesOf(update1).find(n => n.type === 'pre' && n.attrs.lang === 'satori-tsx')
  assert.ok(unclosedPre, 'unclosed fence parsed into <pre lang="satori-tsx">')
  assert.ok(frame1?.unclosedFences, 'frame.unclosedFences must be passed when a trailing fence is unclosed')
  assert.equal(frame1.unclosedFences.has(unclosedPre as unknown as Element), true,
    'frame.unclosedFences must hold the exact <pre> element reference from the update tree')

  // 2. Closing fence arrives -> unclosedFences is no longer passed.
  output.update(activity([text('请确认 **操作**：\n```satori-tsx\nexport default <PromptChoices options={["确定"]} />\n```')]), 'delta')
  await settled()
  const update2 = streams[0]!.updates.at(-1)!
  const frame2 = streams[0]!.frames.at(-1)
  assertNoMarkdownNodes(update2)
  assert.equal(frame2, undefined, 'closed fence should not report unclosedFences')

  // 3. Progress summary arrives -> parsed into standard Satori elements (zero <markdown> nodes).
  assert.ok(emitSummary)
  emitSummary('正在检查 **核心模块**\n下一步运行测试')
  await settled()
  const update3 = streams[0]!.updates.at(-1)!
  assertNoMarkdownNodes(update3)
  assert.match(textOf(update3), /核心模块/)
  assert.equal(nodesOf(update3).some(n => n.type === 'b'), true, 'progress summary markdown formatting parsed to <b>')

  // 4. Final answer closes cleanly with zero <markdown> nodes.
  await output.end(activity([text('全部完成：\n- **第一项**\n- `第二项`')], 'done'))
  assertNoMarkdownNodes(streams[0]!.closedWith)
  assert.match(textOf(streams[0]!.closedWith), /全部完成/)
  assert.equal(nodesOf(streams[0]!.closedWith).some(n => n.type === 'ul'), true)
})

test('long (>4000 char) answers pass intact without pre-truncation, and legacy maxChars config remains valid', async () => {
  // Legacy profiles specifying `maxChars: 4000` still pass schema validation cleanly.
  const parsedCfg = Config({ maxChars: 4000 })
  assert.equal(parsedCfg.maxChars, 4000)

  const longAnswer = `${'这是一段很长的分析内容。'.repeat(500)}END_MARKER`
  assert.ok(Array.from(longAnswer).length > 5000)

  const { output, streams, sent } = turnHarness({
    config: { firstOutput: 'first-tool', maxChars: 4000 },
  })
  await output.end(activity([text(longAnswer)], 'done'))
  assert.equal(streams.length, 0)
  assert.equal(sent.length, 1)
  assertNoMarkdownNodes(sent[0])
  const fullText = textOf(sent[0])
  assert.match(fullText, /END_MARKER/, 'answer > 4000 chars must not be pre-truncated before im/publish')
  assert.doesNotMatch(fullText, /内容过长，已截断/)
})

test('when stream.close throws ImError(access) (dropped by security guard), renderer neither retries nor falls back to io.send', async () => {
  const { output, streams, sent } = turnHarness()
  await settled()
  assert.equal(streams.length, 1)
  streams[0]!.closeError = new ImError('access', 'blocked by leak guard')

  await output.end(activity([text('sensitive content')], 'done'))
  assert.equal(streams[0]!.closeCalls, 1, 'access drop must not be retried')
  assert.equal(sent.length, 0, 'access drop must not fall back to io.send')

  // Same for cancelled turns.
  const cancelled = turnHarness()
  await settled()
  cancelled.streams[0]!.closeError = new ImError('access', 'blocked by whitelist')
  await cancelled.output.end(activity([], 'cancelled'))
  assert.equal(cancelled.streams[0]!.closeCalls, 1)
  assert.equal(cancelled.sent.length, 0)

  // Contrast with a transient non-access failure: retries once and then falls back to io.send.
  const transient = turnHarness()
  await settled()
  transient.streams[0]!.closeError = new Error('transient card edit failure')
  await transient.output.end(activity([text('final answer')], 'done'))
  assert.equal(transient.streams[0]!.closeCalls, 2, 'transient error retries once')
  assert.equal(transient.sent.length, 1, 'transient failure falls back to io.send')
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
      markdown: markdownApi,
      chat: () => undefined,
      outputs: { register: (r: any) => { registeredRenderer = r; return () => {} } },
      sessions: {
        get: (id: string) => id === SESSION
          ? { sessionId: SESSION, chat: CHAT }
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
  await settled() // renderer registration follows the async store start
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

test('summary:stop and legacy dsh:stop match Thread Chat and parent chat, reject unrelated chats, and log failures', async () => {
  const listeners = new Map<string, ((...args: any[]) => any)[]>()
  const stopped: string[] = []
  const warnings: unknown[][] = []
  let registeredRenderer: any
  let failStop = false

  const parentChatInfo: ImChat = {
    key: CHAT, bot: 'lark:cli_test', ref: { id: 'oc_123', type: 'group' }, source: 's1' as ImSourceId,
  }
  const threadChatInfo: ImChat = {
    key: THREAD_CHAT,
    bot: 'lark:cli_test',
    ref: { id: 'oc_123#om_root', type: 'thread', parent: parentChatInfo.ref, rootMessageId: 'om_root' },
    parent: CHAT,
    rootMessage: 'lark:cli_test|om_root' as any,
    source: 's1' as ImSourceId,
  }
  const siblingThreadInfo: ImChat = {
    key: 'lark:cli_test|oc_123#om_other' as ImChatKey,
    bot: 'lark:cli_test',
    ref: { id: 'oc_123#om_other', type: 'thread', parent: parentChatInfo.ref, rootMessageId: 'om_other' },
    parent: CHAT,
    rootMessage: 'lark:cli_test|om_other' as any,
    source: 's1' as ImSourceId,
  }
  const chats = new Map<string, ImChat>([
    [CHAT, parentChatInfo],
    [THREAD_CHAT, threadChatInfo],
    [siblingThreadInfo.key, siblingThreadInfo],
  ])

  const ctx: any = {
    logger: { info() {}, warn(...args: unknown[]) { warnings.push(args) }, error() {} },
    get: () => undefined,
    im: {
      markdown: markdownApi,
      chat: (key: string) => chats.get(key),
      outputs: { register: (r: any) => { registeredRenderer = r; return () => {} } },
      sessions: {
        get: (id: string) => id === SESSION
          ? { sessionId: SESSION, chat: THREAD_CHAT }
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
  await settled() // renderer registration follows the async store start
  const click = async (id: string, chatObj: Partial<ImChat> = threadChatInfo) => {
    for (const fn of listeners.get('im/button') ?? []) {
      await fn({ id, chat: chatObj, user: { id: 'ou_1', name: '甲' } })
    }
    await settled()
  }

  const streams: any[] = []
  const io: ImOutputIO = {
    chat: THREAD_CHAT,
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

  // Unrelated chat, sibling thread, unknown session, and non-stop button are all ignored.
  await click(`${STOP_BUTTON_PREFIX}${SESSION}`, { key: 'lark:other-chat' as ImChatKey })
  await click(`${STOP_BUTTON_PREFIX}${SESSION}`, siblingThreadInfo)
  await click(`${STOP_BUTTON_PREFIX}im-unknown`)
  await click('card:approve')
  assert.deepEqual(stopped, [])

  // Exact Thread Chat matches.
  await click(`${STOP_BUTTON_PREFIX}${SESSION}`, threadChatInfo)
  // Parent chat of the Thread Chat also matches (e.g. callback carrying parent chat id).
  await click(`${LEGACY_STOP_BUTTON_PREFIX}${SESSION}`, parentChatInfo)
  assert.deepEqual(stopped, [SESSION, SESSION])

  // QQ client omitting button id carries full id in event.data.
  for (const fn of listeners.get('im/button') ?? []) {
    await fn({ id: 'summary', data: `${STOP_BUTTON_PREFIX}${SESSION}`, chat: threadChatInfo, user: { id: 'ou_1', name: '甲' } })
  }
  await settled()
  assert.deepEqual(stopped, [SESSION, SESSION, SESSION])

  failStop = true
  await click(`${STOP_BUTTON_PREFIX}${SESSION}`, threadChatInfo)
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
    undefined, undefined, undefined, undefined, handleStore, undefined, markdownApi,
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

  const turn1 = renderer.begin(activity([]), io)
  turn1.update(activity([{ kind: 'tool', callId: 'c1', name: 'bash', args: '{}', status: 'running' }]), 'tool')
  await settled()
  assert.equal(streams.length, 1)
  assert.equal(stored.get(SESSION)?.handle.parts[0].id, 'om_orig')

  await turn1.end({ ...activity([{ kind: 'tool', callId: 'c1', name: 'bash', args: '{}', status: 'running' }], 'cancelled'), disposed: true })
  assert.match(textOf(streams[0].closedWith), /重启/)
  assert.equal(nodesOf(streams[0].closedWith).some(n => n.type === 'button'), false)
  assert.equal(sent.length, 0)
  assert.equal(stored.get(SESSION)?.handle.parts[0].id, 'om_orig')

  const turn2 = renderer.begin(activity([]), io)
  await settled()
  assert.equal(streams.length, 2)
  assert.equal(openedOptions[1]?.resumeHandle?.parts[0]?.id, 'om_orig')
  assert.equal(streams[1].updates.length, 1)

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
  const renderer = new SummaryRenderer(config(), undefined, undefined, undefined, undefined, handleStore, undefined, markdownApi)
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

test('serializeHandle and deserializeHandle preserve Thread Chat metadata and tolerate legacy persisted thread fields', () => {
  const handle: MessageHandle = {
    bot: 'lark:app',
    target: {
      chat: {
        id: 'oc_123#om_root',
        type: 'thread',
        parent: { id: 'oc_123', type: 'group' },
        rootMessageId: 'om_root',
      },
    },
    mode: 'card',
    parts: [{ id: 'om_card', kind: 'card-inline', time: 100 }],
    createdAt: 100,
    edits: 2,
    content: h('message'),
  }
  const serialized = serializeHandle(THREAD_CHAT, handle, 200)
  const parsed = imOutputSummaryDomain.tables.streams.valueSchema.parse(serialized)
  const restored = deserializeHandle(parsed)
  assert.equal(restored.target.chat.type, 'thread')
  assert.equal(restored.target.chat.parent?.id, 'oc_123')
  assert.equal(restored.target.chat.rootMessageId, 'om_root')

  // Legacy persisted record carrying old `target.thread` and `parts[].thread` fields still validates cleanly.
  const legacy = imOutputSummaryDomain.tables.streams.valueSchema.parse({
    chat: CHAT,
    bot: 'lark:app',
    target: { chat: { id: 'oc_123', type: 'group' }, thread: 'omt_old' },
    mode: 'card',
    parts: [{ id: 'om_1', kind: 'card-inline', time: 10, thread: { id: 'omt_old' } }],
    createdAt: 10,
    edits: 1,
    updatedAt: 20,
  })
  assert.equal(legacy.bot, 'lark:app')
})

test('mid-turn unsilence restores output on first-tool turns while hiding prior silenced segments', async () => {
  const silences = new MemorySilenceStore()
  const { renderer, output, streams, sent } = turnHarness({
    config: { firstOutput: 'first-tool' }, contribute: true, silences,
  })
  const step1 = [text('第一段误静默文本'), tool(NO_OUTPUT_TOOL)]
  output.update(activity(step1), 'tool')
  assert.equal(await renderer.silence(SESSION), false)
  assert.equal(silences.isSilenced(SESSION), true)
  await settled()
  assert.equal(streams.length, 0)

  assert.equal(renderer.unsilence(SESSION), true)
  assert.equal(silences.isSilenced(SESSION), false)
  await settled()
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
  const silences = new MemorySilenceStore()
  const { renderer, output, streams, sent } = turnHarness({ silences })
  await settled()
  assert.equal(streams.length, 1)
  output.update(activity([text('旧草稿'), tool(NO_OUTPUT_TOOL)]), 'tool')
  assert.equal(await renderer.silence(SESSION), true)
  assert.equal(silences.isSilenced(SESSION), true)
  assert.deepEqual(streams[0]!.aborted, { recall: true, reason: 'no_output' })

  assert.equal(renderer.unsilence(SESSION), true)
  assert.equal(silences.isSilenced(SESSION), false)
  await settled()
  assert.equal(streams.length, 2)
  assert.equal(streams[0]!.closedWith, undefined)

  await output.end(activity([text('旧草稿'), tool(NO_OUTPUT_TOOL), text('新回复')], 'done'))
  assert.match(textOf(streams[1]!.closedWith), /新回复/)
  assert.doesNotMatch(textOf(streams[1]!.closedWith), /旧草稿/)
  assert.deepEqual(sent, [])

  const second = turnHarness({ config: { firstOutput: 'first-tool' }, silences })
  second.output.update(activity([tool(NO_OUTPUT_TOOL)]), 'tool')
  assert.equal(await second.renderer.silence(SESSION), false)
  assert.equal(silences.isSilenced(SESSION), true)
  assert.equal(second.renderer.unsilence(SESSION), true)
  assert.equal(silences.isSilenced(SESSION), false)
  second.output.update(activity([tool(NO_OUTPUT_TOOL), tool(NO_OUTPUT_TOOL)]), 'tool')
  assert.equal(await second.renderer.silence(SESSION), false)
  assert.equal(silences.isSilenced(SESSION), true)
  await second.output.end(activity([tool(NO_OUTPUT_TOOL), tool(NO_OUTPUT_TOOL), text('再次静默')], 'done'))
  assert.deepEqual(second.streams, [])
  assert.deepEqual(second.sent, [])
  assert.equal(silences.isSilenced(SESSION), true)
})

test('applySummary unsilences on external user/message events only and no_output returns an explicit note', async () => {
  const listeners = new Map<string, ((...args: any[]) => any)[]>()
  const registeredTools = new Map<string, any>()
  let registeredRenderer: any
  const ctx: any = {
    logger: { info() {}, warn() {}, error() {} },
    get: () => undefined,
    im: {
      markdown: markdownApi,
      chat: () => undefined,
      outputs: { register: (r: any) => { registeredRenderer = r; return () => {} } },
      sessions: {
        get: (id: string) => id === SESSION
          ? { sessionId: SESSION, chat: CHAT }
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
  await settled() // renderer registration follows the async store start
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

  emitSessionEvent('runtime-context')
  emitSessionEvent('im')

  await turn.end(activity([text('静默前'), tool(NO_OUTPUT_TOOL), text('外部消息回复')], 'done'))
  assert.equal(sent.length, 1)
  assert.match(textOf(sent[0]), /外部消息回复/)
  assert.doesNotMatch(textOf(sent[0]), /静默前/)
})

test('applySummary keeps no_output silencing when automated inputs steer the turn', async () => {
  const listeners = new Map<string, ((...args: any[]) => any)[]>()
  const registeredTools = new Map<string, any>()
  let registeredRenderer: any
  const ctx: any = {
    logger: { info() {}, warn() {}, error() {} },
    get: () => undefined,
    im: {
      markdown: markdownApi,
      chat: () => undefined,
      outputs: { register: (r: any) => { registeredRenderer = r; return () => {} } },
      sessions: {
        get: (id: string) => id === SESSION ? { sessionId: SESSION, chat: CHAT } : undefined,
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
  await settled() // renderer registration follows the async store start
  const { io, sent } = sink()
  const turn = registeredRenderer.begin(activity([]), io)
  turn.update(activity([text('静默前'), tool(NO_OUTPUT_TOOL)]), 'tool')
  const result = await registeredTools.get(NO_OUTPUT_TOOL).execute({}, { agent: { session: { id: SESSION } } })
  assert.equal(result.status, 'silent')

  // The update arrived through a self-notify watcher steering an already-running, explicitly silent turn.
  for (const sourceKind of ['self-notify', 'schedule', 'agent-message']) {
    for (const fn of listeners.get('session/event') ?? []) {
      fn({ id: SESSION }, { type: 'user/message', data: { role: 'user', content: [], source: { kind: sourceKind } } })
    }
  }

  await turn.end(activity([text('静默前'), tool(NO_OUTPUT_TOOL), text('自动更新后的草稿')], 'done'))
  assert.deepEqual(sent, [])
})

test('a streaming-message contributor can claim the stop control and relocate it inside a details panel', async () => {
  const before = new SummaryRenderer(config(), undefined, undefined, (message, next) => {
    const stop = message.claimStop?.()
    const rest = next()
    if (message.hasProcessMessage) return rest
    return [...rest, h('details', h('summary', h.text('面板')), ...(stop ? [stop] : []))]
  }, undefined, undefined, undefined, markdownApi)
  const s1 = sink()
  before.begin(activity([]), s1.io)
  await settled()
  const root1 = s1.streams[0]!.updates[0]!
  assert.equal(root1.children.some(c => c.type === 'fallback' || c.type === 'button'), false)
  const details1 = root1.children.find(c => c.type === 'details')!
  assert.ok(details1)
  assert.equal(nodesOf(details1).some(n => n.type === 'button' && n.attrs.id === `${STOP_BUTTON_PREFIX}${SESSION}`), true)

  const after = new SummaryRenderer(config(), undefined, undefined, (message, next) => {
    const rest = next()
    const stop = message.claimStop?.()
    if (message.hasProcessMessage) return rest
    return [...rest, h('details', h('summary', h.text('面板')), ...(stop ? [stop] : []))]
  }, undefined, undefined, undefined, markdownApi)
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
    (message, next) => message.hasProcessMessage ? next() : [...next(), h('small', h.text(jobState))],
    undefined,
    undefined,
    async (chat, _handle, content) => {
      edited.push({ chat, content: content as unknown as Node })
    },
    markdownApi,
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

  await turn.end(activity([tool('bash'), text('已启动后台任务')], 'done'))
  assert.match(textOf(s.streams[0]!.closedWith), /后台任务 2 个运行中/)

  assert.equal(renderer.refresh(SESSION), true)
  await new Promise(resolve => { setTimeout(resolve, 400) })
  assert.equal(edited.length, 0)

  jobState = '后台任务已停止'
  assert.equal(renderer.refresh(SESSION), true)
  await new Promise(resolve => { setTimeout(resolve, 400) })
  assert.equal(edited.length, 1)
  assert.match(textOf(edited[0]!.content), /后台任务已停止/)

  renderer.dispose()
})

test('inherited silence suppresses later done, error and cancelled turns of the same renderer', async () => {
  const silences = new MemorySilenceStore()
  const { renderer, output, streams, sent } = turnHarness({ contribute: true, silences })
  await settled()
  assert.equal(streams.length, 1)
  assert.equal(await renderer.silence(SESSION), true)
  await output.end(activity([tool('bash'), text('旧答复')], 'done'))
  assert.deepEqual(sent, [])
  assert.equal(silences.isSilenced(SESSION), true)

  const cases: Array<[number, ImActivity['status'], string | undefined]> = [
    [2, 'done', undefined],
    [3, 'error', 'connection closed'],
    [4, 'cancelled', undefined],
  ]
  for (const [turnNumber, status, error] of cases) {
    const s = sink()
    const turn = renderer.begin(activity([text('还在工作')], 'running', undefined, turnNumber), s.io)
    await settled()
    assert.deepEqual(s.streams, [], `silent turn ${turnNumber} must not open a stream`)
    await turn.end(activity([tool('bash'), text('自动输出草稿')], status, error, turnNumber))
    assert.deepEqual(s.sent, [], `silent ${status} turn ${turnNumber} must not send anything`)
    assert.deepEqual(s.streams, [])
  }
  assert.equal(silences.isSilenced(SESSION), true)
})

test('a fresh renderer instance sharing the silence store stays silent, including on a new error turn', async () => {
  const silences = new MemorySilenceStore()
  const first = turnHarness({ silences })
  await settled()
  assert.equal(await first.renderer.silence(SESSION), true)
  await first.output.end(activity([], 'done'))

  const second = turnHarness({ contribute: true, silences, first: activity([], 'running', undefined, 7) })
  await settled()
  assert.deepEqual(second.streams, [])
  await second.output.end(activity([tool('bash')], 'error', '/home/agent/work: connection closed', 7))
  assert.deepEqual(second.streams, [])
  assert.deepEqual(second.sent, [])
})

test('silence and unsilence take effect with no active turn', async () => {
  const silences = new MemorySilenceStore()
  const { renderer, output, io, streams, sent } = turnHarness({ silences })
  await settled()
  await output.end(activity([text('第一轮')], 'done'))
  assert.match(textOf(streams[0]!.closedWith), /第一轮/)

  // Idle silence: no active turn, returns false but persists and blocks the next turn.
  assert.equal(await renderer.silence(SESSION), false)
  assert.equal(silences.isSilenced(SESSION), true)
  const blocked = renderer.begin(activity([text('不该发')], 'running', undefined, 2), io)
  await settled()
  await blocked.end(activity([text('不该发')], 'done', undefined, 2))
  assert.equal(streams.length, 1)
  assert.deepEqual(sent, [])

  // Idle unsilence: no active turn, returns false but clears the flag for the next turn.
  assert.equal(renderer.unsilence(SESSION), false)
  assert.equal(silences.isSilenced(SESSION), false)
  const visible = renderer.begin(activity([text('新答复')], 'running', undefined, 3), io)
  await settled()
  assert.equal(streams.length, 2)
  await visible.end(activity([text('新答复')], 'done', undefined, 3))
  assert.match(textOf(streams[1]!.closedWith), /新答复/)
  assert.deepEqual(sent, [])
})

test('a silent turn disposed for restart leaves no handle or restarting card, and abandon stays quiet', async () => {
  const stored = new Map<string, { chat: ImChatKey; handle: MessageHandle }>()
  const handleStore: StreamHandleStore = {
    get: (sid, chat) => stored.get(sid)?.chat === chat ? stored.get(sid)!.handle : undefined,
    save: (sid, chat, handle) => { stored.set(sid, { chat, handle }) },
    clear: (sid) => { stored.delete(sid) },
  }
  const previousHandle = { parts: [{ id: 'om_old', kind: 'card-inline', time: 1 }] } as unknown as MessageHandle
  stored.set(SESSION, { chat: CHAT, handle: previousHandle })
  const silences = new MemorySilenceStore()
  await silences.silence(SESSION)
  const renderer = new SummaryRenderer(
    config(), undefined, undefined, undefined, undefined, handleStore, undefined, markdownApi, silences,
  )
  const streamOpens: unknown[] = []
  const io: ImOutputIO = {
    chat: CHAT,
    stream: async (options) => {
      streamOpens.push(options)
      throw new Error('a silent turn must not open a stream')
    },
    send: async () => { throw new Error('a silent turn must not send') },
  }
  const turn = renderer.begin(activity([tool('bash')], 'running', undefined, 2), io)
  await settled()
  assert.deepEqual(streamOpens, [])
  assert.equal(stored.has(SESSION), false) // inherited silence drops the old resume handle
  await turn.end({ ...activity([tool('bash'), text('自动')], 'cancelled', undefined, 2), disposed: true })
  assert.equal(stored.has(SESSION), false)
  assert.deepEqual(streamOpens, [])

  // Even if a stale handle were still present, abandon must not post the exhausted-restart notice.
  stored.set(SESSION, { chat: CHAT, handle: previousHandle })
  let openedAbandon = false
  await renderer.abandon(SESSION, CHAT, async () => { openedAbandon = true; throw new Error('no open') })
  assert.equal(openedAbandon, false)
  assert.equal(stored.has(SESSION), false)

  // A turn silenced after it already published also leaves nothing behind on a graceful restart.
  const liveHandle = { parts: [{ id: 'om_live', kind: 'card-inline', time: 1 }] } as unknown as MessageHandle
  const streams: FakeStream[] = []
  const sent2: unknown[] = []
  let openOptions: any
  const io2: ImOutputIO = {
    chat: CHAT,
    stream: async (options) => {
      openOptions = options
      const stream = new FakeStream()
      streams.push(stream)
      return stream
    },
    send: async (content) => { sent2.push(content); return { status: 'confirmed' } as any },
  }
  const renderer2 = new SummaryRenderer(
    config(), undefined, undefined, undefined, undefined, handleStore, undefined, markdownApi, new MemorySilenceStore(),
  )
  const live = renderer2.begin(activity([], 'running', undefined, 1), io2)
  await settled()
  assert.equal(streams.length, 1)
  openOptions?.onOpen?.(liveHandle)
  assert.equal(stored.get(SESSION)?.handle, liveHandle)
  assert.equal(await renderer2.silence(SESSION), true)
  assert.equal(stored.has(SESSION), false)
  await live.end({ ...activity([text('旧草稿')], 'cancelled', undefined, 1), disposed: true })
  assert.equal(streams[0]!.closedWith, undefined)
  assert.equal(stored.has(SESSION), false)
  assert.deepEqual(sent2, [])
  await renderer2.abandon(SESSION, CHAT, async () => { throw new Error('no open') })
})

function applyHarness() {
  const listeners = new Map<string, ((...args: any[]) => any)[]>()
  const tools = new Map<string, any>()
  let registeredRenderer: any
  const ctx: any = {
    logger: { info() {}, warn() {}, error() {} },
    get: () => undefined,
    im: {
      markdown: markdownApi,
      chat: () => undefined,
      outputs: { register: (r: any) => { registeredRenderer = r; return () => {} } },
      sessions: {
        get: (id: string) => id === SESSION ? { sessionId: SESSION, chat: CHAT } : undefined,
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
          tools: { register: (def: any) => { tools.set(def.name, def); return () => {} } },
        })
      }
      return () => {}
    },
    effect: (fn: () => any) => { fn(); return () => {} },
    waterfall: (_name: string, _msg: any, next: () => any) => next(),
  }
  applySummary(ctx, config())
  const emit = (name: string, ...args: any[]) => {
    for (const fn of listeners.get(name) ?? []) fn(...args)
  }
  return {
    listeners,
    tools,
    get renderer(): any { return registeredRenderer },
    emit,
    emitSessionEvent: (sourceKind: string, sessionId: SessionId = SESSION) => {
      emit('session/event', { id: sessionId }, {
        type: 'user/message', data: { role: 'user', content: [], source: { kind: sourceKind } },
      })
    },
  }
}

test('applySummary keeps silence when no_output arrives with no active turn and only a human message clears it while idle', async () => {
  const h = applyHarness()
  await settled() // renderer registration follows the async store start
  const noOutput = h.tools.get(NO_OUTPUT_TOOL)
  const idleResult = await noOutput.execute({}, { agent: { session: { id: SESSION } } })
  assert.equal(idleResult.status, 'silent')
  assert.equal(idleResult.withdrawn, false)

  for (const kind of ['session-auto-resume', 'self-notify', 'schedule', 'agent-message']) h.emitSessionEvent(kind)
  for (const turnNumber of [1, 2]) {
    const s = sink()
    const turn = h.renderer.begin(activity([], 'running', undefined, turnNumber), s.io)
    turn.update(activity([tool('bash')], 'running', undefined, turnNumber), 'tool')
    await settled()
    await turn.end(activity([tool('bash'), text('自动输出草稿')], 'done', undefined, turnNumber))
    assert.deepEqual(s.streams, [], `automated source must not clear sticky silence (turn ${turnNumber})`)
    assert.deepEqual(s.sent, [])
  }

  h.emitSessionEvent('im')
  const s3 = sink()
  const turn3 = h.renderer.begin(activity([], 'running', undefined, 3), s3.io)
  turn3.update(activity([tool('bash')], 'running', undefined, 3), 'tool')
  await settled()
  assert.equal(s3.streams.length, 1)
  await turn3.end(activity([tool('bash'), text('真人消息后的答复')], 'done', undefined, 3))
  assert.deepEqual(s3.sent, [])
  assert.match(textOf(s3.streams[0]!.closedWith), /真人消息后的答复/)

  // Silence again mid-turn, then clear it with the GUI `user` source while the session is idle.
  const s4 = sink()
  const turn4 = h.renderer.begin(activity([], 'running', undefined, 4), s4.io)
  turn4.update(activity([tool('bash')], 'running', undefined, 4), 'tool')
  await settled()
  assert.equal(await h.renderer.silence(SESSION, 4), true)
  await turn4.end(activity([tool('bash'), text('再次静默草稿')], 'done', undefined, 4))
  assert.deepEqual(s4.sent, [])

  h.emitSessionEvent('user')
  const s5 = sink()
  const turn5 = h.renderer.begin(activity([], 'running', undefined, 5), s5.io)
  turn5.update(activity([tool('bash')], 'running', undefined, 5), 'tool')
  await settled()
  assert.equal(s5.streams.length, 1)
  await turn5.end(activity([tool('bash'), text('GUI 真人消息后的答复')], 'done', undefined, 5))
  assert.deepEqual(s5.sent, [])
  assert.match(textOf(s5.streams[0]!.closedWith), /GUI 真人消息后的答复/)
})

test('applySummary forgets the old sessionId silence when im/session/reset fires', async () => {
  const h = applyHarness()
  await settled() // renderer registration follows the async store start
  const s1 = sink()
  const turn = h.renderer.begin(activity([], 'running', undefined, 1), s1.io)
  await settled()
  assert.equal(await h.renderer.silence(SESSION, 1), true)
  await turn.end(activity([], 'done', undefined, 1))
  assert.deepEqual(s1.sent, [])

  h.emit('im/session/reset', { sessionId: SESSION }, 'user-request')
  await settled()

  const s2 = sink()
  const next = h.renderer.begin(activity([], 'running', undefined, 1), s2.io)
  await settled()
  assert.equal(s2.streams.length, 1)
  await next.end(activity([text('重置后的新会话')], 'done', undefined, 1))
  assert.match(textOf(s2.streams[0]!.closedWith), /重置后的新会话/)
})
