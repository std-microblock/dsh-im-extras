/**
 * Task host: the durable task registry and task lifecycle over `ctx.im.sessions`.
 *
 * Contract:
 * - **Workers.** A task's worker is an ordinary hosted session `{ key: 'task:<id>', owner: 'session-tasks', parent:
 *   the owner record, chat: <placement chat>, output }`; its composition defaults to the owner's. Everything the
 *   worker does goes through the IM tools and `ctx.im.send`/`stream`, so no worker-specific plumbing lives here
 *   beyond the input delivery.
 * - **Placement.** A start names its placement, or the placer registered for the owner record's `owner` name decides
 *   it, or the default applies: the chat of the owner's current trigger with that message as the trigger, else the
 *   owner's default `chat` and no trigger. The service publishes nothing itself and routes no inbound message.
 * - **Delivery.** The brief reaches the worker as a `steer` whose `trigger` is the placement's trigger, so the
 *   worker's renderer quotes its first answer from it when in scope; `deliver` hands messages over as `steer`s
 *   deduped by message key; an owner steer arrives as `steer`; the worker's note reaches the owner as `inject`,
 *   which never wakes it.
 * - **Idempotency.** `start` with a known `key` returns the recorded task; every delivery carries a durable id, so a
 *   replayed tool call or a redelivered message never reaches an inbox twice.
 * - **Events.** `im/task/started` follows a new task's input delivery; `im/task/updated` follows every later stored
 *   change.
 */
import type { Context } from '@deepseek-ai/cordis'
import {
  ImError, type ImApi, type ImChatKey, type ImDelivery, type ImMessage, type ImSessionRecord, type ImSessionSpec,
} from '@deepseek-ai/dsh-im'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import {
  TASKS_OWNER, type ImTask, type ImTaskDelivery, type ImTaskDescribe, type ImTaskFilter, type ImTaskMessageOptions, type ImTaskPlacement,
  type ImTaskPlacer, type ImTaskStart, type ImTasks, type SessionTasksConfig, type TaskRecord,
} from './api.ts'
import { imTasksDomain, type ImTasksDomain } from './domain.ts'
import { fill, stringsOf, type SessionTaskStrings } from './locale.ts'

/** Deduplicate messages by key while preserving arrival order. */
function dedupeMessages(messages: readonly ImMessage[]): ImMessage[] {
  const unique: ImMessage[] = []
  const seen = new Set<string>()
  for (const message of messages) {
    if (seen.has(message.key)) continue
    seen.add(message.key)
    unique.push(message)
  }
  return unique
}

/** Pick the reply trigger of a delivered batch: the latest addressed message, else the last message. */
function triggerOf(messages: readonly ImMessage[]): ImMessage {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]!.addressed) return messages[i]!
  }
  return messages[messages.length - 1]!
}

/**
 * Delivery of a handed-over batch as one atomic steer: a single message keeps its `message:<key>` id; a multi-message
 * batch arrives together in one inbox entry so an idle worker sees the full routed context in step 1 instead of waking
 * on the first message and receiving the rest as a mid-turn steer.
 */
function deliveryOf(messages: readonly ImMessage[], options?: ImTaskDelivery): ImDelivery {
  const id = messages.length === 1
    ? `message:${messages[0]!.key}`
    : `messages:${messages.map(message => message.key).join(',')}`
  return {
    id,
    mode: options?.mode ?? 'steer',
    content: messages,
    trigger: triggerOf(messages),
    media: true,
    ...options?.header === undefined ? {} : { header: options.header },
    ...options?.replyChat === undefined ? {} : { replyChat: options.replyChat },
  }
}

/**
 * The placement of a task whose request names none and whose owner name has no placer.
 * @param sessions - the IM session host (its `trigger` names the owner's current message).
 * @param owner - the owner record.
 * @returns the trigger's chat with that trigger, else the owner's default `chat`.
 * @throws ImError `access` for an owner without a trigger and without a default `chat`.
 */
