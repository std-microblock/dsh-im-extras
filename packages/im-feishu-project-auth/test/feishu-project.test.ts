import assert from 'node:assert/strict'
import test from 'node:test'
import { discoverOAuth, registerClient, startDeviceCode } from '../src/oauth.ts'
import { FeishuProjectAuthHost } from '../src/provider.ts'
import { CLEAR_BUTTON_PREFIX } from '../src/dm.ts'
import type { CapabilityProvider, ImAuthLike, SessionGrantRecord } from '../src/types.ts'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function fakeHarness(fetchImpl: typeof fetch) {
  const listeners = new Map<string, ((...args: any[]) => any)[]>()
  const tables = new Map<string, Map<string, unknown>>()
  const domain = {
    table: (name: string) => {
      let table = tables.get(name)
      if (!table) tables.set(name, (table = new Map()))
      return {
        get: (k: string) => structuredClone(table!.get(k)),
        put: async (k: string, v: unknown) => { table!.set(k, structuredClone(v)) },
        delete: async (k: string) => table!.delete(k),
        keys: () => table!.keys(),
        entries: () => [...table!.entries()].map(([k, v]) => [k, structuredClone(v)] as [string, unknown]),
      }
    },
    close: async () => {},
  }

  const dmSent: Array<{ target: any; content: unknown; messageId: string }> = []
  const dmEdited: Array<{ messageId: string; content: unknown }> = []
  let seq = 0

  const bot = {
    id: 'lark-bot-1',
    send: async (target: any, content: unknown) => {
      const messageId = `om_dm_${++seq}`
      dmSent.push({ target, content, messageId })
      return {
        handle: {
          bot: 'lark-bot-1',
          target,
          mode: 'card',
          parts: [{ id: messageId }],
        },
        report: {},
      }
    },
    edit: async (handle: any, content: unknown) => {
      const messageId = handle.parts?.[0]?.id ?? 'unknown'
      dmEdited.push({ messageId, content })
      return { handle, report: {} }
    },
  }

  const registeredProviders: CapabilityProvider[] = []
  const revocations: Array<{ capabilityId: string; userId: string; reason: string }> = []
  const reauths: Array<{ capabilityId: string; userId: string }> = []

  const imAuth: ImAuthLike = {
    registerProvider: (provider) => {
      registeredProviders.push(provider)
      return () => {}
    },
    revokeUserCapability: async (capabilityId, userId, reason) => {
      revocations.push({ capabilityId, userId, reason })
      return 1
    },
    notifyUserReauthenticated: async (capabilityId, userId) => {
      reauths.push({ capabilityId, userId })
      return 1
    },
  }

  const services: Record<string, unknown> = { imAuth }
  const ctx: any = {
    bots: [bot],
    im: {
      chat: () => ({ key: 'lark-bot-1|oc_group_1', bot: 'lark-bot-1', id: 'oc_group_1', type: 'group' }),
    },
    storageDomain: { open: async () => domain },
    logger: { info() {}, warn() {}, error() {} },
    get: (name: string) => services[name],
    on: (name: string, fn: any) => {
      const list = listeners.get(name) ?? []
      list.push(fn)
      listeners.set(name, list)
      return () => {}
    },
    inject: (deps: string[], fn: (scoped: any) => void) => {
      const scoped: any = {
        ...ctx,
        effect: (eff: () => () => void) => { eff(); return () => {} },
      }
      for (const dep of deps) scoped[dep] = services[dep]
      fn(scoped)
      return () => {}
    },
  }

  const emitInteractionButton = async (button: any) => {
    for (const fn of listeners.get('interaction/button') ?? []) {
      await fn({ bot, button })
    }
    await new Promise(resolve => setTimeout(resolve, 10))
  }

  let clock = 1_700_000_000_000
  const host = new FeishuProjectAuthHost(ctx, {
    host: 'https://project.feishu.cn/',
    clientName: 'dsh-feishu-project-auth',
    refreshAheadMs: 300_000,
    pollTimeoutMs: 5_000,
    pollIntervalFloorMs: 10,
  }, {
    fetch: fetchImpl,
    now: () => clock,
  })

  return {
    host,
    dmSent,
    dmEdited,
    registeredProviders,
    revocations,
    reauths,
    emitInteractionButton,
    setClock: (next: number) => { clock = next },
    advanceClock: (deltaMs: number) => { clock += deltaMs },
  }
}

