/**
 * Fakes of the harness services the dispatch strategy runs over: an IM host with a message store, first-class chats
 * (including derived thread chats), `im/resolve-chat` waterfall, `sendMarkdown`, hosted session records and delivery
 * logs; a task service with the single-chat `ImTasks` contract; an in-memory storage-domain facility that re-parses
 * stored records on every open; and a tool registry that checks every returned value against its output schema.
 */
import type {
  AgentLike, ChatRefLike, ContentBlockLike, DispatchIm, DomainLike, DomainSpecLike, ImChatLike, ImDeliveryLike,
  ImHostedRecord, ImOutcomeLike, ImResolveChatRequestLike, ImSendOptionsLike, ImSendResultLike, ImSessionSpecLike,
  ImStoredMessage, ImTaskDescribeLike, ImTaskLike, ImTaskStartLike, ImTasksLike, KvTableLike, LlmCallConfigLike,
  LlmGenerateOptionsLike, LlmServiceLike, Logger, StorageDomainLike, ToolDefinitionLike, ToolsLike,
} from '../src/types.ts'
import { ChronicleService, EphemeralTracker } from '../src/chronicle/index.ts'
import { DispatchHost, DISPATCHER_CHAT_PREFIX, type DispatchConfig } from '../src/index.ts'
import { DispatchConfig as DispatchConfigSchema } from '../src/config.ts'
import { ImError, splitKey } from '../src/im.ts'
import { applyTools } from '../src/tools.ts'
import { validate } from '../src/schema.ts'

export const BOT = 'fake:bot'
export const CHAT_KEY = `${BOT}|chat`
export const OTHER_KEY = `${BOT}|other`

/** The composition every dispatch session of these tests runs. */
export const COMPOSITION = { agentPreset: 'im', provider: 'fake', model: 'scripted', cwd: process.cwd() }

/** Build a first-class child Thread Chat under `parent`. */
export function threadChatOf(parent: ImChatLike, rootMessageId: string): ImChatLike {
  const childId = `${parent.ref.id}#${rootMessageId}`
  return {
    key: `${parent.bot}|${childId}`,
    bot: parent.bot,
    ref: {
      id: childId,
      type: 'thread',
      parent: { ...parent.ref },
      rootMessageId,
    },
    parent: parent.key,
    rootMessage: `${parent.bot}|${rootMessageId}`,
    source: parent.source,
  }
}

/** One logged delivery of a fake session. */
export interface Logged {
  delivery: ImDeliveryLike
  text: string
}

/** A logger that records its calls. */
export class FakeLogger implements Logger {
  readonly lines: { level: string; format: string; args: unknown[] }[] = []
  info(format: string, ...args: unknown[]): void { this.lines.push({ level: 'info', format, args }) }
  warn(format: string, ...args: unknown[]): void { this.lines.push({ level: 'warn', format, args }) }
  error(format: string, ...args: unknown[]): void { this.lines.push({ level: 'error', format, args }) }
}

/** The text of one formatted delivery. */
function textOf(content: ImDeliveryLike['content']): string {
  return content.map((entry) => {
    if ('seq' in entry) return (entry as ImStoredMessage).text
    const block = entry as ContentBlockLike
    return block.type === 'text' ? String(block.text) : ''
  }).join('\n')
}

export type ResolveChatHandler = (
  request: ImResolveChatRequestLike,
  next: () => Promise<ImChatLike>,
) => Promise<ImChatLike>

/** The IM host: message store, chat registry, `threadChat`, `resolveChat`, `sendMarkdown`, hosted sessions and logs. */
export class FakeIm implements DispatchIm {
  readonly chats = new Map<string, ImChatLike>()
  readonly readOnlyChats = new Set<string>()
  readonly messages = new Map<string, ImStoredMessage[]>()
  readonly records = new Map<string, ImHostedRecord>()
  readonly logs = new Map<string, Logged[]>()
  readonly triggers = new Map<string, ImStoredMessage>()
  readonly sent: Array<{
    via: 'send' | 'sendMarkdown'
    chat: string
    content?: unknown
    text?: string
    options?: ImSendOptionsLike
    key: string
  }> = []
  /** Optional listener invoked whenever a message enters the store (inbound or outbound). */
  onStored?: (message: ImStoredMessage) => void
  /** Replacement of `sessions.deliver`, for failure tests. */
  failDeliver: Error | undefined
  /** Replacement of `format`, for failure tests. */
  failFormat: Error | undefined
  /** Optional custom `bot()` lookup for tests. */
  bot?: DispatchIm['bot']
  private readonly resolveHandlers: ResolveChatHandler[] = []
  private sequence = 0

