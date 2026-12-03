/**
 * The prompts tab: unified GUI editor for deployment system prompts (`personaPrefix`, `personaSuffix`, extra global
 * prompt, and per-section overrides), `dsh-im-dispatch` Router / Worker / Chronicle prompts, and shortcuts to mounted
 * plugin prompt editors (polish, stickers, orange persona).
 *
 * @module dsh-im-panel/client/tabs/Prompts
 */

import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { Button, IconRefreshOutlineRegular, Modal, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ImPanelPromptsState, ImPanelSystemSection } from '../../protocol.ts'
import { readPrompts, reason, sendPromptCommand } from '../api.ts'
import { Card, usePage } from '../ui.tsx'

const PREFIX_SECTION = 'deployment:persona-prefix'
const SUFFIX_SECTION = 'deployment:persona-suffix'

type SystemSubTab = 'prefix' | 'suffix' | 'extra'
type DispatchSubTab = 'main' | 'worker' | 'chronicleCompact' | 'chronicleQuery'

const DISPATCH_TABS: readonly { id: DispatchSubTab; label: string; hint: string }[] = [
  { id: 'main', label: '群路由 Router', hint: '每个群聊 / 私聊的前台路由会话指令（决定直接回复、派发任务或静默）' },
  { id: 'worker', label: '后台任务 Worker', hint: '后台执行具体任务的 Worker 会话指令' },
  { id: 'chronicleCompact', label: '跨群日志压缩', hint: '将机器人事件压缩为一行跨群日志（Chronicle）的系统提示词' },
  { id: 'chronicleQuery', label: '跨群日志检索', hint: 'query_chronicle 检索跨群工作记忆时的系统提示词（改动后首次检索将重建前缀缓存）' },
]

const PLUGIN_SHORTCUTS: readonly { id: string; label: string; desc: string }[] = [
  { id: 'polish', label: '润色风格与 Prompt', desc: '主风格、随机子风格池、润色模板与按群覆盖' },
  { id: 'orange-settings', label: '橘波特人设与按群提示词', desc: '聊天/任务人设、项目列表、按会话扩展提示词' },
  { id: 'stickers', label: '表情分类与提示词', desc: '表情类型表、Agent 表情提示词与视觉分类 Prompt' },
  { id: 'chats', label: '群配置（监听说明与插话规矩）', desc: '按群配置 watchTopics / watchNote / replyPolicy' },
]

