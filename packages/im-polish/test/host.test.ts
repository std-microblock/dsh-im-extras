import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { h } from '@deepseek-ai/cordis-plugin-im-core'
import type { ImChat, ImChatKey, ImMessage, ImSendMarkdownContext, ImSendResult } from '@deepseek-ai/dsh-im'
import { markdownApi } from '@deepseek-ai/dsh-im/src/markdown.ts'
import { PolishHost, type CompletionRequest, type PolishConfig, type PolishRecord } from '../src/index.ts'
import { baseConfig } from './helpers.ts'

const CHAT = 'qq:bot|group-1' as ImChatKey
const CHAT_INFO: ImChat = {
  key: CHAT,
  bot: 'qq:bot',
  ref: { id: 'group-1', type: 'group' },
  source: 'qq-groups' as ImChat['source'],
}

function message(seq: number, text: string, self: boolean, time = Date.now()): ImMessage {
  return {
    key: `qq:bot|m${seq}`, seq, chat: CHAT_INFO, sender: { id: self ? 'bot' : 'u1', name: self ? 'bot' : '甲', self },
    content: h('message', text), text, mentions: { self: false, all: false, users: [] }, addressed: false, time, via: self ? 'self' : 'platform',
  } as unknown as ImMessage
}

function harness(config: PolishConfig, answers: string[], stored: ImMessage[] = []) {
  const tables = new Map<string, Map<string, unknown>>()
  const domain = {
    table: (name: string) => {
      const store = tables.get(name) ?? new Map<string, unknown>()
      tables.set(name, store)
      return {
        get: (key: string) => store.get(key),
        keys: () => new Map(store).keys(),
        entries: () => new Map(store).entries(),
        put: async (key: string, value: unknown) => { store.set(key, value) },
        delete: async (key: string) => store.delete(key),
      }
    },
    close: async () => {},
  }
  const requests: CompletionRequest[] = []
  const records: PolishRecord[] = []
  const im = {
    history: {
      latest: () => stored.at(-1),
      before: (_chat: ImChatKey, seq: number, limit: number, keep?: (m: ImMessage) => boolean) =>
        stored.filter(m => m.seq < seq && (keep === undefined || keep(m))).slice(-limit),
    },
    format: async (messages: readonly ImMessage[]) => [{ type: 'text', text: messages.map(m => `#${m.seq} ${m.sender.name}: ${m.text}`).join('\n') }],
    sessions: { of: () => ({ owner: 'conversation', composition: { provider: 'sp', model: 'sm', agentPreset: 'chat' } }) },
    chat: () => CHAT_INFO,
    markdown: markdownApi,
  }
  const host = new PolishHost({
    im: im as never,
    storage: { open: async () => domain } as never,
    complete: () => async (request) => {
      requests.push(request)
      const answer = answers.shift()
      if (answer === undefined) throw new Error('no answer')
      return answer
    },
    logger: { info() {}, warn() {}, debug() {} },
    onRecord: record => { records.push(record) },
    rnd: () => 0,
  }, config)
  return { host, requests, records, tables }
}

function mdRequest(text: string, session?: string): ImSendMarkdownContext {
  return {
    chat: CHAT,
    chatInfo: CHAT_INFO,
    original: text,
    text,
    options: session === undefined ? {} : { session: session as never },
  }
}

async function runSend(
  host: PolishHost,
  text: string,
  opts: { session?: string; nextResult?: ImSendResult } = {},
): Promise<{ req: ImSendMarkdownContext; result: ImSendResult; nextCalls: number }> {
  const req = mdRequest(text, opts.session)
  let nextCalls = 0
  const result = await host.sendMarkdown(req, async () => {
    nextCalls += 1
    return opts.nextResult ?? { status: 'confirmed' }
  })
  return { req, result, nextCalls }
}

