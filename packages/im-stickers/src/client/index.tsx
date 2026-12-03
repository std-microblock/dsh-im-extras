/**
 * Browser half of `dsh-im-stickers`: the panel's 表情库 tab — library management (filter, search, weights,
 * upload, collecting chat pictures, classification progress, batch edits, lightbox) and settings editor
 * (auto-sticker config, categories/types, Agent & vision classifier prompt templates, classifier model).
 */
import {
  Button, IconLikeOutlineRegular, IconPlusOutlineRegular, IconRefreshOutlineRegular, IconSearchOutlineRegular,
  IconTrashOutlineRegular, IconUploadOutlineRegular, Input, Modal, Switch, Tag,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ClientContext, PanelClient, TabProps } from './panel.ts'

interface Sticker {
  id: number
  source: 'upload' | 'chat'
  origin?: { chat: string; seq: number; index: number }
  title: string
  desc: string
  tags: string[]
  weight: number
  enabled: boolean
  format: 'static' | 'animated'
  width: number
  height: number
  size: number
  thumb: string
  uses: number
  lastUsed: number
  error: string
}
interface StickerType { id: string; name: string; desc: string }
interface Stats { total: number; enabled: number; undescribed: number; untagged: number; failed: number; byTag: Record<string, number> }
interface Job { kind: string; total: number; done: number; failed: number; running: boolean; current: string; errors: string[] }
interface Listing { items: Sticker[]; total: number; stats: Stats; types: StickerType[]; job: Job | null }
interface Auto { enabled: boolean; percent: number; gapMs: number; tag: string }
interface ClassifyCfg {
  enabled: boolean
  provider?: string
  model?: string
  reasoningEffort?: string
  maxTokens: number
  timeoutMs: number
  concurrency: number
}
interface StickersConfig {
  types: StickerType[]
  minWeight: number
  auto: Auto
  classify: ClassifyCfg
  prompt: boolean
  stickerPrompt?: string
  classifyPrompt?: string
}
interface SettingsView {
  effective: StickersConfig
  seed: StickersConfig
  saved: Record<string, unknown> | null
  builtin: {
    types: StickerType[]
    stickerPrompt: string
    classifyPrompt: string
  }
}
interface Result { ok: boolean; text: string; settings?: SettingsView }

const PAGE = 60
const UNTAGGED = '__untagged'

function shortChat(chat: string, name?: string): string {
  if (name && name.trim()) return name.trim()
  const bar = chat.indexOf('|')
  const local = bar === -1 ? chat : chat.slice(bar + 1)
  const colon = local.indexOf(':')
  if (colon !== -1 && colon < 12) {
    const rest = local.slice(colon + 1)
    return rest.length > 14 ? `${local.slice(0, colon + 1)}${rest.slice(0, 6)}…${rest.slice(-4)}` : local
  }
  return local.length > 18 ? `${local.slice(0, 8)}…${local.slice(-5)}` : local
}

interface SettingsDraft {
  autoEnabled: boolean
  autoPercent: number
  autoGapSec: number
  autoTag: string
  minWeight: number
  types: StickerType[]
  prompt: boolean
  stickerPrompt: string
  classifyPrompt: string
  classifyEnabled: boolean
  classifyProvider: string
  classifyModel: string
  classifyReasoningEffort: string
  classifyConcurrency: number
  classifyMaxTokens: number
  classifyTimeoutSec: number
}

function toDraft(cfg: StickersConfig): SettingsDraft {
  return {
    autoEnabled: cfg.auto.enabled,
    autoPercent: cfg.auto.percent,
    autoGapSec: Math.round((cfg.auto.gapMs / 1000) * 10) / 10,
    autoTag: cfg.auto.tag,
    minWeight: cfg.minWeight,
    types: cfg.types.map(t => ({ ...t })),
    prompt: cfg.prompt,
    stickerPrompt: cfg.stickerPrompt ?? '',
    classifyPrompt: cfg.classifyPrompt ?? '',
    classifyEnabled: cfg.classify.enabled,
    classifyProvider: cfg.classify.provider ?? '',
    classifyModel: cfg.classify.model ?? '',
    classifyReasoningEffort: cfg.classify.reasoningEffort ?? '',
    classifyConcurrency: cfg.classify.concurrency,
    classifyMaxTokens: cfg.classify.maxTokens,
    classifyTimeoutSec: Math.round(cfg.classify.timeoutMs / 1000),
  }
}

