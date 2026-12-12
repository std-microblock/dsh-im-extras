import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import * as AuthOpen from '../src/index.ts'

const roots: Context[] = []
afterEach(async () => { for (const ctx of roots.splice(0)) await ctx.fiber.dispose() })

interface FakePeer {
  readonly principal: unknown
  readonly signal: AbortSignal
  readonly dispose: () => Promise<void>
}

interface FakeProvider {
  authenticate(request: unknown): FakePeer | undefined
}

function fakeConnection() {
  const peers: FakePeer[] = []
  const providers: FakeProvider[] = []
  const authentication = {
    register(provider: FakeProvider): () => Promise<void> {
      providers.push(provider)
      return async () => { providers.splice(providers.indexOf(provider), 1) }
    },
  }
  const connection = {
    authentication,
    createPeer(options: { principal: unknown }): FakePeer {
      const controller = new AbortController()
      const peer: FakePeer = { principal: options.principal, signal: controller.signal, dispose: async () => { controller.abort() } }
      peers.push(peer)
      return peer
    },
  }
  return { connection, authentication, peers, providers }
}

async function mounted() {
  const ctx = new Context()
  roots.push(ctx)
  const fake = fakeConnection()
  ctx.provide('connection', fake.connection)
  ctx.provide('connection.authentication', fake.authentication)
  const fiber = ctx.plugin(AuthOpen)
  await fiber.await()
  return { ctx, fiber, ...fake }
}

test('registers one provider that answers with one owner peer', async () => {
  const { peers, providers } = await mounted()
  assert.equal(providers.length, 1)
  assert.equal(peers.length, 1)
  assert.deepEqual(peers[0]?.principal, { kind: 'owner' })
  assert.equal(providers[0]?.authenticate({ headers: {} }), peers[0])
  assert.equal(providers[0]?.authenticate({ headers: { cookie: 'irrelevant=value' } }), peers[0])
})