  /** Register an `im/resolve-chat` waterfall handler (runs outermost-first, before default boundary). */
  onResolveChat(handler: ResolveChatHandler): () => void {
    this.resolveHandlers.push(handler)
    return () => {
      const idx = this.resolveHandlers.indexOf(handler)
      if (idx >= 0) this.resolveHandlers.splice(idx, 1)
    }
  }

  chat = (key: string): ImChatLike | undefined => this.chats.get(key)

  registerChat(chat: ImChatLike): ImChatLike {
    if (chat.ref.type === 'thread' && chat.parent !== undefined && !this.chats.has(chat.parent)) {
      const parentRef: ChatRefLike = chat.ref.parent ?? { id: splitKey(chat.parent).id, type: 'group' }
      this.chats.set(chat.parent, {
        key: chat.parent,
        bot: chat.bot,
        ref: { ...parentRef },
        source: chat.source,
      })
    }
    this.chats.set(chat.key, chat)
    return chat
  }

  threadChat = async (parent: string, rootMessage: string): Promise<ImChatLike | undefined> => {
    const parentChat = this.chats.get(parent)
    if (parentChat === undefined) {
      throw new ImError('access', `Chat ${parent} is not admitted to IM.`)
    }
    if (parentChat.ref.type === 'thread') {
      throw new ImError('access', `Cannot create a child thread chat under thread chat ${parent}.`)
    }
    if (parentChat.ref.type === 'direct' || parentChat.ref.type === 'private') return undefined
    const platform = parentChat.bot.split(':')[0]?.toLowerCase() ?? ''
    if (platform === 'qq' || platform === 'onebot' || platform === 'chronocat') return undefined
    const rootId = rootMessage.includes('|') ? splitKey(rootMessage).id : rootMessage.trim()
    if (!rootId) throw new ImError('access', 'Thread root message id must not be empty.')
    const child = threadChatOf(parentChat, rootId)
    this.chats.set(child.key, child)
    return child
  }

  resolveChat = async (request: ImResolveChatRequestLike): Promise<ImChatLike> => {
    const defaultBoundary = async (): Promise<ImChatLike> => {
      if (request.requested === undefined) {
        if (request.session.chat === undefined) {
          throw new ImError('access', 'This session has no default chat.')
        }
        const chat = this.chats.get(request.session.chat)
        if (chat === undefined) {
          throw new ImError('access', `Chat ${request.session.chat} is not admitted to IM.`)
        }
        return chat
      }
      const trimmed = request.requested.trim()
      const preferredBot = request.session.chat === undefined ? undefined : splitKey(request.session.chat).bot
      let candidate = this.chats.get(trimmed)
      if (candidate === undefined && !trimmed.includes('|')) {
        if (preferredBot !== undefined) candidate = this.chats.get(`${preferredBot}|${trimmed}`)
        if (candidate === undefined) {
          const matches = [...this.chats.values()].filter(chat => chat.ref.id === trimmed)
          if (matches.length === 1) candidate = matches[0]
        }
      }
      if (candidate === undefined) {
        throw new ImError('access', `Unknown chat ${request.requested}.`)
      }
      const allowed = candidate.key === request.session.chat
        || (candidate.parent !== undefined && candidate.parent === request.session.chat)
      if (!allowed) {
        throw new ImError('access', `This session may not access chat ${candidate.key}.`)
      }
      return candidate
    }

    let index = 0
    const runNext = async (): Promise<ImChatLike> => {
      const handler = this.resolveHandlers[index++]
      if (handler === undefined) return await defaultBoundary()
      return await handler(request, runNext)
    }

    const resolved = await runNext()
    if (!this.chats.has(resolved.key)) {
      throw new ImError('access', `Chat ${resolved.key} is not admitted to IM.`)
    }
    if ((request.kind === 'write' || request.kind === 'output') && this.readOnlyChats.has(resolved.key)) {
      throw new ImError('access', `Chat ${resolved.key} is read-only.`)
    }
    return resolved
  }

