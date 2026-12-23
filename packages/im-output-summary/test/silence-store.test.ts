import assert from 'node:assert/strict'
import test from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import type { ImChatKey } from '@deepseek-ai/dsh-im'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { imOutputSummaryDomain, PersistentOutputSummaryStore } from '../src/index.ts'

const SESSION = 'im-store-s1' as SessionId
const SESSION2 = 'im-store-s2' as SessionId
const CHAT = 'lark:cli_test|oc_123' as ImChatKey

type WriteOp = 'put' | 'delete'

interface Hooks {
  beforeWrite?: (op: WriteOp, table: string, key: string, value?: unknown) => Promise<void>
}

/** Durable backing shared between fake domain instances, so a second store simulates a process restart. */
class FakeBacking {
  readonly streams = new Map<string, unknown>()
  readonly silences = new Map<string, unknown>()
}

/** Minimal KvTable over one backing map, with an optional awaitable hook before each write. */
class FakeTable {
  private readonly table: string
  private readonly map: Map<string, unknown>
  private readonly hooks: Hooks

  constructor(table: string, map: Map<string, unknown>, hooks: Hooks) {
    this.table = table
    this.map = map
    this.hooks = hooks
  }

  get size(): number {
    return this.map.size
  }

  get(key: string): unknown {
    return this.map.get(key)
  }

  entries(): IterableIterator<[string, unknown]> {
    return [...this.map.entries()][Symbol.iterator]()
  }

  keys(): IterableIterator<string> {
    return [...this.map.keys()][Symbol.iterator]()
  }

  async put(key: string, value: unknown): Promise<void> {
    await this.hooks.beforeWrite?.('put', this.table, key, value)
    this.map.set(key, value)
  }

  async delete(key: string): Promise<boolean> {
    await this.hooks.beforeWrite?.('delete', this.table, key)
    return this.map.delete(key)
  }
}

class FakeDomain {
  closed = false
  private readonly tables: Record<string, FakeTable>

  constructor(backing: FakeBacking, hooks: Hooks) {
    this.tables = {
      streams: new FakeTable('streams', backing.streams, hooks),
      silences: new FakeTable('silences', backing.silences, hooks),
    }
  }

  table(name: string): FakeTable {
    const table = this.tables[name]
    if (table === undefined) throw new Error(`unknown table ${name}`)
    return table
  }

  async close(): Promise<void> {
    this.closed = true
  }
}

interface Harness {
  ctx: Context
  warnings: string[]
  domains: FakeDomain[]
}

/** Fake `ctx.storageDomain` facility: `open()` always yields a fresh view over the shared backing. */
function harness(backing: FakeBacking, hooks: Hooks = {}): Harness {
  const warnings: string[] = []
  const domains: FakeDomain[] = []
  const storageDomain = {
    open: async (spec: unknown) => {
      assert.equal(spec, imOutputSummaryDomain)
      const domain = new FakeDomain(backing, hooks)
      domains.push(domain)
      return domain
    },
  }
  const ctx = {
    get: (name: string) => name === 'storageDomain' ? storageDomain : undefined,
    logger: {
      info() {},
      warn: (message: string, ...args: unknown[]) => { warnings.push(`${message} ${args.map(String).join(' ')}`) },
    },
  } as unknown as Context
  return { ctx, warnings, domains }
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 4; i += 1) await Promise.resolve()
}

test('the domain stays at version 1, adds the silences table, and starts from streams-only data', async () => {
  assert.equal(imOutputSummaryDomain.version, 1)
  assert.deepEqual(imOutputSummaryDomain.tables.silences.valueSchema.parse({ since: 7 }), { since: 7 })

  // Legacy snapshot: only `streams` has data; the missing `silences` table simply reads as empty.
  const data = new FakeBacking()
  data.streams.set(SESSION, {
    chat: CHAT,
    bot: 'lark:app',
    target: { chat: { id: 'oc_123', type: 'group' } },
    mode: 'card',
    parts: [{ id: 'om_old', kind: 'card-inline', time: 1 }],
    createdAt: 1,
    edits: 0,
    updatedAt: Date.now(),
  })
  const store = new PersistentOutputSummaryStore(harness(data).ctx)
  await store.start()
  assert.equal(store.isSilenced(SESSION), false)
  assert.equal(store.get(SESSION, CHAT)?.bot, 'lark:app')
  await store.dispose()
})

test('silences persist across store instances (restart) and unsilence deletes them', async () => {
  const data = new FakeBacking()
  let clock = 1000
  const storeA = new PersistentOutputSummaryStore(harness(data).ctx, undefined, () => clock)
  await storeA.start()
  assert.equal(storeA.isSilenced(SESSION), false)
  await storeA.silence(SESSION)
  assert.equal(storeA.isSilenced(SESSION), true)
  assert.deepEqual(data.silences.get(SESSION), { since: 1000 })
  await storeA.dispose()
  assert.equal(storeA.isSilenced(SESSION), false, 'dispose clears only the memory mirror')
  assert.equal(data.silences.has(SESSION), true, 'dispose never clears durable rows')

  clock = 2000
  const storeB = new PersistentOutputSummaryStore(harness(data).ctx, undefined, () => clock)
  await storeB.start()
  assert.equal(storeB.isSilenced(SESSION), true, 'a new store reads the silence back from storage')
  await storeB.unsilence(SESSION)
  assert.equal(storeB.isSilenced(SESSION), false)
  assert.equal(data.silences.has(SESSION), false)
  await storeB.unsilence(SESSION) // idempotent: a second call is a no-op and does not reject
  assert.equal(storeB.isSilenced(SESSION), false)
  await storeB.dispose()

  const storeC = new PersistentOutputSummaryStore(harness(data).ctx, undefined, () => clock)
  await storeC.start()
  assert.equal(storeC.isSilenced(SESSION), false)
  await storeC.dispose()
})

