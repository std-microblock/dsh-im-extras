/**
 * The `no_output` tool: one turn can declare that it publishes nothing.
 *
 * A session whose `spec.output` is this renderer puts every turn into the chat as one message — the progress line, the
 * work being done, and the answer. That is wrong for the turns a person did not ask for in the chat: a click on a card
 * that only updates that card, or background work nobody should read. Such a turn has to be able to say so before it
 * starts publishing, which is what this tool does: it silences the running turn, withdraws what the turn already
 * published, and keeps the closing answer out of the chat too. Everything the turn should say goes out through
 * `im_send` / `im_send_card` instead.
 *
 * The call is the turn's own: the tool resolves the calling agent's hosted session and silences the turn the renderer
 * is publishing for it. A subagent's session publishes nothing of its own, so the call is a no-op there.
 *
 * @module dsh-im-output-summary/tools
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ImApi } from '@deepseek-ai/dsh-im'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { defineTool, type ParameterSchemaSpec, type ValueSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { SummaryRenderer } from './renderer.ts'

/** Name of the tool a silent turn calls first. */
export const NO_OUTPUT_TOOL = 'no_output'

/** Where the guidance sits among the prompt sections, beside the other IM tool guidance. */
export const GUIDANCE_ORDER = 82

/** Name of the guidance section, so a composition can shadow or drop it. */
export const GUIDANCE_SECTION = 'tool:no-output'

/** The guidance text: when a turn must call {@link NO_OUTPUT_TOOL} and when it must not. */
export const GUIDANCE = [
  '# 保持静默（no_output）',
  '',
  '在启用自动输出（如 `output: summary`）的会话中，每一轮默认会在聊天里发一条消息：第一个工具调用打开的卡片，以及最后你的回答。`no_output` 会关闭该会话的自动输出，而且会持续生效：之后的自动 turn（包括定时/后台唤醒、自动续跑和重启后的 turn）也保持静默，只有真人从 IM 或用户界面发来新消息才重新开启。自动任务更新、定时注入和 agent 消息不会重新开启输出。',
  '',
  '规则取决于调用顺序，而不是工作本身：需要本轮不由自动输出发言时，把 `no_output` 作为**第一个工具调用**（可以单独调用，也可以和本轮其他首个调用同一批发出；但不要排在它们后面）。第一个工具调用会打开卡片，更晚调用虽然仍会撤回卡片，但聊天已经看到它出现又消失。',
  '',
  '正常回答用户、汇报结果或提问的轮次不要调用它：你的最终回答就是通过自动输出发给对方的消息。例外：本轮改用 `im_reply` / `im_send` / `im_send_file` / `im_send_card` 等显式工具承载完整答复或最终交付物（例如跨群 `steer_task`、按用户要求发到另一个 chat、或只发卡片/文件作为最终结果）时，应先调用 `no_output`，再用显式工具只发一次，最终不要再写答复正文；否则系统仍会把最终文本自动发到默认回复会话，造成双发或错投。只是中途进度、补充附件/辅助卡片、之后还会输出最终文字答复的轮次不要调用 `no_output`：让自动最终答复正常发布。`output: none` 的会话必须始终用显式工具发送答复，`no_output` 不是发送渠道。',
].join('\n')

/** Reminder returned by `no_output` so the model does not assume later text in the same turn will still be published. */
const SILENT_NOTE = 'Automatic chat output is disabled for the rest of this turn and stays disabled on later '
  + 'automatic turns (including resumes and restarts) until a new message from a person arrives. Automated task '
  + 'updates do not re-enable output. Any text you write will not be sent to the chat; use im_reply, im_send, '
  + 'im_send_file or im_send_card if you still need to speak.'

/** A refused call, as the tool reports it. */
const errorValue = {
  type: 'object',
  additionalProperties: false,
  properties: {
    status: { type: 'string', const: 'error', required: true },
    code: { type: 'string', required: true },
    message: { type: 'string', required: true },
  },
} as const satisfies ValueSchemaSpec

/** `no_output` result. */
const output = {
  oneOf: [{
    type: 'object',
    additionalProperties: false,
    properties: {
      status: { type: 'string', const: 'silent', required: true, description: 'This turn publishes nothing.' },
      withdrawn: {
        type: 'boolean',
        required: true,
        description: 'A message this turn had already published was withdrawn from the chat.',
      },
      note: {
        type: 'string',
        required: true,
        description: 'Reminder of what stays suppressed for the rest of this turn.',
      },
    },
  }, errorValue],
} as const satisfies ValueSchemaSpec

/** Render one result as the text the model reads. */
function render(_args: unknown, value: unknown): ContentBlock[] {
  return [{ type: 'text', text: JSON.stringify(value) }]
}

/**
 * Register `no_output` on a scope that carries the tool registry.
 * @param ctx - scope owning the registration.
 * @param im - IM host, for the hosted session behind the calling agent.
 * @param renderer - the renderer whose running turn the call silences.
 * @returns the disposer that unregisters the tool.
 */
export function applyNoOutputTool(ctx: Context, im: ImApi, renderer: SummaryRenderer): () => void {
  return ctx.tools.register(defineTool({
    name: NO_OUTPUT_TOOL,
    description: 'Keep this session silent under automatic output: publish no card and no final answer now, and '
      + 'keep automatic output disabled on subsequent automatic turns (including scheduled/background wakes, '
      + 'auto-resumes and restarts) until a new message from a person arrives (mid-turn arrival re-enables output for '
      + 'that message; automated task updates do not). The turn\'s first tool call is what opens the card, so a turn '
      + 'that must stay out of the chat makes no_output that first call — alone, or in the same batch as the turn\'s '
      + 'other first calls, but never behind them. Called later it still withdraws the card the turn already showed, '
      + 'but the chat saw it appear and disappear. Use it when the complete reply or final deliverable is sent through '
      + 'explicit tools instead (im_reply, im_send, im_send_file or im_send_card — for example a cross-chat '
      + 'steer_task, or a card/file that is the final answer): call no_output first, then send once and do not repeat '
      + 'it as final text. Do not call it on a normal turn whose final answer should be published automatically, or '
      + 'when the explicit send is only a progress update, supplementary attachment or ancillary card before that '
      + 'final text answer. output: none sessions always send explicitly; no_output is not a delivery mechanism.',
    parameters: {} satisfies ParameterSchemaSpec,
    output: { schema: output, render },
    execute: async (_args, exec) => {
      const agent = exec.agent
      const record = agent === undefined ? undefined : im.sessions.get(agent.session.id)
      // A subagent (or any session this host does not run) publishes no turn of its own: it is silent already.
      if (record === undefined) return { status: 'silent' as const, withdrawn: false, note: SILENT_NOTE }
      const turn = agent === undefined ? undefined : currentTurn(agent.session)
      return {
        status: 'silent' as const,
        withdrawn: await renderer.silence(record.sessionId, turn),
        note: SILENT_NOTE,
      }
    },
  }))
}

/** Latest turn recorded in the session log, so the call names its own turn even if activity tracking lagged. */
function currentTurn(
  session: { snapshotEvents?: () => readonly { type: string; data: unknown }[] },
): number | undefined {
  if (typeof session.snapshotEvents !== 'function') return undefined
  const events = session.snapshotEvents()
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]
    if (event?.type !== 'turn/start') continue
    const data = event.data as { turn?: unknown }
    if (typeof data.turn === 'number') return data.turn
  }
  return undefined
}
