/**
 * Structural interfaces for the harness and sibling extras services read by `dsh-im-self-notify`.
 *
 * @module dsh-im-self-notify/types
 */

export interface Logger {
  info(format: string, ...args: unknown[]): void
  warn(format: string, ...args: unknown[]): void
  error(format: string, ...args: unknown[]): void
}

export interface ChatRefLike {
  id: string
  type: string
  parent?: ChatRefLike
  rootMessageId?: string
}

export interface ImChatLike {
  key: string
  bot?: string
  ref: ChatRefLike
  parent?: string
  rootMessage?: string
  source: string
}

export interface ImMessageLike {
  key: string
  seq?: number
  chat: { key: string; ref?: ChatRefLike; parent?: string; rootMessage?: string }
  sender?: { id: string; name?: string; self?: boolean }
}

export interface ImStoredMessage extends ImMessageLike {
  quote?: { key: string; sender?: { id: string; name?: string; isBot?: boolean; self?: boolean }; text?: string }
}

export interface ImCompositionLike {
  agentPreset: string
  cwd: string
  provider: string
  model: string
  restrict?: { allow?: string[]; deny?: string[] }
}

export interface ImSessionRecordLike {
  sessionId: string
  key: string
  owner: string
  chat?: string
  parent?: string
  ephemeral?: boolean
  output?: string
  meta?: Record<string, unknown>
}

export interface ImHostedRecord extends ImSessionRecordLike {
  composition: ImCompositionLike
}

export interface ImSessionSpecLike {
  key: string
  owner: string
  composition: ImCompositionLike
  chat?: string
  output?: string
  parent?: string
  ephemeral?: boolean
  meta?: Record<string, unknown>
}

export type ContentBlockLike = { type: string } & Record<string, unknown>

export interface ImDeliveryLike {
  id: string
  mode: 'steer' | 'followup' | 'inject'
  content: readonly ContentBlockLike[] | readonly ImStoredMessage[]
  trigger?: ImStoredMessage
  media?: boolean
  header?: string
  /** Source stamped on the admitted message; omitted keeps the IM host's chat-relay default. */
  source?: { kind: string; form?: string; summary?: string }
}

export interface ImSendOptionsLike {
  session?: string
  quote?: string
  operationId?: string
  signal?: AbortSignal
}

export interface ImSendResultLike {
  status: 'confirmed' | 'failed' | 'uncertain' | 'partial'
  handle?: unknown
  message?: ImStoredMessage
  error?: string
}

export interface ImHistoryLike {
  after(chat: string, seq: number, limit: number, keep?: (message: ImStoredMessage) => boolean): ImStoredMessage[]
  before(chat: string, seq: number, limit: number, keep?: (message: ImStoredMessage) => boolean): ImStoredMessage[]
  get(key: string): ImStoredMessage | undefined
}

export interface BotLike {
  supports?(key: string, target?: { chat: ChatRefLike }): boolean
  threadChat?(parent: ChatRefLike, rootMessageId: string, name?: string): ChatRefLike | undefined
}

export interface ImSessionsLike {
  of?(sessionId: string): ImSessionRecordLike | undefined
  trigger?(sessionId: string): ImStoredMessage | undefined
  get?(keyOrId: string): ImHostedRecord | undefined
  list?(filter?: { owner?: string; chat?: string; parent?: string }): ImHostedRecord[]
  ensure?(spec: ImSessionSpecLike): Promise<ImHostedRecord>
  setChat?(target: string, chat: string | undefined): Promise<unknown>
  deliver?(target: string, delivery: ImDeliveryLike): Promise<void>
  agent?(target: string): Promise<unknown>
}

export interface ImService {
  send(chat: string, content: unknown, options?: ImSendOptionsLike): Promise<ImSendResultLike>
  sendMarkdown?(chat: string, text: string, options?: ImSendOptionsLike): Promise<ImSendResultLike>
  readonly markdown?: {
    parse(source: string): { readonly elements: unknown[] }
  }
  bot(chat: string): BotLike
  chat?(chat: string): ImChatLike | undefined
  threadChat?(parent: string, rootMessage: string): Promise<ImChatLike | undefined>
  readonly history?: ImHistoryLike
  readMessage?(chat: string, id: string, signal?: AbortSignal): Promise<ImStoredMessage>
  status?(): {
    bots?: readonly { id: string; platform?: string }[]
    sources?: readonly { id: string; bot?: string; chats?: readonly string[]; writable?: boolean }[]
  }
  readonly store?: {
    touchChat?(chat: ImChatLike): Promise<void>
  }
  /** Output renderer registry (`ctx.im.outputs`): the ids a session may name in `spec.output`. */
  readonly outputs?: {
    get(id: string): { readonly id: string } | undefined
  }
  readonly sessions: ImSessionsLike
}