export function defaultPlacement(sessions: ImApi['sessions'], owner: ImSessionRecord): ImTaskPlacement {
  const trigger = sessions.trigger?.(owner.sessionId)
  const chat = trigger?.chat.key ?? owner.chat
  if (chat === undefined) {
    throw new ImError('access', 'This session is bound to no chat; give the task a placement.')
  }
  return { chat, ...trigger === undefined ? {} : { trigger } }
}

/** Single-process owner of the task registry and of task lifecycle. */
export class ImTaskHost implements ImTasks {
  private domain: ImTasksDomain | undefined
  /** Current record per worker session. */
  private readonly records = new Map<SessionId, TaskRecord>()
  /** Placer per owner name. */
  private readonly placers = new Map<string, ImTaskPlacer>()
  /** Serializes starts (one task table, one id sequence). */
  private chain: Promise<unknown> = Promise.resolve()
  /** Background backfill of missing default `chat` on legacy hosted worker sessions. */
  private backfill: Promise<void> | undefined
  private disposed = false
  private readonly strings: SessionTaskStrings

  constructor(readonly ctx: Context, readonly im: ImApi, readonly config: SessionTasksConfig) {
    this.strings = stringsOf(config.locale)
  }

  /** Open the `im_tasks` domain and load what an earlier process recorded. */
  async open(): Promise<void> {
    this.disposed = false
    const domain = await this.ctx.storageDomain.open(imTasksDomain)
    this.domain = domain
    for (const [, record] of domain.table('tasks').entries()) this.records.set(record.session, record)
    this.backfill = this.backfillSessionChats()
  }

  /** Finish the in-flight task operations and close the domain. */
  async dispose(): Promise<void> {
    this.disposed = true
    await this.backfill
    this.backfill = undefined
    await this.chain
    const domain = this.domain
    this.domain = undefined
    this.records.clear()
    await domain?.close()
  }

  // ---------------------------------------------------------------------------------------------------------------
  // ImTasks

  async start(request: ImTaskStart): Promise<ImTask> {
    const owner = this.resolve(request.owner)
    const title = this.text(request.title, 'title')
    return await this.serial(async (): Promise<TaskRecord> => {
      const previous = request.id === undefined ? undefined : this.started(owner.sessionId, request.id)
      if (previous !== undefined) return previous
      request.signal?.throwIfAborted()
      const id = this.nextId()
      const input = await this.brief(id, title, request)
      const { placement, chat } = await this.place(request, owner)
      const record = await this.im.sessions.ensure(workerSpec(chat, request, owner, id))
      const now = Date.now()
      const task: TaskRecord = {
        session: record.sessionId,
        id,
        owner: owner.sessionId,
        ownerKind: owner.owner,
        title,
        chat,
        ...request.meta === undefined ? {} : { meta: request.meta },
        ...request.id === undefined ? {} : { key: request.id },
        seq: 0,
        createdAt: now,
        updatedAt: now,
      }
      await this.save(task)
      await this.im.sessions.deliver(record.sessionId, {
        id: `task:${id}:input`, mode: request.deliveryMode ?? 'steer', content: input,
        ...placement.trigger === undefined ? {} : { trigger: placement.trigger },
        source: { kind: 'task-input' },
      })
      this.ctx.emit('im/task/started', task)
      return task
    })
  }

  list(filter: ImTaskFilter = {}): ImTask[] {
    const owner = filter.owner === undefined ? undefined : this.resolve(filter.owner).sessionId
    return [...this.records.values()]
      .filter(record => (owner === undefined || record.owner === owner)
        && (filter.chat === undefined || record.chat === filter.chat))
      .sort((left, right) => right.id - left.id)
  }

  get(id: number): ImTask | undefined {
    return this.task(id)
  }

  of(session: SessionId): ImTask | undefined {
    return this.records.get(session)
  }