  send = async (chat: string, content: unknown, options?: ImSendOptionsLike): Promise<ImSendResultLike> => {
    const rawText = JSON.stringify(content)
    const chatObj = this.chats.get(chat)
    const stored = this.store(rawText, {
      chatKey: chat,
      ...chatObj === undefined ? {} : { chat: chatObj },
      sender: { id: 'bot-user', name: 'Bot', isBot: true, self: true },
      addressed: false,
      mentions: { self: false, all: false, users: [] },
      ...options?.quote === undefined ? {} : { quote: { key: options.quote } },
    })
    this.sent.push({ via: 'send', chat, content, options, key: stored.key })
    return { status: 'confirmed', handle: { id: stored.key }, message: stored }
  }

  sendMarkdown = async (chat: string, text: string, options?: ImSendOptionsLike): Promise<ImSendResultLike> => {
    const chatObj = this.chats.get(chat)
    const stored = this.store(text, {
      chatKey: chat,
      ...chatObj === undefined ? {} : { chat: chatObj },
      sender: { id: 'bot-user', name: 'Bot', isBot: true, self: true },
      addressed: false,
      mentions: { self: false, all: false, users: [] },
      ...options?.quote === undefined ? {} : { quote: { key: options.quote } },
    })
    this.sent.push({ via: 'sendMarkdown', chat, text, options, key: stored.key })
    return { status: 'confirmed', handle: { id: stored.key }, message: stored }
  }

  readonly sessions = {
    ensure: (spec: ImSessionSpecLike): Promise<ImHostedRecord> => {
      const known = this.records.get(spec.key)
      const record: ImHostedRecord = {
        ...known, ...spec, sessionId: known?.sessionId ?? `im-${spec.key}`,
      }
      this.records.set(spec.key, record)
      return Promise.resolve(record)
    },
    get: (keyOrId: string): ImHostedRecord | undefined => {
      return this.records.get(keyOrId) ?? [...this.records.values()].find(record => record.sessionId === keyOrId)
    },
    list: (): ImHostedRecord[] => [...this.records.values()],
    forChat: (chat: string): ImHostedRecord[] => [...this.records.values()].filter(record => record.chat === chat),
    setChat: (target: string, chat: string | undefined): Promise<ImHostedRecord> => {
      const record = this.sessions.get(target)
      if (record === undefined) throw new ImError('access', `no session ${target}`)
      const { chat: _old, ...rest } = record
      const updated: ImHostedRecord = { ...rest, ...chat === undefined ? {} : { chat } }
      this.records.set(record.key, updated)
      return Promise.resolve(updated)
    },
    deliver: async (target: string, delivery: ImDeliveryLike): Promise<void> => {
      if (this.failDeliver !== undefined) throw this.failDeliver
      const record = this.sessions.get(target)
      if (record === undefined) throw new ImError('access', `no session ${target}`)
      const log = this.logs.get(record.sessionId) ?? []
      this.logs.set(record.sessionId, log)
      if (log.some(entry => entry.delivery.id === delivery.id)) return
      const content = delivery.content.length > 0 && 'seq' in delivery.content[0]!
        ? await this.format(
          delivery.content as ImStoredMessage[],
          delivery.header === undefined ? {} : { header: delivery.header },
        )
        : delivery.content
      log.push({ delivery, text: textOf(content) })
      if (delivery.trigger !== undefined) this.triggers.set(record.sessionId, delivery.trigger)
    },
    trigger: (sessionId: string): ImStoredMessage | undefined => this.triggers.get(sessionId),
  }

  readonly history = {
    after: (chat: string, seq: number, limit: number, keep?: (message: ImStoredMessage) => boolean): ImStoredMessage[] => {
      return (this.messages.get(chat) ?? [])
        .filter(message => message.seq > seq && (keep?.(message) ?? true))
        .slice(0, limit)
    },
    before: (chat: string, seq: number, limit: number, keep?: (message: ImStoredMessage) => boolean): ImStoredMessage[] => {
      return (this.messages.get(chat) ?? [])
        .filter(message => message.seq < seq && (keep?.(message) ?? true))
        .slice(-limit)
    },
    get: (key: string): ImStoredMessage | undefined => {
      for (const list of this.messages.values()) {
        const found = list.find(message => message.key === key)
        if (found !== undefined) return found
      }
      return undefined
    },
  }

  format(messages: readonly ImStoredMessage[], options: { header?: string } = {}): Promise<ContentBlockLike[]> {
    if (this.failFormat !== undefined) return Promise.reject(this.failFormat)
    const header = options.header === undefined ? [] : [options.header]
    return Promise.resolve([{ type: 'text', text: [...header, ...messages.map(message => message.text)].join('\n') }])
  }