test('oauth helpers unwrap { code, data } envelopes and rewrite verification URL for meegle-cli', async () => {
  const fetchMock: typeof fetch = async (input) => {
    const url = String(input)
    if (url.endsWith('/.well-known/oauth-authorization-server')) {
      return jsonResponse({
        issuer: 'https://project.feishu.cn',
        authorization_endpoint: 'https://project.feishu.cn/b/auth/mcp',
        registration_endpoint: 'https://project.feishu.cn/mcp_server/oauth/register',
        token_endpoint: 'https://project.feishu.cn/mcp_server/oauth/token',
        device_authorization_endpoint: 'https://project.feishu.cn/goapi/v5/mcp_server/oauth/device_code',
      })
    }
    if (url.endsWith('/mcp_server/oauth/register')) {
      return jsonResponse({ client_id: 'cid_123' })
    }
    if (url.endsWith('/device_code')) {
      return jsonResponse({
        code: 0,
        data: {
          device_code: 'dev_abc',
          user_code: 'UC-999',
          verification_uri_complete: 'https://project.feishu.cn/b/auth/mcp?user_code=UC-999&foo=1',
          expires_in: 600,
          interval: 5,
        },
      })
    }
    throw new Error(`Unexpected fetch URL: ${url}`)
  }

  const meta = await discoverOAuth('https://project.feishu.cn/', fetchMock)
  const clientId = await registerClient(meta, fetchMock)
  assert.equal(clientId, 'cid_123')

  const device = await startDeviceCode(meta, clientId, fetchMock)
  assert.equal(device.deviceCode, 'dev_abc')
  assert.equal(device.userCode, 'UC-999')
  const parsed = new URL(device.verificationUrl)
  assert.equal(parsed.searchParams.get('user_code'), null)
  assert.equal(parsed.searchParams.get('usercode'), 'UC-999')
  assert.equal(parsed.searchParams.get('channel'), 'meegle-cli')
  assert.equal(parsed.searchParams.get('foo'), '1')
})

