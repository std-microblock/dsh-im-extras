/**
 * Inline `satori-tsx` fence integration on `ctx.im.fences`: verifies that `ImCardsService` registers `satori-tsx`,
 * expands `<PromptChoices>` inside ordinary `ctx.im.send(chat, h.markdown(...))` messages (such as `im_reply` on QQ),
 * adopts onto the sent handle, handles button clicks with QQ recall-and-resend while preserving surrounding markdown,
 * and discards un-adopted cards when a send fails.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { ImFenceRegistry, type ImChatKey } from '@deepseek-ai/dsh-im'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { CARD_FENCE, Config, ImCardsService } from '../src/index.ts'
import { vendor } from './vendor.ts'

const core = await vendor('plugin-im-core')
const qq = await vendor('plugin-im-adapter-qq')

const CHAT = 'qq:test|group:g1' as ImChatKey
const REF = { id: 'group:g1', type: 'group' }
const SESSION = 'im-worker-1' as SessionId

async function harness() {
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
  const fences = new ImFenceRegistry()
  let seq = 0
  const sent: { id: string; content: any; referrer?: unknown }[] = []
  const deleted: string[] = []
  const delivered: { session: string; text: string }[] = []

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

  const im: any = {
    fences,
    bot: () => bot,
    chat: () => ({ ref: REF }),
    send: async (chat: ImChatKey, content: any, options: any = {}) => {
      const expanded = await fences.expandContent(content, {
        chat,
        ...options.session === undefined ? {} : { session: options.session },
        ...options.requester === undefined ? {} : { requester: options.requester },
      })
      const payload = expanded === undefined ? content : expanded.content
      const id = `qm_${++seq}`
      const handle = {
        bot: 'qq:test', target: { chat: REF }, mode: 'markdown',
        parts: [{ id, kind: 'message', time: 0 }], createdAt: Date.now(), edits: 0, content: payload,
      }
      sent.push({ id, content: payload, referrer: options.referrer })
      if (expanded !== undefined) {
        await expanded.adopt(handle as any)
        expanded.dispose(true)
      }
      return { status: 'confirmed', handle }
    },
    sessions: {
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

  const ctx = new Context()
  ctx.provide('im', im as never)
  ctx.provide('storageDomain', { open: async () => domain } as never)
  const fiber = ctx.plugin(ImCardsService, Config({
    maxLive: 4, memoryBytes: 16 << 20, cpuMs: 1000, editIntervalMs: 200, snapshotDelayMs: 50,
    maxModules: 4, maxSourceBytes: 1e5, agentPerMinute: 6, agentMaxChars: 2000, maxSlotsPerTurn: 4,
    dataDir: '', filesMaxBytes: 1 << 20, fetchTimeoutMs: 5000, fetchMaxBytes: 1 << 20,
    fetchPerMinute: 20, fetchConcurrent: 3, fetchHosts: [], fetchAllowPrivate: false,
  }))
  await fiber

  return { ctx, fiber, im, fences, sent, deleted, delivered, tables }
}

function findButtons(node: any): any[] {
  if (!node || typeof node !== 'object') return []
  if (Array.isArray(node)) return node.flatMap(findButtons)
  const own = node.type === 'button' ? [node] : []
  return [...own, ...(Array.isArray(node.children) ? node.children.flatMap(findButtons) : [])]
}

test('ImCardsService registers satori-tsx on ctx.im.fences and handles inline PromptChoices in im.send on QQ', async () => {
  const h = await harness()
  try {
    assert.ok(h.fences.get(CARD_FENCE), 'satori-tsx fence renderer should be registered')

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

    const res = await h.im.send(CHAT, core.h.markdown(text), {
      session: SESSION,
      requester: { id: 'u_block', name: 'block' },
    })
    assert.equal(res.status, 'confirmed')
    assert.equal(h.sent.length, 1)
    assert.equal(core.readDirectives(h.sent[0]!.content).preferExpressiveMode, true)

    const buttons = findButtons(h.sent[0]!.content)
    assert.equal(buttons.length, 2)
    assert.equal(core.toText(buttons[0]), '[老乡鸡米饭]')
    assert.equal(core.toText(buttons[1]), '[江西小炒]')

    // Click button 0 as the requester on QQ: triggers agent.send + recalls old message + resends with surrounding markdown.
    h.ctx.emit('im/button' as never, {
      id: buttons[0].attrs.id,
      chat: { key: CHAT, ref: REF },
      user: { id: 'u_block', name: 'block' },
      bot: h.im.bot(CHAT),
      time: Date.now(),
      message: { key: `qq:test|${h.sent[0]!.id}`, seq: 1, chat: { key: CHAT, ref: REF } },
      raw: { referrer: { eventId: 'evt-1' } },
    })
    await new Promise(r => setTimeout(r, 260))

    assert.equal(h.delivered.length, 1)
    assert.equal(h.delivered[0]!.session, SESSION)
    assert.match(h.delivered[0]!.text, /点老乡鸡，配个套餐/)
    assert.equal(h.sent.length, 2, 'QQ should republish updated host message on click')
    assert.deepEqual(h.deleted, ['qm_1'], 'QQ should recall the replaced message')
    const serializedResend = JSON.stringify(h.sent[1]!.content)
    assert.match(serializedResend, /杭州财富中心酒店公寓/)
    assert.match(serializedResend, /老乡鸡 月售8000/)
    assert.match(serializedResend, /已选择.*老乡鸡米饭/)
  } finally {
    await h.ctx.fiber.dispose()
    assert.equal(h.fences.get(CARD_FENCE), undefined, 'disposing ImCardsService unregisters satori-tsx')
  }
})

test('failed send discards un-adopted satori-tsx slot cards from storage and memory', async () => {
  const h = await harness()
  try {
    const expanded = await h.fences.expandContent(
      core.h.markdown('```satori-tsx\nexport default <PromptChoices options={["A"]} />\n```'),
      { chat: CHAT, session: SESSION, requester: { id: 'u_block' } },
    )
    assert.ok(expanded)
    assert.equal(h.tables.get('cards')?.size, 1)
    expanded.dispose(false)
    await new Promise(r => setTimeout(r, 30))
    assert.equal(h.tables.get('cards')?.size, 0, 'un-adopted slot card record should be deleted')
  } finally {
    await h.ctx.fiber.dispose()
  }
})