  /**
   * Store one inbound message as the host would.
   * @param text - message text.
   * @param patch - fields to override (chat key via `chatKey`).
   * @returns the stored message.
   */
  store(text: string, patch: Partial<ImStoredMessage> & { chatKey?: string } = {}): ImStoredMessage {
    const { chatKey: rawChatKey, chat: explicitChat, ...rest } = patch
    const chatKey = explicitChat?.key ?? rawChatKey ?? CHAT_KEY
    const { bot, id: chatPlatformId } = splitKey(chatKey)
    const resolvedBot = explicitChat?.bot ?? (bot || BOT)
    const chat: ImChatLike = explicitChat ?? this.chats.get(chatKey) ?? {
      key: chatKey,
      bot: resolvedBot,
      ref: { id: chatPlatformId, type: 'group' },
      source: 'team',
    }
    this.registerChat(chat)

    const list = this.messages.get(chatKey) ?? []
    this.messages.set(chatKey, list)
    const id = `m-${++this.sequence}`
    const message: ImStoredMessage = {
      key: `${resolvedBot}|${id}`,
      seq: list.length + 1,
      chat,
      sender: { id: 'user-1', name: 'User', self: false },
      content: { type: 'message', attrs: {}, children: [{ type: 'text', attrs: { content: text }, children: [] }] },
      text,
      mentions: { self: true, all: false, users: [] },
      addressed: true,
      time: 1000,
      ...rest,
    }
    list.push(message)
    this.onStored?.(message)
    return message
  }

  /**
   * The texts one session received, in delivery order.
   * @param session - session id or key.
   * @returns the delivered texts.
   */
  texts(session: string): string[] {
    const record = this.sessions.get(session)
    return record === undefined ? [] : (this.logs.get(record.sessionId) ?? []).map(entry => entry.text)
  }
}

/** The task service with the single-chat contract: placement sets `chat`, `deliver` hands messages over. */
export class FakeTasks implements ImTasksLike {
  readonly tasks = new Map<number, ImTaskLike & { key?: string }>()
  readonly starts: ImTaskStartLike[] = []
  onTaskStarted?: (task: ImTaskLike) => void
  private next = 1
  private readonly im: FakeIm

  constructor(im: FakeIm) {
    this.im = im
  }

  async start(request: ImTaskStartLike): Promise<ImTaskLike> {
    const owner = this.im.sessions.get(request.owner)
    if (owner === undefined) throw new ImError('access', `No IM session ${request.owner} is hosted.`)
    const previous = [...this.tasks.values()].find(task => task.owner === owner.sessionId && task.key === request.id)
    if (request.id !== undefined && previous !== undefined) return previous
    request.signal?.throwIfAborted()
    this.starts.push(request)
    const id = this.next++
    const header = `Task #${id}: ${request.title}`
    const baseInput = request.brief !== undefined
      ? [{ type: 'text', text: `${header}\n\n${request.brief}` }]
      : await this.im.format(request.messages ?? [], { header })
    const input = request.extraContent !== undefined && request.extraContent.length > 0
      ? [...baseInput, ...request.extraContent]
      : baseInput
    const chat = request.placement?.chat ?? this.im.sessions.trigger(owner.sessionId)?.chat.key ?? owner.chat
    if (chat === undefined) {
      throw new ImError('access', 'This session is bound to no chat; give the task a placement.')
    }
    const record = await this.im.sessions.ensure({
      key: `task:${id}`, owner: 'session-tasks', composition: request.worker ?? owner.composition, chat,
      parent: owner.sessionId, ...request.output === undefined ? {} : { output: request.output },
    })
    const task: ImTaskLike & { key?: string } = {
      id,
      title: request.title,
      session: record.sessionId,
      owner: owner.sessionId,
      ownerKind: owner.owner,
      chat,
      createdAt: 1,
      updatedAt: 1,
      ...request.meta === undefined ? {} : { meta: request.meta },
      ...request.id === undefined ? {} : { key: request.id },
    }
    this.tasks.set(id, task)
    await this.im.sessions.deliver(record.sessionId, {
      id: `task:${id}:input`, mode: request.deliveryMode ?? 'steer', content: input,
      ...request.placement?.trigger === undefined ? {} : { trigger: request.placement.trigger },
    })
    this.onTaskStarted?.(task)
    return task
  }

