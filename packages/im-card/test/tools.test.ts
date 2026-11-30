import assert from 'node:assert/strict'
import test from 'node:test'
import { applyCardTool } from '../src/tools.ts'
import type { CardService, PublishRequest, PublishedCard } from '../src/service.ts'

test('im_send_card forwards thread and returns seq/thread, and im_list_cards reports chat/thread', async () => {
  const registered = new Map<string, any>()
  const published: PublishRequest[] = []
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

  const im: any = {
    sessions: {
      of: () => ({
        sessionId: 'im-s1',
        bindings: [{ chat: 'lark:test|oc_1', writable: true, home: true }],
      }),
      get: () => undefined,
    },
    history: {
      after: (_chat: string, after: number) => [{ key: 'lark:test|om_12', seq: after + 1 }],
    },
  }

  const cards = {
    config: { maxModules: 4, maxSourceBytes: 1e5 },
    rehearse: async () => ({ notes: [] }),
    publish: async (req: PublishRequest): Promise<PublishedCard> => {
      published.push(req)
      return {
        id: `card_${published.length}`,
        status: 'confirmed',
        message: 'lark:test|om_99',
        seq: 42,
        thread: req.thread === true ? 'omt_from_quote' : (typeof req.thread === 'string' ? req.thread : undefined),
      }
    },
    cardsOf: () => [{
      id: 'card_1',
      entry: '/work/cards/ok.tsx',
      chat: 'lark:test|oc_1',
      message: 'om_99',
      thread: 'omt_42',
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

  const withExplicitThread = await sendCard.execute({ path: 'cards/ok.tsx', thread: 'omt_42' }, exec)
  assert.deepEqual(withExplicitThread, {
    card: 'card_1',
    status: 'confirmed',
    message: 'lark:test|om_99',
    seq: 42,
    thread: 'omt_42',
  })
  assert.equal(published[0]!.thread, 'omt_42')

  const withQuoteThread = await sendCard.execute({ path: 'cards/ok.tsx', quote: '#12', thread: true }, { ...exec, callId: 'call-2' })
  assert.deepEqual(withQuoteThread, {
    card: 'card_2',
    status: 'confirmed',
    message: 'lark:test|om_99',
    seq: 42,
    thread: 'omt_from_quote',
  })
  assert.equal(published[1]!.quote, 'lark:test|om_12')
  assert.equal(published[1]!.thread, true)

  const withFalseThread = await sendCard.execute({ path: 'cards/ok.tsx', thread: false }, { ...exec, callId: 'call-3' })
  assert.equal(withFalseThread.thread, undefined)
  assert.equal(published[2]!.thread, undefined)

  const listed = await listCards.execute({}, exec)
  assert.deepEqual(listed, {
    cards: [{
      id: 'card_1',
      entry: '/work/cards/ok.tsx',
      chat: 'lark:test|oc_1',
      message: 'om_99',
      thread: 'omt_42',
      closed: false,
    }],
  })
})