function StickerSettingsView({
  read, command, toast, onSaved,
}: {
  read: TabProps['read']
  command: TabProps['command']
  toast: TabProps['toast']
  onSaved: () => void
}) {
  const [view, setView] = useState<SettingsView | undefined>()
  const [draft, setDraft] = useState<SettingsDraft | undefined>()
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | undefined>()
  const [promptKind, setPromptKind] = useState<'sticker' | 'classify'>('sticker')
  const [resetDialog, setResetDialog] = useState(false)

  const load = useCallback(() => {
    setError(undefined)
    void read<SettingsView>('settings').then((data) => {
      setView(data)
      setDraft(toDraft(data.effective))
      setDirty(false)
    }, (err) => {
      const msg = String((err as Error).message ?? err)
      setError(msg)
      toast(msg)
    })
  }, [read, toast])

  useEffect(() => { load() }, [load])

  const patchDraft = <K extends keyof SettingsDraft>(key: K, value: SettingsDraft[K]) => {
    setDraft(current => (current ? { ...current, [key]: value } : current))
    setDirty(true)
  }

  const updateType = (index: number, field: keyof StickerType, value: string) => {
    setDraft((current) => {
      if (!current) return current
      const next = current.types.map((t, i) => (i === index ? { ...t, [field]: value } : t))
      return { ...current, types: next }
    })
    setDirty(true)
  }

  const addType = () => {
    setDraft(current => (current ? { ...current, types: [...current.types, { id: '', name: '', desc: '' }] } : current))
    setDirty(true)
  }

  const removeType = (index: number) => {
    setDraft(current => (current ? { ...current, types: current.types.filter((_, i) => i !== index) } : current))
    setDirty(true)
  }

  const save = async () => {
    if (!draft) return
    const cleanedTypes = draft.types
      .map(t => ({ id: t.id.trim(), name: t.name.trim(), desc: t.desc.trim() }))
      .filter(t => t.id !== '' || t.name !== '' || t.desc !== '')
    for (const t of cleanedTypes) {
      if (!t.id || !t.name) {
        toast('每个表情分类都必须填写 id 和名称')
        return
      }
    }
    const ids = new Set<string>()
    for (const t of cleanedTypes) {
      if (ids.has(t.id)) {
        toast(`表情分类 id「${t.id}」重复`)
        return
      }
      ids.add(t.id)
    }
    if (cleanedTypes.length === 0) {
      toast('请至少保留一个表情分类')
      return
    }
    setSaving(true)
    try {
      const res = await command<Result>({
        action: 'save-settings',
        patch: {
          types: cleanedTypes,
          minWeight: Math.max(0, Math.min(100, Math.floor(Number(draft.minWeight) || 0))),
          auto: {
            enabled: draft.autoEnabled,
            percent: Math.max(0, Math.min(100, Number(draft.autoPercent) || 0)),
            gapMs: Math.max(1000, Math.round((Number(draft.autoGapSec) || 7) * 1000)),
            tag: draft.autoTag.trim(),
          },
          classify: {
            enabled: draft.classifyEnabled,
            provider: draft.classifyProvider.trim(),
            model: draft.classifyModel.trim(),
            reasoningEffort: draft.classifyReasoningEffort.trim(),
            concurrency: Math.max(1, Math.min(8, Math.floor(Number(draft.classifyConcurrency) || 3))),
            maxTokens: Math.max(1, Math.floor(Number(draft.classifyMaxTokens) || 3000)),
            timeoutMs: Math.max(1000, Math.round((Number(draft.classifyTimeoutSec) || 180) * 1000)),
          },
          prompt: draft.prompt,
          stickerPrompt: draft.stickerPrompt,
          classifyPrompt: draft.classifyPrompt,
        },
      })
      toast(res.text)
      if (res.settings) {
        setView(res.settings)
        setDraft(toDraft(res.settings.effective))
        setDirty(false)
      } else {
        load()
      }
      onSaved()
    } catch (err) {
      toast(String((err as Error).message ?? err))
    } finally {
      setSaving(false)
    }
  }

  const resetAll = async () => {
    setResetDialog(false)
    setSaving(true)
    try {
      const res = await command<Result>({ action: 'reset-settings' })
      toast(res.text)
      if (res.settings) {
        setView(res.settings)
        setDraft(toDraft(res.settings.effective))
        setDirty(false)
      } else {
        load()
      }
      onSaved()
    } catch (err) {
      toast(String((err as Error).message ?? err))
    } finally {
      setSaving(false)
    }
  }

  if (error && !draft) {
    return (
      <div className="im-error">
        <span>{error}</span>
        <Button size="sm" variant="outline" onClick={load}>重试</Button>
      </div>
    )
  }

  if (!view || !draft) return <p className="im-empty">正在加载表情设置…</p>

  const activeTemplate = promptKind === 'sticker' ? draft.stickerPrompt : draft.classifyPrompt
  const activeBuiltin = promptKind === 'sticker' ? view.builtin.stickerPrompt : view.builtin.classifyPrompt
  const placeholders = promptKind === 'sticker'
    ? [
        { token: '{{types}}', label: '分类列表' },
        { token: '{{count}}', label: '启用数量' },
        { token: '{{search}}', label: '搜索工具提示' },
        { token: '{{collect}}', label: '收藏工具提示' },
      ]
    : [{ token: '{{types}}', label: '分类列表' }]

  const insertPlaceholder = (token: string) => {
    const key = promptKind === 'sticker' ? 'stickerPrompt' : 'classifyPrompt'
    const base = draft[key] || activeBuiltin
    patchDraft(key, base.endsWith('\n') || base === '' ? `${base}${token}` : `${base} ${token}`)
  }

  return (
    <div className="im-stack">
      <section className="im-card im-card-pad">
        <div className="im-row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
          <div className="im-row" style={{ gap: 8, flexWrap: 'wrap' }}>
            <Tag tone={view.saved ? 'info' : 'neutral'}>{view.saved ? '已启用面板覆盖' : '使用部署默认配置'}</Tag>
            {dirty ? <Tag tone="warning">有未保存修改</Tag> : null}
            <span className="im-muted">修改保存后即时生效，无需重启服务。</span>
          </div>
          <div className="im-row-actions">
            <Button size="sm" variant="primary" disabled={saving || !dirty} onClick={() => { void save() }}>
              {saving ? '保存中…' : '保存设置'}
            </Button>
            {dirty ? (
              <Button size="sm" variant="ghost" disabled={saving} onClick={() => { setDraft(toDraft(view.effective)); setDirty(false) }}>
                放弃修改
              </Button>
            ) : null}
            <Button size="sm" variant="outline" disabled={saving || !view.saved} onClick={() => setResetDialog(true)}>
              恢复部署默认
            </Button>
            <Button size="sm" variant="ghost" icon={<IconRefreshOutlineRegular size={14} />} onClick={load}>刷新</Button>
          </div>
        </div>
      </section>

      <section className="im-card">
        <div className="im-card-head">
          <div className="im-card-head-text">
            <h3 className="im-card-title">自动补表情与抽取策略</h3>
            <p className="im-card-hint">机器人说完一段话安静几秒后，按概率自动跟一张表情；按群覆盖可在「表情管理」顶部配置。</p>
          </div>
          <label className="im-switch-row">
            <Switch label="全局自动补表情" checked={draft.autoEnabled} onChange={v => patchDraft('autoEnabled', v)} />
            <span>{draft.autoEnabled ? '已开启' : '已关闭'}</span>
          </label>
        </div>
        <div className="im-card-body">
          <div className="im-form-row">
            <label className="im-field">
              <span className="im-field-label">安静触发间隔（秒）</span>
              <input
                type="number"
                className="im-number"
                style={{ width: '100%' }}
                min={1}
                step={0.5}
                value={draft.autoGapSec}
                onChange={e => patchDraft('autoGapSec', Number(e.target.value))}
              />
              <span className="im-field-hint">最后一条消息后安静多久算“说完”</span>
            </label>
            <label className="im-field">
              <span className="im-field-label">全局触发概率（0–100%）</span>
              <input
                type="number"
                className="im-number"
                style={{ width: '100%' }}
                min={0}
                max={100}
                value={draft.autoPercent}
                onChange={e => patchDraft('autoPercent', Number(e.target.value))}
              />
              <span className="im-field-hint">平台规则（如 QQ 默认更低）与按群覆盖优先</span>
            </label>
            <label className="im-field">
              <span className="im-field-label">自动抽选类型</span>
              <select className="im-select" value={draft.autoTag} onChange={e => patchDraft('autoTag', e.target.value)}>
                <option value="">不限类型（全部启用表情）</option>
                {draft.types.filter(t => t.id.trim()).map(t => (
                  <option key={t.id} value={t.id}>{`${t.name || t.id}（${t.id}）`}</option>
                ))}
              </select>
              <span className="im-field-hint">通常选 general（通用）避免跑偏</span>
            </label>
            <label className="im-field">
              <span className="im-field-label">最低抽取权重（0–100）</span>
              <input
                type="number"
                className="im-number"
                style={{ width: '100%' }}
                min={0}
                max={100}
                value={draft.minWeight}
                onChange={e => patchDraft('minWeight', Number(e.target.value))}
              />
              <span className="im-field-hint">权重低于此值的表情不会被随机选中</span>
            </label>
          </div>
        </div>
      </section>

      <section className="im-card">
        <div className="im-card-head">
          <div className="im-card-head-text">
            <h3 className="im-card-title">表情分类与语义描述（types）</h3>
            <p className="im-card-hint">会同时注入 Agent 的表情提示词（指导发什么图）和视觉分类器提示词（指导新图打什么标签）。</p>
          </div>
          <div className="im-row-actions">
            <Button size="sm" variant="outline" icon={<IconPlusOutlineRegular size={14} />} onClick={addType}>添加类型</Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => patchDraft('types', view.seed.types.map(t => ({ ...t })))}
            >
              还原部署类型
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => patchDraft('types', view.builtin.types.map(t => ({ ...t })))}
            >
              还原内置类型
            </Button>
          </div>
        </div>
        <div className="im-card-body">
          <div className="im-stack" style={{ gap: 8 }}>
            {draft.types.map((t, index) => (
              <div key={index} className="im-row" style={{ gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <Input
                  placeholder="id（如 happy）"
                  value={t.id}
                  onChange={e => updateType(index, 'id', e.target.value)}
                  style={{ width: 130 }}
                />
                <Input
                  placeholder="名称（如 开心）"
                  value={t.name}
                  onChange={e => updateType(index, 'name', e.target.value)}
                  style={{ width: 120 }}
                />
                <Input
                  placeholder="描述：什么时候发 / 表达什么情绪"
                  value={t.desc}
                  onChange={e => updateType(index, 'desc', e.target.value)}
                  style={{ flex: 1, minWidth: 200 }}
                />
                <Button
                  size="sm"
                  variant="ghost"
                  icon={<IconTrashOutlineRegular size={14} />}
                  onClick={() => removeType(index)}
                  title="删除分类"
                />
              </div>
            ))}
            {draft.types.length === 0 ? <p className="im-muted">还没有分类，点击右上角「添加类型」。</p> : null}
          </div>
        </div>
      </section>

      <section className="im-card">
        <div className="im-card-head">
          <div className="im-card-head-text">
            <h3 className="im-card-title">表情提示词模板</h3>
            <p className="im-card-hint">留空即使用内置默认模板；填写后将覆盖内置模板，支持占位符动态替换。</p>
          </div>
          <label className="im-switch-row">
            <Switch label="注入表情系统提示词" checked={draft.prompt} onChange={v => patchDraft('prompt', v)} />
            <span>{draft.prompt ? '已注入系统提示词' : '不注入系统提示词'}</span>
          </label>
        </div>
        <div className="im-card-body">
          <div className="im-stack" style={{ gap: 10 }}>
            <div className="im-row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
              <div className="im-filter-tabs">
                <button
                  type="button"
                  className="im-filter-tab"
                  data-on={String(promptKind === 'sticker')}
                  onClick={() => setPromptKind('sticker')}
                >
                  Agent 表情提示词{draft.stickerPrompt.trim() ? ' · 已自定义' : ''}
                </button>
                <button
                  type="button"
                  className="im-filter-tab"
                  data-on={String(promptKind === 'classify')}
                  onClick={() => setPromptKind('classify')}
                >
                  视觉分类器提示词{draft.classifyPrompt.trim() ? ' · 已自定义' : ''}
                </button>
              </div>
              <div className="im-row-actions">
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => patchDraft(promptKind === 'sticker' ? 'stickerPrompt' : 'classifyPrompt', activeBuiltin)}
                >
                  填入内置模板
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={!activeTemplate.trim()}
                  onClick={() => patchDraft(promptKind === 'sticker' ? 'stickerPrompt' : 'classifyPrompt', '')}
                >
                  清空（用内置）
                </Button>
              </div>
            </div>

            <div className="im-chips">
              <span className="im-field-hint" style={{ alignSelf: 'center' }}>可用占位符（点击追加）：</span>
              {placeholders.map(p => (
                <button
                  key={p.token}
                  type="button"
                  className="im-chip im-chip-btn"
                  onClick={() => insertPlaceholder(p.token)}
                  title={`追加 ${p.token}`}
                >
                  <code className="im-code">{p.token}</code>
                  <span className="im-muted">{p.label}</span>
                </button>
              ))}
            </div>

            <textarea
              className="im-textarea im-textarea-mono"
              rows={11}
              placeholder={`留空使用内置模板：\n${activeBuiltin}`}
              value={activeTemplate}
              onChange={e => patchDraft(promptKind === 'sticker' ? 'stickerPrompt' : 'classifyPrompt', e.target.value)}
            />
          </div>
        </div>
      </section>

      <details className="im-details">
        <summary>视觉分类器模型与高级参数</summary>
        <div className="im-details-body im-form">
          <div className="im-row" style={{ justifyContent: 'space-between' }}>
            <span className="im-field-hint">新上传或群聊收藏的表情会自动调用视觉模型生成描述和标签。</span>
            <label className="im-switch-row">
              <Switch label="自动视觉分类" checked={draft.classifyEnabled} onChange={v => patchDraft('classifyEnabled', v)} />
              <span>{draft.classifyEnabled ? '自动分类开启' : '自动分类关闭'}</span>
            </label>
          </div>
          <div className="im-form-row">
            <label className="im-field">
              <span className="im-field-label">Provider</span>
              <Input
                placeholder="如 openrouter / openai"
                value={draft.classifyProvider}
                onChange={e => patchDraft('classifyProvider', e.target.value)}
              />
            </label>
            <label className="im-field">
              <span className="im-field-label">视觉模型 ID</span>
              <Input
                placeholder="如 google/gemini-2.5-flash"
                value={draft.classifyModel}
                onChange={e => patchDraft('classifyModel', e.target.value)}
              />
            </label>
            <label className="im-field">
              <span className="im-field-label">Reasoning Effort（可选）</span>
              <Input
                placeholder="留空默认，如 low / minimal"
                value={draft.classifyReasoningEffort}
                onChange={e => patchDraft('classifyReasoningEffort', e.target.value)}
              />
            </label>
          </div>
          <div className="im-form-row">
            <label className="im-field">
              <span className="im-field-label">并发数（1–8）</span>
              <input
                type="number"
                className="im-number"
                style={{ width: '100%' }}
                min={1}
                max={8}
                value={draft.classifyConcurrency}
                onChange={e => patchDraft('classifyConcurrency', Number(e.target.value))}
              />
            </label>
            <label className="im-field">
              <span className="im-field-label">Max Tokens</span>
              <input
                type="number"
                className="im-number"
                style={{ width: '100%' }}
                min={100}
                value={draft.classifyMaxTokens}
                onChange={e => patchDraft('classifyMaxTokens', Number(e.target.value))}
              />
            </label>
            <label className="im-field">
              <span className="im-field-label">单张超时（秒）</span>
              <input
                type="number"
                className="im-number"
                style={{ width: '100%' }}
                min={5}
                value={draft.classifyTimeoutSec}
                onChange={e => patchDraft('classifyTimeoutSec', Number(e.target.value))}
              />
            </label>
          </div>
        </div>
      </details>

      <Modal
        open={resetDialog}
        onClose={() => setResetDialog(false)}
        title="恢复表情库为部署默认设置？"
        tone="warning"
        description="将清除面板中保存的自动补表情、分类列表、提示词模板及视觉模型覆盖，回到 cordis.yml 中的配置。"
        closeLabel="关闭"
        footer={(
          <div className="im-row-actions">
            <Button size="sm" variant="ghost" onClick={() => setResetDialog(false)}>取消</Button>
            <Button size="sm" variant="primary" onClick={() => { void resetAll() }}>确认恢复</Button>
          </div>
        )}
      />
    </div>
  )
}