test('silence awaits the durable put before resolving, and repeated calls are idempotent', async () => {
  const data = new FakeBacking()
  let release!: () => void
  let markStarted!: () => void
  const started = new Promise<void>((resolve) => { markStarted = resolve })
  const gate = new Promise<void>((resolve) => { release = resolve })
  const h = harness(data, {
    beforeWrite: async (op, table, key) => {
      if (op === 'put' && table === 'silences' && key === SESSION) {
        markStarted()
        await gate
      }
    },
  })
  let clock = 500
  const store = new PersistentOutputSummaryStore(h.ctx, undefined, () => clock)
  await store.start()
  let resolved = false
  const writing = store.silence(SESSION).then(() => { resolved = true })
  await started
  // Memory is silent immediately, but the call has not resolved and nothing is durable yet.
  assert.equal(store.isSilenced(SESSION), true)
  assert.equal(resolved, false)
  assert.equal(data.silences.has(SESSION), false)
  // A concurrent repeat waits for the same in-flight put instead of returning early.
  let repeated = false
  const repeating = store.silence(SESSION).then(() => { repeated = true })
  await flushMicrotasks()
  assert.equal(repeated, false)
  assert.equal(resolved, false)
  release()
  await Promise.all([writing, repeating])
  assert.equal(resolved, true)
  assert.equal(repeated, true)
  assert.deepEqual(data.silences.get(SESSION), { since: 500 })

  // Repeated silencing is a no-op: `since` is not overwritten and no second write is queued.
  clock = 999
  const writesBefore = data.silences.get(SESSION)
  await store.silence(SESSION)
  assert.equal(data.silences.get(SESSION), writesBefore)
  assert.deepEqual(data.silences.get(SESSION), { since: 500 })
  await store.dispose()
})

test('a silence recorded before start() settles waits for the table load and still becomes durable', async () => {
  const data = new FakeBacking()
  const store = new PersistentOutputSummaryStore(harness(data).ctx, undefined, () => 111)
  const writing = store.silence(SESSION)
  const starting = store.start()
  // Both calls were issued synchronously, before the async load had a chance to run.
  assert.equal(store.isSilenced(SESSION), true)
  await Promise.all([writing, starting])
  assert.deepEqual(data.silences.get(SESSION), { since: 111 })
  await store.dispose()

  const restarted = new PersistentOutputSummaryStore(harness(data).ctx)
  await restarted.start()
  assert.equal(restarted.isSilenced(SESSION), true)
  await restarted.dispose()
})

test('an unsilence arriving before start() settles is not resurrected by the persisted row', async () => {
  const data = new FakeBacking()
  data.silences.set(SESSION, { since: 1 })
  const store = new PersistentOutputSummaryStore(harness(data).ctx)
  const clearing = store.unsilence(SESSION)
  const starting = store.start()
  await Promise.all([clearing, starting])
  assert.equal(store.isSilenced(SESSION), false)
  assert.equal(data.silences.has(SESSION), false)
  await store.dispose()

  const restarted = new PersistentOutputSummaryStore(harness(data).ctx)
  await restarted.start()
  assert.equal(restarted.isSilenced(SESSION), false)
  await restarted.dispose()
})

test('dispose waits for in-flight writes before closing the domain', async () => {
  const data = new FakeBacking()
  let release!: () => void
  let markStarted!: () => void
  const started = new Promise<void>((resolve) => { markStarted = resolve })
  const gate = new Promise<void>((resolve) => { release = resolve })
  const h = harness(data, {
    beforeWrite: async (op, table, key) => {
      if (op === 'put' && table === 'silences' && key === SESSION) {
        markStarted()
        await gate
      }
    },
  })
  const store = new PersistentOutputSummaryStore(h.ctx)
  await store.start()
  const domain = h.domains[0]!
  const writing = store.silence(SESSION)
  await started
  let disposed = false
  const disposing = store.dispose().then(() => { disposed = true })
  await flushMicrotasks()
  assert.equal(disposed, false, 'dispose must wait for the in-flight put')
  assert.equal(domain.closed, false, 'the domain closes only after writes drain')
  release()
  await Promise.all([writing, disposing])
  assert.equal(disposed, true)
  assert.equal(domain.closed, true)
  assert.equal(data.silences.has(SESSION), true)
})

test('a failed silence write warns without rejecting and keeps the session silent in memory', async () => {
  const data = new FakeBacking()
  let failNext = true
  const h = harness(data, {
    beforeWrite: async (op, table) => {
      if (op === 'put' && table === 'silences' && failNext) {
        failNext = false
        throw new Error('disk full')
      }
    },
  })
  const store = new PersistentOutputSummaryStore(h.ctx, undefined, () => 42)
  await store.start()
  await store.silence(SESSION) // must not throw
  assert.equal(store.isSilenced(SESSION), true, 'the current process stays silent after a failed write')
  assert.equal(data.silences.has(SESSION), false)
  assert.equal(h.warnings.length, 1)
  assert.match(h.warnings[0]!, /disk full/)

  // The write chain is not poisoned: a later silence still lands.
  await store.silence(SESSION2)
  assert.deepEqual(data.silences.get(SESSION2), { since: 42 })
  assert.equal(h.warnings.length, 1)
  await store.dispose()
})
