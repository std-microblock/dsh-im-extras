import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import { ImError, type ImApi, type ImChatKey, type ImMessage, type ImSessionRecord, type ImSessionSpec } from '@deepseek-ai/dsh-im'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { Config, ImTaskHost, defaultPlacement, imTasksDomain, type SessionTasksConfig } from '../src/index.ts'
import { applyTools } from '../src/tools.ts'

interface ToolEntry {
  name: string
  execute: (args: unknown, exec: { callId: string; signal: AbortSignal; agent?: { session: { id: SessionId } } }) => Promise<unknown>
}

function makeHarness(configPatch: Partial<SessionTasksConfig> = {}) {
  const config: SessionTasksConfig = {
    owners: ['conversation', 'dispatcher', 'dispatch'],
    sharedOwners: ['dispatch', 'dispatcher'],
    tools: {
      owner: ['task_start', 'task_list', 'task_message'],
      worker: ['task_note', 'task_describe'],
    },
    maxTextChars: 20000,
    locale: 'zh',
    ...configPatch,
  }
  const tables = new Map<string, Map<string, unknown>>()
  const domain = {
    table: (name: string) => {
      const store = tables.get(name) ?? new Map<string, unknown>()
      tables.set(name, store)
      return {
        get: (key: string) => store.get(key),
        entries: () => new Map(store).entries(),
        get size() { return store.size },
        put: async (key: string, value: unknown) => { store.set(key, value) },
        delete: async (key: string) => store.delete(key),
      }
    },
    close: async () => {},
  }
  const sessions = new Map<string, ImSessionRecord>()
  const byKey = new Map<string, ImSessionRecord>()
  const triggers = new Map<SessionId, ImMessage>()
  const deliveries: Array<{ session: SessionId; mode: string; id: string; content?: unknown; trigger?: unknown; header?: string }> = []
  let failBatchCapacityOnce = false
  let seq = 1
  const emitted: Array<{ event: string; taskId: number }> = []
  const registeredTools = new Map<string, ToolEntry>()

  const im = {
    sessions: {
      get: (idOrKey: string) => sessions.get(idOrKey) ?? byKey.get(idOrKey),
      of: (id: SessionId) => sessions.get(id),
      forChat: (chat: ImChatKey) => [...sessions.values()].filter(record => record.chat === chat),
      ensure: async (spec: ImSessionSpec) => {
        const existing = byKey.get(spec.key)
        if (existing !== undefined) {
          const updated: ImSessionRecord = {
            ...existing,
            composition: spec.composition,
            ...spec.chat === undefined ? {} : { chat: spec.chat },
            ...spec.output === undefined ? {} : { output: spec.output },
            ...spec.meta === undefined ? {} : { meta: spec.meta },
          }
          sessions.set(updated.sessionId, updated)
          byKey.set(updated.key, updated)
          return updated
        }
        const sessionId = `sess-${seq++}` as SessionId
        const created: ImSessionRecord = {
          sessionId,
          key: spec.key,
          owner: spec.owner,
          composition: spec.composition,
          generation: 1,
          createdAt: Date.now(),
          lastActiveAt: Date.now(),
          ...spec.chat === undefined ? {} : { chat: spec.chat },
          ...spec.parent === undefined ? {} : { parent: spec.parent },
          ...spec.output === undefined ? {} : { output: spec.output },
          ...spec.meta === undefined ? {} : { meta: spec.meta },
        } as ImSessionRecord
        sessions.set(sessionId, created)
        byKey.set(created.key, created)
        return created
      },
      deliver: async (id: SessionId, item: { id: string; mode: string; content?: unknown; trigger?: unknown; header?: string }) => {
        if (failBatchCapacityOnce && Array.isArray(item.content) && item.content.length > 1) {
          failBatchCapacityOnce = false
          throw new ImError('capacity', 'IM delivery exceeds the configured byte limit.')
        }
        deliveries.push({
          session: id,
          mode: item.mode,
          id: item.id,
          ...item.content === undefined ? {} : { content: item.content },
          ...item.trigger === undefined ? {} : { trigger: item.trigger },
          ...item.header === undefined ? {} : { header: item.header },
        })
        return { accepted: true }
      },
      setChat: async (target: SessionId | string, chat: ImChatKey | undefined) => {
        const current = sessions.get(target) ?? byKey.get(target)
        if (current === undefined) throw new ImError('access', `No session ${target}`)
        const { chat: _old, ...rest } = current
        const updated: ImSessionRecord = { ...rest, ...chat === undefined ? {} : { chat } }
        sessions.set(updated.sessionId, updated)
        byKey.set(updated.key, updated)
        return updated
      },
      trigger: (sessionId: SessionId) => triggers.get(sessionId),
    },
    format: async () => [{ type: 'text' as const, text: 'formatted' }],
  } as unknown as ImApi

  const ctx = {
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    storageDomain: {
      open: async () => domain,
    },
    emit: (event: string, task: { id: number }) => {
      emitted.push({ event, taskId: task.id })
    },
  } as unknown as Context

  const toolsCtx = {
    tools: {
      register: (def: ToolEntry) => {
        registeredTools.set(def.name, def)
        return () => { registeredTools.delete(def.name) }
      },
    },
  } as unknown as Context

  const host = new ImTaskHost(ctx, im, config)
  return {
    config,
    host,
    im,
    sessions,
    byKey,
    triggers,
    deliveries,
    emitted,
    tables,
    registeredTools,
    failNextBatchCapacity: () => { failBatchCapacityOnce = true },
    open: async () => {
      await host.open()
      applyTools(toolsCtx, im, host, config)
    },
  }
}