  async message(
    owner: SessionId | string, id: number, text: string, options: ImTaskMessageOptions = {},
  ): Promise<ImTask> {
    const task = this.ownedTask(owner, id)
    const body = this.text(text, 'message')
    const seq = task.seq + 1
    const updated: TaskRecord = {
      ...task,
      seq,
      updatedAt: Date.now(),
    }
    await this.save(updated)
    await this.ensureSessionChat(updated)
    const message = fill(this.strings.steer, { id: task.id, text: body })
    await this.im.sessions.deliver(task.session, {
      id: options.id ?? `task:${task.id}:msg:${seq}`,
      mode: options.mode ?? 'steer',
      content: [{ type: 'text', text: options.header === undefined ? message : `${options.header}\n${message}` }],
      ...options.trigger === undefined ? {} : { trigger: options.trigger },
      ...options.replyChat === undefined ? {} : { replyChat: options.replyChat },
      source: { kind: 'task-message' },
    })
    this.ctx.emit('im/task/updated', updated)
    return updated
  }

  /**
   * Record the worker's latest note and leave it in the owner session.
   * @param worker - the worker session id or key.
   * @param note - progress, or the result in brief.
   * @returns the stored task.
   */
  async note(worker: SessionId | string, note: string): Promise<ImTask> {
    const task = this.workerTask(worker, 'Only a task worker can record a task note.')
    const text = this.text(note, 'note')
    const seq = task.seq + 1
    const updated: TaskRecord = { ...task, note: text, seq, updatedAt: Date.now() }
    await this.save(updated)
    if (this.im.sessions.get(task.owner) !== undefined) {
      await this.im.sessions.deliver(task.owner, {
        id: `task:${task.id}:note:${seq}`,
        mode: 'inject',
        content: [{ type: 'text', text: fill(this.strings.note, { id: task.id, title: task.title, note: text }) }],
        source: { kind: 'task-note' },
      })
    }
    this.ctx.emit('im/task/updated', updated)
    return updated
  }

  /**
   * Update a worker's self-profile (`description`, `wantedTopics`, `topicScope`, `followThread`, optional `note`).
   * Unlike {@link note}, this never injects messages into owner sessions.
   */
  async describe(worker: SessionId | string, profile: ImTaskDescribe): Promise<ImTask> {
    return await this.serial(async () => {
      const task = this.workerTask(worker, 'Only a task worker can describe a task.')
      if (
        profile.description === undefined
        && profile.wantedTopics === undefined
        && profile.topicScope === undefined
        && profile.followThread === undefined
        && profile.note === undefined
      ) {
        throw new ImError('capacity', 'Provide at least one profile field to update.')
      }
      const description = profile.description === undefined ? task.description : this.text(profile.description, 'description')
      const note = profile.note === undefined ? task.note : this.text(profile.note, 'note')
      const wantedTopics = profile.wantedTopics === undefined ? task.wantedTopics : this.topics(profile.wantedTopics)
      const topicScope = profile.topicScope ?? task.topicScope
      const followThread = profile.followThread ?? task.followThread
      const updated: TaskRecord = {
        ...task,
        ...description === undefined ? {} : { description },
        ...note === undefined ? {} : { note },
        ...wantedTopics === undefined ? {} : { wantedTopics },
        ...topicScope === undefined ? {} : { topicScope },
        ...followThread === undefined ? {} : { followThread },
        updatedAt: Date.now(),
      }
      await this.save(updated)
      this.ctx.emit('im/task/updated', updated)
      return updated
    })
  }

  /**
   * Move a task's worker session to a new default chat (for example moving it to another chat or thread chat) and
   * update its stored chat accordingly.
   * @param worker - the worker session id or key.
   * @param chat - replacement default chat key for the worker.
   * @returns the updated task record.
   */
  async relocate(worker: SessionId | string, chat: ImChatKey): Promise<ImTask> {
    return await this.serial(async () => {
      const task = this.workerTask(worker, 'Only a task worker can be relocated.')
      if (!chat || !String(chat).trim()) {
        throw new ImError('configuration', 'Relocating a task requires a chat key.')
      }
      await this.im.sessions.setChat(task.session, chat)
      const updated: TaskRecord = {
        ...task,
        chat,
        updatedAt: Date.now(),
      }
      await this.save(updated)
      this.ctx.emit('im/task/updated', updated)
      return updated
    })
  }

