/**
 * Unified `im/publish` around-waterfall integration for `dsh-im-card`:
 * - Single sends (`im_send`, `im_reply`, `router_reply`): expands `<pre lang="satori-tsx">` (e.g. `<PromptChoices>`)
 *   on QQ, sets `directives.preferExpressiveMode = true`, adopts onto the sent handle, handles clicks with QQ
 *   recall-and-resend while preserving surrounding elements, and discards un-adopted cards when a send fails/drops.
 * - Streaming (`update` + `close`): unclosed fence shows placeholder without booting a VM, closed fence boots async
 *   and calls `stream.refresh()`, `close` settles and adopts, process-card collapse and stream abort discard slots.
 * - `im/resolve-chat`: resolves `config.testChat` when `purpose === 'im_send_card_test'`.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import type {
  ImChat, ImChatKey, ImPublishContext, ImPublishResult, ImResolveChatRequest, ImSourceId,
} from '@deepseek-ai/dsh-im'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { Config, GENERATING_PLACEHOLDER, ImCardsService } from '../src/index.ts'
import { vendor } from './vendor.ts'

const core = await vendor('plugin-im-core')
const md = await vendor('plugin-im-markdown')
const qq = await vendor('plugin-im-adapter-qq')

const CHAT = 'qq:test|group:g1' as ImChatKey
const REF = { id: 'group:g1', type: 'group' as const }
const CHAT_INFO: ImChat = { key: CHAT, bot: 'qq:test', ref: REF, source: 's1' as ImSourceId }
const TEST_CHAT = 'qq:test|group:sandbox' as ImChatKey
const TEST_CHAT_INFO: ImChat = {
  key: TEST_CHAT, bot: 'qq:test', ref: { id: 'group:sandbox', type: 'group' }, source: 's1' as ImSourceId,
}
const SESSION = 'im-worker-1' as SessionId

async function harness(extraConfig: Record<string, unknown> = {}) {
  const modes = qq.QQBot.prototype.createModes.call({
    config: { linkPolicy: 'text', passive: { groupReplies: 5, c2cReplies: 4 } },
    keyboardEnabled: true,
  })
  const tables = new Map<string, Map<string, unknown>>()
  const domain = {
    table: (name: string) => {
      let t = tables.get(name)
      if (!t) tables.set(name, t = new Map())
      return {
        get: (k: string) => structuredClone(t!.get(k)),
        put: async (k: string, v: unknown) => { t!.set(k, structuredClone(v)) },
        delete: async (k: string) => { t!.delete(k) },
        keys: () => t!.keys(),
        entries: () => t!.entries(),
      }
    },
    close: async () => {},
  }
  let seq = 0
  const sent: { id: string; content: any; directives: any; referrer?: unknown; session?: SessionId }[] = []
  const deleted: string[] = []
  const delivered: { session: string; text: string }[] = []
  let failNextSend = false
  let triggerSender: { id: string; name?: string } | undefined = { id: 'u_block', name: 'block' }

  const bot: any = {
    id: 'qq:test',
    platform: 'qq',
    modes,
    render: async (target: any, content: any) => {
      const { content: stripped } = core.splitDirectives(content)
      const result = core.transform(core.normalize(stripped), { bot, target, mode: modes.markdown })
      return { mode: 'markdown', payloads: result.msgs, report: result.report }
    },
    handleOf: (ref: any, mode?: string, kind?: string) => ({
      bot: 'qq:test', target: { chat: ref.chat }, mode: mode ?? 'markdown',
      parts: [{ id: ref.id, kind: kind ?? 'message', time: 0 }], createdAt: Date.now(), edits: 0,
      content: core.h('message'),
    }),
    edit: async () => { throw new Error('qq cannot edit') },
    send: async () => { throw new Error('use ctx.im.send') },
    delete: async (handle: any) => { deleted.push(handle.parts[0].id) },
  }

  const ctx = new Context()

  const parseContent = (raw: any, final = true): { content: any; directives: any; unclosedFences: Set<any> } => {
    const { content: stripped, directives } = core.splitDirectives(raw)
    if (typeof stripped === 'string') {
      const parsed = md.fromMarkdownWithMeta(stripped)
      const unclosedFences = new Set<any>()
      if (!final && parsed.trailingUnclosedFence && parsed.elements.at(-1)?.type === 'pre') {
        unclosedFences.add(parsed.elements.at(-1))
      }
      return { content: core.normalize(core.h('message', ...parsed.elements)), directives, unclosedFences }
    }
    return { content: core.normalize(stripped), directives, unclosedFences: new Set() }
  }

  const im: any = {
    bot: () => bot,
    chat: (key: ImChatKey) => (key === TEST_CHAT ? TEST_CHAT_INFO : key === CHAT ? CHAT_INFO : undefined),
    send: async (chat: ImChatKey, raw: any, options: any = {}): Promise<ImPublishResult> => {
      const { content, directives } = parseContent(raw, true)
      const publishCtx: ImPublishContext = {
        chat,
        chatInfo: im.chat(chat) ?? CHAT_INFO,
        options,
        content,
        directives,
        final: true,
      }
      return await ctx.waterfall('im/publish', publishCtx, async () => {
        if (failNextSend) {
          failNextSend = false
          return { status: 'failed' as const, error: 'blocked by guard', dropped: true as const }
        }
        const id = `qm_${++seq}`
        const handle = {
          bot: 'qq:test', target: { chat: REF }, mode: 'markdown',
          parts: [{ id, kind: 'message', time: 0 }], createdAt: Date.now(), edits: 0, content: publishCtx.content,
        }
        sent.push({
          id, content: publishCtx.content, directives: { ...publishCtx.directives },
          referrer: options.referrer, session: options.session,
        })
        return { status: 'confirmed' as const, handle }
      })
    },
    sessions: {
      trigger: () => (triggerSender === undefined ? undefined : { sender: triggerSender }),
      deliver: async (session: string, payload: any) => {
        const text = Array.isArray(payload.content)
          ? payload.content.map((b: any) => b.text ?? '').join('')
          : String(payload.content ?? '')
        delivered.push({ session, text })
      },
      agent: async () => undefined,
    },
    history: { latest: () => undefined, before: () => [], after: () => [], get: () => undefined },
  }

  ctx.provide('im', im as never)
  ctx.provide('storageDomain', { open: async () => domain } as never)
  const fiber = ctx.plugin(ImCardsService, Config({
    maxLive: 4, memoryBytes: 16 << 20, cpuMs: 1000, editIntervalMs: 200, snapshotDelayMs: 50,
    maxModules: 4, maxSourceBytes: 1e5, agentPerMinute: 6, agentMaxChars: 2000, maxSlotsPerTurn: 4,
    dataDir: '', filesMaxBytes: 1 << 20, fetchTimeoutMs: 5000, fetchMaxBytes: 1 << 20,
    fetchPerMinute: 20, fetchConcurrent: 3, fetchHosts: [], fetchAllowPrivate: false,
    ...extraConfig,
  }))
  await fiber

  return {
    ctx, fiber, im, sent, deleted, delivered, tables,
    setFailNextSend: (v: boolean) => { failNextSend = v },
    setTriggerSender: (s: { id: string; name?: string } | undefined) => { triggerSender = s },
    parseContent,
  }
}

function findButtons(node: any): any[] {
  if (!node || typeof node !== 'object') return []
  if (Array.isArray(node)) return node.flatMap(findButtons)
  const own = node.type === 'button' ? [node] : []
  return [...own, ...(Array.isArray(node.children) ? node.children.flatMap(findButtons) : [])]
}

test('im/publish handles single send with PromptChoices on QQ, adopts, and preserves surrounding markdown on click', async () => {
  const h = await harness()
  try {
    const text = [
      '送到 **杭州财富中心酒店公寓** 对吧？挑一个：',
      '',
      '```satori-tsx',
      'export default <PromptChoices options={[',
      '  { label: "老乡鸡米饭", prompt: "点老乡鸡，配个套餐", variant: "primary_filled" },',
      '  { label: "江西小炒", prompt: "点江西小炒" },',
      ']} />',
      '```',
      '',
      '- 老乡鸡 月售8000',
      '- 江西小炒 月售4000',
    ].join('\n')

    const res = await h.im.send(CHAT, text, { session: SESSION })
    assert.equal(res.status, 'confirmed')
    assert.equal(h.sent.length, 1)
    assert.equal(h.sent[0]!.directives.preferExpressiveMode, true)

    const buttons = findButtons(h.sent[0]!.content)
    assert.equal(buttons.length, 2)
    assert.equal(core.toText(buttons[0]), '[老乡鸡米饭]')
    assert.equal(core.toText(buttons[1]), '[江西小炒]')

    // Click button 0 as the requester on QQ: triggers agent.send + recalls old message + resends with surrounding elements.
    h.ctx.emit('im/button' as never, {
      id: buttons[0].attrs.id,
      chat: CHAT_INFO,
      user: { id: 'u_block', name: 'block' },
      bot: h.im.bot(CHAT),
      time: Date.now(),
      message: { key: `qq:test|${h.sent[0]!.id}`, seq: 1, chat: CHAT_INFO },
      raw: { referrer: { eventId: 'evt-1' } },
    })
    await new Promise(r => setTimeout(r, 260))

    assert.equal(h.delivered.length, 1)
    assert.equal(h.delivered[0]!.session, SESSION)
    assert.match(h.delivered[0]!.text, /点老乡鸡，配个套餐/)
    assert.equal(h.sent.length, 2, 'QQ should republish updated host message on click')
    assert.equal(h.sent[1]!.session, SESSION, 'resend preserves owning session')
    assert.deepEqual(h.deleted, ['qm_1'], 'QQ should recall the replaced message')
    const serializedResend = JSON.stringify(h.sent[1]!.content)
    assert.match(serializedResend, /杭州财富中心酒店公寓/)
    assert.match(serializedResend, /老乡鸡 月售8000/)
    assert.match(serializedResend, /已选择.*老乡鸡米饭/)
  } finally {
    await h.ctx.fiber.dispose()
  }
})

test('im/publish failed or dropped send discards un-adopted satori-tsx slot cards', async () => {
  const h = await harness()
  try {
    h.setFailNextSend(true)
    const res = await h.im.send(CHAT, '```satori-tsx\nexport default <PromptChoices options={["A"]} />\n```', {
      session: SESSION,
    })
    assert.equal(res.status, 'failed')
    assert.equal(h.tables.get('cards')?.size ?? 0, 0, 'un-adopted slot card record must be deleted')
    assert.equal(h.tables.get('hosts')?.size ?? 0, 0, 'no host record created on failed send')
  } finally {
    await h.ctx.fiber.dispose()
  }
})

test('im/publish streaming lifecycle: unclosed placeholder -> async boot + refresh -> close adopt', async () => {
  const h = await harness()
  try {
    const streamId = 'stream-1'
    let frameSeq = 0
    const abortCleanups = new Set<() => void>()
    const frames: { content: any; directives: any; final: boolean }[] = []
    let latestMarkdown = ''
    let refreshCount = 0
    let onRefresh: (() => void) | undefined

    const runFrame = async (markdown: string, final: boolean): Promise<ImPublishResult> => {
      latestMarkdown = markdown
      const parsed = md.fromMarkdownWithMeta(markdown)
      const unclosedFences = new Set<any>()
      if (!final && parsed.trailingUnclosedFence && parsed.elements.at(-1)?.type === 'pre') {
        unclosedFences.add(parsed.elements.at(-1))
      }
      const publishCtx: ImPublishContext = {
        chat: CHAT,
        chatInfo: CHAT_INFO,
        options: { session: SESSION },
        content: core.h('message', ...parsed.elements),
        directives: { preferStreamableMode: false, preferExpressiveMode: false },
        final,
        stream: {
          id: streamId,
          strategy: 'edit',
          final,
          frame: ++frameSeq,
          unclosedFences,
          refresh: () => {
            refreshCount++
            void runFrame(latestMarkdown, false).then(() => { onRefresh?.() })
          },
          onAbort: (cb) => {
            abortCleanups.add(cb)
            return () => { abortCleanups.delete(cb) }
          },
        },
      }
      return await h.ctx.waterfall('im/publish', publishCtx, async () => {
        frames.push({ content: publishCtx.content, directives: { ...publishCtx.directives }, final })
        if (!final) return { status: 'queued' as const }
        const handle = {
          bot: 'qq:test', target: { chat: REF }, mode: 'markdown',
          parts: [{ id: 'qm_stream_final', kind: 'message', time: 0 }], createdAt: Date.now(), edits: 0,
          content: publishCtx.content,
        }
        return { status: 'confirmed' as const, handle }
      })
    }

    // Frame 1: unclosed fence -> shows generating placeholder without booting VM.
    await runFrame('请确认：\n```satori-tsx\nexport default <PromptChoices options={["确定"', false)
    assert.equal(frames.length, 1)
    assert.equal(frames[0]!.directives.preferExpressiveMode, true)
    assert.match(core.toText(frames[0]!.content), new RegExp(GENERATING_PLACEHOLDER))
    assert.equal(h.tables.get('cards')?.size ?? 0, 0, 'unclosed fence must not boot VM')

    // Frame 2: closing fence arrives -> boots VM asynchronously and calls refresh() once ready.
    const refreshed = new Promise<void>((resolve) => { onRefresh = resolve })
    const closedMd = '请确认：\n```satori-tsx\nexport default <PromptChoices options={["确定", "取消"]} />\n```'
    await runFrame(closedMd, false)
    assert.match(core.toText(frames[1]!.content), /正在加载卡片/)
    await refreshed
    assert.ok(refreshCount >= 1, 'async VM boot must trigger stream.refresh()')
    assert.equal(findButtons(frames.at(-1)!.content).length, 2, 'refreshed frame carries live buttons')

    // Frame 3: stream close -> settles and adopts onto final handle; abort cleanup unregistered.
    const closeRes = await runFrame(closedMd, true)
    assert.equal(closeRes.status, 'confirmed')
    assert.equal(findButtons(frames.at(-1)!.content).length, 2)
    assert.equal(h.tables.get('cards')?.size, 1)
    assert.equal(h.tables.get('hosts')?.size, 1)
    assert.equal(abortCleanups.size, 0, 'abort cleanup removed after final close')
  } finally {
    await h.ctx.fiber.dispose()
  }
})

test('im/publish streaming collapse (no card on final) and stream abort both discard mounted slots', async () => {
  const h = await harness()
  try {
    const abortCallbacks = new Map<string, Set<() => void>>()
    const refreshWaiters = new Map<string, () => void>()
    const runFrame = async (streamId: string, content: any, final: boolean) => {
      const cbs = abortCallbacks.get(streamId) ?? new Set<() => void>()
      abortCallbacks.set(streamId, cbs)
      const publishCtx: ImPublishContext = {
        chat: CHAT,
        chatInfo: CHAT_INFO,
        options: { session: SESSION },
        content,
        directives: { preferStreamableMode: false, preferExpressiveMode: false },
        final,
        stream: {
          id: streamId,
          strategy: 'edit',
          final,
          frame: 1,
          unclosedFences: new Set(),
          refresh: () => { refreshWaiters.get(streamId)?.() },
          onAbort: (cb) => { cbs.add(cb); return () => { cbs.delete(cb) } },
        },
      }
      return await h.ctx.waterfall('im/publish', publishCtx, async () => (
        final
          ? { status: 'confirmed' as const, handle: { bot: 'qq:test', target: { chat: REF }, mode: 'markdown', parts: [{ id: 'qm_x', kind: 'message', time: 0 }], createdAt: 0, edits: 0, content: publishCtx.content } }
          : { status: 'queued' as const }
      ))
    }

    const cardMsg = core.h('message', core.h('pre', { lang: 'satori-tsx' }, core.h.text('export default <PromptChoices options={["A"]} />')))

    // Case 1: stream collapses to process link (no satori-tsx on final) -> discards intermediate card.
    const mounted1 = new Promise<void>((resolve) => { refreshWaiters.set('stream-collapse', resolve) })
    await runFrame('stream-collapse', cardMsg, false)
    await mounted1
    assert.equal(h.tables.get('cards')?.size, 1)
    await runFrame('stream-collapse', core.h('message', core.h('small', core.h.text('查看过程'))), true)
    assert.equal(h.tables.get('cards')?.size, 0, 'collapsing stream without card must discard intermediate slots')
    assert.equal(abortCallbacks.get('stream-collapse')?.size, 0)

    // Case 2: stream aborts mid-flight -> onAbort discards intermediate card.
    const mounted2 = new Promise<void>((resolve) => { refreshWaiters.set('stream-abort', resolve) })
    await runFrame('stream-abort', cardMsg, false)
    await mounted2
    assert.equal(h.tables.get('cards')?.size, 1)
    for (const cb of [...(abortCallbacks.get('stream-abort') ?? [])]) cb()
    await new Promise(r => setTimeout(r, 50))
    assert.equal(h.tables.get('cards')?.size, 0, 'aborted stream must discard intermediate slots')
  } finally {
    await h.ctx.fiber.dispose()
  }
})

test('im/resolve-chat resolves configured testChat only for im_send_card_test', async () => {
  const h = await harness({ testChat: TEST_CHAT })
  try {
    const req = (purpose: string, requested?: string): ImResolveChatRequest => ({
      session: {
        sessionId: SESSION, key: 'k', owner: 'o', generation: 1, createdAt: 0, lastActiveAt: 0, chat: CHAT,
        composition: { agentPreset: 'p', cwd: '/w', provider: 'p', model: 'm' },
      },
      kind: 'write',
      purpose,
      ...requested === undefined ? {} : { requested },
    })

    const resolved = await h.ctx.waterfall('im/resolve-chat', req('im_send_card_test', TEST_CHAT), async () => {
      throw new Error('should not fall through')
    })
    assert.equal(resolved.key, TEST_CHAT)

    let fellThrough = false
    const other = await h.ctx.waterfall('im/resolve-chat', req('im_send_card', TEST_CHAT), async () => {
      fellThrough = true
      return CHAT_INFO
    })
    assert.equal(fellThrough, true, 'regular im_send_card must not bypass chat access checks via testChat')
    assert.equal(other.key, CHAT)
  } finally {
    await h.ctx.fiber.dispose()
  }
})
