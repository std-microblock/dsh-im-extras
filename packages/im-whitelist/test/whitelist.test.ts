import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { h, type Element } from '@deepseek-ai/cordis-plugin-im-core'
import {
  ImError,
  type ImApi, type ImButtonEvent, type ImChat, type ImChatKey, type ImMessage, type ImMessageEvent,
  type ImMessageKey, type ImPublishContext, type ImResolveChatRequest, type ImSessionRecord,
} from '@deepseek-ai/dsh-im'
import {
  APPLY_BUTTON_PREFIX,
  APPROVE_BUTTON_PREFIX,
  Config,
  ImWhitelistHost,
  REJECT_BUTTON_PREFIX,
  REVOKE_BUTTON_PREFIX,
  handlePanelCommand,
  handlePanelRead,
} from '../src/index.ts'
import type { PanelChatSessionsResponse, PanelUserCandidatesResponse, PanelWhitelistOverview } from '../src/panel-types.ts'

const BOT_ID = 'lark:cli_test_app'
const APPROVAL_CHAT_ID = 'oc_workbench'
const APPROVAL_CHAT_KEY = `${BOT_ID}|${APPROVAL_CHAT_ID}`
const TEST_GROUP_ID = 'oc_test_group'
const TEST_GROUP_KEY = `${BOT_ID}|${TEST_GROUP_ID}`
const NEW_GROUP_ID = 'oc_new_group'
const NEW_GROUP_KEY = `${BOT_ID}|${NEW_GROUP_ID}`
const NEW_GROUP_THREAD_ID = 'omt_thread_new_1'
const NEW_GROUP_THREAD_KEY = `${BOT_ID}|${NEW_GROUP_THREAD_ID}`
const TEST_GROUP_THREAD_ID = 'omt_thread_test_1'
const TEST_GROUP_THREAD_KEY = `${BOT_ID}|${TEST_GROUP_THREAD_ID}`
const DM_CHAT_ID = 'oc_dm_alice'
const DM_CHAT_KEY = `${BOT_ID}|${DM_CHAT_ID}`

/** Serialize a v4 element tree into flat text + collected buttons for easy assertions. */
function inspectElement(node: unknown): { text: string; buttons: Array<{ id?: string; label: string }> } {
  const texts: string[] = []
  const buttons: Array<{ id?: string; label: string }> = []
  const walk = (item: unknown): void => {
    if (typeof item === 'string') {
      texts.push(item)
      return
    }
    if (!item || typeof item !== 'object') return
    if (Array.isArray(item)) {
      for (const child of item) walk(child)
      return
    }
    const el = item as { type?: string; attrs?: Record<string, unknown>; children?: unknown[] }
    if (el.type === 'text' && typeof el.attrs?.content === 'string') {
      texts.push(el.attrs.content)
    }
    if (el.type === 'button') {
      const inner = inspectElement(el.children ?? [])
      buttons.push({
        ...(typeof el.attrs?.id === 'string' ? { id: el.attrs.id } : {}),
        label: inner.text.trim(),
      })
    }
    if (Array.isArray(el.children)) {
      for (const child of el.children) walk(child)
    }
  }
  walk(node)
  return { text: texts.join(' '), buttons }
}

/** Reusable in-memory storage domain mock that persists across host restarts in tests. */
function createMemoryStorage() {
  let globalVal: unknown
  const tables = new Map<string, Map<string, unknown>>()
  const getTable = (name: string) => {
    let tbl = tables.get(name)
    if (!tbl) {
      tbl = new Map<string, unknown>()
      tables.set(name, tbl)
    }
    return tbl
  }
  return {
    async open(spec: { global?: { initial: unknown }; tables: Record<string, unknown> }) {
      if (globalVal === undefined && spec.global) {
        globalVal = structuredClone(spec.global.initial)
      }
      return {
        global: {
          get: () => structuredClone(globalVal),
          set: async (v: unknown) => { globalVal = structuredClone(v) },
        },
        table: (name: string) => {
          const tbl = getTable(name)
          return {
            get: (k: string) => {
              const v = tbl.get(k)
              return v === undefined ? undefined : structuredClone(v)
            },
            entries: () => [...tbl.entries()].map(([k, v]) => [k, structuredClone(v)] as [string, unknown])[Symbol.iterator](),
            get size() { return tbl.size },
            put: async (k: string, v: unknown) => { tbl.set(k, structuredClone(v)) },
            delete: async (k: string) => tbl.delete(k),
          }
        },
        close: async () => {},
      }
    },
  }
}

interface HarnessEnv {
  ctx: Context
  host: ImWhitelistHost
  sent: Array<{ chatKey: string; messageId: string; content: unknown }>
  edited: Array<{ chatId: string; messageId: string; content: unknown }>
  stoppedSessions: string[]
  clock: { now: number }
  emitButton: (opts: {
    id: string
    chatId: string
    chatType?: 'group' | 'direct' | 'topic' | 'thread'
    messageId?: string
    userId: string
    userName?: string
  }) => Promise<{ toast?: { type: string; content: string } } | undefined>
  makeMessageEvent: (opts: {
    chatId: string
    chatType?: 'group' | 'direct' | 'topic' | 'thread'
    chatName?: string
    parentChatId?: string
    parentChatType?: 'group' | 'topic'
    parentChatName?: string
    senderId: string
    senderName?: string
    addressed?: boolean
    text?: string
    msgId?: string
    quoteKey?: string
  }) => { event: ImMessageEvent; replies: Array<{ messageId: string; content: unknown }> }
  recreateHost: (overrides?: Partial<Config>) => Promise<ImWhitelistHost>
  admittedChats: Map<string, ImChat>
}

