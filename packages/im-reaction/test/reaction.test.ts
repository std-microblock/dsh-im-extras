import assert from 'node:assert/strict'
import test from 'node:test'
import { TriggerReactions } from '../src/reaction.ts'
import type {
  BotLike, ImActivityLike, ImChatLike, ImMessageLike, ImServiceLike, MessageRefLike,
} from '../src/types.ts'

const SESSION = 'im-s1'
const chat: ImChatLike = { key: 'lark:cli_test|oc_123', bot: 'lark:cli_test', ref: { id: 'oc_123', type: 'group' }, source: 'team' }

interface Reaction {
  messageId: string
  emoji: string
}

function message(messageId: string): ImMessageLike {
  return { key: `lark:cli_test|${messageId}`, seq: 1, chat, sender: { id: 'ou_7', self: false } }
}

function turn(options: {
  turn?: number
  trigger?: ImMessageLike
  sessionId?: string
  chat?: string | null
  status?: ImActivityLike['status']
  parent?: string
} = {}): ImActivityLike {
  const sessionChat = options.chat === null ? undefined : (options.chat ?? chat.key)
  return {
    session: {
      sessionId: options.sessionId ?? SESSION,
      key: 'task:1',
      owner: 'task',
      ...sessionChat === undefined ? {} : { chat: sessionChat },
      ...options.parent === undefined ? {} : { parent: options.parent },
    },
    turn: options.turn ?? 1,
    status: options.status ?? 'running',
    ...options.trigger === undefined ? {} : { trigger: options.trigger },
  }
}

function harness(options: {
  emoji?: string
  deferred?: boolean
  failAdd?: boolean
  refuseRemove?: boolean
  capable?: boolean
} = {}) {
  const added: Reaction[] = []
  const removed: Reaction[] = []
  const logs: string[] = []
  let release = (): void => {}
  const gate = options.deferred === true
    ? new Promise<void>(resolve => { release = resolve })
    : Promise.resolve()
  const bot: BotLike = {
    status: 1,
    ...options.capable === false ? {} : {
      createReaction: async (target: MessageRefLike, emoji: string) => {
        if (options.failAdd === true) throw new Error('platform refused')
        await gate
        added.push({ messageId: target.id, emoji })
      },
      deleteReaction: async (target: MessageRefLike, emoji: string) => {
        if (options.refuseRemove === true) throw new Error('platform refused to remove')
        removed.push({ messageId: target.id, emoji })
      },
    },
  }
  const im: ImServiceLike = {
    bot: () => bot,
  }
  const reactions = new TriggerReactions(im, {
    emoji: options.emoji ?? 'Typing',
    logger: {
      info: (format, ...args) => { logs.push(`${format} ${args.join(' ')}`) },
      warn: (format, ...args) => { logs.push(`${format} ${args.join(' ')}`) },
      error: () => {},
    },
  })
  return { reactions, added, removed, logs, release: () => { release() } }
}

function settled(): Promise<void> {
  return new Promise(resolve => { setImmediate(resolve) })
}

test('the trigger of a running turn carries the working reaction', async () => {
  const { reactions, added, removed, logs } = harness()
  reactions.consider(turn({ trigger: message('om_1') }), 'start')
  await settled()
  assert.deepEqual(added, [{ messageId: 'om_1', emoji: 'Typing' }])
  assert.deepEqual(removed, [])
  assert.match(logs.at(-1)!, /message %s of chat %s carries the working reaction %s om_1 lark:cli_test\|oc_123 Typing/)

  reactions.consider(turn({ trigger: message('om_1'), status: 'done' }), 'end')
  await settled()
  assert.deepEqual(removed, [{ messageId: 'om_1', emoji: 'Typing' }])
})

test('custom emoji is applied', async () => {
  const { reactions, added } = harness({ emoji: 'THINKING' })
  reactions.consider(turn({ trigger: message('om_1') }), 'start')
  await settled()
  assert.deepEqual(added, [{ messageId: 'om_1', emoji: 'THINKING' }])
})

test('a turn that ends before confirmation still removes its reaction', async () => {
  const { reactions, added, removed, release } = harness({ deferred: true })
  reactions.consider(turn({ trigger: message('om_1') }), 'start')
  reactions.consider(turn({ trigger: message('om_1'), status: 'done' }), 'end')
  await settled()
  assert.deepEqual(removed, [])
  release()
  await settled()
  assert.deepEqual(added, [{ messageId: 'om_1', emoji: 'Typing' }])
  assert.deepEqual(removed, [{ messageId: 'om_1', emoji: 'Typing' }])
})

