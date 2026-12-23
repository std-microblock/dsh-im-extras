/**
 * The HTTP endpoints of the self-notify surface on the GUI listener:
 *
 * - `POST /self-notify/<token>` — deliver a `[SELF-NOTIFY]` notice into the link's own session.
 * - `POST /self-notify/<token>/sessions/upsert` — create or steer (and optionally move) a key-addressed IM session.
 * - `POST /self-notify/<token>/messages` — publish a markdown message or interactive IM card (optionally creating a
 *   thread and returning its message/thread ids).
 *
 * @module dsh-im-self-notify/route
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Logger } from './types.ts'
import { record, text } from './json.ts'
import {
  SELF_NOTIFY_MESSAGES_SUBPATH, SELF_NOTIFY_PATH, SELF_NOTIFY_UPSERT_SUBPATH,
  type SelfNotify, type SelfNotifyCardPayload, type SelfNotifyRefusal,
  type SelfNotifySendMessage, type SelfNotifyUpsertSession,
} from './service.ts'

export interface SelfNotifyRoute {
  readonly kind: 'prefix'
  readonly path: string
  readonly handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>
}

export interface SelfNotifyRouteOptions {
  readonly logger: Logger
  readonly maxBytes: number
}

type ParsedTarget =
  | { readonly kind: 'notify'; readonly token: string }
  | { readonly kind: 'upsert-session'; readonly token: string }
  | { readonly kind: 'send-message'; readonly token: string }

export function createSelfNotifyRoute(service: SelfNotify, options: SelfNotifyRouteOptions): SelfNotifyRoute {
  return {
    kind: 'prefix',
    path: SELF_NOTIFY_PATH,
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        res.setHeader('allow', 'POST')
        answer(res, 405, { ok: false, code: 'method', message: 'Deliver with POST.' })
        return
      }
      const target = targetOf(req.url)
      if (target === undefined) {
        answer(res, 404, { ok: false, code: 'unknown-link', message: 'The path carries no self-notify token.' })
        return
      }
      const body = await readBody(req, options.maxBytes)
      if (!body.ok) {
        answer(res, body.status, { ok: false, code: body.code, message: body.message })
        return
      }

      if (target.kind === 'notify') {
        const payload = payloadOf(body.text, req.headers['content-type'])
        if (!payload.ok) {
          answer(res, 400, { ok: false, code: payload.code, message: payload.message })
          return
        }
        await dispatchResult(res, options.logger, 'delivery', () => service.deliver({ token: target.token, ...payload.value }))
        return
      }

      if (target.kind === 'upsert-session') {
        const payload = upsertPayloadOf(body.text)
        if (!payload.ok) {
          answer(res, 400, { ok: false, code: payload.code, message: payload.message })
          return
        }
        await dispatchResult(res, options.logger, 'session upsert', () => service.upsertSession({ token: target.token, ...payload.value }))
        return
      }

      const payload = sendMessagePayloadOf(body.text)
      if (!payload.ok) {
        answer(res, 400, { ok: false, code: payload.code, message: payload.message })
        return
      }
      await dispatchResult(res, options.logger, 'message send', () => service.sendMessage({ token: target.token, ...payload.value }))
    },
  }
}

async function dispatchResult(
  res: ServerResponse,
  logger: Logger,
  label: string,
  run: () => Promise<{ readonly ok: true } | SelfNotifyRefusal>,
): Promise<void> {
  let result: { readonly ok: true } | SelfNotifyRefusal
  try {
    result = await run()
  } catch (error: unknown) {
    logger.warn('im-self-notify: a self-notify %s failed: %s', label, error instanceof Error ? error.message : String(error))
    answer(res, 500, { ok: false, code: 'failed', message: `The ${label} could not be made.` })
    return
  }
  if (result.ok) {
    answer(res, 200, result)
    return
  }
  if (result.retryAfterMs !== undefined) {
    res.setHeader('retry-after', String(Math.max(1, Math.ceil(result.retryAfterMs / 1000))))
  }
  answer(res, result.status, result)
}

type DeliveryFields = { readonly text: string; readonly summary?: string; readonly idempotencyKey?: string }
type ParseResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly code: string; readonly message: string }

function payloadOf(body: string, contentType: string | undefined): ParseResult<DeliveryFields> {
  if (contentType === undefined || !contentType.toLowerCase().includes('json')) {
    return body.trim() === ''
      ? { ok: false, code: 'empty', message: 'The delivery carries no text.' }
      : { ok: true, value: { text: body } }
  }
  const parsed = parseJsonObject(body)
  if (!parsed.ok) return parsed
  const object = parsed.value
  const delivered = text(object.text)
  if (delivered === undefined || delivered.trim() === '') {
    return { ok: false, code: 'empty', message: 'The JSON object needs a non-empty `text` string.' }
  }
  const summary = text(object.summary)
  const idempotencyKey = text(object.idempotencyKey)
  return {
    ok: true,
    value: {
      text: delivered,
      ...summary === undefined ? {} : { summary },
      ...idempotencyKey === undefined ? {} : { idempotencyKey },
    },
  }
}

function upsertPayloadOf(body: string): ParseResult<Omit<SelfNotifyUpsertSession, 'token'>> {
  const parsed = parseJsonObject(body)
  if (!parsed.ok) return parsed
  const object = parsed.value

  const key = text(object.key)
  if (key === undefined || key.trim() === '') {
    return { ok: false, code: 'bad-key', message: 'Upsert requires a non-empty `key` string.' }
  }

  const prompt = optionalString(object, 'prompt')
  if (!prompt.ok) return prompt
  const message = optionalString(object, 'message')
  if (!message.ok) return message
  const textField = optionalString(object, 'text')
  if (!textField.ok) return textField
  const title = optionalString(object, 'title')
  if (!title.ok) return title
  const chat = optionalString(object, 'chat')
  if (!chat.ok) return chat
  const thread = optionalNullableString(object, 'thread')
  if (!thread.ok) return thread
  const followThread = optionalBoolean(object, 'followThread')
  if (!followThread.ok) return followThread
  const output = optionalString(object, 'output')
  if (!output.ok) return output
  const summary = optionalString(object, 'summary')
  if (!summary.ok) return summary
  const idempotencyKey = optionalString(object, 'idempotencyKey')
  if (!idempotencyKey.ok) return idempotencyKey

  return {
    ok: true,
    value: {
      key,
      ...prompt.value === undefined ? {} : { prompt: prompt.value },
      ...message.value === undefined ? {} : { message: message.value },
      ...textField.value === undefined ? {} : { text: textField.value },
      ...title.value === undefined ? {} : { title: title.value },
      ...chat.value === undefined ? {} : { chat: chat.value },
      ...thread.value === undefined ? {} : { thread: thread.value },
      ...followThread.value === undefined ? {} : { followThread: followThread.value },
      ...output.value === undefined ? {} : { output: output.value },
      ...summary.value === undefined ? {} : { summary: summary.value },
      ...idempotencyKey.value === undefined ? {} : { idempotencyKey: idempotencyKey.value },
    },
  }
}

function sendMessagePayloadOf(body: string): ParseResult<Omit<SelfNotifySendMessage, 'token'>> {
  const parsed = parseJsonObject(body)
  if (!parsed.ok) return parsed
  const object = parsed.value

  const textField = optionalString(object, 'text')
  if (!textField.ok) return textField
  const chat = optionalString(object, 'chat')
  if (!chat.ok) return chat
  const thread = optionalNullableString(object, 'thread')
  if (!thread.ok) return thread
  const quote = optionalString(object, 'quote')
  if (!quote.ok) return quote
  const createThread = optionalBoolean(object, 'createThread')
  if (!createThread.ok) return createThread
  const sessionKey = optionalString(object, 'sessionKey')
  if (!sessionKey.ok) return sessionKey
  const idempotencyKey = optionalString(object, 'idempotencyKey')
  if (!idempotencyKey.ok) return idempotencyKey

  let card: SelfNotifyCardPayload | undefined
  if (object.card !== undefined) {
    const parsedCard = parseCardPayload(object.card)
    if (!parsedCard.ok) return parsedCard
    card = parsedCard.value
  }

  return {
    ok: true,
    value: {
      ...textField.value === undefined ? {} : { text: textField.value },
      ...card === undefined ? {} : { card },
      ...chat.value === undefined ? {} : { chat: chat.value },
      ...thread.value === undefined ? {} : { thread: thread.value },
      ...quote.value === undefined ? {} : { quote: quote.value },
      ...createThread.value === undefined ? {} : { createThread: createThread.value },
      ...sessionKey.value === undefined ? {} : { sessionKey: sessionKey.value },
      ...idempotencyKey.value === undefined ? {} : { idempotencyKey: idempotencyKey.value },
    },
  }
}

function parseCardPayload(raw: unknown): ParseResult<SelfNotifyCardPayload> {
  const object = record(raw)
  if (object === undefined) {
    return { ok: false, code: 'bad-card', message: '`card` must be a JSON object.' }
  }
  const path = optionalString(object, 'path')
  if (!path.ok) return path
  const source = optionalString(object, 'source')
  if (!source.ok) return source
  const typecheck = optionalBoolean(object, 'typecheck')
  if (!typecheck.ok) return typecheck

  let requester: { readonly id: string; readonly name?: string } | undefined
  if (object.requester !== undefined) {
    const reqObj = record(object.requester)
    if (reqObj === undefined) {
      return { ok: false, code: 'bad-card', message: '`card.requester` must be a JSON object with a string `id`.' }
    }
    const id = text(reqObj.id)
    if (id === undefined || id.trim() === '') {
      return { ok: false, code: 'bad-card', message: '`card.requester.id` must be a non-empty string.' }
    }
    const name = optionalString(reqObj, 'name')
    if (!name.ok) return name
    requester = { id, ...name.value === undefined ? {} : { name: name.value } }
  }

  return {
    ok: true,
    value: {
      ...path.value === undefined ? {} : { path: path.value },
      ...source.value === undefined ? {} : { source: source.value },
      ...object.props === undefined ? {} : { props: object.props },
      ...typecheck.value === undefined ? {} : { typecheck: typecheck.value },
      ...requester === undefined ? {} : { requester },
    },
  }
}

function parseJsonObject(body: string): ParseResult<Record<string, unknown>> {
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return { ok: false, code: 'bad-json', message: 'The body is not JSON.' }
  }
  const object = record(parsed)
  if (object === undefined) return { ok: false, code: 'bad-json', message: 'The body must be a JSON object.' }
  return { ok: true, value: object }
}

function optionalString(object: Record<string, unknown>, field: string): ParseResult<string | undefined> {
  const value = object[field]
  if (value === undefined) return { ok: true, value: undefined }
  if (typeof value !== 'string') {
    return { ok: false, code: 'bad-field', message: `\`${field}\` must be a string.` }
  }
  return { ok: true, value }
}

function optionalNullableString(object: Record<string, unknown>, field: string): ParseResult<string | null | undefined> {
  const value = object[field]
  if (value === undefined) return { ok: true, value: undefined }
  if (value === null) return { ok: true, value: null }
  if (typeof value !== 'string') {
    return { ok: false, code: 'bad-field', message: `\`${field}\` must be a string or null.` }
  }
  return { ok: true, value }
}

function optionalBoolean(object: Record<string, unknown>, field: string): ParseResult<boolean | undefined> {
  const value = object[field]
  if (value === undefined) return { ok: true, value: undefined }
  if (typeof value !== 'boolean') {
    return { ok: false, code: 'bad-field', message: `\`${field}\` must be a boolean.` }
  }
  return { ok: true, value }
}

async function readBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false; status: 400 | 413; code: string; message: string }> {
  const declared = Number(req.headers['content-length'] ?? '')
  if (Number.isFinite(declared) && declared > maxBytes) {
    return {
      ok: false,
      status: 413,
      code: 'too-large',
      message: `The body exceeds ${String(maxBytes)} bytes.`,
    }
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string)
    size += buffer.length
    if (size > maxBytes) {
      req.destroy()
      return {
        ok: false,
        status: 413,
        code: 'too-large',
        message: `The body exceeds ${String(maxBytes)} bytes.`,
      }
    }
    chunks.push(buffer)
  }
  return { ok: true, text: Buffer.concat(chunks).toString('utf8') }
}

function targetOf(url: string | undefined): ParsedTarget | undefined {
  let pathname: string
  try {
    pathname = new URL(url ?? '/', 'http://self.invalid').pathname
  } catch {
    return undefined
  }
  if (!pathname.startsWith(`${SELF_NOTIFY_PATH}/`)) return undefined
  const rest = pathname.slice(SELF_NOTIFY_PATH.length + 1)
  const slash = rest.indexOf('/')
  const rawToken = slash < 0 ? rest : rest.slice(0, slash)
  if (rawToken === '') return undefined
  let token: string
  try {
    token = decodeURIComponent(rawToken)
  } catch {
    return undefined
  }
  if (slash < 0) return { kind: 'notify', token }
  const subpath = rest.slice(slash)
  if (subpath === SELF_NOTIFY_UPSERT_SUBPATH) return { kind: 'upsert-session', token }
  if (subpath === SELF_NOTIFY_MESSAGES_SUBPATH) return { kind: 'send-message', token }
  return undefined
}

function answer(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(payload)),
    'cache-control': 'no-store',
  })
  res.end(payload)
}