async function setupHarness(configOverrides: Partial<Config> = {}): Promise<HarnessEnv> {
  const storage = createMemoryStorage()
  const clock = { now: 1_760_000_000_000 }
  let msgSeq = 100
  const sent: Array<{ chatKey: string; messageId: string; content: unknown }> = []
  const edited: Array<{ chatId: string; messageId: string; content: unknown }> = []
  const stoppedSessions: string[] = []
  const historyMap = new Map<string, ImMessage>()

  const sessionsList: ImSessionRecord[] = [
    {
      sessionId: 'im-router-test' as ImSessionRecord['sessionId'],
      key: `dispatch:chat:${TEST_GROUP_KEY}`,
      owner: 'dispatch',
      composition: { agentPreset: 'im-dispatch', cwd: '/work', provider: 'p', model: 'm' },
      chat: TEST_GROUP_KEY as ImChatKey,
      generation: 1,
      createdAt: clock.now - 10_000,
      lastActiveAt: clock.now - 1000,
    },
    {
      sessionId: 'im-worker-new' as ImSessionRecord['sessionId'],
      key: 'task:42',
      owner: 'dispatch',
      parent: 'im-router-new' as ImSessionRecord['sessionId'],
      output: 'summary',
      composition: { agentPreset: 'im-dispatch-worker', cwd: '/work', provider: 'p', model: 'm' },
      chat: NEW_GROUP_KEY as ImChatKey,
      generation: 1,
      createdAt: clock.now - 5000,
      lastActiveAt: clock.now - 500,
    },
    {
      sessionId: 'im-worker-new-thread' as ImSessionRecord['sessionId'],
      key: `thread:${NEW_GROUP_THREAD_KEY}`,
      owner: 'dispatch',
      composition: { agentPreset: 'im-dispatch-worker', cwd: '/work', provider: 'p', model: 'm' },
      chat: NEW_GROUP_THREAD_KEY as ImChatKey,
      generation: 1,
      createdAt: clock.now - 4000,
      lastActiveAt: clock.now - 400,
    },
  ]

  const admittedChats = new Map<string, ImChat>([
    [APPROVAL_CHAT_KEY, { key: APPROVAL_CHAT_KEY as ImChatKey, bot: BOT_ID, ref: { id: APPROVAL_CHAT_ID, type: 'group', name: '审批群' }, source: 'team' as ImChat['source'] }],
    [TEST_GROUP_KEY, { key: TEST_GROUP_KEY as ImChatKey, bot: BOT_ID, ref: { id: TEST_GROUP_ID, type: 'group', name: 'test group' }, source: 'team' as ImChat['source'] }],
    [TEST_GROUP_THREAD_KEY, {
      key: TEST_GROUP_THREAD_KEY as ImChatKey,
      bot: BOT_ID,
      ref: { id: TEST_GROUP_THREAD_ID, type: 'thread', parent: { id: TEST_GROUP_ID, type: 'group', name: 'test group' }, rootMessageId: 'om_root_test' },
      parent: TEST_GROUP_KEY as ImChatKey,
      rootMessage: `${BOT_ID}|om_root_test` as ImMessageKey,
      source: 'team' as ImChat['source'],
    }],
    [NEW_GROUP_KEY, { key: NEW_GROUP_KEY as ImChatKey, bot: BOT_ID, ref: { id: NEW_GROUP_ID, type: 'group', name: '新业务研发群' }, source: 'team' as ImChat['source'] }],
    [NEW_GROUP_THREAD_KEY, {
      key: NEW_GROUP_THREAD_KEY as ImChatKey,
      bot: BOT_ID,
      ref: { id: NEW_GROUP_THREAD_ID, type: 'thread', parent: { id: NEW_GROUP_ID, type: 'group', name: '新业务研发群' }, rootMessageId: 'om_root_new' },
      parent: NEW_GROUP_KEY as ImChatKey,
      rootMessage: `${BOT_ID}|om_root_new` as ImMessageKey,
      source: 'team' as ImChat['source'],
    }],
    [DM_CHAT_KEY, { key: DM_CHAT_KEY as ImChatKey, bot: BOT_ID, ref: { id: DM_CHAT_ID, type: 'direct' }, source: 'team' as ImChat['source'] }],
  ])

  const mockBot = {
    id: BOT_ID,
    selfId: 'ou_bot_self',
    platform: 'feishu',
    api: {
      async getChat(chatId: string) {
        if (chatId === NEW_GROUP_ID) return { name: '新业务研发群', chat_mode: 'group' }
        if (chatId === APPROVAL_CHAT_ID) return { name: '审批群', chat_mode: 'group' }
        return { name: `群-${chatId}`, chat_mode: 'group' }
      },
    },
    async members(chat: { id: string }) {
      if (chat.id === APPROVAL_CHAT_ID) {
        return {
          data: [
            { id: 'ou_admin_1', name: '王管理员' },
            { id: 'ou_member_2', name: '李成员' },
          ],
        }
      }
      return { data: [] }
    },
    async send(target: { chat: { id: string; type: string } }, content: unknown) {
      const id = `om_bot_${String(++msgSeq)}`
      sent.push({ chatKey: `${BOT_ID}|${target.chat.id}`, messageId: id, content })
      return { handle: { bot: BOT_ID, target, mode: 'card', parts: [{ id, kind: 'card-inline', time: clock.now }], createdAt: clock.now, edits: 0 } }
    },
    handleOf(message: { id: string; chat: { id: string; type: string } }, mode = 'card', kind = 'card-inline') {
      return { bot: BOT_ID, target: { chat: message.chat }, mode, parts: [{ id: message.id, kind, time: clock.now }], createdAt: clock.now, edits: 0 }
    },
    async edit(handle: { target: { chat: { id: string } }; parts: Array<{ id: string }> }, content: unknown) {
      edited.push({ chatId: handle.target.chat.id, messageId: handle.parts[0]!.id, content })
      return { handle }
    },
  }

  const imMock = {
    sessions: {
      list: () => sessionsList,
      forChat: (chat: ImChatKey) => sessionsList.filter(s => s.chat === chat),
      stop: async (sid: string) => {
        stoppedSessions.push(sid)
        return true
      },
    },
    history: {
      get: (key: ImMessageKey) => historyMap.get(key),
      latest: (chat: ImChatKey) => (chat === TEST_GROUP_KEY ? { seq: 88 } as ImMessage : undefined),
      before: () => [],
      after: () => [],
    },
    bot: () => mockBot,
    chat: (key: ImChatKey) => admittedChats.get(key),
    members: async (chat: ImChatKey) => {
      const id = chat.split('|')[1] ?? chat
      return await mockBot.members({ id })
    },
    send: async (chat: ImChatKey, content: unknown) => {
      const id = `om_im_${String(++msgSeq)}`
      sent.push({ chatKey: chat, messageId: id, content })
      const msg = { key: `${BOT_ID}|${id}` as ImMessageKey } as ImMessage
      return { status: 'confirmed' as const, handle: { parts: [{ id }] }, message: msg }
    },
    status: () => ({
      bots: [{ id: BOT_ID, platform: 'feishu', sid: '1', status: 1 }],
      sources: [],
      sessions: sessionsList,
      pendingDeliveries: 0,
      pendingMessages: 0,
      recent: [],
    }),
  } as unknown as ImApi

  const dispatchMock = {
    async chats() {
      return [
        { chat: APPROVAL_CHAT_KEY, name: '审批群', type: 'group', firstSeenAt: clock.now - 100_000 },
        { chat: TEST_GROUP_KEY, name: 'test group', type: 'group', firstSeenAt: clock.now - 90_000 },
        { chat: NEW_GROUP_KEY, name: '新业务研发群', type: 'group', firstSeenAt: clock.now - 80_000 },
      ]
    },
    chatInfo(chatKey: string) {
      if (chatKey === APPROVAL_CHAT_KEY) return { name: '审批群', type: 'group' }
      if (chatKey === TEST_GROUP_KEY) return { name: 'test group', type: 'group' }
      if (chatKey === NEW_GROUP_KEY) return { name: '新业务研发群', type: 'group' }
      return undefined
    },
    isRouter: (key: string) => key.startsWith('dispatch:'),
    sessionTitle: (sid: string) => (sid === 'im-router-test' ? '[群路由] test group' : '#42 排查线上问题'),
    ephemeral: () => () => {},
    markEphemeral: () => {},
  }

  const tasksMock = {
    list: (filter?: { chat?: string }) => {
      const all = [
        {
          id: 42,
          title: '排查线上问题',
          session: 'im-worker-new',
          owner: 'im-router-new',
          chat: NEW_GROUP_KEY,
          createdAt: clock.now - 5000,
          updatedAt: clock.now - 500,
        },
      ]
      return filter?.chat ? all.filter(t => t.chat === filter.chat) : all
    },
  }

  const baseConfig: Config = {
    ...Config({}),
    botId: BOT_ID,
    approvalChat: APPROVAL_CHAT_ID,
    approvalChatName: '审批群',
    defaultAllowedChats: [APPROVAL_CHAT_ID, TEST_GROUP_ID],
    noticeCooldownMs: 0,
    ...configOverrides,
  }

  const makeCtxAndHost = async (cfg: Config) => {
    const ctx = new Context()
    ctx.provide('storageDomain', storage as never)
    ctx.provide('imDispatch', dispatchMock as never)
    ctx.provide('imTasks', tasksMock as never)
    const host = new ImWhitelistHost({ ctx, im: imMock, config: cfg, now: () => clock.now })
    await host.open()
    return { ctx, host }
  }

  let { ctx, host } = await makeCtxAndHost(baseConfig)

  const env: HarnessEnv = {
    get ctx() { return ctx },
    get host() { return host },
    sent,
    edited,
    stoppedSessions,
    clock,
    admittedChats,
    async emitButton(opts) {
      let answer: { toast?: { type: string; content: string } } | undefined
      const event: ImButtonEvent = {
        id: opts.id,
        chat: {
          key: `${BOT_ID}|${opts.chatId}` as ImChatKey,
          bot: BOT_ID,
          ref: { id: opts.chatId, type: (opts.chatType ?? 'group') as 'group' },
          source: 'team' as never,
        },
        user: { id: opts.userId, ...(opts.userName ? { name: opts.userName } : {}) },
        bot: mockBot as never,
        time: clock.now,
        raw: {
          id: opts.id,
          bot: mockBot as never,
          user: { id: opts.userId, ...(opts.userName ? { name: opts.userName } : {}) },
          chat: { id: opts.chatId, type: opts.chatType ?? 'group' },
          message: opts.messageId ? { id: opts.messageId, chat: { id: opts.chatId, type: opts.chatType ?? 'group' } } : undefined,
          time: clock.now,
          respond: async (reply) => { answer = reply as { toast?: { type: string; content: string } } },
        } as never,
      }
      ctx.emit('im/button', event)
      // Let async button pipeline settle.
      await new Promise(resolve => setTimeout(resolve, 25))
      return answer
    },
    makeMessageEvent(opts) {
      const replies: Array<{ messageId: string; content: unknown }> = []
      const chatKey = `${BOT_ID}|${opts.chatId}` as ImChatKey
      const msgId = opts.msgId ?? `om_in_${String(++msgSeq)}`
      const parentKey = opts.parentChatId ? `${BOT_ID}|${opts.parentChatId}` as ImChatKey : undefined
      const chat: ImChat = {
        key: chatKey,
        bot: BOT_ID,
        ref: opts.chatType === 'thread' && opts.parentChatId
          ? {
              id: opts.chatId,
              type: 'thread',
              parent: {
                id: opts.parentChatId,
                type: opts.parentChatType ?? 'group',
                ...(opts.parentChatName ? { name: opts.parentChatName } : {}),
              },
              rootMessageId: 'om_root',
            }
          : {
              id: opts.chatId,
              type: (opts.chatType ?? 'group') as 'group' | 'direct' | 'topic',
              ...(opts.chatName ? { name: opts.chatName } : {}),
            },
        ...(parentKey ? { parent: parentKey, rootMessage: `${BOT_ID}|om_root` as ImMessageKey } : {}),
        source: 'team' as ImChat['source'],
      }
      const msg: ImMessage = {
        key: `${BOT_ID}|${msgId}` as ImMessageKey,
        seq: msgSeq,
        chat,
        sender: { id: opts.senderId, ...(opts.senderName ? { name: opts.senderName } : {}), self: false },
        content: { type: 'message', attrs: {}, children: [] } as Element<'message'>,
        text: opts.text ?? 'hello',
        ...(opts.quoteKey ? { quote: { key: opts.quoteKey as ImMessageKey } } : {}),
        mentions: { self: opts.addressed ?? false, all: false, users: [] },
        addressed: opts.chatType === 'direct' ? true : (opts.addressed ?? false),
        time: clock.now,
        via: 'platform',
      }
      historyMap.set(msg.key, msg)
      const event: ImMessageEvent = {
        message: msg,
        source: { id: 'team', bot: BOT_ID, writable: true, store: 'all' },
        bot: mockBot as never,
        reply: async (content) => {
          const id = `om_rep_${String(++msgSeq)}`
          replies.push({ messageId: id, content })
          return { status: 'confirmed', handle: { parts: [{ id }] } as never, message: { key: `${BOT_ID}|${id}` as ImMessageKey } as ImMessage }
        },
        send: async (content) => {
          const id = `om_snd_${String(++msgSeq)}`
          replies.push({ messageId: id, content })
          return { status: 'confirmed', handle: { parts: [{ id }] } as never, message: { key: `${BOT_ID}|${id}` as ImMessageKey } as ImMessage }
        },
        deliver: async () => {},
      }
      return { event, replies }
    },
    async recreateHost(overrides = {}) {
      await host.dispose()
      const next = await makeCtxAndHost({ ...baseConfig, ...overrides })
      ctx = next.ctx
      host = next.host
      return host
    },
  }

  return env
}

