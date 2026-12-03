/**
 * The rules view: route rules with clean code expression display, error highlights,
 * and a Modal dialog editor for creating/updating rules.
 *
 * @module dsh-im-panel/client/tabs/Rules
 */

import { useState, type ReactNode } from 'react'
import { Button, IconPlusOutlineRegular, Input, Modal, SegmentedControl, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ImPanelRule } from '../../protocol.ts'
import { copy } from '../copy.ts'
import { Card, Field, usePage } from '../ui.tsx'

interface Draft {
  readonly id?: number
  readonly task: number
  readonly match: string
  readonly mode: 'copy' | 'cut'
  readonly note: string
}

/** The rules view. */
export function Rules(): ReactNode {
  const { state, busy, run } = usePage()
  const [draft, setDraft] = useState<Draft | undefined>(undefined)
  const [removing, setRemoving] = useState<ImPanelRule | undefined>(undefined)
  const first = state.tasks[0]
  const limit = state.dispatch?.limits.maxRulesPerTask
  const maxPerTask = typeof limit === 'number' ? limit : 10

  const open = (rule?: ImPanelRule): void => {
    setDraft(rule === undefined
      ? { task: first?.id ?? 0, match: 'true', mode: 'copy', note: '' }
      : { id: rule.id, task: rule.task, match: rule.match, mode: rule.mode, note: rule.note ?? '' })
  }

  const save = (): void => {
    if (draft === undefined) return
    const note = { note: draft.note.trim() === '' ? '' : draft.note }
    if (draft.id === undefined) run({ action: 'rule-add', task: draft.task, match: draft.match, mode: draft.mode, ...note })
    else run({ action: 'rule-update', id: draft.id, task: draft.task, match: draft.match, mode: draft.mode, ...note })
    setDraft(undefined)
  }

  return (
    <div className="im-stack">
      <Card
        title="已配置规则"
        hint={state.tasks.length === 0
          ? copy.noTasks
          : `共 ${String(state.rules.length)} 条规则；每个任务最多 ${String(maxPerTask)} 条`}
        actions={(
          <Button
            size="sm"
            variant="primary"
            icon={<IconPlusOutlineRegular size={14} />}
            disabled={busy || state.tasks.length === 0}
            onClick={() => { open() }}
          >
            {copy.newRule}
          </Button>
        )}
      >
        {state.rules.length === 0 ? (
          <p className="im-empty">{copy.emptyRules}</p>
        ) : (
          <div className="im-list">
            {state.rules.map((rule) => {
              const targetTask = state.tasks.find(task => task.id === rule.task)
              return (
                <div className="im-list-row" key={rule.id}>
                  <div className="im-row-main">
                    <div className="im-row-top">
                      <span className="im-code">{`#${String(rule.id)}`}</span>
                      <Tag tone={rule.mode === 'cut' ? 'warning' : 'info'}>
                        {rule.mode === 'cut' ? copy.modeCut : copy.modeCopy}
                      </Tag>
                      <span className="im-row-title">{`任务 #${String(rule.task)}${targetTask ? ` · ${targetTask.title}` : ''}`}</span>
                      {rule.errors > 0 ? <Tag tone="danger">{`失败 ${String(rule.errors)} 次`}</Tag> : null}
                    </div>

                    <pre className="im-code-block">{rule.match}</pre>

                    {rule.note !== undefined && rule.note !== '' ? (
                      <div className="im-note">{`备注：${rule.note}`}</div>
                    ) : null}
                    {rule.lastError !== undefined ? (
                      <div className="im-banner" data-tone="error">{`上次求值失败：${rule.lastError}`}</div>
                    ) : null}
                  </div>

                  <div className="im-row-side">
                    <div className="im-row-actions">
                      <Button size="sm" variant="outline" disabled={busy} onClick={() => { open(rule) }}>
                        {copy.editRuleBtn}
                      </Button>
                      <Button size="sm" variant="ghost" disabled={busy} onClick={() => { setRemoving(rule) }}>
                        {copy.remove}
                      </Button>
                    </div>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </Card>

      <Modal
        open={draft !== undefined}
        onClose={() => { setDraft(undefined) }}
        className="im-modal"
        title={draft?.id === undefined ? copy.newRule : `${copy.editRule} #${String(draft.id)}`}
        closeLabel={copy.close}
        footer={(
          <div className="im-row-actions">
            <Button size="sm" variant="ghost" onClick={() => { setDraft(undefined) }}>{copy.cancel}</Button>
            <Button size="sm" variant="primary" disabled={busy || !draft?.match.trim()} onClick={save}>{copy.save}</Button>
          </div>
        )}
      >
        {draft === undefined ? null : (
          <div className="im-form">
            <Field label={copy.task}>
              <select
                className="im-select im-select-full"
                value={String(draft.task)}
                onChange={event => { setDraft({ ...draft, task: Number(event.target.value) }) }}
              >
                {state.tasks.map(task => (
                  <option key={task.id} value={String(task.id)}>{`#${String(task.id)} ${task.title}`}</option>
                ))}
              </select>
            </Field>
            <Field label={copy.mode} hint="copy 时群路由照常收到，cut 时仅投递给目标任务">
              <SegmentedControl
                id="im-rule-mode"
                value={draft.mode}
                label={copy.mode}
                options={[{ value: 'copy', label: copy.modeCopy }, { value: 'cut', label: copy.modeCut }]}
                onChange={mode => { setDraft({ ...draft, mode }) }}
              />
            </Field>
            <Field label={copy.match} hint="可用 im.text / im.chat / im.sender / im.at_me 等字段">
              <textarea
                className="im-textarea im-textarea-mono"
                value={draft.match}
                spellCheck={false}
                onChange={event => { setDraft({ ...draft, match: event.target.value }) }}
              />
            </Field>
            <Field label={copy.note}>
              <Input value={draft.note} placeholder="写给运维或 Worker 看的说明" onChange={event => { setDraft({ ...draft, note: event.target.value }) }} />
            </Field>
          </div>
        )}
      </Modal>

      <Modal
        open={removing !== undefined}
        onClose={() => { setRemoving(undefined) }}
        title={removing === undefined ? '' : `删除规则 #${String(removing.id)}？`}
        tone="warning"
        closeLabel={copy.close}
        description="删除后该规则将立即停止匹配新消息。"
        footer={(
          <div className="im-row-actions">
            <Button size="sm" variant="ghost" onClick={() => { setRemoving(undefined) }}>{copy.cancel}</Button>
            <Button
              size="sm"
              variant="primary"
              disabled={busy}
              onClick={() => {
                if (removing !== undefined) run({ action: 'rule-remove', id: removing.id })
                setRemoving(undefined)
              }}
            >
              {copy.remove}
            </Button>
          </div>
        )}
      />
    </div>
  )
}