describe('PolishHost (im/send-markdown around-waterfall)', () => {
  it('rewrites markdown text in place and records it after next() confirms, using the session route', async () => {
    const { host, requests, records } = harness(baseConfig(), ['驱动太旧了 更新一下就好'], [message(1, '游戏一开就崩', false)])
    await host.open()
    const { req, result, nextCalls } = await runSend(host, '这是显卡驱动太旧导致的，更新驱动就好', { session: 's1' })
    assert.equal(nextCalls, 1)
    assert.equal(result.status, 'confirmed')
    assert.equal(req.text, '驱动太旧了 更新一下就好')
    assert.equal(requests[0]?.provider, 'sp')
    assert.match(String(requests[0]?.user), /游戏一开就崩/)
    assert.equal(records.length, 1)
    assert.equal(records[0]?.action, 'rewritten')
    assert.equal(records[0]?.model, 'sp/sm')
    assert.equal(host.records().length, 1)
    assert.equal(host.stats().rewritten, 1)
  })

  it('drops a repeat of the bot\'s recent message without calling next()', async () => {
    const earlier = '扩展列表就在 profile 的 extensions.json 里，jq 一行就能导出'
    const close = '扩展列表在 profile 的 extensions.json 里 jq 一行就能导出'
    const { host, records } = harness(baseConfig(), [close, close], [message(1, '怎么导出扩展', false), message(2, earlier, true)])
    await host.open()
    const { result, nextCalls } = await runSend(host, '扩展列表就在 profile 的 extensions.json 里（jq 一行就能导出）', { session: 's1' })
    assert.equal(nextCalls, 0)
    assert.equal(result.status, 'failed')
    assert.equal(result.dropped, true)
    assert.match(result.error ?? '', /没有发出/)
    assert.equal(records[0]?.action, 'dropped')
    assert.equal(host.records({ action: 'dropped' }).length, 1)
  })

  it('compares the second of two quick sends with the first once the first confirms', async () => {
    const text = '扩展列表就在 profile 的 extensions.json 里，jq 一行就能导出'
    const config = baseConfig()
    config.model = { ...config.model, provider: 'p', model: 'm' }
    const { host } = harness(config, [text, text, text], [])
    await host.open()
    const [first, second] = await Promise.all([runSend(host, text), runSend(host, text)])
    assert.equal(first.nextCalls, 1)
    assert.equal(first.result.status, 'confirmed')
    assert.equal(second.nextCalls, 0)
    assert.equal(second.result.dropped, true)
    assert.match(second.result.error ?? '', /没有发出/)
  })

  it('does NOT pollute dedup history or records when downstream next() fails or drops', async () => {
    const text = '扩展列表就在 profile 的 extensions.json 里，jq 一行就能导出'
    const config = baseConfig()
    config.model = { ...config.model, provider: 'p', model: 'm' }
    const { host, records } = harness(config, [text, text, text], [])
    await host.open()

    // Downstream drops (e.g. whitelist or leak guard).
    const blocked = await runSend(host, text, { nextResult: { status: 'failed', dropped: true, error: 'blocked downstream' } })
    assert.equal(blocked.nextCalls, 1)
    assert.equal(blocked.result.status, 'failed')
    assert.equal(blocked.result.dropped, true)
    assert.equal(records.length, 0)
    assert.equal(host.records().length, 0)

    // Platform failure.
    const failed = await runSend(host, text, { nextResult: { status: 'failed', error: 'network error' } })
    assert.equal(failed.nextCalls, 1)
    assert.equal(failed.result.status, 'failed')
    assert.equal(records.length, 0)

    // Retry with the exact same text now succeeds because neither prior failure polluted dedup!
    const ok = await runSend(host, text)
    assert.equal(ok.nextCalls, 1)
    assert.equal(ok.result.status, 'confirmed')
    assert.equal(records.length, 1)
    assert.equal(host.records().length, 1)
  })

  it('records dedup history on partial send too', async () => {
    const text = '扩展列表就在 profile 的 extensions.json 里，jq 一行就能导出'
    const config = baseConfig()
    config.model = { ...config.model, provider: 'p', model: 'm' }
    const { host, records } = harness(config, [text, text, text], [])
    await host.open()

    const first = await runSend(host, text, { nextResult: { status: 'partial', error: 'part 2 failed' } })
    assert.equal(first.result.status, 'partial')
    assert.equal(records.length, 1)

    const second = await runSend(host, text)
    assert.equal(second.nextCalls, 0)
    assert.equal(second.result.dropped, true)
  })

  it('skips code blocks (<pre>) and GFM tables (<table>) via AST, but still polishes ordinary text with pipes', async () => {
    const { host, requests } = harness(baseConfig(), ['就俩竖线而已'])
    await host.open()
    const fenced = await runSend(host, '```\nnpm i\n```', { session: 's1' })
    assert.equal(fenced.nextCalls, 1)
    const tilde = await runSend(host, '~~~\nnpm i\n~~~', { session: 's1' })
    assert.equal(tilde.nextCalls, 1)
    const table = await runSend(host, '| a | b |\n| - | - |\n| 1 | 2 |', { session: 's1' })
    assert.equal(table.nextCalls, 1)
    assert.equal(requests.length, 0)

    // Ordinary text containing pipes is NOT a GFM table, so it is eligible for polish.
    const pipes = await runSend(host, '不是表格 | 只是竖线 | 而已', { session: 's1' })
    assert.equal(pipes.nextCalls, 1)
    assert.equal(requests.length, 1)
    assert.equal(pipes.req.text, '就俩竖线而已')
  })

  it('falls back to original plain draft if LLM rewrite introduces any rich markdown element', async () => {
    const original = '更新一下显卡驱动就好了'
    const { host, records } = harness(baseConfig(), ['更新一下 **显卡驱动** 就好了'])
    await host.open()
    const { req, result, nextCalls } = await runSend(host, original, { session: 's1' })
    assert.equal(nextCalls, 1)
    assert.equal(result.status, 'confirmed')
    assert.equal(req.text, original)
    assert.equal(records[0]?.action, 'kept')
    assert.equal(records[0]?.reason, 'rewrite-rich-markdown')
  })

  it('allows preserving rich markdown when the original draft already used rich markdown', async () => {
    const original = '更新一下 `driver` 就好了'
    const { host, records } = harness(baseConfig(), ['换下 `driver` 就行'])
    await host.open()
    const { req, result, nextCalls } = await runSend(host, original, { session: 's1' })
    assert.equal(nextCalls, 1)
    assert.equal(result.status, 'confirmed')
    assert.equal(req.text, '换下 `driver` 就行')
    assert.equal(records[0]?.action, 'rewritten')
  })

  it('follows rules and the panel switch per chat', async () => {
    const config = baseConfig({ rules: [{ sources: ['qq-groups'], enabled: false }] })
    const { host, requests } = harness(config, ['改过了'])
    await host.open()
    const first = await runSend(host, '原来的话', { session: 's1' })
    assert.equal(first.nextCalls, 1)
    assert.equal(requests.length, 0)
    assert.equal(host.resolve(host.subjectOf(CHAT, undefined)).enabled, false)
    await host.setChat(CHAT, true)
    const second = await runSend(host, '原来的话', { session: 's1' })
    assert.equal(second.nextCalls, 1)
    assert.equal(second.req.text, '改过了')
    assert.equal(requests.length, 1)
    assert.equal(host.overrides().length, 1)
    await host.setChat(CHAT, undefined)
    assert.equal(host.overrides().length, 0)
  })

  it('bounds the log to maxRecords', async () => {
    const config = baseConfig({ maxRecords: 2 })
    const { host, tables } = harness(config, ['一', '二', '三'])
    await host.open()
    for (const text of ['第一句话', '第二句话', '第三句话']) await runSend(host, text, { session: 's1' })
    assert.equal(tables.get('records')?.size, 2)
    assert.deepEqual(host.records().map(r => r.original), ['第三句话', '第二句话'])
    assert.equal(await host.clear(), 2)
  })

  it('persists global style & prompt overrides, per-chat note/style overrides, and resets to seed', async () => {
    const { host, requests } = harness(baseConfig(), ['改写A', '改写B', '改写C'])
    await host.open()
    await host.saveSettings({
      style: { main: '超萌猫娘风格', subs: ['如有需要，句尾加喵'], pickMin: 1, pickMax: 1 },
      note: '全局附加说明',
      systemPrompt: 'CUSTOM-SYS {{main}} | {{subs}} | {{note}}',
      userPrompt: 'CUSTOM-USER {{draft}}',
    })
    assert.equal(host.settingsView().effective.style.main, '超萌猫娘风格')
    assert.ok(host.settingsView().saved !== null)

    // Global preview without chat key uses saved style & templates
    const prev = await host.preview('', '今天下雨了', 's1')
    assert.equal(prev.action, 'rewritten')
    assert.equal(requests[0]?.system, 'CUSTOM-SYS 超萌猫娘风格 | - 如有需要，句尾加喵 | \n这个会话的额外要求：\n全局附加说明\n')
    assert.equal(requests[0]?.user, 'CUSTOM-USER 今天下雨了')

    // Per-chat style & note override
    await host.setChat(CHAT, { enabled: true, note: '本群偏正式', style: { main: '正式公告风' } })
    await host.preview(CHAT, '发布更新', 's1')
    assert.match(String(requests[1]?.system), /正式公告风/)
    assert.match(String(requests[1]?.system), /本群偏正式/)

    // Reset global settings back to deployment seed
    await host.saveSettings({ reset: true })
    assert.equal(host.settingsView().saved, null)
    assert.equal(host.settingsView().effective.style.main, 'short')
    await host.setChat(CHAT, { clear: true })
    assert.equal(host.overrides().length, 0)
  })

  it('falls back to calling next() with original text if internal polish throws unexpectedly', async () => {
    const { host } = harness(baseConfig(), [])
    await host.open()
    // Corrupt markdown parser to simulate unexpected internal error.
    ;(host.deps.im as unknown as { markdown: { parse: () => never } }).markdown = {
      parse: () => { throw new Error('parser boom') },
    }
    const { req, result, nextCalls } = await runSend(host, '原始消息', { session: 's1' })
    assert.equal(nextCalls, 1)
    assert.equal(result.status, 'confirmed')
    assert.equal(req.text, '原始消息')
  })
})