test('default whitelist seeds once and does not re-add revoked chats on restart', async () => {
  const env = await setupHarness()
  assert.equal(env.host.isWhitelisted(APPROVAL_CHAT_KEY), true)
  assert.equal(env.host.isWhitelisted(TEST_GROUP_KEY), true)
  assert.equal(env.host.isWhitelisted(NEW_GROUP_KEY), false)

  // Whitelisted chat passes through to next() and tracks stats.
  let passed = false
  const { event } = env.makeMessageEvent({
    chatId: TEST_GROUP_ID,
    senderId: 'ou_alice',
    senderName: '张三(ou_alice)',
    addressed: true,
  })
  const outcome = await env.host.handleMessage(event, async () => {
    passed = true
    return { kind: 'handled', by: 'dispatch' }
  })
  assert.equal(passed, true)
  assert.equal(outcome.kind, 'handled')

  // Revoke test group from panel.
  const rm = await handlePanelCommand(env.host, { action: 'whitelist-remove', chatKey: TEST_GROUP_KEY, note: '清理测试群' })
  assert.equal(rm.ok, true)
  assert.equal(env.host.isWhitelisted(TEST_GROUP_KEY), false)

  // Simulate restart: test group must stay revoked (not re-seeded).
  await env.recreateHost()
  assert.equal(env.host.isWhitelisted(APPROVAL_CHAT_KEY), true)
  assert.equal(env.host.isWhitelisted(TEST_GROUP_KEY), false)
  await env.host.dispose()
})