export interface ImTaskLike {
  id: number
  title: string
  session: string
  owner: string
  chat: string
  meta?: Record<string, unknown>
}

export interface ImTaskStartLike {
  owner: string
  title: string
  brief?: string
  messages?: readonly ImStoredMessage[]
  extraContent?: readonly ContentBlockLike[]
  deliveryMode?: 'steer' | 'followup' | 'inject'
  worker?: ImCompositionLike
  output?: string
  placement?: { chat: string; trigger?: ImStoredMessage }
  id?: string
  meta?: Record<string, unknown>
  signal?: AbortSignal
}

export interface ImTasksLike {
  start(request: ImTaskStartLike): Promise<ImTaskLike>
  list?(): ImTaskLike[]
  of(session: string): ImTaskLike | undefined
  describe?(worker: string, profile: { followThread?: boolean }): Promise<ImTaskLike>
  relocate?(worker: string, chat: string): Promise<ImTaskLike>
}

export interface PublishedCardLike {
  id: string
  status: 'confirmed' | 'failed' | 'uncertain' | 'partial'
  message?: string
  seq?: number
  error?: string
}

export interface ImCardsLike {
  publishInline?(request: {
    source: string
    props?: unknown
    session: string
    chat: string
    quote?: string
    operationId?: string
    requester?: { id: string; name?: string }
    typecheck?: boolean
    rehearse?: boolean
    useSessionFiles?: boolean
  }): Promise<PublishedCardLike>
  publishFile?(request: {
    path: string
    props?: unknown
    session: string
    chat: string
    quote?: string
    operationId?: string
    requester?: { id: string; name?: string }
    typecheck?: boolean
  }): Promise<PublishedCardLike>
}

export interface DispatchServiceLike {
  readonly config?: {
    readonly worker?: {
      readonly agentPreset: string
      readonly provider: string
      readonly model: string
      readonly cwd: string
    }
    readonly workerOutput?: string
    readonly tools?: {
      readonly main?: readonly string[]
      readonly worker?: readonly string[]
    }
  }
  chats?(): Promise<readonly { chat: string; name?: string; type?: string }[]>
  prompt?(role: 'router' | 'worker', text: string | (() => string)): () => void
}

export interface RecordSchemaLike<V> {
  parse(value: unknown): V
}

export interface DomainSpecLike {
  readonly name: string
  readonly version: number
  readonly global?: { readonly schema: RecordSchemaLike<unknown>; readonly initial: unknown }
  readonly tables: Readonly<Record<string, { readonly valueSchema: RecordSchemaLike<unknown> }>>
}

export interface KvTableLike<V> {
  get(key: string): V | undefined
  entries(): IterableIterator<[string, V]>
  readonly size: number
  put(key: string, value: V): Promise<void>
  delete(key: string): Promise<boolean>
}

export interface DomainLike {
  readonly global: { get(): unknown; set(value: unknown): Promise<void> }
  table(name: string): KvTableLike<unknown>
  close(): Promise<void>
}

export interface StorageDomainLike {
  open(spec: DomainSpecLike): Promise<DomainLike>
}

export interface AgentLike {
  session: { id: string }
}

export interface ToolRunContextLike {
  readonly callId: string
  readonly agent?: AgentLike
  readonly signal: AbortSignal
}

export type JsonSchemaLike = Record<string, unknown>

export interface ToolDefinitionLike {
  readonly name: string
  readonly description: string
  readonly parameters: JsonSchemaLike
  readonly output: {
    readonly schema: JsonSchemaLike
    render(args: unknown, value: unknown): ContentBlockLike[]
  }
  execute(args: unknown, exec: ToolRunContextLike): Promise<unknown>
  isConcurrencySafe?(args: unknown): boolean
}

export interface ToolsLike {
  register(definition: ToolDefinitionLike): () => void
}

/** Extract the platform id from a `${botId}|${platformId}` global key. */
export function platformId(key: string): string {
  const at = key.indexOf('|')
  return at < 0 ? key : key.slice(at + 1)
}
