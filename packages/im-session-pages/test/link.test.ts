import assert from 'node:assert/strict'
import test from 'node:test'
import { TriggerLinks } from '../src/link.ts'
import type {
  BotLike, ImActivityLike, ImBindingLike, ImChatLike, ImMessageLike, ImOutputRendererLike, ImSendOptionsLike,
  ImServiceLike,
} from '../src/types.ts'

const SESSION = 'im-s1'
const chatRef = { id: 'oc_123', type: 'group' }
const chat: ImChatLike = { key: 'lark:cli_test|oc_123', bot: 'lark:cli_test', ref: chatRef, source: 'team' }
const home: ImBindingLike = { chat: chat.key, writable: true, home: true }

interface Publication {
  chat: string
  content: unknown
  options: ImSendOptionsLike
}

function message(messageId: string, threadId?: string): ImMessageLike {
  return {
    key: `lark:cli_test|${messageId}`,
    seq: 1,
    chat,
    ...threadId === undefined ? {} : { thread: { id: threadId } },
    sender: { id: 'ou_7', self: false },
  }
}

function turn(options: {
  turn?: number
  trigger?: ImMessageLike
  sessionId?: string
  bindings?: ImBindingLike[]
  parent?: string
  output?: string
} = {}): ImActivityLike {
  return {
    session: {
      sessionId: options.sessionId ?? SESSION,
      key: 'dispatch:main',
      owner: 'dispatch',
      bindings: options.bindings ?? [home],
      ...options.parent === undefined ? {} : { parent: options.parent },
      ...options.output === undefined ? {} : { output: options.output },
    },
    turn: options.turn ?? 1,
    status: 'running',
    ...options.trigger === undefined ? {} : { trigger: options.trigger },
  }
}

function harness(options: {
  failing?: boolean
  unsent?: boolean
  deferred?: boolean
  bot?: boolean
  withdrawable?: boolean
  renderers?: ImOutputRendererLike[]
} = {}) {
  const published: Publication[] = []
  const deleted: unknown[] = []
  const logs: string[] = []
  let release = (): void => {}
  const gate = options.deferred === true
    ? new Promise<void>(resolve => { release = resolve })
    : Promise.resolve()
  const bot: BotLike = {
    status: 1,
    supports: () => options.withdrawable !== false,
    delete: async handle => { deleted.push(handle) },
  }
  const renderers = options.renderers ?? []
  const im: ImServiceLike = {
    send: async (target, content, sendOptions = {}) => {
      if (options.failing === true) throw new Error('platform refused')
      if (options.unsent === true) return { status: 'failed', error: 'no part reached the chat' }
      await gate
      published.push({ chat: target, content, options: sendOptions })
      return { status: 'confirmed', handle: { id: `om_link_${String(published.length)}` } }
    },
    bot: () => {
      if (options.bot === false) throw new Error('no bot is mounted')
      return bot
    },
    outputs: { get: id => renderers.find(renderer => renderer.id === id) },
  }
  const links = new TriggerLinks(im, {
    baseUrl: 'http://127.0.0.1:3242',
    logger: {
      info: (format, ...args) => { logs.push(`${format} ${args.join(' ')}`) },
      warn: (format, ...args) => { logs.push(`${format} ${args.join(' ')}`) },
      error: () => {},
    },
  })
  return { links, published, deleted, logs, release: () => { release() } }
}

function settled(): Promise<void> {
  return new Promise(resolve => { setImmediate(resolve) })
}

function link(content: unknown): { href: string; label: string } {
  const element = content as { type: string; attrs: { href: string }; children: { attrs: { content: string } }[] }
  assert.equal(element.type, 'a')
  return { href: element.attrs.href, label: element.children[0]!.attrs.content }
}

test('publishes one link to the session page and withdraws it on turn end', async () => {
  const { links, published, deleted } = harness()
  links.consider(turn({ trigger: message('om_1') }), 'start')
  await settled()
  assert.equal(published.length, 1)
  assert.equal(published[0]!.options.quote, 'lark:cli_test|om_1')
  assert.equal(published[0]!.options.operationId, `im-session-pages-link:${SESSION}:1`)
  assert.deepEqual(link(published[0]!.content), {
    href: `http://127.0.0.1:3242/sessions/${SESSION}`,
    label: '⌨️ 正在工作中',
  })

  links.consider({ ...turn({ trigger: message('om_1') }), status: 'done' }, 'end')
  await settled()
  assert.deepEqual(deleted, [{ id: 'om_link_1' }])
})

test('turn ending before publication resolves still withdraws its link', async () => {
  const { links, published, deleted, release } = harness({ deferred: true })
  links.consider(turn({ trigger: message('om_1') }), 'start')
  links.consider({ ...turn({ trigger: message('om_1') }), status: 'done' }, 'end')
  await settled()
  assert.deepEqual(deleted, [])
  release()
  await settled()
  assert.equal(published.length, 1)
  assert.deepEqual(deleted, [{ id: 'om_link_1' }])
})

test('streaming renderers skip separate link messages', async () => {
  const { links, published } = harness({ renderers: [{ id: 'summary', streamsMessage: true }] })
  links.consider(turn({ trigger: message('om_1'), output: 'summary' }), 'start')
  await settled()
  assert.deepEqual(published, [])
})

test('non-streaming renderers, none output, and task first turns still publish links', async () => {
  const { links, published } = harness({ renderers: [{ id: 'summary', streamsMessage: true }, { id: 'trace' }] })
  links.consider(turn({ sessionId: 's-trace', trigger: message('om_1'), output: 'trace' }), 'start')
  links.consider(turn({ sessionId: 's-none', trigger: message('om_2'), output: 'none' }), 'start')
  const topic: ImBindingLike = { chat: chat.key, writable: true, home: true, thread: 'omt_9' }
  links.consider(turn({ sessionId: 's-task', bindings: [topic], parent: 'im-owner' }), 'start')
  await settled()
  assert.equal(published.length, 3)
  assert.equal(published[2]!.options.quote, undefined)
  assert.equal(published[2]!.options.thread, 'omt_9')
})

test('unwithdrawable chats keep slot occupied; read-only sessions publish nothing', async () => {
  const { links, published, deleted } = harness({ withdrawable: false })
  links.consider(turn({ turn: 1, trigger: message('om_1') }), 'start')
  await settled()
  links.consider({ ...turn({ turn: 1, trigger: message('om_1') }), status: 'done' }, 'end')
  await settled()
  assert.deepEqual(deleted, [])
  links.consider(turn({ turn: 2, trigger: message('om_2') }), 'start')
  await settled()
  assert.equal(published.length, 1)

  const ro = harness()
  ro.links.consider(turn({ bindings: [{ chat: chat.key, writable: false }], trigger: message('om_9') }), 'start')
  await settled()
  assert.deepEqual(ro.published, [])
})