test('non-whitelisted group: ambient ignored silently, @bot sends request card, full admin approve & revoke flow works', async () => {
  const env = await setupHarness()

  // 1. Unaddressed message in non-whitelisted group: silently blocked, no card, no next().
  let nextCalled = false
  const ambient = env.makeMessageEvent({
    chatId: NEW_GROUP_ID,
    chatName: '新业务研发群',
    senderId: 'ou_alice',
    senderName: '张三',
    addressed: false,
  })
  await env.host.handleMessage(ambient.event, async () => {
    nextCalled = true
    return { kind: 'ignored' }
  })
  assert.equal(nextCalled, false)
  assert.equal(ambient.replies.length, 0)

  // 2. @bot in non-whitelisted group sends refusal card with Apply button.
  const triggered = env.makeMessageEvent({
    chatId: NEW_GROUP_ID,
    chatName: '新业务研发群',
    senderId: 'ou_alice',
    senderName: '张三(ou_alice)',
    addressed: true,
  })
  await env.host.handleMessage(triggered.event, async () => {
    nextCalled = true
    return { kind: 'ignored' }
  })
  assert.equal(nextCalled, false)
  assert.equal(triggered.replies.length, 1)
  const refusalInfo = inspectElement(triggered.replies[0]!.content)
  assert.match(refusalInfo.text, /不在 IM Agent 白名单内/)
  assert.match(refusalInfo.text, /需要申请/)
  assert.equal(refusalInfo.buttons.length, 1)
  assert.equal(refusalInfo.buttons[0]!.id, `${APPLY_BUTTON_PREFIX}${NEW_GROUP_KEY}`)

  // 3. Click Apply button -> sends approval card to 审批群 & edits notice card to 申请中，待通过.
  const applyToast = await env.emitButton({
    id: `${APPLY_BUTTON_PREFIX}${NEW_GROUP_KEY}`,
    chatId: NEW_GROUP_ID,
    messageId: triggered.replies[0]!.messageId,
    userId: 'ou_alice',
    userName: '张三(ou_alice)',
  })
  assert.equal(applyToast?.toast?.type, 'success')
  assert.equal(env.sent.length, 1)
  assert.equal(env.sent[0]!.chatKey, APPROVAL_CHAT_KEY)
  const approvalInfo = inspectElement(env.sent[0]!.content)
  assert.match(approvalInfo.text, /新业务研发群/)
  assert.match(approvalInfo.text, /ou_alice/)
  assert.deepEqual(
    approvalInfo.buttons.map(b => b.id),
    [`${APPROVE_BUTTON_PREFIX}1`, `${REJECT_BUTTON_PREFIX}1`],
  )
  // Notice card edited in place to pending.
  const editedNotice = env.edited.find(e => e.messageId === triggered.replies[0]!.messageId)
  assert.ok(editedNotice)
  assert.match(inspectElement(editedNotice!.content).text, /申请中，待通过/)

  // 4. Subsequent @bot while pending replies with pending card (no apply button) and does NOT send a second approval card.
  const secondAt = env.makeMessageEvent({
    chatId: NEW_GROUP_ID,
    senderId: 'ou_bob',
    senderName: '李四',
    addressed: true,
  })
  await env.host.handleMessage(secondAt.event, async () => {
    nextCalled = true
    return { kind: 'ignored' }
  })
  assert.equal(nextCalled, false)
  assert.equal(secondAt.replies.length, 1)
  const pendingReplyInfo = inspectElement(secondAt.replies[0]!.content)
  assert.match(pendingReplyInfo.text, /申请中，待通过/)
  assert.equal(pendingReplyInfo.buttons.length, 0)
  assert.equal(env.sent.length, 1)

  // 5. Non-admin clicking Approve is DENIED.
  const nonAdminToast = await env.emitButton({
    id: `${APPROVE_BUTTON_PREFIX}1`,
    chatId: APPROVAL_CHAT_ID,
    messageId: env.sent[0]!.messageId,
    userId: 'ou_random_user',
    userName: '路人甲',
  })
  assert.equal(nonAdminToast?.toast?.type, 'error')
  assert.match(nonAdminToast?.toast?.content ?? '', /仅管理员/)
  assert.equal(env.host.isWhitelisted(NEW_GROUP_KEY), false)

  // 6. Add admin via panel, then admin clicks Approve -> whitelisted, audited, card gains Revoke button!
  const addAdminRes = await handlePanelCommand(env.host, { action: 'admin-add', userId: 'ou_admin_1', name: '王管理员' })
  assert.equal(addAdminRes.ok, true)

  const approveToast = await env.emitButton({
    id: `${APPROVE_BUTTON_PREFIX}1`,
    chatId: APPROVAL_CHAT_ID,
    messageId: env.sent[0]!.messageId,
    userId: 'ou_admin_1',
    userName: '王管理员',
  })
  assert.equal(approveToast?.toast?.type, 'success')
  assert.equal(env.host.isWhitelisted(NEW_GROUP_KEY), true)

  // Approval card in 审批群 was edited to show approver + Revoke button.
  const approvedCardEdit = [...env.edited].reverse().find(e => e.messageId === env.sent[0]!.messageId)
  assert.ok(approvedCardEdit)
  const approvedInfo = inspectElement(approvedCardEdit!.content)
  assert.match(approvedInfo.text, /已同意授权/)
  assert.match(approvedInfo.text, /ou_admin_1/)
  assert.deepEqual(approvedInfo.buttons.map(b => b.id), [`${REVOKE_BUTTON_PREFIX}1`])

  // Requesting chat can now trigger the agent normally.
  const afterApprove = env.makeMessageEvent({
    chatId: NEW_GROUP_ID,
    senderId: 'ou_alice',
    addressed: true,
  })
  await env.host.handleMessage(afterApprove.event, async () => {
    nextCalled = true
    return { kind: 'handled', by: 'dispatch' }
  })
  assert.equal(nextCalled, true)

  // 7. Non-admin clicking Revoke is DENIED.
  const nonAdminRevoke = await env.emitButton({
    id: `${REVOKE_BUTTON_PREFIX}1`,
    chatId: APPROVAL_CHAT_ID,
    messageId: env.sent[0]!.messageId,
    userId: 'ou_random_user',
  })
  assert.equal(nonAdminRevoke?.toast?.type, 'error')
  assert.equal(env.host.isWhitelisted(NEW_GROUP_KEY), true)

  // 8. Restart host to verify Revoke still works after restart using persisted CardLocation!
  await env.recreateHost()
  assert.equal(env.host.isWhitelisted(NEW_GROUP_KEY), true)
  assert.equal(env.host.isAdmin('ou_admin_1'), true)

  const revokeToast = await env.emitButton({
    id: `${REVOKE_BUTTON_PREFIX}1`,
    chatId: APPROVAL_CHAT_ID,
    messageId: env.sent[0]!.messageId,
    userId: 'ou_admin_1',
    userName: '王管理员',
  })
  assert.equal(revokeToast?.toast?.type, 'warning')
  assert.equal(env.host.isWhitelisted(NEW_GROUP_KEY), false)
  // Revoking parent group stops BOTH direct group sessions AND child thread sessions!
  assert.ok(env.stoppedSessions.includes('im-worker-new'))
  assert.ok(env.stoppedSessions.includes('im-worker-new-thread'))

  // Outbound session send to revoked chat is dropped by im/publish without calling next().
  const revokedChat = env.admittedChats.get(NEW_GROUP_KEY)!
  let publishNextCalled = false
  const pubCtx: ImPublishContext = {
    chat: NEW_GROUP_KEY as ImChatKey,
    chatInfo: revokedChat,
    options: { session: 'im-worker-new' as never },
    content: h('message', h('p', 'hi')),
    directives: {},
    final: true,
  }
  const pubResult = await env.ctx.waterfall('im/publish', pubCtx, async () => {
    publishNextCalled = true
    return { status: 'confirmed' as const }
  })
  assert.equal(publishNextCalled, false)
  assert.equal(pubResult.status, 'failed')
  assert.equal('dropped' in pubResult && pubResult.dropped, true)

  // Audit log captured request, admin_add, approve, revoke with full actor details.
  const actions = env.host.listAudit().map(a => a.action)
  assert.ok(actions.includes('request'))
  assert.ok(actions.includes('admin_add'))
  assert.ok(actions.includes('approve'))
  assert.ok(actions.includes('revoke'))

  await env.host.dispose()
})