describe('the text bubble ceiling', () => {
  const capped = (maxTextChars: number, patch: Partial<PolishConfig> = {}) =>
    baseConfig({ limits: { maxInputChars: 400, maxLines: 6, minChars: 1, maxTextChars }, ...patch })
  const long = '这条消息特别长，长到已经超过上限了，群友看着就是一大坨字，根本不想读完，所以它不该当一个纯文本气泡发出去'

  it('refuses a plain text bubble over the ceiling without calling next() and names the two ways out', async () => {
    const { host, requests, records } = harness(capped(20), [])
    await host.open()
    const { result, nextCalls } = await runSend(host, long, { session: 's1' })
    assert.equal(nextCalls, 0)
    assert.equal(result.status, 'failed')
    assert.equal(result.dropped, true)
    assert.match(result.error ?? '', /没有发出/)
    assert.match(result.error ?? '', /超过 20 字/)
    assert.match(result.error ?? '', /markdown/)
    assert.match(result.error ?? '', /typ2img/)
    assert.equal(requests.length, 0, 'a refused message is never polished')
    assert.equal(records[0]?.action, 'dropped')
    assert.equal(records[0]?.reason, 'too-long')
  })

  it('runs whatever the polish switch says, including off', async () => {
    const { host } = harness(capped(20, { rules: [{ sources: ['qq-groups'], enabled: false }] }), [])
    await host.open()
    const { result, nextCalls } = await runSend(host, long, { session: 's1' })
    assert.equal(nextCalls, 0)
    assert.equal(result.dropped, true)
    assert.match(result.error ?? '', /没有发出/)
    assert.equal(host.resolve(host.subjectOf(CHAT, undefined)).enabled, false)
  })

  it('does not measure a message that really is markdown', async () => {
    const { host } = harness(capped(20), [])
    await host.open()
    const list = ['- 第一条：装好依赖', '- 第二条：跑构建', '- 第三条：把产物推上去', '- 第四条：等 CI 绿了再合'].join('\n')
    const { req, result, nextCalls } = await runSend(host, list, { session: 's1' })
    assert.equal(nextCalls, 1)
    assert.equal(result.status, 'confirmed')
    assert.match(req.text, /第一条/)
  })

  it('keeps the draft when a rewrite outgrows the ceiling', async () => {
    const draftText = '驱动太旧 更新就好'
    const { host, records } = harness(capped(20), [
      '这个问题是显卡驱动太旧导致的，把驱动更新到最新版本就可以了，更新完再开一次游戏试试看',
    ])
    await host.open()
    const { req, result, nextCalls } = await runSend(host, draftText, { session: 's1' })
    assert.equal(nextCalls, 1)
    assert.equal(result.status, 'confirmed')
    assert.equal(req.text, draftText)
    assert.equal(records[0]?.action, 'kept')
    assert.equal(records[0]?.reason, 'rewrite-too-long')
  })

  it('answers the same question in the panel preview', async () => {
    const { host, requests } = harness(capped(20), ['好 我看看'])
    await host.open()
    const refused = await host.preview(CHAT, long, 's1')
    assert.equal(refused.action, 'dropped')
    assert.equal(refused.reason, 'too-long')
    assert.match(refused.dropMessage ?? '', /超过 20 字/)
    assert.equal(requests.length, 0, 'a refused preview never calls the model')
    const rewritten = await host.preview(CHAT, '好 我看一下', 's1')
    assert.equal(rewritten.action, 'rewritten')
    assert.equal(rewritten.text, '好 我看看')
  })
})