  /**
   * Hand a batch of messages over to a task's worker as one atomic steer (deduped by message key), falling back to
   * per-message delivery only if the combined batch exceeds the host's single-delivery byte cap.
   * @param id - the task number.
   * @param messages - the messages to hand over.
   * @param options - presentation of the batch; its `header` precedes the formatted messages.
   * @returns the updated task record.
   */
  async deliver(id: number, messages: readonly ImMessage[], options?: ImTaskDelivery): Promise<ImTask> {
    const task = this.task(id)
    if (task === undefined) throw new ImError('access', `There is no task #${id}.`)
    if (messages.length === 0) throw new ImError('capacity', 'Deliver at least one message to a task.')
    const batch = dedupeMessages(messages)
    await this.ensureSessionChat(task)
    try {
      await this.im.sessions.deliver(task.session, deliveryOf(batch, options))
    } catch (error: unknown) {
      if (batch.length === 1 || !(error instanceof ImError) || error.code !== 'capacity') throw error
      for (const message of batch) {
        await this.im.sessions.deliver(task.session, deliveryOf([message], options))
      }
    }
    return await this.serial(async () => {
      const current = this.task(id) ?? task
      const updated: TaskRecord = {
        ...current,
        updatedAt: Date.now(),
      }
      await this.save(updated)
      this.ctx.emit('im/task/updated', updated)
      return updated
    })
  }