const COMP = { agentPreset: 'worker', provider: 'deepseek', model: 'deepseek-chat' } as ImSessionRecord['composition']

describe('ImTaskHost describe & shared router ownership', () => {
  it('Config includes task_describe and sharedOwners defaults', () => {
    const parsed = Config({})
    assert.ok(parsed.tools.worker.includes('task_describe'))
    assert.deepEqual(parsed.sharedOwners, ['dispatch', 'dispatcher'])
  })

  it('describe() updates task profile fields without injecting into owner session', async () => {
    const env = makeHarness()
    await env.open()
    const router = await env.im.sessions.ensure({
      key: 'dispatch:chat:c1',
      owner: 'dispatch',
      composition: COMP,
      chat: 'c1' as ImChatKey,
    })
    const task = await env.host.start({
      owner: router.sessionId,
      title: '发版卡片',
      brief: '每次发版生成一个卡片',
    })
    const deliveriesBefore = env.deliveries.length
    const updated = await env.host.describe(task.session, {
      description: '负责 ddswitch 每次发版卡片生成与模板维护',
      wantedTopics: ['发版卡片', 'release card'],
      topicScope: 'all',
      followThread: false,
      note: '已完成初版卡片模板',
    })

    assert.equal(updated.description, '负责 ddswitch 每次发版卡片生成与模板维护')
    assert.deepEqual(updated.wantedTopics, ['发版卡片', 'release card'])
    assert.equal(updated.topicScope, 'all')
    assert.equal(updated.followThread, false)
    assert.equal(updated.note, '已完成初版卡片模板')
    assert.equal(env.deliveries.length, deliveriesBefore)
    assert.equal(env.emitted.filter(entry => entry.event === 'im/task/updated').length, 1)

    // Reloading through imTasksDomain preserves all new fields and loads legacy rows cleanly.
    const tasksTable = env.tables.get('tasks')!
    tasksTable.set('sess-legacy', {
      session: 'sess-legacy',
      id: 99,
      owner: router.sessionId,
      title: 'Legacy Task',
      chat: 'c1',
      seq: 0,
      createdAt: 1,
      updatedAt: 1,
    })
    for (const value of tasksTable.values()) {
      const parsed = imTasksDomain.tables.tasks.valueSchema.parse(value)
      assert.ok(parsed.id >= 1)
    }
  })

  it('task_describe tool enforces worker role and clears wantedTopics with []', async () => {
    const env = makeHarness()
    await env.open()
    const router = await env.im.sessions.ensure({
      key: 'dispatch:chat:c1',
      owner: 'dispatch',
      composition: COMP,
      chat: 'c1' as ImChatKey,
    })
    const task = await env.host.start({ owner: router.sessionId, title: 'Feature X', brief: 'Implement X' })
    const tool = env.registeredTools.get('task_describe')!
    const call = (sessionId: SessionId, args: unknown) => tool.execute(args, {
      callId: 'c-1',
      signal: new AbortController().signal,
      agent: { session: { id: sessionId } },
    }) as Promise<Record<string, unknown>>

    const denied = await call(router.sessionId, { description: 'nope' })
    assert.equal(denied['status'], 'error')
    assert.equal(denied['code'], 'access')

    const ok = await call(task.session, {
      description: 'Handling Feature X PR #42',
      wantedTopics: ['Feature X'],
      topicScope: 'chat',
    })
    assert.equal(ok['description'], 'Handling Feature X PR #42')
    assert.deepEqual(ok['wantedTopics'], ['Feature X'])
    assert.equal(ok['topicScope'], 'chat')

    const cleared = await call(task.session, { wantedTopics: [], followThread: false })
    assert.deepEqual(cleared['wantedTopics'], [])
    assert.equal(cleared['followThread'], false)
  })

  it('allows shared router fleet to steer cross-chat or post-reset tasks while isolating conversation tasks', async () => {
    const env = makeHarness()
    await env.open()
    const routerA = await env.im.sessions.ensure({
      key: 'dispatch:chat:c1',
      owner: 'dispatch',
      composition: COMP,
      chat: 'c1' as ImChatKey,
    })
    const routerB = await env.im.sessions.ensure({
      key: 'dispatch:chat:c2',
      owner: 'dispatch',
      composition: COMP,
      chat: 'c2' as ImChatKey,
    })
    const convA = await env.im.sessions.ensure({
      key: 'conv:1',
      owner: 'conversation',
      composition: COMP,
      chat: 'c3' as ImChatKey,
    })
    const convB = await env.im.sessions.ensure({
      key: 'conv:2',
      owner: 'conversation',
      composition: COMP,
      chat: 'c4' as ImChatKey,
    })

    const sharedTask = await env.host.start({ owner: routerA.sessionId, title: 'Shared', brief: 'Work' })
    const convTask = await env.host.start({ owner: convA.sessionId, title: 'Private', brief: 'Work' })

    // Router B steers task started by Router A.
    const steered = await env.host.message(routerB.sessionId, sharedTask.id, 'From group B')
    assert.equal(steered.id, sharedTask.id)

    // Even after Router A is disposed/reset, Router B still steers the shared task.
    env.sessions.delete(routerA.sessionId)
    env.byKey.delete(routerA.key)
    await env.host.message(routerB.sessionId, sharedTask.id, 'After reset')

    // Conversation B cannot steer Conversation A's task or Router's shared task.
    await assert.rejects(
      () => env.host.message(convB.sessionId, convTask.id, 'steal'),
      (error: unknown) => error instanceof ImError && error.code === 'access',
    )
    await assert.rejects(
      () => env.host.message(convB.sessionId, sharedTask.id, 'steal shared'),
      (error: unknown) => error instanceof ImError && error.code === 'access',
    )
    // Shared router B cannot steer Conversation A's private task either.
    await assert.rejects(
      () => env.host.message(routerB.sessionId, convTask.id, 'steal conv'),
      (error: unknown) => error instanceof ImError && error.code === 'access',
    )
  })

  it('defaultPlacement prefers trigger chat, falls back to owner.chat, and rejects chatless owners', async () => {
    const env = makeHarness()
    await env.open()
    const owner = await env.im.sessions.ensure({
      key: 'dispatch:chat:c1',
      owner: 'dispatch',
      composition: COMP,
      chat: 'c1' as ImChatKey,
    })
    assert.deepEqual(defaultPlacement(env.im.sessions, owner), { chat: 'c1' })

    const trigger = {
      key: 'b1|m1',
      seq: 1,
      chat: { key: 'c1#m1' as ImChatKey, bot: 'b1', ref: { id: 'c1#m1', type: 'thread' }, source: 'test' },
      sender: { id: 'u1', self: false },
      content: { type: 'message', attrs: {}, children: [] },
      text: 'hi',
      mentions: { self: true, all: false, users: [] },
      addressed: true,
      time: 1000,
      via: 'platform',
    } as unknown as ImMessage
    env.triggers.set(owner.sessionId, trigger)
    assert.deepEqual(defaultPlacement(env.im.sessions, owner), { chat: 'c1#m1', trigger })

    const chatless = await env.im.sessions.ensure({
      key: 'dispatch:chatless',
      owner: 'dispatch',
      composition: COMP,
    })
    assert.throws(
      () => defaultPlacement(env.im.sessions, chatless),
      (error: unknown) => error instanceof ImError && error.code === 'access',
    )
  })

  it('relocate() updates the worker session chat via setChat and updates task.chat', async () => {
    const env = makeHarness()
    await env.open()
    const router = await env.im.sessions.ensure({
      key: 'dispatch:chat:c1',
      owner: 'dispatch',
      composition: COMP,
      chat: 'c1' as ImChatKey,
    })
    const task = await env.host.start({
      owner: router.sessionId,
      title: 'Incident #42',
      brief: 'Check c1',
      placement: { chat: 'c1#om_1' as ImChatKey },
    })
    assert.equal(task.chat, 'c1#om_1')
    assert.equal(env.sessions.get(task.session)?.chat, 'c1#om_1')

    const relocated = await env.host.relocate(task.session, 'c2#om_2' as ImChatKey)
    assert.equal(relocated.chat, 'c2#om_2')
    assert.equal(env.host.of(task.session)?.chat, 'c2#om_2')
    assert.equal(env.sessions.get(task.session)?.chat, 'c2#om_2')
    assert.equal(env.emitted.filter(entry => entry.event === 'im/task/updated').length, 1)

    await assert.rejects(
      () => env.host.relocate(task.session, '' as ImChatKey),
      (error: unknown) => error instanceof ImError && error.code === 'configuration',
    )
  })

  it('deliver() sends multi-message batches as one atomic steer and falls back per-message on capacity error', async () => {
    const env = makeHarness()
    await env.open()
    const router = await env.im.sessions.ensure({
      key: 'dispatch:chat:c1',
      owner: 'dispatch',
      composition: COMP,
      chat: 'c1' as ImChatKey,
    })
    const task = await env.host.start({ owner: router.sessionId, title: 'Batch', brief: 'Start' })
    const makeMsg = (key: string, seq: number, addressed: boolean) => ({
      key,
      seq,
      chat: { key: 'c1' as ImChatKey, bot: 'b1', ref: { id: 'c1', type: 'group' }, source: 'test' },
      sender: { id: `u-${seq}`, name: `User ${seq}`, self: false },
      content: { type: 'message', attrs: {}, children: [] },
      text: `msg-${seq}`,
      mentions: { self: addressed, all: false, users: [] },
      addressed,
      time: seq * 1000,
    }) as any

    const m1 = makeMsg('b1|m1', 1, false)
    const m2 = makeMsg('b1|m2', 2, true)
    const m3 = makeMsg('b1|m3', 3, false)

    // Single message keeps legacy `message:<key>` id.
    const beforeSingle = env.deliveries.length
    await env.host.deliver(task.id, [m1], { header: 'single-hdr' })
    assert.equal(env.deliveries.length, beforeSingle + 1)
    assert.equal(env.deliveries.at(-1)?.id, 'message:b1|m1')
    assert.deepEqual(env.deliveries.at(-1)?.content, [m1])
    assert.equal(env.deliveries.at(-1)?.trigger, m1)
    assert.equal(env.deliveries.at(-1)?.header, 'single-hdr')

    // Multi-message batch deduplicates keys, delivers once atomically, and triggers on the latest addressed message.
    const beforeBatch = env.deliveries.length
    await env.host.deliver(task.id, [m1, m2, m1, m3], { header: 'batch-hdr' })
    assert.equal(env.deliveries.length, beforeBatch + 1)
    assert.equal(env.deliveries.at(-1)?.id, 'messages:b1|m1,b1|m2,b1|m3')
    assert.equal(env.deliveries.at(-1)?.mode, 'steer')
    assert.deepEqual(env.deliveries.at(-1)?.content, [m1, m2, m3])
    assert.equal(env.deliveries.at(-1)?.trigger, m2)
    assert.equal(env.deliveries.at(-1)?.header, 'batch-hdr')

    // Explicit `mode: 'followup'` is forwarded to the session delivery.
    const beforeFollowup = env.deliveries.length
    await env.host.deliver(task.id, [m3], { header: 'followup-hdr', mode: 'followup' })
    assert.equal(env.deliveries.length, beforeFollowup + 1)
    assert.equal(env.deliveries.at(-1)?.mode, 'followup')
    assert.equal(env.deliveries.at(-1)?.header, 'followup-hdr')

    // Oversized batch falling over maxInputBytes falls back to per-message delivery cleanly.
    const beforeFallback = env.deliveries.length
    env.failNextBatchCapacity()
    await env.host.deliver(task.id, [m1, m2])
    assert.equal(env.deliveries.length, beforeFallback + 2)
    assert.equal(env.deliveries[beforeFallback]?.id, 'message:b1|m1')
    assert.equal(env.deliveries[beforeFallback + 1]?.id, 'message:b1|m2')
  })

  it('backfills missing default chat on legacy task worker sessions during open() and deliver()', async () => {
    const env = makeHarness()
    await env.open()
    const router = await env.im.sessions.ensure({
      key: 'dispatch:chat:c1',
      owner: 'dispatch',
      composition: COMP,
      chat: 'c1' as ImChatKey,
    })
    const task = await env.host.start({ owner: router.sessionId, title: 'Legacy Worker', brief: 'Start' })
    // Simulate a legacy worker record loaded without `chat`.
    await env.im.sessions.setChat(task.session, undefined)
    assert.equal(env.im.sessions.get(task.session)?.chat, undefined)

    // Re-opening the host backfills missing worker chat from the stored task record.
    await env.host.dispose()
    await env.host.open()
    await env.host.dispose()
    assert.equal(env.im.sessions.get(task.session)?.chat, 'c1')

    // Clearing again and delivering also heals synchronously before delivery.
    await env.host.open()
    await env.im.sessions.setChat(task.session, undefined)
    await env.host.message(router.sessionId, task.id, 'continue')
    assert.equal(env.im.sessions.get(task.session)?.chat, 'c1')
    await env.host.dispose()
  })
})