  list(filter: { owner?: string; chat?: string } = {}): ImTaskLike[] {
    const owner = filter.owner === undefined ? undefined : this.im.sessions.get(filter.owner)?.sessionId ?? filter.owner
    return [...this.tasks.values()]
      .filter(task => (owner === undefined || task.owner === owner)
        && (filter.chat === undefined || task.chat === filter.chat))
      .sort((left, right) => right.id - left.id)
  }

  get(id: number): ImTaskLike | undefined {
    return this.tasks.get(id)
  }

  of(session: string): ImTaskLike | undefined {
    return [...this.tasks.values()].find(task => task.session === session)
  }

  async message(owner: string, id: number, text: string, options: {
    id?: string
    trigger?: ImStoredMessage
    replyChat?: string
    mode?: 'steer' | 'followup'
    header?: string
  } = {}): Promise<ImTaskLike> {
    const ownerRecord = this.im.sessions.get(owner)
    const task = this.tasks.get(id)
    if (ownerRecord === undefined || task === undefined) {
      throw new ImError('access', `This session has no task #${id}.`)
    }
    if (task.owner !== ownerRecord.sessionId && ownerRecord.owner !== 'dispatch' && ownerRecord.owner !== 'dispatcher') {
      throw new ImError('access', `This session has no task #${id}.`)
    }
    const updated: ImTaskLike = {
      ...task,
      updatedAt: task.updatedAt + 1,
    }
    this.tasks.set(id, updated)
    await this.im.sessions.deliver(task.session, {
      id: options.id ?? `task:${id}:steer:${updated.updatedAt}`,
      mode: options.mode ?? 'steer',
      content: [{ type: 'text', text: options.header === undefined ? text : `${options.header}\n${text}` }],
      ...options.trigger === undefined ? {} : { trigger: options.trigger },
      ...options.replyChat === undefined ? {} : { replyChat: options.replyChat },
    })
    return updated
  }

  note(worker: string, note: string): Promise<ImTaskLike> {
    const task = this.of(worker)
    if (task === undefined) throw new ImError('access', 'Only a task worker can record a task note.')
    const updated = { ...task, note, updatedAt: task.updatedAt + 1 }
    this.tasks.set(task.id, updated)
    return Promise.resolve(updated)
  }

  describe(worker: string, profile: ImTaskDescribeLike): Promise<ImTaskLike> {
    const task = this.of(worker)
    if (task === undefined) throw new ImError('access', 'Only a task worker can describe a task.')
    const updated: ImTaskLike = {
      ...task,
      ...profile.description === undefined ? {} : { description: profile.description },
      ...profile.wantedTopics === undefined ? {} : { wantedTopics: [...profile.wantedTopics] },
      ...profile.topicScope === undefined ? {} : { topicScope: profile.topicScope },
      ...profile.followThread === undefined ? {} : { followThread: profile.followThread },
      ...profile.note === undefined ? {} : { note: profile.note },
      updatedAt: task.updatedAt + 1,
    }
    this.tasks.set(task.id, updated)
    return Promise.resolve(updated)
  }

  async deliver(
    id: number,
    messages: readonly ImStoredMessage[],
    options?: { header?: string; mode?: 'steer' | 'followup'; replyChat?: string },
  ): Promise<ImTaskLike> {
    const task = this.tasks.get(id)
    if (task === undefined) throw new ImError('access', `There is no task #${id}.`)
    if (messages.length === 0) throw new ImError('capacity', 'Deliver at least one message to a task.')
    const unique: ImStoredMessage[] = []
    const seen = new Set<string>()
    for (const message of messages) {
      if (seen.has(message.key)) continue
      seen.add(message.key)
      unique.push(message)
    }
    const trigger = [...unique].reverse().find(message => message.addressed) ?? unique[unique.length - 1]!
    await this.im.sessions.deliver(task.session, {
      id: unique.length === 1 ? `message:${unique[0]!.key}` : `messages:${unique.map(m => m.key).join(',')}`,
      mode: options?.mode ?? 'steer',
      content: unique,
      trigger,
      ...options?.header === undefined ? {} : { header: options.header },
      ...options?.replyChat === undefined ? {} : { replyChat: options.replyChat },
    })
    return task
  }
}

/** The medium of one domain: what survives a restart. */
export interface Medium {
  global: unknown
  tables: Map<string, Map<string, unknown>>
}