test('cold-start DM login completes, populates execEnv, and warm acquire reuses credential', async () => {
  let pollCalls = 0
  let tokenQueue: Response[] = []

  const fetchMock: typeof fetch = async (input) => {
    const url = String(input)
    if (url.endsWith('/.well-known/oauth-authorization-server')) {
      return jsonResponse({
        issuer: 'https://project.feishu.cn',
        authorization_endpoint: 'https://project.feishu.cn/b/auth/mcp',
        registration_endpoint: 'https://project.feishu.cn/mcp_server/oauth/register',
        token_endpoint: 'https://project.feishu.cn/mcp_server/oauth/token',
        device_authorization_endpoint: 'https://project.feishu.cn/goapi/v5/mcp_server/oauth/device_code',
      })
    }
    if (url.endsWith('/register')) {
      return jsonResponse({ client_id: 'cid_1' })
    }
    if (url.endsWith('/device_code')) {
      return jsonResponse({
        device_code: 'dev_1',
        user_code: 'CODE-1',
        verification_uri_complete: 'https://project.feishu.cn/b/auth/mcp?user_code=CODE-1',
        expires_in: 600,
        interval: 0.01,
      })
    }
    if (url.endsWith('/token')) {
      pollCalls++
      const next = tokenQueue.shift()
      if (next !== undefined) return next
      if (pollCalls === 1) return jsonResponse({ error: 'authorization_pending' }, 200)
      if (pollCalls === 2) return jsonResponse({ error: 'slow_down' }, 400)
      return jsonResponse({
        access_token: 'tok_initial',
        refresh_token: 'ref_initial',
        expires_in: 3600,
      })
    }
    throw new Error(`Unexpected URL: ${url}`)
  }

  const h = fakeHarness(fetchMock)
  await h.host.open()
  assert.equal(h.registeredProviders.length, 1)
  const provider = h.registeredProviders[0]!

  const completions: Array<any> = []
  let settleDone!: () => void
  const donePromise = new Promise<void>(resolve => { settleDone = resolve })

  const outcome = await provider.acquire({
    sessionId: 'sess-1' as any,
    grantor: { id: 'ou_alice', name: 'Alice' },
    chat: 'lark-bot-1|oc_group_1' as any,
    cardId: 'card_1',
    reason: '查看飞书项目工作项',
    complete: async (res) => {
      completions.push(res)
      settleDone()
    },
  })

  assert.equal(outcome.status, 'pending')
  assert.equal(h.dmSent.length, 1)
  assert.deepEqual(h.dmSent[0]!.target, { chat: { id: 'ou_alice', type: 'direct' } })
  const initialXml = String(h.dmSent[0]!.content)
  assert.match(initialXml, /usercode=CODE-1/)
  assert.match(initialXml, /channel=meegle-cli/)

  await donePromise
  assert.equal(completions.length, 1)
  assert.equal(completions[0].ok, true)
  assert.equal(h.dmEdited.length, 1)
  assert.match(String(h.dmEdited[0]!.content), /dsh:feishu-project:clear:ou_alice/)
  assert.equal(h.reauths.length, 1)

  const grant: SessionGrantRecord = {
    key: 'sess-1\u0000feishu-project',
    sessionId: 'sess-1' as any,
    capabilityId: 'feishu-project',
    status: 'active',
    grantor: { id: 'ou_alice', name: 'Alice' },
    chat: 'lark-bot-1|oc_group_1' as any,
    createdAt: 1,
    updatedAt: 1,
  }
  assert.deepEqual(provider.execEnv!.resolve(grant, {}), {
    MEEGLE_HOST: 'https://project.feishu.cn',
    MEEGLE_USER_ACCESS_TOKEN: 'tok_initial',
    MEEGLE_NO_UPDATE_CHECK: '1',
    MEEGLE_TELEMETRY: 'disabled',
  })

  const warm = await provider.acquire({
    sessionId: 'sess-2' as any,
    grantor: { id: 'ou_alice', name: 'Alice' },
    chat: 'lark-bot-1|oc_group_1' as any,
    cardId: 'card_2',
    complete: async () => {},
  })
  assert.equal(warm.status, 'granted')
  assert.equal(h.dmSent.length, 1)

  // Unused queue silence
  tokenQueue = []
  await h.host.dispose()
})