test('DM refusal, reject + re-apply, and operator panel stats/sessions/users APIs', async () => {
  const env = await setupHarness({ admins: ['ou_admin_1'] })

  // DM outside whitelist triggers refusal card with 私聊 copy.
  const dm = env.makeMessageEvent({
    chatId: DM_CHAT_ID,
    chatType: 'direct',
    senderId: 'ou_alice',
    senderName: '林同学(ou_alice)',
    addressed: true,
  })
  await env.host.handleMessage(dm.event, async () => ({ kind: 'ignored' }))
  assert.equal(dm.replies.length, 1)
  const dmInfo = inspectElement(dm.replies[0]!.content)
  assert.match(dmInfo.text, /私聊/)
  assert.match(dmInfo.text, /林同学/)

  // Apply -> Reject -> Re-apply succeeds as request #2.
  await env.emitButton({
    id: `${APPLY_BUTTON_PREFIX}${DM_CHAT_KEY}`,
    chatId: DM_CHAT_ID,
    chatType: 'direct',
    messageId: dm.replies[0]!.messageId,
    userId: 'ou_alice',
    userName: '林同学',
  })
  const rejectToast = await env.emitButton({
    id: `${REJECT_BUTTON_PREFIX}1`,
    chatId: APPROVAL_CHAT_ID,
    userId: 'ou_admin_1',
    userName: '王管理员',
  })
  assert.equal(rejectToast?.toast?.type, 'info')
  assert.equal(env.host.isWhitelisted(DM_CHAT_KEY), false)

  // Re-apply creates request #2.
  const reapplyToast = await env.emitButton({
    id: `${APPLY_BUTTON_PREFIX}${DM_CHAT_KEY}`,
    chatId: DM_CHAT_ID,
    chatType: 'direct',
    userId: 'ou_alice',
    userName: '林同学',
  })
  assert.equal(reapplyToast?.toast?.type, 'success')
  assert.equal(env.host.pendingRequestCount(), 1)
  assert.equal(env.host.listRequests()[0]!.id, 2)

  // Panel overview, per-chat sessions, and user candidates APIs.
  const overview = await handlePanelRead(env.host, '', new URLSearchParams()) as PanelWhitelistOverview
  assert.equal(overview.summary.whitelistedTotal, 2)
  assert.equal(overview.summary.pendingRequests, 1)
  assert.equal(overview.summary.adminCount, 1)

  const testGroupSessions = await handlePanelRead(
    env.host,
    'sessions',
    new URLSearchParams({ chat: TEST_GROUP_KEY }),
  ) as PanelChatSessionsResponse
  assert.equal(testGroupSessions.sessions.length, 1)
  assert.equal(testGroupSessions.sessions[0]!.role, 'router')
  assert.equal(testGroupSessions.stats.storedMessageSeq, 88)

  const users = await handlePanelRead(env.host, 'users', new URLSearchParams()) as PanelUserCandidatesResponse
  assert.ok(users.users.some(u => u.userId === 'ou_admin_1' && u.source === 'approval-chat' && u.isAdmin))
  assert.ok(users.users.some(u => u.userId === 'ou_member_2' && u.source === 'approval-chat' && !u.isAdmin))

  // Panel whitelist-add auto-approves the pending DM request #2!
  const addRes = await handlePanelCommand(env.host, { action: 'whitelist-add', chat: DM_CHAT_ID, chatType: 'direct', note: '临时放行' })
  assert.equal(addRes.ok, true)
  assert.equal(env.host.isWhitelisted(DM_CHAT_KEY), true)
  assert.equal(env.host.pendingRequestCount(), 0)
  assert.equal(env.host.listRequests().find(r => r.id === 2)?.status, 'approved')

  await env.host.dispose()
})

