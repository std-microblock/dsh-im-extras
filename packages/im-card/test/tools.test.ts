import assert from 'node:assert/strict'
import test from 'node:test'
import type { ImChat, ImChatKey, ImResolveChatRequest, ImSourceId } from '@deepseek-ai/dsh-im'
import { applyCardTool } from '../src/tools.ts'
import type { CardService, PublishRequest, PublishedCard } from '../src/service.ts'

test('im_send_card resolves chat via im.resolveChat (including testChat with session preserved) and im_list_cards reports cards', async () => {
  const registered = new Map<string, any>()
  const published: PublishRequest[] = []
  const resolveCalls: ImResolveChatRequest[] = []
  const fakeFiles: Record<string, string> = {
    '/work/cards/ok.tsx': 'export default () => <message><p>hi</p></message>',
  }

  const ctx: any = {
    tools: { register: (tool: any) => { registered.set(tool.name, tool) } },
    workingDirectory: { ensure: async () => '/work' },
    fs: {
      resolve: async (path: string, opts?: { cwd?: string }) => {
        if (path === '.') return opts?.cwd ?? '/work'
        return path.startsWith('/') ? path : `${opts?.cwd ?? '/work'}/${path}`
      },
      stat: async (path: string) => (path in fakeFiles ? { type: 'file' } : undefined),
      readText: async (path: string) => fakeFiles[path]!,
      processPath: (path: string) => path,
    },
  }

  const defaultChat: ImChat = {
    key: 'lark:test|oc_1' as ImChatKey, bot: 'lark:test', ref: { id: 'oc_1', type: 'group' }, source: 's1' as ImSourceId,
  }
  const threadChat: ImChat = {
    key: 'lark:test|oc_1#om_root' as ImChatKey,
    bot: 'lark:test',
    ref: { id: 'oc_1#om_root', type: 'thread', parent: defaultChat.ref, rootMessageId: 'om_root' },
    parent: defaultChat.key,
    rootMessage: 'lark:test|om_root' as any,
    source: 's1' as ImSourceId,
  }
  const testChat: ImChat = {
    key: 'lark:test|oc_sandbox' as ImChatKey, bot: 'lark:test', ref: { id: 'oc_sandbox', type: 'group' }, source: 's1' as ImSourceId,
  }

  const im: any = {
    sessions: {
      of: () => ({
        sessionId: 'im-s1',
        chat: defaultChat.key,
      }),
      trigger: () => undefined,
      get: () => undefined,
    },
    resolveChat: async (req: ImResolveChatRequest) => {
      resolveCalls.push(req)
      if (req.requested === threadChat.key) return threadChat
      if (req.requested === testChat.key) return testChat
      return defaultChat
    },
    history: {
      after: (_chat: string, after: number) => [{ key: 'lark:test|om_12', seq: after + 1 }],
    },
  }

  const cardConfig: { maxModules: number; maxSourceBytes: number; testChat?: string } = {
    maxModules: 4, maxSourceBytes: 1e5,
  }
  const cards = {
    config: cardConfig,
    rehearse: async () => ({ notes: [] }),
    publish: async (req: PublishRequest): Promise<PublishedCard> => {
      published.push(req)
      return {
        id: `card_${published.length}`,
        status: 'confirmed',
        message: 'lark:test|om_99',
        seq: 42,
      }
    },
    cardsOf: () => [{
      id: 'card_1',
      entry: '/work/cards/ok.tsx',
      chat: threadChat.key,
      message: 'om_99',
      closed: false,
      updatedAt: 1000,
    }],
  } as unknown as CardService

  applyCardTool(ctx, im, cards)

  const sendCard = registered.get('im_send_card')
  const listCards = registered.get('im_list_cards')
  assert.ok(sendCard)
  assert.ok(listCards)

  const exec: any = { callId: 'call-1', agent: { session: { id: 'im-s1' } } }

  // 1. Explicit thread chat key + quote by #seq.
  const sentToThread = await sendCard.execute({ path: 'cards/ok.tsx', chat: threadChat.key, quote: '#12' }, exec)
  assert.deepEqual(sentToThread, {
    card: 'card_1',
    status: 'confirmed',
    message: 'lark:test|om_99',
    seq: 42,
  })
  assert.equal(resolveCalls[0]!.purpose, 'im_send_card')
  assert.equal(resolveCalls[0]!.requested, threadChat.key)
  assert.equal(published[0]!.chat, threadChat.key)
  assert.equal(published[0]!.quote, 'lark:test|om_12')
  assert.equal(published[0]!.session, 'im-s1')

  // 2. test: true without configured testChat -> checked only, nothing published.
  const checkedOnly = await sendCard.execute({ path: 'cards/ok.tsx', test: true }, { ...exec, callId: 'call-2' })
  assert.deepEqual(checkedOnly, { card: '', status: 'checked' })
  assert.equal(resolveCalls[1]!.purpose, 'im_send_card_test')
  assert.equal(published.length, 1)

  // 3. test: true with configured testChat -> resolves via im_send_card_test and publishes WITH session preserved.
  cardConfig.testChat = testChat.key
  const sentToTest = await sendCard.execute({ path: 'cards/ok.tsx', test: true }, { ...exec, callId: 'call-3' })
  assert.deepEqual(sentToTest, { card: 'card_2', status: 'test' })
  assert.equal(resolveCalls[2]!.purpose, 'im_send_card_test')
  assert.equal(resolveCalls[2]!.requested, testChat.key)
  assert.equal(published[1]!.chat, testChat.key)
  assert.equal(published[1]!.session, 'im-s1')

  // 4. im_list_cards returns chat without legacy thread field.
  const listed = await listCards.execute({}, exec)
  assert.deepEqual(listed, {
    cards: [{
      id: 'card_1',
      entry: '/work/cards/ok.tsx',
      chat: threadChat.key,
      message: 'om_99',
      closed: false,
    }],
  })
})
