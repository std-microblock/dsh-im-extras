/**
 * The chats tab: every chat that reached dispatch, showing friendly/compact chat names,
 * wake/reply pills, watch topics and policies in clean non-overflowing rows, with a Modal editor.
 *
 * @module dsh-im-panel/client/tabs/Chats
 */

import { useState, type ReactNode } from 'react'
import { Button, Input, Modal, SegmentedControl, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ImPanelChat } from '../../protocol.ts'
import { shortChat } from '../api.ts'
import { copy } from '../copy.ts'
import { Card, CopyCode, Field, usePage } from '../ui.tsx'

type WakeMode = 'mention' | 'watch' | 'auto'
type ReplyMode = 'mention_only' | 'proactive'

interface Draft {
  readonly chat: string
  readonly label: string
  readonly wakeMode: WakeMode
  readonly replyMode: ReplyMode
  readonly watchTopics: string
  readonly watchNote: string
  readonly replyPolicy: string
}

const WAKE_LABEL: Record<WakeMode, string> = { mention: copy.wakeMention, watch: copy.wakeWatch, auto: copy.wakeAuto }
const REPLY_LABEL: Record<ReplyMode, string> = { mention_only: copy.replyMentionOnly, proactive: copy.replyProactive }

function draftOf(chat: ImPanelChat): Draft {
  return {
    chat: chat.chat,
    label: shortChat(chat.chat, chat.name),
    wakeMode: chat.wakeMode ?? 'mention',
    replyMode: chat.replyMode ?? 'mention_only',
    watchTopics: (chat.watchTopics ?? []).join(', '),
    watchNote: chat.watchNote ?? '',
    replyPolicy: chat.replyPolicy ?? '',
  }
}

/** The chats tab. */
export function Chats(): ReactNode {
  const { state, busy, run, toast } = usePage()
  const [draft, setDraft] = useState<Draft | undefined>(undefined)
  const configurable = state.chats.filter(chat => chat.wakeMode !== undefined)

  const save = (): void => {
    if (draft === undefined) return
    run({
      action: 'chat-configure',
      chat: draft.chat,
      patch: {
        wakeMode: draft.wakeMode,
        replyMode: draft.replyMode,
        watchTopics: draft.watchTopics.split(/[,，、\n]/).map(item => item.trim()).filter(item => item !== ''),
        watchNote: draft.watchNote,
        replyPolicy: draft.replyPolicy,
      },
    })
    setDraft(undefined)
  }

  return (
    <div className="im-stack">
      <Card
        title={`已纳管群聊（${String(configurable.length)}）`}
        hint="默认仅在被 @、被回复或私聊时唤醒群路由；监听话题模式下未 @ 消息命中话题也会唤醒它"
      >
        {configurable.length === 0 ? (
          <p className="im-empty">{copy.emptyChats}</p>
        ) : (
          <div className="im-list">
            {configurable.map(chat => (
              <div className="im-list-row" key={chat.chat}>
                <div className="im-row-main">
                  <div className="im-row-top">
                    <span className="im-row-title">{shortChat(chat.chat, chat.name)}</span>
                    <Tag tone="neutral">{chat.platform}</Tag>
                    {chat.type === undefined ? null : <Tag tone="outline">{chat.type}</Tag>}
                    <Tag tone={chat.wakeMode === 'mention' ? 'quiet' : 'info'}>
                      {WAKE_LABEL[chat.wakeMode ?? 'mention']}
                    </Tag>
                    <Tag tone={chat.replyMode === 'proactive' ? 'warning' : 'quiet'}>
                      {REPLY_LABEL[chat.replyMode ?? 'mention_only']}
                    </Tag>
                  </div>

                  <div className="im-row-meta">
                    <CopyCode label={chat.chat} raw={chat.chat} onCopied={toast} />
                  </div>

                  {(chat.watchTopics ?? []).length > 0 ? (
                    <div className="im-chips">
                      {chat.watchTopics?.map(topic => <span className="im-chip" key={topic}>{topic}</span>)}
                    </div>
                  ) : null}

                  {chat.watchNote !== undefined && chat.watchNote.trim() !== '' ? (
                    <div className="im-note">{`监听说明：${chat.watchNote}`}</div>
                  ) : null}
                  {chat.replyPolicy !== undefined && chat.replyPolicy.trim() !== '' ? (
                    <div className="im-note">{`主动回复规矩：${chat.replyPolicy}`}</div>
                  ) : null}
                </div>

                <div className="im-row-side">
                  <Button size="sm" variant="outline" disabled={busy} onClick={() => { setDraft(draftOf(chat)) }}>
                    {copy.edit}
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>

      <Modal
        open={draft !== undefined}
        onClose={() => { setDraft(undefined) }}
        className="im-modal"
        title={draft === undefined ? '' : `群配置 · ${draft.label}`}
        description={draft?.chat}
        closeLabel={copy.close}
        footer={(
          <div className="im-row-actions">
            <Button size="sm" variant="ghost" onClick={() => { setDraft(undefined) }}>{copy.cancel}</Button>
            <Button size="sm" variant="primary" disabled={busy} onClick={save}>{copy.save}</Button>
          </div>
        )}
      >
        {draft === undefined ? null : (
          <div className="im-form">
            <Field label={copy.colWake}>
              <SegmentedControl
                id="im-chat-wake"
                value={draft.wakeMode}
                label={copy.colWake}
                options={(['mention', 'watch', 'auto'] as const).map(value => ({ value, label: WAKE_LABEL[value] }))}
                onChange={wakeMode => { setDraft({ ...draft, wakeMode }) }}
              />
            </Field>
            <Field label={copy.colReply}>
              <SegmentedControl
                id="im-chat-reply"
                value={draft.replyMode}
                label={copy.colReply}
                options={(['mention_only', 'proactive'] as const).map(value => ({ value, label: REPLY_LABEL[value] }))}
                onChange={replyMode => { setDraft({ ...draft, replyMode }) }}
              />
            </Field>
            <Field label={copy.watchTopics}>
              <Input
                value={draft.watchTopics}
                placeholder="例如：发版, 告警, 部署"
                onChange={event => { setDraft({ ...draft, watchTopics: event.target.value }) }}
              />
            </Field>
            <Field label={copy.watchNote}>
              <textarea
                className="im-textarea"
                value={draft.watchNote}
                placeholder="告诉旁听路由什么话题值得唤醒"
                onChange={event => { setDraft({ ...draft, watchNote: event.target.value }) }}
              />
            </Field>
            <Field label={copy.replyPolicy}>
              <textarea
                className="im-textarea"
                value={draft.replyPolicy}
                placeholder="主动插话时的语气或限制条件"
                onChange={event => { setDraft({ ...draft, replyPolicy: event.target.value }) }}
              />
            </Field>
          </div>
        )}
      </Modal>
    </div>
  )
}