test('all whitelist Feishu cards render cleanly in real Lark Card JSON 2.0 mode with zero degradation', async () => {
  const lark = await import('@deepseek-ai/cordis-plugin-im-adapter-lark') as unknown as {
    LarkBot: { prototype: { createCardMode: (this: { config: Record<string, unknown> }) => any } }
  }
  const core = await import('@deepseek-ai/cordis-plugin-im-core')
  const {
    buildApprovalCard,
    buildApprovedNoticeCard,
    buildPendingNoticeCard,
    buildRejectedNoticeCard,
    buildRevokedNoticeCard,
    buildUnwhitelistedNoticeCard,
  } = await import('../src/cards.ts')

  const cardMode = lark.LarkBot.prototype.createCardMode.call({ config: { callbacks: true, cardStreaming: true } })
  const baseReq = {
    id: 7,
    chatKey: NEW_GROUP_KEY,
    botId: BOT_ID,
    chatId: NEW_GROUP_ID,
    chatType: 'group' as const,
    chatName: '新业务研发群',
    applicant: { id: 'ou_alice', name: '张三', kind: 'user' as const },
    requestedAt: 1_760_000_000_000,
    noticeCards: [],
    updatedAt: 1_760_000_000_000,
  }

  const samples = [
    buildUnwhitelistedNoticeCard({
      agentName: 'IM Agent',
      approvalChatName: '审批群',
      chatKey: NEW_GROUP_KEY,
      chatId: NEW_GROUP_ID,
      chatType: 'group',
      chatName: '新业务研发群',
    }),
    buildPendingNoticeCard({ agentName: 'IM Agent', approvalChatName: '审批群' }, { ...baseReq, status: 'pending' }),
    buildApprovedNoticeCard(
      { agentName: 'IM Agent' },
      { ...baseReq, status: 'approved', decidedBy: { id: 'ou_admin_1', name: '王管理员', kind: 'user' }, decidedAt: 1_760_000_010_000 },
    ),
    buildRejectedNoticeCard(
      { agentName: 'IM Agent', approvalChatName: '审批群' },
      { ...baseReq, status: 'rejected', decidedBy: { id: 'ou_admin_1', name: '王管理员', kind: 'user' }, decidedAt: 1_760_000_010_000 },
    ),
    buildRevokedNoticeCard(
      { agentName: 'IM Agent', approvalChatName: '审批群' },
      { ...baseReq, status: 'revoked', revokedBy: { id: 'ou_admin_1', name: '王管理员', kind: 'user' }, revokedAt: 1_760_000_020_000 },
    ),
    buildApprovalCard('IM Agent', { ...baseReq, status: 'pending' }),
    buildApprovalCard('IM Agent', {
      ...baseReq,
      status: 'approved',
      decidedBy: { id: 'ou_admin_1', name: '王管理员', kind: 'user' },
      decidedAt: 1_760_000_010_000,
    }),
    buildApprovalCard('IM Agent', {
      ...baseReq,
      status: 'rejected',
      decidedBy: { id: 'ou_admin_1', name: '王管理员', kind: 'user' },
      decidedAt: 1_760_000_010_000,
    }),
    buildApprovalCard('IM Agent', {
      ...baseReq,
      status: 'revoked',
      decidedBy: { id: 'ou_admin_1', name: '王管理员', kind: 'user' },
      decidedAt: 1_760_000_010_000,
      revokedBy: { id: 'ou_admin_2', name: '李管理员', kind: 'user' },
      revokedAt: 1_760_000_020_000,
    }),
  ]

  for (const card of samples) {
    const split = core.splitDirectives(card)
    assert.equal(split.directives.preferExpressiveMode, true)
    const normalized = core.normalize(split.content)
    const rendered = core.transform(normalized, {
      bot: {} as never,
      target: { chat: { id: NEW_GROUP_ID, type: 'group' } },
      mode: cardMode,
    })
    assert.deepEqual(rendered.report.dropped, [], `unexpected dropped elements: ${JSON.stringify(rendered.report.dropped)}`)
    assert.deepEqual(rendered.report.moved, [], `unexpected moved elements: ${JSON.stringify(rendered.report.moved)}`)
    assert.equal(rendered.msgs.length, 1)
    assert.deepEqual(cardMode.check(rendered.msgs[0]!), [])
    const serialized = cardMode.serialize({ draft: rendered.msgs[0]!, resources: new Map() } as never, {} as never)
    assert.equal(serialized.msg_type, 'interactive')
    if (serialized.msg_type === 'interactive') {
      assert.equal(serialized.content.schema, '2.0')
      assert.ok(serialized.content.header, 'card should have a header')
      const json = JSON.stringify(serialized.content.body)
      assert.equal(/：\*\*/.test(json), false, `colon must stay outside **...** for CommonMark bold: ${json}`)
    }
  }
})

test('activity tracking counts turns/errors and duplicate raw+im button clicks dedupe cleanly', async () => {
  const env = await setupHarness({ admins: ['ou_admin_1'] })

  // Activity end increments completed & errored turns.
  env.ctx.emit('im/activity', {
    session: {
      sessionId: 'im-router-test',
      key: `dispatch:chat:${TEST_GROUP_KEY}`,
      owner: 'dispatch',
      chat: TEST_GROUP_KEY as ImChatKey,
      generation: 1,
      createdAt: env.clock.now,
      lastActiveAt: env.clock.now,
    },
    turn: 1,
    status: 'done',
    segments: [],
    startedAt: env.clock.now - 100,
    updatedAt: env.clock.now,
  } as never, 'end')
  env.ctx.emit('im/activity', {
    session: {
      sessionId: 'im-router-test',
      key: `dispatch:chat:${TEST_GROUP_KEY}`,
      owner: 'dispatch',
      chat: TEST_GROUP_KEY as ImChatKey,
      generation: 1,
      createdAt: env.clock.now,
      lastActiveAt: env.clock.now,
    },
    turn: 2,
    status: 'error',
    segments: [],
    startedAt: env.clock.now - 100,
    updatedAt: env.clock.now,
  } as never, 'end')

  const sessionsResp = await handlePanelRead(
    env.host,
    'sessions',
    new URLSearchParams({ chat: TEST_GROUP_KEY }),
  ) as PanelChatSessionsResponse
  assert.equal(sessionsResp.stats.turnsCompleted, 2)
  assert.equal(sessionsResp.stats.turnsErrored, 1)
  assert.equal(sessionsResp.stats.turns7d, 2)

  // Fire BOTH interaction/button and im/button with the same raw button object: must create only ONE request!
  let toastCount = 0
  const rawBtn = {
    id: `${APPLY_BUTTON_PREFIX}${NEW_GROUP_KEY}`,
    bot: { id: BOT_ID } as never,
    user: { id: 'ou_alice', name: '张三' },
    chat: { id: NEW_GROUP_ID, type: 'group' as const },
    message: { id: 'om_same_card', chat: { id: NEW_GROUP_ID, type: 'group' as const } },
    time: env.clock.now,
    respond: async () => { toastCount++ },
  }
  env.ctx.emit('interaction/button', { button: rawBtn } as never)
  env.ctx.emit('im/button', {
    id: rawBtn.id,
    chat: { key: NEW_GROUP_KEY as ImChatKey, bot: BOT_ID, ref: { id: NEW_GROUP_ID, type: 'group' }, source: 'team' as never },
    user: rawBtn.user,
    bot: rawBtn.bot,
    time: rawBtn.time,
    raw: rawBtn as never,
  })
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(toastCount, 1)
  assert.equal(env.host.pendingRequestCount(), 1)
  assert.equal(env.sent.length, 1)

  await env.host.dispose()
})

