/**
 * The `self_notify_link` tool: mints a capability link for detached scripts, cron jobs,
 * or external hooks.
 *
 * @module dsh-im-self-notify/tool
 */

import { defineTool, errorValue } from './schema.ts'
import type { ContentBlockLike, ToolsLike } from './types.ts'
import type { SelfNotify } from './service.ts'

export const SELF_NOTIFY_TOOL = 'self_notify_link'

const linkValue = {
  type: 'object',
  additionalProperties: false,
  properties: {
    url: { type: 'string', required: true, description: 'The base notify endpoint (`endpoints.notify`). Loopback address of this host.' },
    endpoints: {
      type: 'object',
      required: true,
      additionalProperties: false,
      description: 'The three POST endpoints unlocked by this link handle.',
      properties: {
        notify: { type: 'string', required: true, description: 'POST text or JSON {"text","summary?","idempotencyKey?"} back into this session.' },
        upsertSession: { type: 'string', required: true, description: 'POST JSON {"key","prompt?","message?","text?","title?","chat?","thread?","followThread?","output?","summary?","idempotencyKey?"} to create/steer/move a keyed IM session; `output:"none"` disables automatic publishing (explicit IM tools still send), otherwise pass a registered renderer id or omit to inherit workerOutput.' },
        sendMessage: { type: 'string', required: true, description: 'POST JSON {"text?"|"card?","chat?","thread?","quote?","createThread?","sessionKey?","idempotencyKey?"} to send an IM message or interactive card and receive its messageId/threadId.' },
      },
    },
    method: { type: 'string', required: true, const: 'POST' },
    contentType: { type: 'string', required: true, description: 'Content type for a notify body that is not JSON.' },
    example: { type: 'string', required: true, description: 'A curl invocation that delivers text read from stdin to the notify endpoint.' },
    deliversTo: { type: 'string', required: true, description: 'The session `endpoints.notify` delivers into (and the default chat/thread context).' },
    defaultChat: { type: 'string', description: 'This session\'s current IM chat key, used when `chat` is omitted.' },
    defaultThread: { type: 'string', description: 'This session\'s current IM thread id, used when both `chat` and `thread` are omitted.' },
    note: { type: 'string', required: true, description: 'Endpoint schemas, delivery semantics, bounds and handling rules.' },
  },
} as const

const linkOutput = { oneOf: [linkValue, errorValue] } as const

export function applySelfNotifyTool(tools: ToolsLike, service: SelfNotify, minIntervalMs: number): () => void {
  const render = (_args: unknown, value: unknown): ContentBlockLike[] => [{ type: 'text', text: JSON.stringify(value) }]
  const seconds = Math.round(minIntervalMs / 1000)
  return tools.register(defineTool<Record<string, never>>({
    name: SELF_NOTIFY_TOOL,
    description: 'Get a capability link (and its sub-endpoints) for detached scripts, cron jobs, or external hooks. '
      + 'Supports three POST operations: '
      + '(1) `endpoints.notify` (`url`): deliver a [SELF-NOTIFY] message back into this session (at most once per '
      + `${String(seconds)} s); `
      + '(2) `endpoints.upsertSession`: keyed by a stable `key` — if a session exists for `key`, steer `message`/`text` '
      + 'into it, otherwise create a new hosted IM session with `prompt`, with optional `chat`/`thread` (pass `thread: null` '
      + 'for the main timeline) to place on create or move/transfer an existing session; optional `output` sets the '
      + 'session renderer (`"none"` disables automatic publishing, leaving only explicit tool sends; omitted inherits '
      + 'workerOutput on create; only `none` or a registered renderer id is accepted); '
      + '(3) `endpoints.sendMessage`: send markdown `text` or an interactive IM card (`card: { path | source, props?, '
      + 'typecheck?, requester? }`) to a chosen `chat`/`thread`, optionally with `createThread: true` to open a new thread '
      + 'on the spot and return `messageId`, `messageKey`, and `threadId` ready to bind into `upsertSession`. '
      + 'Keep the URL out of anything published.',
    parameters: {},
    output: { schema: linkOutput, render },
    isConcurrencySafe: () => true,
    execute: async (_args, exec) => {
      const agent = exec.agent
      if (agent === undefined) {
        return { status: 'error', code: 'no-agent', message: 'This tool runs inside a session.' }
      }
      const sessionId = agent.session.id
      try {
        const link = await service.link(sessionId)
        const context = service.contextOf(sessionId)
        return {
          url: link.url,
          endpoints: link.endpoints,
          method: 'POST',
          contentType: 'text/plain; charset=utf-8',
          example: `curl -sS -X POST '${link.url}' --data-binary @-`,
          deliversTo: sessionId,
          ...context.chat === undefined ? {} : { defaultChat: context.chat },
          ...context.thread === undefined ? {} : { defaultThread: context.thread },
          note: 'Copy the URL exactly: its handle segment is a 22-character handle, and any change to it is a 404. Only '
            + 'POST is accepted (GET returns 405). '
            + '1) Notify (`url`): POST plain text or JSON {"text","summary?","idempotencyKey?"}; marked [SELF-NOTIFY] '
            + 'and rate-limited per session. '
            + '2) Upsert session (`endpoints.upsertSession`): POST JSON {"key","prompt?","message?","text?","title?",'
            + '"chat?","thread?","followThread?","output?","summary?","idempotencyKey?"}. Creates a hosted session with `prompt` '
            + 'when `key` is new, or steers `message`/`text` (fallback `prompt`) into the existing session; supply `chat` '
            + '(`bot|chatId` or bare `oc_...`) and/or `thread` (`omt_...`, `om_...`, `bot|om_...`, `#seq`, or `null`/"" '
            + 'for main timeline) to place on create or transfer an existing session. `output` must be `"none"` or a '
            + 'registered output renderer id: `"none"` turns off automatic publishing and leaves only explicit IM tool '
            + 'sends; omit it to inherit `workerOutput` when creating a session, or supply it to update an existing '
            + 'session output (takes effect from its next turn). '
            + '3) Send message (`endpoints.sendMessage`): POST JSON {"text?"|"card?","chat?","thread?","quote?",'
            + '"createThread?","sessionKey?","idempotencyKey?"}. `card` accepts {"path"|"source","props?","typecheck?",'
            + '"requester?"}. Set `createThread: true` (alone for a top-level thread root, or with `quote` to open a '
            + 'thread under that message) and pass the returned `threadId` (or `messageId`) to `upsertSession` as '
            + '`thread`. Set `sessionKey` to attribute interactive card callbacks to an upserted session, and use '
            + '`sender="anyone"` on script-sent interactive cards if any member in the chat should be able to click. '
            + 'The link reaches only this host, stays valid across restarts, and grants full callback authority — never '
            + 'write it into published artifacts, chat replies or committed files.',
        }
      } catch (error: unknown) {
        return {
          status: 'error',
          code: 'unavailable',
          message: error instanceof Error ? error.message : String(error),
        }
      }
    },
  }))
}