/** A storage-domain facility over in-memory media; every open re-parses the stored records. */
export class FakeStorage implements StorageDomainLike {
  readonly media: Map<string, Medium>

  constructor(media = new Map<string, Medium>()) {
    this.media = media
  }

  open(spec: DomainSpecLike): Promise<DomainLike> {
    const medium = this.media.get(spec.name) ?? { global: null, tables: new Map() }
    this.media.set(spec.name, medium)
    for (const [name, table] of Object.entries(spec.tables)) {
      const stored = medium.tables.get(name) ?? new Map<string, unknown>()
      medium.tables.set(name, stored)
      for (const [key, value] of stored.entries()) {
        stored.set(key, table.valueSchema.parse(value))
      }
    }
    if (medium.global !== null) spec.global?.schema.parse(medium.global)
    const table = (name: string): KvTableLike<unknown> => {
      const stored = medium.tables.get(name)!
      return {
        get: key => stored.get(key),
        entries: () => new Map(stored).entries(),
        get size() { return stored.size },
        put: (key, value) => { stored.set(key, value); return Promise.resolve() },
        delete: key => Promise.resolve(stored.delete(key)),
      }
    }
    return Promise.resolve({
      global: {
        get: () => medium.global ?? spec.global?.initial,
        set: (value: unknown) => { medium.global = value; return Promise.resolve() },
      },
      table,
      close: () => Promise.resolve(),
    })
  }
}

/** The outcome of one tool call: its value, or the failure the registry would report. */
export type CallResult = { value: Record<string, unknown> } | { error: Error }

/** A tool registry that enforces each tool's output schema. */
export class FakeTools implements ToolsLike {
  readonly tools = new Map<string, ToolDefinitionLike>()
  private calls = 0

  register(definition: ToolDefinitionLike): () => void {
    if (this.tools.has(definition.name)) throw new Error(`tool ${definition.name} is already registered`)
    this.tools.set(definition.name, definition)
    return () => { this.tools.delete(definition.name) }
  }

  /**
   * Run one tool for one agent.
   * @param name - tool name.
   * @param args - model arguments.
   * @param agent - calling agent.
   * @param callId - tool call id; a fresh one by default.
   * @returns the value, or the error the call failed with.
   */
  async call(name: string, args: unknown, agent: AgentLike | undefined, callId?: string): Promise<CallResult> {
    const tool = this.tools.get(name)
    if (tool === undefined) return { error: new Error(`unknown tool ${name}`) }
    try {
      const value = await tool.execute(args, {
        callId: callId ?? `${name}-${++this.calls}`, signal: new AbortController().signal,
        ...agent === undefined ? {} : { agent },
      })
      const violations = validate(tool.output.schema, value)
      if (violations.length > 0) throw new Error(`output violates its schema: ${violations.join('; ')}`)
      const [block] = tool.output.render(args, value)
      return { value: JSON.parse(String(block?.text)) as Record<string, unknown> }
    } catch (error) {
      return { error: error as Error }
    }
  }

  /**
   * The value of one call that must succeed.
   * @param result - the call result.
   * @returns its value.
   */
  static value(result: CallResult): Record<string, unknown> {
    if ('error' in result) throw result.error
    return result.value
  }
}

/** Scripted fake `ctx.llm` capturing every `prepareCall` / `stream` payload for prefix-cache verification. */
export class FakeLlm implements LlmServiceLike {
  readonly calls: Array<{ prepared: LlmCallConfigLike; options: LlmGenerateOptionsLike }> = []
  responder: (options: LlmGenerateOptionsLike) => string

  constructor(responder?: (options: LlmGenerateOptionsLike) => string) {
    this.responder = responder ?? ((options) => {
      if (options.system?.includes('压缩器')) {
        const raw = String(options.messages[0]?.content[0]?.text ?? '')
        const firstLine = raw.split('\n').pop() ?? raw
        return JSON.stringify({ subject: '测试主体', summary: firstLine.slice(0, 80) })
      }
      return '查询结果：已找到相关日志。'
    })
  }