test('legacy toc-whitelist:* button IDs and custom noticeDescription / imPages baseUrl work cleanly', async () => {
  const env = await setupHarness({
    admins: ['ou_admin_1'],
    agentName: 'Ops Bot',
    noticeDescription: 'Ops Bot 拥有运维写权限',
  })
  env.ctx.provide('imPages' as never, { baseUrl: 'https://pages.example.com/' } as never)

  // Refusal card includes custom noticeDescription.
  const triggered = env.makeMessageEvent({
    chatId: NEW_GROUP_ID,
    senderId: 'ou_alice',
    senderName: '张三',
    addressed: true,
  })
  await env.host.handleMessage(triggered.event, async () => ({ kind: 'ignored' }))
  assert.match(inspectElement(triggered.replies[0]!.content).text, /Ops Bot 拥有运维写权限，当前群聊/)

  // Legacy toc-whitelist:apply/approve/revoke buttons are still accepted.
  const applyRes = await env.emitButton({
    id: `toc-whitelist:apply:${NEW_GROUP_KEY}`,
    chatId: NEW_GROUP_ID,
    userId: 'ou_alice',
    userName: '张三',
  })
  assert.equal(applyRes?.toast?.type, 'success')
  const approveRes = await env.emitButton({
    id: 'toc-whitelist:approve:1',
    chatId: APPROVAL_CHAT_ID,
    userId: 'ou_admin_1',
    userName: '王管理员',
  })
  assert.equal(approveRes?.toast?.type, 'success')
  assert.equal(env.host.isWhitelisted(NEW_GROUP_KEY), true)

  // Panel chat sessions inherits baseUrl from ctx.imPages and includes both direct and child-thread sessions.
  const sessions = await handlePanelRead(
    env.host,
    'sessions',
    new URLSearchParams({ chat: NEW_GROUP_KEY }),
  ) as PanelChatSessionsResponse
  assert.equal(
    sessions.sessions.find(s => s.sessionId === 'im-worker-new')?.pageUrl,
    'https://pages.example.com/sessions/im-worker-new',
  )
  assert.equal(
    sessions.sessions.find(s => s.sessionId === 'im-worker-new-thread')?.pageUrl,
    'https://pages.example.com/sessions/im-worker-new-thread',
  )

  const revokeRes = await env.emitButton({
    id: 'toc-whitelist:revoke:1',
    chatId: APPROVAL_CHAT_ID,
    userId: 'ou_admin_1',
    userName: '王管理员',
  })
  assert.equal(revokeRes?.toast?.type, 'warning')
  assert.equal(env.host.isWhitelisted(NEW_GROUP_KEY), false)

  await env.host.dispose()
})

test('Thread Chat parent-chat tracing: whitelisted parent covers child threads, un-whitelisted thread normalizes approval to parent group', async () => {
  const env = await setupHarness({ admins: ['ou_admin_1'] })

  const testThread = env.admittedChats.get(TEST_GROUP_THREAD_KEY)!
  const newThread = env.admittedChats.get(NEW_GROUP_THREAD_KEY)!

  // 1. Whitelisted parent group automatically covers its child Thread Chat.
  assert.equal(env.host.isChatAllowed(testThread), true)
  assert.equal(env.host.isChatAllowed(TEST_GROUP_THREAD_KEY as ImChatKey), true)
  assert.equal(env.host.isChatAllowed(newThread), false)
  assert.equal(env.host.isChatAllowed(NEW_GROUP_THREAD_KEY as ImChatKey), false)

  let passedWhitelistedThread = false
  const allowedThreadEv = env.makeMessageEvent({
    chatId: TEST_GROUP_THREAD_ID,
    chatType: 'thread',
    parentChatId: TEST_GROUP_ID,
    parentChatType: 'group',
    parentChatName: 'test group',
    senderId: 'ou_alice',
    addressed: true,
  })
  await env.host.handleMessage(allowedThreadEv.event, async () => {
    passedWhitelistedThread = true
    return { kind: 'handled', by: 'dispatch' }
  })
  assert.equal(passedWhitelistedThread, true)

  // 2. Un-whitelisted Thread Chat blocks inbound and sends notice card whose Apply button targets the PARENT group!
  let passedBlockedThread = false
  const blockedThreadEv = env.makeMessageEvent({
    chatId: NEW_GROUP_THREAD_ID,
    chatType: 'thread',
    parentChatId: NEW_GROUP_ID,
    parentChatType: 'group',
    parentChatName: '新业务研发群',
    senderId: 'ou_alice',
    senderName: '张三',
    addressed: true,
  })
  await env.host.handleMessage(blockedThreadEv.event, async () => {
    passedBlockedThread = true
    return { kind: 'handled', by: 'dispatch' }
  })
  assert.equal(passedBlockedThread, false)
  assert.equal(blockedThreadEv.replies.length, 1)
  const cardInfo = inspectElement(blockedThreadEv.replies[0]!.content)
  assert.match(cardInfo.text, /新业务研发群/)
  assert.equal(cardInfo.buttons[0]?.id, `${APPLY_BUTTON_PREFIX}${NEW_GROUP_KEY}`, 'apply button must target enclosing parent group')

  // 3. Clicking Apply from inside the Thread Chat submits an approval request for the parent group!
  const applyToast = await env.emitButton({
    id: `${APPLY_BUTTON_PREFIX}${NEW_GROUP_KEY}`,
    chatId: NEW_GROUP_THREAD_ID,
    chatType: 'thread',
    messageId: blockedThreadEv.replies[0]!.messageId,
    userId: 'ou_alice',
    userName: '张三',
  })
  assert.equal(applyToast?.toast?.type, 'success')
  const req = env.host.listRequests()[0]!
  assert.equal(req.chatKey, NEW_GROUP_KEY)
  assert.equal(req.chatId, NEW_GROUP_ID)
  assert.equal(req.chatType, 'group')

  // 4. Approving that request whitelists the parent group and immediately allows the child Thread Chat!
  const approveToast = await env.emitButton({
    id: `${APPROVE_BUTTON_PREFIX}${String(req.id)}`,
    chatId: APPROVAL_CHAT_ID,
    userId: 'ou_admin_1',
    userName: '王管理员',
  })
  assert.equal(approveToast?.toast?.type, 'success')
  assert.equal(env.host.isWhitelisted(NEW_GROUP_KEY), true)
  assert.equal(env.host.isChatAllowed(newThread), true)
  assert.equal(env.host.isChatAllowed(NEW_GROUP_THREAD_KEY as ImChatKey), true)

  await env.host.dispose()
})