function StickersTab({ read, command, upload, url, toast, chats }: TabProps) {
  const [subtab, setSubtab] = useState<'library' | 'settings'>('library')
  const [listing, setListing] = useState<Listing | undefined>()
  const [searchInput, setSearchInput] = useState('')
  const [query, setQuery] = useState('')
  const [tags, setTags] = useState<string[]>([])
  const [enabled, setEnabled] = useState<'' | 'true' | 'false'>('')
  const [order, setOrder] = useState('weight')
  const [offset, setOffset] = useState(0)
  const [selected, setSelected] = useState<Set<number>>(new Set())
  const [editing, setEditing] = useState<number | undefined>()
  const [previewItem, setPreviewItem] = useState<Sticker | undefined>()
  const [weightDialog, setWeightDialog] = useState(false)
  const [batchWeight, setBatchWeight] = useState('50')
  const [deleteDialog, setDeleteDialog] = useState(false)
  const [chat, setChat] = useState('')
  const [media, setMedia] = useState('')
  const [auto, setAuto] = useState<Auto | undefined>()
  const [version, setVersion] = useState(0)
  const [error, setError] = useState<string | undefined>()
  const files = useRef<HTMLInputElement>(null)
  const types = listing?.types ?? []
  const typeName = useMemo(() => new Map(types.map(t => [t.id, t.name])), [types])

  const reload = useCallback(() => { setVersion(v => v + 1) }, [])
  useEffect(() => {
    const untagged = tags.includes(UNTAGGED)
    setError(undefined)
    void read<Listing>('', {
      q: query || undefined,
      tags: tags.filter(t => t !== UNTAGGED).join(',') || undefined,
      untagged: untagged || undefined,
      enabled: enabled || undefined,
      order,
      limit: PAGE,
      offset,
    }).then(setListing, (err) => {
      const msg = String((err as Error).message ?? err)
      setError(msg)
      toast(msg)
    })
  }, [read, query, tags, enabled, order, offset, version, toast])

  // Follow a running classification job.
  useEffect(() => {
    if (!listing?.job?.running) return
    const timer = setTimeout(reload, 1500)
    return () => { clearTimeout(timer) }
  }, [listing, reload])

  useEffect(() => {
    setAuto(undefined)
    if (chat) void read<{ auto?: Auto }>('chats', { chat }).then(r => { setAuto(r.auto) }, () => {})
  }, [read, chat, version])

  const run = async (body: Record<string, unknown>) => {
    try {
      const result = await command<Result>(body)
      toast(result.text)
      reload()
      return result
    } catch (err) {
      toast(String((err as Error).message ?? err))
      return undefined
    }
  }

  const toggleTag = (id: string) => {
    setOffset(0)
    setTags(current => (current.includes(id) ? current.filter(t => t !== id) : [...current, id]))
  }

  const toggleSelected = (id: number) => {
    setSelected((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const onUpload = async (list: FileList | null) => {
    if (!list || list.length === 0) return
    try {
      const result = await upload<{ results?: ({ id: number; created: boolean } | { error: string; name?: string })[]; text?: string }>('upload', [...list])
      const results = result.results ?? []
      const added = results.filter(r => 'id' in r && r.created).length
      const failed = results.filter(r => 'error' in r)
      toast(`新增 ${added} 个${results.length - added - failed.length > 0 ? `，${results.length - added - failed.length} 个已存在` : ''}${failed.length ? `，${failed.length} 个失败` : ''}`)
    } catch (err) {
      toast(String((err as Error).message ?? err))
    }
    if (files.current) files.current.value = ''
    reload()
  }

  const ids = [...selected]
  const job = listing?.job
  const stats = listing?.stats

  return (
    <div className="im-stack">
      <div className="im-filter-tabs">
        <button
          type="button"
          className="im-filter-tab"
          data-on={String(subtab === 'library')}
          onClick={() => setSubtab('library')}
        >
          表情管理{stats ? `（${stats.total}）` : ''}
        </button>
        <button
          type="button"
          className="im-filter-tab"
          data-on={String(subtab === 'settings')}
          onClick={() => setSubtab('settings')}
        >
          分类与提示词设置
        </button>
      </div>

      {subtab === 'settings' ? (
        <StickerSettingsView read={read} command={command} toast={toast} onSaved={reload} />
      ) : (
        <>
          {stats !== undefined ? (
            <div className="im-stats">
              <div className="im-stat">
                <span className="im-stat-label">表情总数</span>
                <span className="im-stat-value">{stats.total}</span>
                <span className="im-stat-hint">{`启用 ${stats.enabled} 张`}</span>
              </div>
              <div className="im-stat">
                <span className="im-stat-label">待描述</span>
                <span className="im-stat-value">{stats.undescribed}</span>
                <span className="im-stat-hint">{`未分类 ${stats.untagged} 张`}</span>
              </div>
              <div className="im-stat">
                <span className="im-stat-label">分类失败</span>
                <span className="im-stat-value">{stats.failed}</span>
                <span className="im-stat-hint">可选中后重新分类</span>
              </div>
            </div>
          ) : null}

          <form
            className="im-toolbar"
            onSubmit={(e) => {
              e.preventDefault()
              setOffset(0)
              setQuery(searchInput.trim())
            }}
          >
            <Input
              className="im-search-grow"
              icon={<IconSearchOutlineRegular size={14} />}
              placeholder="搜索描述、标题或类型（按回车）…"
              value={searchInput}
              onChange={e => setSearchInput(e.target.value)}
            />
            <select className="im-select" value={enabled} onChange={e => { setOffset(0); setEnabled(e.target.value as typeof enabled) }}>
              <option value="">全部状态</option>
              <option value="true">已启用</option>
              <option value="false">已停用</option>
            </select>
            <select className="im-select" value={order} onChange={e => setOrder(e.target.value)}>
              <option value="weight">按权重</option>
              <option value="uses">按使用次数</option>
              <option value="recent">最近使用</option>
              <option value="newest">最新加入</option>
              <option value="oldest">最早加入</option>
            </select>
            <input ref={files} type="file" accept="image/*" multiple style={{ display: 'none' }} onChange={e => { void onUpload(e.target.files) }} />
            <Button size="sm" variant="primary" icon={<IconUploadOutlineRegular size={14} />} onClick={() => files.current?.click()}>
              上传表情
            </Button>
            <Button size="sm" variant="outline" onClick={() => { void run({ action: 'classify' }) }} disabled={job?.running}>
              分类未描述
            </Button>
            <Button size="sm" variant="ghost" icon={<IconRefreshOutlineRegular size={14} />} onClick={reload}>刷新</Button>
          </form>

          <div className="im-chips">
            {types.map(t => (
              <button
                type="button"
                key={t.id}
                className="im-chip im-chip-btn"
                data-on={String(tags.includes(t.id))}
                title={t.desc}
                onClick={() => toggleTag(t.id)}
              >
                <span>{t.name}</span>
                <span className="im-muted">{stats?.byTag[t.id] ?? 0}</span>
              </button>
            ))}
            <button
              type="button"
              className="im-chip im-chip-btn"
              data-on={String(tags.includes(UNTAGGED))}
              onClick={() => toggleTag(UNTAGGED)}
            >
              <span>未分类</span>
              <span className="im-muted">{stats?.untagged ?? 0}</span>
            </button>
            {tags.length > 0 || query !== '' || enabled !== '' ? (
              <Button size="sm" variant="ghost" onClick={() => { setTags([]); setSearchInput(''); setQuery(''); setEnabled(''); setOffset(0) }}>
                清空筛选
              </Button>
            ) : null}
          </div>

          {error ? (
            <div className="im-error">
              <span>{error}</span>
              <Button size="sm" variant="outline" onClick={reload}>重试</Button>
            </div>
          ) : null}

          {job && (job.running || job.errors.length > 0) ? (
            <section className="im-card im-card-pad">
              <div className="im-row" style={{ justifyContent: 'space-between' }}>
                <div className="im-row">
                  <Tag tone={job.running ? 'info' : 'warning'}>{job.running ? '分类任务进行中' : '上次分类结果'}</Tag>
                  <span>{`${job.done} / ${job.total}${job.failed ? `（失败 ${job.failed}）` : ''}`}</span>
                  {job.current ? <span className="im-muted">{job.current}</span> : null}
                </div>
                {job.running ? (
                  <Button size="sm" variant="outline" onClick={() => { void run({ action: 'cancel-job' }) }}>停止任务</Button>
                ) : null}
              </div>
              {job.total > 0 ? (
                <div className="im-bar-track">
                  <div className="im-bar-fill" style={{ width: `${Math.min(100, Math.round((job.done / job.total) * 100))}%` }} />
                </div>
              ) : null}
              {!job.running && job.errors.length > 0 ? (
                <div className="im-stack" style={{ gap: 4 }}>
                  {job.errors.slice(0, 3).map((errText, i) => <span key={i} className="im-note im-error-text">{errText}</span>)}
                </div>
              ) : null}
            </section>
          ) : null}

          <section className="im-card im-card-pad">
            <div className="im-toolbar">
              <span className="im-field-label">群聊操作与自动补表情：</span>
              <select className="im-select" value={chat} onChange={e => setChat(e.target.value)}>
                <option value="">选择群聊…</option>
                {chats.map(c => <option key={c.chat} value={c.chat}>{shortChat(c.chat, c.name)}</option>)}
              </select>
              {chat ? (
                <>
                  <Input
                    placeholder="图片编号，如 12.1"
                    value={media}
                    onChange={e => setMedia(e.target.value)}
                    style={{ width: 150 }}
                  />
                  <Button size="sm" variant="outline" onClick={() => { void run({ action: 'collect', chat, media }) }} disabled={!media.trim()}>
                    收藏为表情
                  </Button>
                  {auto !== undefined ? (
                    <>
                      <label className="im-switch-row">
                        <Switch
                          label="自动补表情"
                          checked={auto.enabled}
                          onChange={next => { void run({ action: 'set-chat', chat, enabled: next }) }}
                        />
                        <span>自动补表情</span>
                      </label>
                      <label className="im-switch-row">
                        <span>触发概率</span>
                        <input
                          type="number"
                          className="im-number"
                          min={0}
                          max={100}
                          defaultValue={auto.percent}
                          key={`${chat}-${auto.percent}`}
                          onBlur={e => {
                            const percent = Number(e.target.value)
                            if (Number.isFinite(percent) && percent !== auto.percent) void run({ action: 'set-chat', chat, percent })
                          }}
                        />
                        <span>%</span>
                      </label>
                      <Button size="sm" variant="ghost" onClick={() => { void run({ action: 'set-chat', chat, clear: true }) }}>
                        恢复默认
                      </Button>
                    </>
                  ) : null}
                </>
              ) : (
                <span className="im-muted">选择群聊后可收藏群图、直接发送测试表情，或配置该群自动补表情概率</span>
              )}
            </div>
          </section>

          {ids.length > 0 ? (
            <section className="im-card im-card-pad">
              <div className="im-toolbar">
                <Tag tone="info">{`已选 ${ids.length} 张`}</Tag>
                <Button size="sm" variant="outline" onClick={() => { void run({ action: 'update-many', ids, enabled: true }) }}>批量启用</Button>
                <Button size="sm" variant="outline" onClick={() => { void run({ action: 'update-many', ids, enabled: false }) }}>批量停用</Button>
                <Button size="sm" variant="outline" onClick={() => { setBatchWeight('50'); setWeightDialog(true) }}>设权重</Button>
                <select
                  className="im-select"
                  value=""
                  onChange={e => { if (e.target.value) void run({ action: 'update-many', ids, addTags: [e.target.value] }) }}
                >
                  <option value="">批量加类型…</option>
                  {types.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
                </select>
                <select
                  className="im-select"
                  value=""
                  onChange={e => { if (e.target.value) void run({ action: 'update-many', ids, removeTags: [e.target.value] }) }}
                >
                  <option value="">批量去类型…</option>
                  {types.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
                </select>
                <Button size="sm" variant="outline" onClick={() => { void run({ action: 'classify', ids, force: true }) }}>重新分类</Button>
                <Button size="sm" variant="outline" onClick={() => setDeleteDialog(true)}>删除</Button>
                <Button size="sm" variant="ghost" onClick={() => setSelected(new Set(listing?.items.map(i => i.id)))}>全选本页</Button>
                <Button size="sm" variant="ghost" onClick={() => setSelected(new Set())}>取消选择</Button>
              </div>
            </section>
          ) : null}

          {listing === undefined && !error ? <p className="im-empty">正在加载表情库…</p> : null}
          {listing !== undefined && listing.items.length === 0 ? (
            <section className="im-card"><p className="im-empty">没有符合条件的表情。点击「上传表情」或从群聊图片编号收藏。</p></section>
          ) : null}

          {listing !== undefined && listing.items.length > 0 ? (
            <div className="im-sticker-grid">
              {listing.items.map(item => (
                <article
                  key={item.id}
                  className="im-sticker-card"
                  data-selected={String(selected.has(item.id))}
                  data-disabled={String(!item.enabled)}
                >
                  <div className="im-sticker-thumb-wrap" onClick={() => setPreviewItem(item)} title="点击查看大图">
                    <img
                      src={url('file', { sticker: item.id, thumb: 1 })}
                      alt={item.desc || `#${item.id}`}
                      loading="lazy"
                      className="im-sticker-thumb"
                    />
                  </div>

                  <div className="im-row" style={{ justifyContent: 'space-between' }}>
                    <label className="im-switch-row" style={{ cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        className="im-checkbox"
                        checked={selected.has(item.id)}
                        onChange={() => toggleSelected(item.id)}
                      />
                      <span className="im-mono" style={{ fontWeight: 600 }}>{`#${item.id}`}</span>
                      {item.format === 'animated' ? <Tag tone="info">动图</Tag> : null}
                    </label>
                    <span className="im-muted">{`用过 ${item.uses}`}</span>
                  </div>

                  {editing === item.id ? (
                    <textarea
                      autoFocus
                      className="im-textarea"
                      style={{ minHeight: 54, fontSize: 12 }}
                      defaultValue={item.desc}
                      onBlur={e => {
                        setEditing(undefined)
                        if (e.target.value !== item.desc) void run({ action: 'update', id: item.id, desc: e.target.value })
                      }}
                    />
                  ) : (
                    <div className="im-sticker-desc" title="点击编辑描述" onClick={() => setEditing(item.id)}>
                      {item.desc || <span className="im-muted">点击添加描述…</span>}
                    </div>
                  )}

                  <div className="im-chips">
                    {types.map((t) => {
                      const active = item.tags.includes(t.id)
                      return (
                        <button
                          type="button"
                          key={t.id}
                          className="im-chip im-chip-btn"
                          data-on={String(active)}
                          data-dim={String(!active)}
                          onClick={() => {
                            const next = active ? item.tags.filter(tag => tag !== t.id) : [...item.tags, t.id]
                            void run({ action: 'update', id: item.id, tags: next })
                          }}
                        >
                          {typeName.get(t.id)}
                        </button>
                      )
                    })}
                  </div>

                  <div className="im-row" style={{ justifyContent: 'space-between' }}>
                    <label className="im-switch-row">
                      <span>权重</span>
                      <input
                        type="number"
                        className="im-number"
                        min={0}
                        max={100}
                        defaultValue={item.weight}
                        key={`${item.id}-${item.weight}`}
                        onBlur={e => {
                          const weight = Number(e.target.value)
                          if (Number.isFinite(weight) && weight !== item.weight) void run({ action: 'update', id: item.id, weight })
                        }}
                      />
                    </label>
                    <label className="im-switch-row">
                      <Switch
                        label="启用表情"
                        checked={item.enabled}
                        onChange={next => { void run({ action: 'update', id: item.id, enabled: next }) }}
                      />
                      <span>{item.enabled ? '启用' : '停用'}</span>
                    </label>
                  </div>

                  {item.error ? <div className="im-note im-error-text">{item.error}</div> : null}

                  <div className="im-row" style={{ justifyContent: 'space-between', marginTop: 'auto' }}>
                    <Button size="sm" variant="ghost" onClick={() => { void run({ action: 'classify', ids: [item.id], force: true }) }}>
                      重新分类
                    </Button>
                    {chat ? (
                      <Button size="sm" variant="outline" onClick={() => { void run({ action: 'send', chat, id: item.id }) }}>
                        发到群聊
                      </Button>
                    ) : null}
                  </div>
                </article>
              ))}
            </div>
          ) : null}

          {listing !== undefined && listing.total > PAGE ? (
            <div className="im-row" style={{ justifyContent: 'center' }}>
              <Button size="sm" variant="outline" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>上一页</Button>
              <span className="im-muted">{`${offset + 1}–${Math.min(offset + PAGE, listing.total)} / ${listing.total}`}</span>
              <Button size="sm" variant="outline" disabled={offset + PAGE >= listing.total} onClick={() => setOffset(offset + PAGE)}>下一页</Button>
            </div>
          ) : null}
        </>
      )}

      <Modal
        open={previewItem !== undefined}
        onClose={() => setPreviewItem(undefined)}
        className="im-modal"
        title={previewItem ? `表情 #${previewItem.id}` : ''}
        description={previewItem ? `${previewItem.width}×${previewItem.height} · ${Math.round(previewItem.size / 1024)} KB · 使用 ${previewItem.uses} 次` : undefined}
        closeLabel="关闭"
      >
        {previewItem ? (
          <div className="im-stack" style={{ alignItems: 'center' }}>
            <img
              src={url('file', { sticker: previewItem.id })}
              alt={previewItem.desc}
              style={{ maxWidth: '100%', maxHeight: 360, objectFit: 'contain', borderRadius: 10 }}
            />
            {previewItem.desc ? <p className="im-note">{previewItem.desc}</p> : null}
          </div>
        ) : null}
      </Modal>

      <Modal
        open={weightDialog}
        onClose={() => setWeightDialog(false)}
        title={`批量设置权重（${ids.length} 张表情）`}
        closeLabel="关闭"
        footer={(
          <div className="im-row-actions">
            <Button size="sm" variant="ghost" onClick={() => setWeightDialog(false)}>取消</Button>
            <Button
              size="sm"
              variant="primary"
              onClick={() => {
                const weight = Number(batchWeight)
                if (!Number.isFinite(weight)) { toast('请输入有效数字（0-100）'); return }
                setWeightDialog(false)
                void run({ action: 'update-many', ids, weight })
              }}
            >
              应用
            </Button>
          </div>
        )}
      >
        <div className="im-field">
          <span className="im-field-label">权重（0–100，数值越高随机抽中概率越大）</span>
          <Input type="number" min={0} max={100} value={batchWeight} onChange={e => setBatchWeight(e.target.value)} />
        </div>
      </Modal>

      <Modal
        open={deleteDialog}
        onClose={() => setDeleteDialog(false)}
        title={`删除选中的 ${ids.length} 张表情？`}
        tone="warning"
        description="删除后本地图片和元数据将被永久移除。"
        closeLabel="关闭"
        footer={(
          <div className="im-row-actions">
            <Button size="sm" variant="ghost" onClick={() => setDeleteDialog(false)}>取消</Button>
            <Button
              size="sm"
              variant="primary"
              onClick={() => {
                setDeleteDialog(false)
                void run({ action: 'remove', ids }).then(() => { setSelected(new Set()) })
              }}
            >
              确认删除
            </Button>
          </div>
        )}
      />
    </div>
  )
}

export const name = 'dsh-im-stickers'

/**
 * Register the sticker tab with the panel's browser half.
 * @param ctx - the client plugin context.
 */
export function apply(ctx: ClientContext): void {
  ctx.inject(['imPanel'], (scoped) => {
    const panel = scoped.get('imPanel') as PanelClient
    scoped.effect(() => panel.tab({
      id: 'stickers',
      title: '表情库',
      description: '管理机器人表情包、AI 视觉分类打标、类型语义与表情提示词模板，以及按群自动补表情策略',
      order: 60,
      icon: IconLikeOutlineRegular,
      component: StickersTab,
    }), 'stickers tab')
  })
}