test('ensureReady proactively refreshes expiring token, handles rejected refresh with DM re-login, and DM clear revokes grants', async () => {
  const tokenResponses: Array<(body: string) => Response> = []

  const fetchMock: typeof fetch = async (input, init) => {
    const url = String(input)
    if (url.endsWith('/.well-known/oauth-authorization-server')) {
      return jsonResponse({
        issuer: 'https://project.feishu.cn',
        authorization_endpoint: 'https://project.feishu.cn/b/auth/mcp',
        registration_endpoint: 'https://project.feishu.cn/mcp_server/oauth/register',
        token_endpoint: 'https://project.feishu.cn/mcp_server/oauth/token',
        device_authorization_endpoint: 'https://project.feishu.cn/goapi/v5/mcp_server/oauth/device_code',
      })
    }
    if (url.endsWith('/register')) return jsonResponse({ client_id: 'cid_2' })
    if (url.endsWith('/device_code')) {
      return jsonResponse({
        device_code: 'dev_2',
        user_code: 'RE-123',
        verification_uri_complete: 'https://project.feishu.cn/b/auth/mcp?user_code=RE-123',
        expires_in: 600,
        interval: 0.01,
      })
    }
    if (url.endsWith('/token')) {
      const fn = tokenResponses.shift()
      if (fn) return fn(String(init?.body ?? ''))
      return jsonResponse({
        access_token: 'tok_reauthed',
        refresh_token: 'ref_reauthed',
        expires_in: 3600,
      })
    }
    throw new Error(`Unexpected URL: ${url}`)
  }

  // Initial Device Code immediately succeeds on first poll.
  tokenResponses.push(() => jsonResponse({
    access_token: 'tok_1',
    refresh_token: 'ref_1',
    expires_in: 1000,
  }))
  // Proactive refresh succeeds cleanly.
  tokenResponses.push((body) => {
    assert.match(body, /grant_type=refresh_token/)
    assert.match(body, /refresh_token=ref_1/)
    return jsonResponse({
      access_token: 'tok_2',
      refresh_token: 'ref_2',
      expires_in: 1000,
    })
  })
  // Next refresh fails with invalid_grant.
  tokenResponses.push(() => jsonResponse({ error: 'invalid_grant', error_description: 'refresh expired' }, 400))
  // Re-login poll succeeds cleanly.
  tokenResponses.push(() => jsonResponse({
    access_token: 'tok_3',
    refresh_token: 'ref_3',
    expires_in: 3600,
  }))

  const h = fakeHarness(fetchMock)
  await h.host.open()
  const provider = h.registeredProviders[0]!

  let settled = false
  await provider.acquire({
    sessionId: 'sess-a' as any,
    grantor: { id: 'ou_alice' },
    chat: 'lark-bot-1|oc_group_1' as any,
    cardId: 'c1',
    complete: async () => { settled = true },
  })
  for (let i = 0; i < 40 && !settled; i++) await new Promise(r => setTimeout(r, 15))
  assert.equal(settled, true)

  const grant: SessionGrantRecord = {
    key: 'sess-a\u0000feishu-project',
    sessionId: 'sess-a' as any,
    capabilityId: 'feishu-project',
    status: 'active',
    grantor: { id: 'ou_alice' },
    chat: 'lark-bot-1|oc_group_1' as any,
    createdAt: 1,
    updatedAt: 1,
  }

  // Advance clock into refresh window (expires_in=1000s, refreshAhead=300s).
  h.advanceClock(800_000)
  const ready1 = await provider.ensureReady!(grant, new AbortController().signal)
  assert.equal(ready1.status, 'ready')
  assert.equal(provider.execEnv!.resolve(grant, {}).MEEGLE_USER_ACCESS_TOKEN, 'tok_2')

  // Advance into next refresh window where refresh_token is rejected.
  h.advanceClock(800_000)
  const reauthBefore = h.reauths.length
  const dmBefore = h.dmSent.length
  const ready2 = await provider.ensureReady!(grant, new AbortController().signal)
  assert.equal(ready2.status, 'reauth_required')
  assert.equal(h.dmSent.length, dmBefore + 1)
  assert.deepEqual(provider.execEnv!.resolve(grant, {}), {})

  // Wait for background re-login poll to settle & trigger notifyUserReauthenticated.
  for (let i = 0; i < 40 && h.reauths.length === reauthBefore; i++) {
    await new Promise(r => setTimeout(r, 15))
  }
  assert.equal(h.reauths.length, reauthBefore + 1)
  assert.equal(provider.execEnv!.resolve(grant, {}).MEEGLE_USER_ACCESS_TOKEN, 'tok_3')

  // Wrong user clicking clear button is rejected.
  const wrongToasts: any[] = []
  await h.emitInteractionButton({
    id: `${CLEAR_BUTTON_PREFIX}ou_alice`,
    user: { id: 'ou_bob', name: 'Bob' },
    chat: { id: 'oc_dm', type: 'direct' },
    bot: { id: 'lark-bot-1' },
    time: 100,
    respond: async (payload: any) => { wrongToasts.push(payload) },
  })
  assert.equal(wrongToasts[0]?.toast?.type, 'error')
  assert.equal(provider.execEnv!.resolve(grant, {}).MEEGLE_USER_ACCESS_TOKEN, 'tok_3')

  // Owner clicking clear button clears credential and revokes capability grants.
  const okToasts: any[] = []
  await h.emitInteractionButton({
    id: `${CLEAR_BUTTON_PREFIX}ou_alice`,
    user: { id: 'ou_alice', name: 'Alice' },
    chat: { id: 'oc_dm', type: 'direct' },
    bot: { id: 'lark-bot-1' },
    time: 101,
    respond: async (payload: any) => { okToasts.push(payload) },
  })
  assert.equal(okToasts[0]?.toast?.type, 'success')
  assert.equal(h.revocations.length, 1)
  assert.deepEqual(provider.execEnv!.resolve(grant, {}), {})

  await h.host.dispose()
})