  async prepareCall(config: LlmCallConfigLike): Promise<{
    readonly config: LlmCallConfigLike
    stream: (options: LlmGenerateOptionsLike) => AsyncIterable<{ type: string; text?: string; reason?: { kind: string } }>
  }> {
    return {
      config: { ...config },
      stream: (options: LlmGenerateOptionsLike) => {
        this.calls.push({ prepared: config, options })
        const reply = this.responder(options)
        return (async function* () {
          yield { type: 'text-delta', text: reply }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
    }
  }
}

/** One booted strategy over fresh fakes. */
export interface Harness {
  im: FakeIm
  tasks: FakeTasks
  storage: FakeStorage
  tools: FakeTools
  logger: FakeLogger
  host: DispatchHost
  config: DispatchConfig
  chronicle: ChronicleService
  ephemeral: EphemeralTracker
  outcomes: Map<string, ImOutcomeLike>
  /** Store one message and run it through the strategy's `im/message` listener. */
  receive(text: string, patch?: Partial<ImStoredMessage> & { chatKey?: string }): Promise<ImStoredMessage>
  /** An agent of one session (id or key). */
  agent(session: string): AgentLike
  /** The router record for `chatKey`, defaulting to `CHAT_KEY`. */
  dispatcher(chatKey?: string): ImHostedRecord
  /** Alias for `dispatcher(chatKey)`. */
  router(chatKey?: string): ImHostedRecord
  /** The worker agent of one task. */
  worker(id: number): AgentLike
}

/**
 * Boot the strategy over fresh fakes (or the given medium, for a restart).
 * @param overrides - configuration overrides.
 * @param media - the storage media of an earlier boot.
 * @param llm - optional scripted LLM service for Chronicle compaction and fork queries.
 * @returns the harness.
 */
export function boot(
  overrides: Partial<Record<keyof DispatchConfig, unknown>> = {},
  media?: Map<string, Medium>,
  llm?: LlmServiceLike,
): Harness {
  const im = new FakeIm()
  const tasks = new FakeTasks(im)
  const storage = new FakeStorage(media)
  const tools = new FakeTools()
  const logger = new FakeLogger()
  const config = DispatchConfigSchema.parse({ main: COMPOSITION, worker: COMPOSITION, ...overrides })
  const ephemeral = new EphemeralTracker()
  // What a page-link plugin registers through `ctx.imDispatch.ephemeral(...)` for its own status lines.
  ephemeral.match(text => text.startsWith('🔗 查看工作过程') || text.startsWith('⌨️ 正在工作中'))
  const chronicle = new ChronicleService({
    storage,
    llm: () => llm,
    defaultProvider: config.main.provider,
    defaultModel: config.main.model,
    config: config.chronicle,
    logger,
    ephemeral,
  })
  const host = new DispatchHost({ im, tasks, storage, logger, config, chronicle, ephemeral })
  im.onResolveChat((req, next) => host.resolveChat(req, next))
  im.onStored = (message) => {
    chronicle.onStored(message)
  }
  tasks.onTaskStarted = (task) => {
    chronicle.onTaskStarted(task)
  }
  applyTools(tools, host, config)
  const outcomes = new Map<string, ImOutcomeLike>()
  const routerOf = (chatKey = CHAT_KEY): ImHostedRecord => {
    const key = `${DISPATCHER_CHAT_PREFIX}${chatKey}`
    const record = im.sessions.get(key)
    if (record === undefined) throw new Error(`no router session was opened for ${key}`)
    return record
  }
  const harness: Harness = {
    im, tasks, storage, tools, logger, host, config, chronicle, ephemeral, outcomes,
    async receive(text, patch) {
      const message = im.store(text, patch)
      const outcome = await host.handle({
        message,
        deliver: (target, options) => im.sessions.deliver(target, {
          ...options,
          id: options.id ?? message.key,
          content: options.content ?? [message],
          trigger: options.trigger ?? message,
        }),
      }, () => Promise.resolve({ kind: 'ignored' }))
      outcomes.set(message.key, outcome)
      return message
    },
    agent: (session) => {
      const record = im.sessions.get(session)
      return { session: { id: record?.sessionId ?? session } }
    },
    dispatcher: routerOf,
    router: routerOf,
    worker: (id) => {
      const task = tasks.get(id)
      if (task === undefined) throw new Error(`no task #${id}`)
      return { session: { id: task.session } }
    },
  }
  return harness
}

/**
 * An unaddressed message patch.
 * @param patch - further fields.
 * @returns the patch.
 */
export function quiet(patch: Partial<ImStoredMessage> & { chatKey?: string } = {}): Partial<ImStoredMessage> & { chatKey?: string } {
  return { addressed: false, mentions: { self: false, all: false, users: [] }, ...patch }
}