/** The prompts tab. */
export function Prompts(): ReactNode {
  const { state, navigate, toast } = usePage()
  const [data, setData] = useState<ImPanelPromptsState | undefined>()
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | undefined>()

  // System prompt editor drafts
  const [sysTab, setSysTab] = useState<SystemSubTab>('prefix')
  const [prefixText, setPrefixText] = useState('')
  const [prefixCustomized, setPrefixCustomized] = useState(false)
  const [suffixText, setSuffixText] = useState('')
  const [suffixCustomized, setSuffixCustomized] = useState(false)
  const [extraText, setExtraText] = useState('')

  // Dispatch prompt editor drafts
  const [dispTab, setDispTab] = useState<DispatchSubTab>('main')
  const [dispDraft, setDispDraft] = useState<Record<DispatchSubTab, string>>({
    main: '',
    worker: '',
    chronicleCompact: '',
    chronicleQuery: '',
  })

  // Section override modal & reset confirms
  const [editingSection, setEditingSection] = useState<{ section: ImPanelSystemSection; text: string } | undefined>()
  const [confirmReset, setConfirmReset] = useState<'system' | 'dispatch' | undefined>()

  const syncFrom = useCallback((next: ImPanelPromptsState) => {
    setData(next)
    setPrefixCustomized(next.system.personaPrefix.saved !== null)
    setPrefixText(next.system.personaPrefix.saved ?? next.system.personaPrefix.seed)
    setSuffixCustomized(next.system.personaSuffix.saved !== null)
    setSuffixText(next.system.personaSuffix.saved ?? next.system.personaSuffix.seed)
    setExtraText(next.system.extraPrompt)
    if (next.dispatch !== undefined) {
      setDispDraft({
        main: next.dispatch.saved?.main ?? '',
        worker: next.dispatch.saved?.worker ?? '',
        chronicleCompact: next.dispatch.saved?.chronicleCompact ?? '',
        chronicleQuery: next.dispatch.saved?.chronicleQuery ?? '',
      })
    }
  }, [])

  const load = useCallback(async () => {
    setLoading(true)
    setError(undefined)
    try {
      syncFrom(await readPrompts())
    } catch (err: unknown) {
      const msg = reason(err)
      setError(msg)
      toast(msg)
    } finally {
      setLoading(false)
    }
  }, [syncFrom, toast])

  useEffect(() => { void load() }, [load])

  const saveSystem = async () => {
    if (data === undefined) return
    setSaving(true)
    try {
      const res = await sendPromptCommand({
        action: 'save-system',
        personaPrefix: prefixCustomized ? prefixText : null,
        personaSuffix: suffixCustomized ? suffixText : null,
        extraPrompt: extraText.trim() ? extraText : null,
      })
      toast(res.text)
      if (res.state !== undefined) syncFrom(res.state)
      else await load()
    } catch (err: unknown) {
      toast(reason(err))
    } finally {
      setSaving(false)
    }
  }

  const saveDispatch = async () => {
    setSaving(true)
    try {
      const res = await sendPromptCommand({
        action: 'save-dispatch',
        main: dispDraft.main.trim() ? dispDraft.main : null,
        worker: dispDraft.worker.trim() ? dispDraft.worker : null,
        chronicleCompact: dispDraft.chronicleCompact.trim() ? dispDraft.chronicleCompact : null,
        chronicleQuery: dispDraft.chronicleQuery.trim() ? dispDraft.chronicleQuery : null,
      })
      toast(res.text)
      if (res.state !== undefined) syncFrom(res.state)
      else await load()
    } catch (err: unknown) {
      toast(reason(err))
    } finally {
      setSaving(false)
    }
  }

  const saveSectionOverride = async (name: string, value: string | null) => {
    setSaving(true)
    try {
      const res = await sendPromptCommand({
        action: 'save-system',
        sectionOverrides: { [name]: value },
      })
      toast(res.text)
      if (res.state !== undefined) syncFrom(res.state)
      else await load()
    } catch (err: unknown) {
      toast(reason(err))
    } finally {
      setSaving(false)
    }
  }

  const doReset = async () => {
    const kind = confirmReset
    setConfirmReset(undefined)
    if (kind === undefined) return
    setSaving(true)
    try {
      const res = await sendPromptCommand({ action: kind === 'system' ? 'reset-system' : 'reset-dispatch' })
      toast(res.text)
      if (res.state !== undefined) syncFrom(res.state)
      else await load()
    } catch (err: unknown) {
      toast(reason(err))
    } finally {
      setSaving(false)
    }
  }

  const mountedTabIds = new Set(state.tabs.map(t => t.id))
  const availableShortcuts = PLUGIN_SHORTCUTS.filter(item => item.id === 'chats' || mountedTabIds.has(item.id))

  if (error !== undefined && data === undefined) {
    return (
      <div className="im-error">
        <span>{error}</span>
        <Button size="sm" variant="outline" onClick={() => { void load() }}>重试</Button>
      </div>
    )
  }

  if (data === undefined) return <p className="im-empty">{loading ? '正在加载提示词配置…' : '暂无数据'}</p>

  const otherSections = data.system.sections.filter(s => s.name !== PREFIX_SECTION && s.name !== SUFFIX_SECTION)
  const hasSystemOverrides = data.system.personaPrefix.saved !== null
    || data.system.personaSuffix.saved !== null
    || data.system.extraPrompt.trim() !== ''
    || Object.keys(data.system.sectionOverrides).length > 0
  const disp = data.dispatch
  const activeDispMeta = DISPATCH_TABS.find(t => t.id === dispTab)!
  const activeDispSaved = dispDraft[dispTab]
  const activeDispSeed = dispTab === 'main' ? disp?.seed.main : dispTab === 'worker' ? disp?.seed.worker : undefined
  const activeDispDefault = activeDispSeed ?? disp?.builtin[dispTab] ?? ''

  return (
    <div className="im-stack">
      <div className="im-toolbar" style={{ justifyContent: 'space-between' }}>
        <div className="im-chips">
          <span className="im-muted">其他提示词入口：</span>
          {availableShortcuts.map(item => (
            <button
              type="button"
              key={item.id}
              className="im-chip im-chip-btn"
              title={item.desc}
              onClick={() => navigate(item.id)}
            >
              <span>{`${item.label} →`}</span>
            </button>
          ))}
        </div>
        <Button size="sm" variant="ghost" icon={<IconRefreshOutlineRegular size={14} />} disabled={loading} onClick={() => { void load() }}>
          刷新
        </Button>
      </div>

      {data.system.available ? (
        <Card
          title="部署系统提示词（System Prompt）"
          hint={data.system.persistent
            ? '覆盖 cordis.patch.yml 中的基础前缀/后缀或追加全局指令；保存后下一轮对话生效，重启保留'
            : '当前未挂载 storageDomain，修改仅在本次运行内存中生效'}
          actions={(
            <>
              {hasSystemOverrides ? (
                <Button size="sm" variant="ghost" disabled={saving} onClick={() => setConfirmReset('system')}>
                  恢复全部默认
                </Button>
              ) : null}
              <Button size="sm" variant="primary" disabled={saving} onClick={() => { void saveSystem() }}>
                {saving ? '保存中…' : '保存系统提示词'}
              </Button>
            </>
          )}
          padded
        >
          <div className="im-toolbar" style={{ justifyContent: 'space-between' }}>
            <div className="im-filter-tabs">
              <button type="button" className="im-filter-tab" data-on={String(sysTab === 'prefix')} onClick={() => setSysTab('prefix')}>
                <span>基础前缀（personaPrefix）</span>
                <Tag tone={prefixCustomized ? 'info' : 'quiet'}>{prefixCustomized ? '自定义' : '部署默认'}</Tag>
              </button>
              <button type="button" className="im-filter-tab" data-on={String(sysTab === 'suffix')} onClick={() => setSysTab('suffix')}>
                <span>全局后缀（personaSuffix）</span>
                <Tag tone={suffixCustomized ? 'info' : 'quiet'}>{suffixCustomized ? '自定义' : '部署默认'}</Tag>
              </button>
              <button type="button" className="im-filter-tab" data-on={String(sysTab === 'extra')} onClick={() => setSysTab('extra')}>
                <span>全局附加提示词</span>
                <Tag tone={extraText.trim() ? 'info' : 'quiet'}>{extraText.trim() ? '已配置' : '空'}</Tag>
              </button>
            </div>
            {sysTab !== 'extra' && data.system.variables.length > 0 ? (
              <div className="im-chips">
                <span className="im-muted">支持变量：</span>
                {data.system.variables.map(v => <span key={v} className="im-code">{`{{${v}}}`}</span>)}
              </div>
            ) : null}
          </div>

          {sysTab === 'prefix' ? (
            <div className="im-field">
              <div className="im-field-label">
                <span>{`deployment:persona-prefix（${prefixText.length} 字）`}</span>
                <div className="im-row-actions">
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setPrefixText(data.system.personaPrefix.seed)
                      setPrefixCustomized(false)
                    }}
                  >
                    还原为部署默认
                  </Button>
                </div>
              </div>
              <textarea
                className="im-textarea im-textarea-mono"
                style={{ minHeight: 220 }}
                value={prefixText}
                placeholder="输入部署级基础系统提示词…"
                onChange={(e) => {
                  setPrefixText(e.target.value)
                  setPrefixCustomized(true)
                }}
              />
            </div>
          ) : sysTab === 'suffix' ? (
            <div className="im-field">
              <div className="im-field-label">
                <span>{`deployment:persona-suffix（${suffixText.length} 字）`}</span>
                <div className="im-row-actions">
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setSuffixText(data.system.personaSuffix.seed)
                      setSuffixCustomized(false)
                    }}
                  >
                    还原为部署默认
                  </Button>
                </div>
              </div>
              <textarea
                className="im-textarea im-textarea-mono"
                style={{ minHeight: 160 }}
                value={suffixText}
                placeholder="留空则跟随部署默认后缀…"
                onChange={(e) => {
                  setSuffixText(e.target.value)
                  setSuffixCustomized(true)
                }}
              />
            </div>
          ) : (
            <div className="im-field">
              <div className="im-field-label">
                <span>{`im-panel:custom-prompt（追加在系统提示词末尾，不做 {{var}} 插值，${extraText.length} 字）`}</span>
                {extraText ? (
                  <Button size="sm" variant="ghost" onClick={() => setExtraText('')}>清空</Button>
                ) : null}
              </div>
              <textarea
                className="im-textarea im-textarea-mono"
                style={{ minHeight: 160 }}
                value={extraText}
                placeholder="输入想临时或长期附加给所有会话的额外系统指令…"
                onChange={e => setExtraText(e.target.value)}
              />
            </div>
          )}
        </Card>
      ) : null}

      {disp !== undefined ? (
        <Card
          title="调度与跨群日志提示词（dsh-im-dispatch）"
          hint="留空则使用部署配置或插件内置提示词；填入自定义内容后保存，下一轮唤醒或日志压缩即生效"
          actions={(
            <>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setDispDraft({ ...dispDraft, [dispTab]: activeDispDefault })}
              >
                填入当前默认文本
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setDispDraft({ ...dispDraft, [dispTab]: '' })}
              >
                清空（用默认）
              </Button>
              {disp.saved !== null ? (
                <Button size="sm" variant="ghost" disabled={saving} onClick={() => setConfirmReset('dispatch')}>
                  恢复全部默认
                </Button>
              ) : null}
              <Button size="sm" variant="primary" disabled={saving} onClick={() => { void saveDispatch() }}>
                {saving ? '保存中…' : '保存调度提示词'}
              </Button>
            </>
          )}
          padded
        >
          <div className="im-toolbar" style={{ justifyContent: 'space-between' }}>
            <div className="im-filter-tabs">
              {DISPATCH_TABS.map(tab => (
                <button
                  type="button"
                  key={tab.id}
                  className="im-filter-tab"
                  data-on={String(dispTab === tab.id)}
                  onClick={() => setDispTab(tab.id)}
                >
                  <span>{tab.label}</span>
                  <Tag tone={dispDraft[tab.id].trim() ? 'info' : 'quiet'}>
                    {dispDraft[tab.id].trim() ? '自定义' : '默认'}
                  </Tag>
                </button>
              ))}
            </div>
            <span className="im-muted">
              {activeDispSaved.trim()
                ? `自定义（${activeDispSaved.length} 字）`
                : `生效默认（${activeDispDefault.length} 字）`}
            </span>
          </div>

          <p className="im-note">{activeDispMeta.hint}</p>

          <textarea
            className="im-textarea im-textarea-mono"
            style={{ minHeight: 260 }}
            value={activeDispSaved}
            placeholder={activeDispDefault}
            onChange={e => setDispDraft({ ...dispDraft, [dispTab]: e.target.value })}
          />

          {(disp.extensions.router.length > 0 || disp.extensions.worker.length > 0) ? (
            <details className="im-details">
              <summary>
                {`查看其他插件追加的调度提示词（Router ${disp.extensions.router.length} 段 · Worker ${disp.extensions.worker.length} 段）`}
              </summary>
              <div className="im-details-body">
                {disp.extensions.router.map((txt, i) => (
                  <div key={`r-${i}`} className="im-field">
                    <span className="im-field-label">{`Router 追加 #${i + 1}`}</span>
                    <pre className="im-code-block">{txt}</pre>
                  </div>
                ))}
                {disp.extensions.worker.map((txt, i) => (
                  <div key={`w-${i}`} className="im-field">
                    <span className="im-field-label">{`Worker 追加 #${i + 1}`}</span>
                    <pre className="im-code-block">{txt}</pre>
                  </div>
                ))}
              </div>
            </details>
          ) : null}
        </Card>
      ) : null}

      {data.system.available && otherSections.length > 0 ? (
        <Card
          title={`已注册的系统提示词段落（${otherSections.length}）`}
          hint="展示所有已注册到 systemPrompt 的段落（含工具指南、卡片、表情等）；可展开查看或按段落覆盖"
        >
          <div className="im-list">
            {otherSections.map(section => (
              <div className="im-list-row" key={section.name}>
                <div className="im-row-main">
                  <div className="im-row-top">
                    <span className="im-code">{section.name}</span>
                    <span className="im-muted im-mono">{`order ${section.order}`}</span>
                    <Tag tone={section.overridden ? 'info' : 'quiet'}>{section.overridden ? '已覆盖' : '默认'}</Tag>
                    <span className="im-muted">
                      {section.effectiveText.trim()
                        ? `${section.effectiveText.length} 字`
                        : '（按会话动态生成）'}
                    </span>
                  </div>
                  {section.effectiveText.trim() ? (
                    <details className="im-details">
                      <summary>展开查看内容</summary>
                      <div className="im-details-body">
                        <pre className="im-code-block">{section.effectiveText}</pre>
                      </div>
                    </details>
                  ) : null}
                </div>
                <div className="im-row-side">
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => setEditingSection({ section, text: section.effectiveText })}
                  >
                    {section.overridden ? '编辑覆盖' : '自定义覆盖'}
                  </Button>
                  {section.overridden ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={saving}
                      onClick={() => { void saveSectionOverride(section.name, null) }}
                    >
                      恢复默认
                    </Button>
                  ) : null}
                </div>
              </div>
            ))}
          </div>
        </Card>
      ) : null}

      <Modal
        open={editingSection !== undefined}
        onClose={() => setEditingSection(undefined)}
        className="im-modal"
        title={editingSection ? `覆盖系统提示词段 · ${editingSection.section.name}` : ''}
        description={editingSection ? `order ${editingSection.section.order}；清空并保存可恢复插件默认内容` : undefined}
        closeLabel="关闭"
        footer={(
          <div className="im-row-actions">
            <Button size="sm" variant="ghost" onClick={() => setEditingSection(undefined)}>取消</Button>
            {editingSection?.section.seedText ? (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setEditingSection(prev => (prev ? { ...prev, text: prev.section.seedText } : prev))}
              >
                填入默认
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="primary"
              disabled={saving}
              onClick={() => {
                if (!editingSection) return
                const target = editingSection
                setEditingSection(undefined)
                void saveSectionOverride(target.section.name, target.text.trim() ? target.text : null)
              }}
            >
              保存覆盖
            </Button>
          </div>
        )}
      >
        {editingSection ? (
          <div className="im-field">
            <span className="im-field-label">自定义文本（留空恢复默认）</span>
            <textarea
              className="im-textarea im-textarea-mono"
              style={{ minHeight: 240 }}
              value={editingSection.text}
              placeholder={editingSection.section.seedText || '输入替换文本…'}
              onChange={e => setEditingSection({ ...editingSection, text: e.target.value })}
            />
          </div>
        ) : null}
      </Modal>

      <Modal
        open={confirmReset !== undefined}
        onClose={() => setConfirmReset(undefined)}
        title={confirmReset === 'system' ? '恢复部署默认系统提示词？' : '恢复调度默认提示词？'}
        tone="warning"
        description={confirmReset === 'system'
          ? '将清除面板中保存的 personaPrefix、personaSuffix、全局附加提示词以及所有段落覆盖。'
          : '将清除面板中保存的群路由 Router、任务 Worker 与跨群日志 Prompt 覆盖。'}
        closeLabel="关闭"
        footer={(
          <div className="im-row-actions">
            <Button size="sm" variant="ghost" onClick={() => setConfirmReset(undefined)}>取消</Button>
            <Button size="sm" variant="primary" onClick={() => { void doReset() }}>确认恢复</Button>
          </div>
        )}
      />
    </div>
  )
}