test('im/resolve-chat denies non-whitelisted write/output while allowing read & whitelisted threads', async () => {
  const env = await setupHarness()

  const newGroup = env.admittedChats.get(NEW_GROUP_KEY)!
  const newThread = env.admittedChats.get(NEW_GROUP_THREAD_KEY)!
  const testThread = env.admittedChats.get(TEST_GROUP_THREAD_KEY)!

  const session: ImSessionRecord = {
    sessionId: 'im-worker-new' as ImSessionRecord['sessionId'],
    key: 'task:42',
    owner: 'dispatch',
    composition: { agentPreset: 'im-dispatch-worker', cwd: '/work', provider: 'p', model: 'm' },
    chat: NEW_GROUP_KEY as ImChatKey,
    generation: 1,
    createdAt: env.clock.now,
    lastActiveAt: env.clock.now,
  }

  const runResolve = (kind: ImResolveChatRequest['kind'], target: ImChat) =>
    env.ctx.waterfall('im/resolve-chat', { session, kind, purpose: kind === 'read' ? 'im_read' : 'im_send' }, async () => target)

  // Non-whitelisted group and its child thread reject write & output with ImError('access').
  await assert.rejects(
    runResolve('write', newGroup),
    (err: unknown) => err instanceof ImError && err.code === 'access' && /白名单/.test(err.message),
  )
  await assert.rejects(
    runResolve('output', newThread),
    (err: unknown) => err instanceof ImError && err.code === 'access' && /白名单/.test(err.message),
  )

  // Read access is NOT blocked by blockSessionSend.
  const readAllowed = await runResolve('read', newGroup)
  assert.equal(readAllowed.key, NEW_GROUP_KEY)

  // Whitelisted parent group's child thread is allowed for write & output.
  const threadWrite = await runResolve('write', testThread)
  assert.equal(threadWrite.key, TEST_GROUP_THREAD_KEY)
  const threadOutput = await runResolve('output', testThread)
  assert.equal(threadOutput.key, TEST_GROUP_THREAD_KEY)

  await env.host.dispose()
})

test('im/publish blocks BOTH single sends AND streaming update/close frames for non-whitelisted chats and threads', async () => {
  const env = await setupHarness()

  const newGroup = env.admittedChats.get(NEW_GROUP_KEY)!
  const newThread = env.admittedChats.get(NEW_GROUP_THREAD_KEY)!
  const testThread = env.admittedChats.get(TEST_GROUP_THREAD_KEY)!

  const makeStreamMeta = (final: boolean, frame: number) => ({
    id: 'stream-1',
    strategy: 'patch' as const,
    final,
    frame,
    unclosedFences: new Set<Element>(),
    refresh() {},
    onAbort: () => () => {},
  })

  // 1. Single send from a session to non-whitelisted chat -> dropped, next() NOT called.
  let called = 0
  const singleBlocked = await env.ctx.waterfall('im/publish', {
    chat: newGroup.key,
    chatInfo: newGroup,
    options: { session: 'im-worker-new' as never },
    content: h('message', h('p', 'leak')),
    directives: {},
    final: true,
  }, async () => { called += 1; return { status: 'confirmed' as const } })
  assert.equal(called, 0)
  assert.equal(singleBlocked.status, 'failed')
  assert.equal('dropped' in singleBlocked && singleBlocked.dropped, true)

  // 2. Streaming intermediate update (`final: false`) to non-whitelisted child thread -> dropped, next() NOT called!
  const streamUpdateBlocked = await env.ctx.waterfall('im/publish', {
    chat: newThread.key,
    chatInfo: newThread,
    options: { session: 'im-worker-new-thread' as never },
    content: h('message', h('p', 'partial delta')),
    directives: {},
    final: false,
    stream: makeStreamMeta(false, 1),
  }, async () => { called += 1; return { status: 'queued' as const } })
  assert.equal(called, 0)
  assert.equal(streamUpdateBlocked.status, 'failed')
  assert.equal('dropped' in streamUpdateBlocked && streamUpdateBlocked.dropped, true)

  // 3. Streaming final close (`final: true`) to non-whitelisted child thread -> dropped, next() NOT called!
  const streamCloseBlocked = await env.ctx.waterfall('im/publish', {
    chat: newThread.key,
    chatInfo: newThread,
    options: { session: 'im-worker-new-thread' as never },
    content: h('message', h('p', 'final answer')),
    directives: {},
    final: true,
    stream: makeStreamMeta(true, 2),
  }, async () => { called += 1; return { status: 'confirmed' as const } })
  assert.equal(called, 0)
  assert.equal(streamCloseBlocked.status, 'failed')
  assert.equal('dropped' in streamCloseBlocked && streamCloseBlocked.dropped, true)

  // 4. Session-less publication (e.g. whitelist notice card) to non-whitelisted chat -> ALLOWED!
  const systemAllowed = await env.ctx.waterfall('im/publish', {
    chat: newGroup.key,
    chatInfo: newGroup,
    options: {},
    content: h('message', h('p', 'system card')),
    directives: {},
    final: true,
  }, async () => { called += 1; return { status: 'confirmed' as const } })
  assert.equal(called, 1)
  assert.equal(systemAllowed.status, 'confirmed')

  // 5. Session streaming update to child thread of WHITELISTED group -> ALLOWED!
  const whitelistedThreadAllowed = await env.ctx.waterfall('im/publish', {
    chat: testThread.key,
    chatInfo: testThread,
    options: { session: 'im-router-test' as never },
    content: h('message', h('p', 'allowed delta')),
    directives: {},
    final: false,
    stream: makeStreamMeta(false, 1),
  }, async () => { called += 1; return { status: 'queued' as const } })
  assert.equal(called, 2)
  assert.equal(whitelistedThreadAllowed.status, 'queued')

  await env.host.dispose()
})