  placement(owner: string, place: ImTaskPlacer): () => void {
    if (this.placers.has(owner)) {
      throw new ImError('configuration', `Owner ${owner} already has a task placer.`)
    }
    this.placers.set(owner, place)
    return () => {
      if (this.placers.get(owner) === place) this.placers.delete(owner)
    }
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Placement and input

  /**
   * The placement of a new task — the request's own, else its owner name's placer, else the default — with the
   * worker's default chat.
   */
  private async place(
    request: ImTaskStart, owner: ImSessionRecord,
  ): Promise<{ placement: ImTaskPlacement; chat: ImChatKey }> {
    const placer = this.placers.get(owner.owner)
    const placement = request.placement
      ?? (placer === undefined ? defaultPlacement(this.im.sessions, owner) : await placer(request, owner))
    if (!placement.chat || !String(placement.chat).trim()) {
      throw new ImError('configuration', 'A task placement must specify a chat for the worker.')
    }
    return { placement, chat: placement.chat }
  }

  /** The input the worker of a new task reads first. */
  private async brief(id: number, title: string, request: ImTaskStart): Promise<UserMessage['content']> {
    const header = fill(this.strings.brief, { id, title })
    const { brief, messages, extraContent } = request
    let base: UserMessage['content']
    if (brief !== undefined) base = [{ type: 'text', text: `${header}\n\n${this.text(brief, 'brief')}` }]
    else if (messages !== undefined) base = await this.im.format(messages, { media: true, header })
    else throw new ImError('capacity', 'A task starts from a brief or from messages.')
    return extraContent !== undefined && extraContent.length > 0 ? [...base, ...extraContent] : base
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Records

  private save(record: TaskRecord): Promise<void> {
    return this.domainOf().table('tasks').put(record.session, record)
      .then(() => { this.records.set(record.session, record) })
  }

  private task(id: number): TaskRecord | undefined {
    return [...this.records.values()].find(record => record.id === id)
  }

  private started(owner: SessionId, key: string): TaskRecord | undefined {
    return [...this.records.values()].find(record => record.owner === owner && record.key === key)
  }

  private nextId(): number {
    return [...this.records.values()].reduce((max, record) => Math.max(max, record.id), 0) + 1
  }

  /** The task of one caller, which the caller (or a shared router fleet) must own. */
  private ownedTask(caller: SessionId | string, id: number): TaskRecord {
    const callerRecord = this.resolve(caller)
    const task = this.task(id)
    if (task === undefined) throw new ImError('access', `This session has no task #${id}.`)
    if (task.owner === callerRecord.sessionId) return task
    const shared = this.config.sharedOwners ?? ['dispatch', 'dispatcher']
    if (shared.includes(callerRecord.owner)) {
      const ownerKind = task.ownerKind ?? this.im.sessions.get(task.owner)?.owner
      if (ownerKind === undefined || shared.includes(ownerKind)) return task
    }
    throw new ImError('access', `This session has no task #${id}.`)
  }

  /** The task one worker session serves. */
  private workerTask(caller: SessionId | string, denyMessage: string): TaskRecord {
    const record = this.records.get(this.resolve(caller).sessionId)
    if (record === undefined) throw new ImError('access', denyMessage)
    return record
  }

  private resolve(caller: SessionId | string): ImSessionRecord {
    const record = this.im.sessions.get(caller)
    if (record === undefined) throw new ImError('access', `No IM session ${caller} is hosted.`)
    return record
  }

  /** Validate and bound one task text. */
  private text(value: string, what: string): string {
    if (!value.trim()) throw new ImError('capacity', `The task ${what} must not be empty.`)
    if (value.length > this.config.maxTextChars) {
      throw new ImError('capacity', `The task ${what} exceeds ${this.config.maxTextChars} characters.`)
    }
    return value
  }

  /** Validate and bound one list of wanted topics (`[]` clears). */
  private topics(values: readonly string[]): string[] {
    const normalized: string[] = []
    let chars = 0
    for (const raw of values) {
      const trimmed = raw.trim()
      if (!trimmed) throw new ImError('capacity', 'Each wanted topic must be non-empty.')
      chars += trimmed.length
      if (chars > this.config.maxTextChars) {
        throw new ImError('capacity', `The task wantedTopics exceed ${this.config.maxTextChars} characters.`)
      }
      normalized.push(trimmed)
    }
    return normalized
  }

  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.chain.then(operation)
    this.chain = result.then(() => {}, () => {})
    return result
  }

  private domainOf(): ImTasksDomain {
    if (this.domain === undefined) throw new ImError('unavailable', 'The IM task store is not open.')
    return this.domain
  }

  /** Ensure a task's hosted worker session carries its default `chat` (heals pre-migration records in place). */
  private async ensureSessionChat(task: TaskRecord): Promise<boolean> {
    if (!task.chat) return false
    const record = this.im.sessions.get(task.session) ?? this.im.sessions.get(`task:${task.id}`)
    if (record === undefined || record.chat !== undefined) return false
    await this.im.sessions.setChat(record.key, task.chat)
    return true
  }

  /** Backfill missing default `chat` on legacy task worker sessions, newest tasks first, without blocking startup. */
  private async backfillSessionChats(): Promise<void> {
    const ordered = [...this.records.values()].sort((left, right) => right.id - left.id)
    let healed = 0
    for (const task of ordered) {
      if (this.disposed) break
      try {
        if (await this.ensureSessionChat(task)) healed += 1
      } catch (error: unknown) {
        this.ctx.logger.warn('im-session-tasks: failed to backfill default chat on task #%d: %s', task.id, String(error))
      }
    }
    if (healed > 0) {
      this.ctx.logger.info('im-session-tasks: backfilled default chat on %d task session(s)', healed)
    }
  }
}


/** Session spec of one task's worker. */
function workerSpec(
  chat: ImChatKey, request: ImTaskStart, owner: ImSessionRecord, id: number,
): ImSessionSpec {
  return {
    key: `task:${id}`,
    owner: TASKS_OWNER,
    composition: request.worker ?? owner.composition,
    parent: owner.sessionId,
    ...request.output === undefined ? {} : { output: request.output },
    chat,
    meta: { task: id },
  }
}