test('the end of another turn leaves the reaction in place', async () => {
  const { reactions, removed } = harness()
  reactions.consider(turn({ turn: 1, trigger: message('om_1') }), 'start')
  await settled()
  reactions.consider(turn({ turn: 2, trigger: message('om_2'), status: 'done' }), 'end')
  await settled()
  assert.deepEqual(removed, [])
  reactions.consider(turn({ turn: 1, trigger: message('om_1'), status: 'done' }), 'end')
  await settled()
  assert.deepEqual(removed, [{ messageId: 'om_1', emoji: 'Typing' }])
})

test('a redelivered start of the same turn marks once', async () => {
  const { reactions, added } = harness()
  reactions.consider(turn({ trigger: message('om_same') }), 'start')
  reactions.consider(turn({ trigger: message('om_same') }), 'start')
  await settled()
  assert.equal(added.length, 1)
})

test('only start marks; deltas/tools/end do not', async () => {
  const { reactions, added } = harness()
  for (const kind of ['delta', 'tool', 'end'] as const) {
    reactions.consider(turn({ trigger: message('om_1'), ...kind === 'end' ? { status: 'done' as const } : {} }), kind)
    await settled()
  }
  assert.deepEqual(added, [])
})

test('turns without trigger mark nothing; sessions without default chat fall back to trigger chat', async () => {
  const { reactions, added } = harness()
  reactions.consider(turn(), 'start')
  reactions.consider(turn({ parent: 'im-owner' }), 'start')
  await settled()
  assert.deepEqual(added, [])

  reactions.consider(turn({ chat: null, trigger: message('om_fallback') }), 'start')
  await settled()
  assert.deepEqual(added, [{ messageId: 'om_fallback', emoji: 'Typing' }])
})

test('incapable bot, refused add, and refused remove degrade gracefully', async () => {
  const incapable = harness({ capable: false })
  incapable.reactions.consider(turn({ trigger: message('om_1') }), 'start')
  await settled()
  assert.deepEqual(incapable.added, [])
  assert.match(incapable.logs.at(-1)!, /can add a reaction to a message/)

  const failAdd = harness({ failAdd: true })
  failAdd.reactions.consider(turn({ trigger: message('om_1') }), 'start')
  await settled()
  assert.deepEqual(failAdd.added, [])
  assert.match(failAdd.logs.at(-1)!, /could not be added/)

  const refuseRemove = harness({ refuseRemove: true })
  refuseRemove.reactions.consider(turn({ turn: 1, trigger: message('om_1') }), 'start')
  await settled()
  refuseRemove.reactions.consider(turn({ turn: 1, trigger: message('om_1'), status: 'done' }), 'end')
  await settled()
  assert.deepEqual(refuseRemove.removed, [])
  refuseRemove.reactions.consider(turn({ turn: 2, trigger: message('om_2') }), 'start')
  await settled()
  assert.deepEqual(refuseRemove.added.map(r => r.messageId), ['om_1', 'om_2'])
})

test('two sessions mark independently', async () => {
  const { reactions, added, removed } = harness()
  reactions.consider(turn({ sessionId: 'im-s1', trigger: message('om_1') }), 'start')
  reactions.consider(turn({ sessionId: 'im-s2', trigger: message('om_2') }), 'start')
  await settled()
  assert.deepEqual(added.map(r => r.messageId), ['om_1', 'om_2'])
  reactions.consider(turn({ sessionId: 'im-s2', trigger: message('om_2'), status: 'done' }), 'end')
  await settled()
  assert.deepEqual(removed.map(r => r.messageId), ['om_2'])
  reactions.consider(turn({ sessionId: 'im-s1', trigger: message('om_1'), status: 'done' }), 'end')
  await settled()
  assert.deepEqual(removed.map(r => r.messageId), ['om_2', 'om_1'])
})

test('prefers trigger chat over session home chat when a cross-thread message triggers a worker turn', async () => {
  const { reactions, added, logs } = harness()
  reactions.consider(turn({
    chat: 'lark:cli_test|oc_123#om_old_thread',
    trigger: message('om_main_msg'),
  }), 'start')
  await settled()
  assert.deepEqual(added, [{ messageId: 'om_main_msg', emoji: 'Typing' }])
  assert.match(logs.at(-1)!, /om_main_msg lark:cli_test\|oc_123 Typing/)
})