test('real Cordis context injects satori/im/storageDomain without throwing and DM cards pass Lark card mode', async () => {
  const { Context } = await import('@deepseek-ai/cordis')
  const { FeishuProjectAuthService } = await import('../src/index.ts')
  const {
    buildPendingLoginCard, buildAuthenticatedCard, buildFailedCard, buildClearedCard,
  } = await import('../src/dm.ts')
  const core = await import('@deepseek-ai/cordis-plugin-im-core')
  const lark = await import('@deepseek-ai/cordis-plugin-im-adapter-lark') as unknown as {
    LarkBot: { prototype: { createCardMode: (this: { config: Record<string, unknown> }) => any } }
  }

  // Verify all 4 DM cards request expressive card mode and validate cleanly against Lark limits.
  const cardMode = lark.LarkBot.prototype.createCardMode.call({ config: {} })
  const cards = [
    buildPendingLoginCard('project.feishu.cn', 'ABCD-EFGH', 'https://project.feishu.cn/oauth?usercode=ABCD-EFGH&channel=meegle-cli', '需要读取空间列表'),
    buildAuthenticatedCard('project.feishu.cn', 'ou_cordis_user', Date.now() + 3600_000),
    buildFailedCard('project.feishu.cn', 'ou_cordis_user', '授权已超时'),
    buildClearedCard('project.feishu.cn', 'ou_cordis_user'),
  ]
  for (const card of cards) {
    const split = core.splitDirectives(card)
    assert.equal(split.directives.preferExpressiveMode, true, 'DM card must set EXPRESSIVE_DIRECTIVE')
    const normalized = core.normalize(split.content)
    const rendered = core.transform(normalized, {
      bot: {},
      target: { chat: { id: 'ou_cordis_user', type: 'direct' } },
      mode: cardMode,
    })
    assert.deepEqual(rendered.report.dropped, [], 'no dropped elements in DM card')
    assert.equal(rendered.msgs.length, 1, 'DM card renders as one card message')
    for (const draft of rendered.msgs) {
      assert.deepEqual(cardMode.check(draft), [], 'DM card fits Lark card limits')
    }
  }

  // Verify FeishuProjectAuthService mounts into a real Cordis Context with isolated inject proxies.
  const tables = new Map<string, Map<string, unknown>>()
  const domain = {
    table: (name: string) => {
      let table = tables.get(name)
      if (!table) tables.set(name, (table = new Map()))
      return {
        get: (k: string) => structuredClone(table!.get(k)),
        put: async (k: string, v: unknown) => { table!.set(k, structuredClone(v)) },
        delete: async (k: string) => table!.delete(k),
        keys: () => table!.keys(),
        entries: () => [...table!.entries()].map(([k, v]) => [k, structuredClone(v)] as [string, unknown]),
      }
    },
    close: async () => {},
  }
  const dmSent: Array<{ target: any; content: unknown }> = []
  const bot: any = {
    id: 'lark:cli_prod',
    send: async (target: any, content: unknown) => {
      dmSent.push({ target, content })
      return { handle: { bot: 'lark:cli_prod', target, mode: 'card', parts: [{ id: 'om_dm_cordis' }] }, report: {} }
    },
    edit: async (handle: any) => ({ handle, report: {} }),
    handleOf: (ref: any, mode = 'card', kind = 'card-inline') => ({
      bot: 'lark:cli_prod', target: { chat: ref.chat }, mode, parts: [{ id: ref.id, kind, time: 0 }],
    }),
  }

  const ctx: any = new Context()
  ctx.provide('satori', { bots: [bot] })
  ctx.mixin('satori', ['bots'])
  ctx.provide('im', {
    bot: (chat: string) => {
      assert.ok(chat.startsWith('lark:cli_prod|'))
      return bot
    },
    chat: () => ({ key: 'lark:cli_prod|oc_test', bot: 'lark:cli_prod', ref: { id: 'oc_test', type: 'group' } }),
  })
  ctx.provide('storageDomain', { open: async () => domain })

  ctx.plugin(FeishuProjectAuthService, {
    host: 'project.feishu.cn',
    clientName: 'dsh-feishu-project-auth',
    refreshAheadMs: 300_000,
    pollTimeoutMs: 5_000,
    pollIntervalFloorMs: 50,
  })
  for (let i = 0; i < 40 && ctx.get('feishuProjectAuth') === undefined; i++) {
    await new Promise(r => setTimeout(r, 15))
  }
  const service = ctx.get('feishuProjectAuth')
  assert.ok(service, 'FeishuProjectAuthService mounted on Cordis Context')

  ;(service.hostService as any).fetchImpl = async (input: any) => {
    const url = String(input)
    if (url.endsWith('/.well-known/oauth-authorization-server')) {
      return jsonResponse({
        issuer: 'https://project.feishu.cn',
        authorization_endpoint: 'https://project.feishu.cn/oauth/authorize',
        registration_endpoint: 'https://project.feishu.cn/oauth/register',
        token_endpoint: 'https://project.feishu.cn/oauth/token',
        device_authorization_endpoint: 'https://project.feishu.cn/oauth/device/code',
      })
    }
    if (url.endsWith('/oauth/register')) {
      return jsonResponse({ code: 0, data: { client_id: 'cli_cordis' } })
    }
    if (url.endsWith('/oauth/device/code')) {
      return jsonResponse({
        device_code: 'dev_cordis',
        user_code: 'CORD-IS01',
        verification_uri_complete: 'https://project.feishu.cn/oauth/device?usercode=CORD-IS01',
        expires_in: 600,
        interval: 1,
      })
    }
    if (url.endsWith('/oauth/token')) {
      return jsonResponse({ error: 'authorization_pending' }, 400)
    }
    throw new Error(`Unexpected URL: ${url}`)
  }

  // Intentionally pass preferredChat without im.bot match only if satori fallback is also tested, OR pass group chat.
  // Also explicitly verify service.ctx.bots itself does not throw "cannot get property satori without inject".
  assert.doesNotThrow(() => service.ctx.bots)

  const outcome = await service.provider.acquire({
    sessionId: 'sess-cordis' as any,
    grantor: { id: 'ou_cordis_user', name: '测试用户' },
    chat: 'lark:cli_prod|oc_test' as any,
    cardId: 'card_cordis',
    reason: '验证 Cordis 注入',
    complete: async () => {},
  })
  assert.equal(outcome.status, 'pending')
  assert.equal(dmSent.length, 1)
  assert.deepEqual(dmSent[0]?.target, { chat: { id: 'ou_cordis_user', type: 'direct' } })

  await ctx.fiber.dispose()
})
