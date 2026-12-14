/**
 * Browser half of `dsh-im-polish`: the panel's 润色 tab — full style & prompt editor (main style, sub-styles pool,
 * system/user prompt templates, model/limits/repeat settings, per-chat style/note overrides, live preview) plus the
 * searchable decision feed with before/after diff cards.
 */
import {
  Button, IconPlusOutlineRegular, IconRefreshOutlineRegular, IconSearchOutlineRegular, IconSparkleRegular,
  IconTrashOutlineRegular, Input, Modal, SegmentedControl, Switch, Tag, type TagTone,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { useCallback, useEffect, useMemo, useState } from 'react'
import type { ClientContext, PanelClient, TabProps } from './panel.ts'

interface PolishRecord {
  id: string
  at: number
  chat: string
  session?: string
  action: 'rewritten' | 'kept' | 'dropped'
  original: string
  result: string
  reason?: string
  dropMessage?: string
  subs: string[]
  similarity?: number
  similarTo?: string
  attempts: { raw: string; verdict: string }[]
  model?: string
  durationMs: number
}

interface StyleConfig {
  main: string
  subs: string[]
  pickMin: number
  pickMax: number
}

interface ModelConfig {
  provider?: string
  model?: string
  reasoningEffort?: string
  temperature: number
  timeoutMs: number
}

interface ContextConfig {
  messages: number
  botMessages: number
  maxChars: number
}

interface RepeatConfig {
  threshold: number
  minChars: number
  windowMs: number
  retry: boolean
  drop: boolean
  modelDrop: boolean
  modelDropMinSimilarity: number
}

interface LimitsConfig {
  maxInputChars: number
  maxLines: number
  minChars: number
  maxTextChars: number
}

interface PolishConfig {
  enabled: boolean
  style: StyleConfig
  note?: string
  systemPrompt?: string
  userPrompt?: string
  model: ModelConfig
  context: ContextConfig
  repeat: RepeatConfig
  limits: LimitsConfig
  skipMarker: string
  maxRecords: number
}

interface SettingsView {
  effective: PolishConfig
  seed: PolishConfig
  saved: Record<string, unknown> | null
  builtin: {
    main: string
    subs: string[]
    systemPrompt: string
    userPrompt: string
  }
}

interface PolishStats { total: number; rewritten: number; kept: number; dropped: number; reasons: Record<string, number> }
interface ChatOverride { chat: string; enabled?: boolean; style?: Partial<StyleConfig>; note?: string; updatedAt?: number }
interface Listing { records: PolishRecord[]; stats: PolishStats; overrides: ChatOverride[] }
interface ChatState { enabled: boolean; style: StyleConfig; note: string }
interface Preview { action: PolishRecord['action']; text: string; reason?: string; dropMessage?: string; subs: string[] }

const ACTIONS: { id: '' | PolishRecord['action']; label: string }[] = [
  { id: '', label: '全部' },
  { id: 'rewritten', label: '已改写' },
  { id: 'kept', label: '发原文' },
  { id: 'dropped', label: '被拦下' },
]
const TONE: Record<PolishRecord['action'], TagTone> = { rewritten: 'success', kept: 'neutral', dropped: 'danger' }
const LABEL: Record<PolishRecord['action'], string> = { rewritten: '已改写', kept: '发原文', dropped: '被拦下' }
const REASONS: Record<string, string> = {
  'no-route': '没有模型路由',
  'skip-ignored': '模型想跳过但不像重复',
  'rewrite-similar': '改写和之前太像，发原文',
  'too-long': '纯文本气泡过长，拦截未发',
  'rewrite-too-long': '改写后过长，发原文',
  'rewrite-rich-markdown': '改写引入了富文本记号，发原文',
  unchanged: '改写与原文相同',
  'repeat-allowed': '重复但配置允许发出',
  repeat: '与最近发言重复',
  'model-skip': '模型判定内容重复',
}
const PAGE = 50
const SYSTEM_VARS = ['{{main}}', '{{subs}}', '{{note}}', '{{markdown}}', '{{skip}}', '{{marker}}']
const USER_VARS = ['{{transcript}}', '{{botRecent}}', '{{draft}}', '{{feedback}}', '{{marker}}']

function reasonText(reason: string | undefined): string {
  if (!reason) return ''
  const [head = '', ...rest] = reason.split(' ')
  const tail = rest.join(' ').trim()
  if (head === 'rejected') return tail ? `改写没通过安全校验：${tail}` : '改写没通过安全校验'
  if (head === 'error') return tail ? `模型调用失败：${tail}` : '模型调用失败'
  return REASONS[head] ?? reason
}

function formatTime(at: number): string {
  const date = new Date(at)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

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

function errorText(err: unknown): string {
  return String((err as Error)?.message ?? err)
}

interface EditorState {
  enabled: boolean
  main: string
  subs: string[]
  pickMin: number
  pickMax: number
  note: string
  systemPrompt: string
  userPrompt: string
  provider: string
  model: string
  reasoningEffort: string
  temperature: number
  timeoutMs: number
  maxTextChars: number
  maxInputChars: number
  maxLines: number
  minChars: number
  contextMessages: number
  contextBotMessages: number
  contextMaxChars: number
  repeatThreshold: number
  repeatMinChars: number
  repeatWindowMin: number
  repeatRetry: boolean
  repeatDrop: boolean
  repeatModelDrop: boolean
  repeatModelDropMinSimilarity: number
  skipMarker: string
}

function editorFromConfig(cfg: PolishConfig): EditorState {
  return {
    enabled: cfg.enabled,
    main: cfg.style.main,
    subs: [...cfg.style.subs],
    pickMin: cfg.style.pickMin,
    pickMax: cfg.style.pickMax,
    note: cfg.note ?? '',
    systemPrompt: cfg.systemPrompt ?? '',
    userPrompt: cfg.userPrompt ?? '',
    provider: cfg.model.provider ?? '',
    model: cfg.model.model ?? '',
    reasoningEffort: cfg.model.reasoningEffort ?? '',
    temperature: cfg.model.temperature,
    timeoutMs: cfg.model.timeoutMs,
    maxTextChars: cfg.limits.maxTextChars,
    maxInputChars: cfg.limits.maxInputChars,
    maxLines: cfg.limits.maxLines,
    minChars: cfg.limits.minChars,
    contextMessages: cfg.context.messages,
    contextBotMessages: cfg.context.botMessages,
    contextMaxChars: cfg.context.maxChars,
    repeatThreshold: cfg.repeat.threshold,
    repeatMinChars: cfg.repeat.minChars,
    repeatWindowMin: Math.round(cfg.repeat.windowMs / 60_000),
    repeatRetry: cfg.repeat.retry,
    repeatDrop: cfg.repeat.drop,
    repeatModelDrop: cfg.repeat.modelDrop,
    repeatModelDropMinSimilarity: cfg.repeat.modelDropMinSimilarity,
    skipMarker: cfg.skipMarker,
  }
}

function PolishTab({ read, command, toast, chats, openSession }: TabProps) {
  const [viewTab, setViewTab] = useState<'settings' | 'records'>('settings')

  // Settings editor state
  const [settingsView, setSettingsView] = useState<SettingsView | undefined>()
  const [settingsError, setSettingsError] = useState<string | undefined>()
  const [form, setForm] = useState<EditorState | undefined>()
  const [subsBulk, setSubsBulk] = useState(false)
  const [subsText, setSubsText] = useState('')
  const [promptTab, setPromptTab] = useState<'system' | 'user'>('system')
  const [saving, setSaving] = useState(false)
  const [confirmReset, setConfirmReset] = useState(false)

  // Per-chat override editor state (used inside Settings view)
  const [editChat, setEditChat] = useState('')
  const [chatMode, setChatMode] = useState<'default' | 'on' | 'off'>('default')
  const [chatNote, setChatNote] = useState('')
  const [chatMain, setChatMain] = useState('')
  const [chatSaving, setChatSaving] = useState(false)

  // Live preview state (shared across both views)
  const [previewChat, setPreviewChat] = useState('')
  const [draft, setDraft] = useState('')
  const [preview, setPreview] = useState<Preview | undefined>()
  const [previewBusy, setPreviewBusy] = useState(false)

  // Records feed state
  const [chat, setChat] = useState('')
  const [action, setAction] = useState<'' | PolishRecord['action']>('')
  const [searchInput, setSearchInput] = useState('')
  const [query, setQuery] = useState('')
  const [listing, setListing] = useState<Listing | undefined>()
  const [more, setMore] = useState(false)
  const [state, setState] = useState<ChatState | undefined>()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | undefined>()
  const [confirmClear, setConfirmClear] = useState(false)

  const names = useMemo(() => new Map(chats.map(c => [c.chat, c.name])), [chats])

  const loadSettings = useCallback(async () => {
    setSettingsError(undefined)
    try {
      const next = await read<SettingsView>('settings')
      setSettingsView(next)
      const ed = editorFromConfig(next.effective)
      setForm(ed)
      setSubsText(ed.subs.join('\n'))
    } catch (err) {
      const msg = errorText(err)
      setSettingsError(msg)
      toast(msg)
    }
  }, [read, toast])

  const load = useCallback(async (before?: string) => {
    setLoading(true)
    setError(undefined)
    try {
      const page = await read<Listing>('', {
        chat: chat || undefined,
        action: action || undefined,
        q: query || undefined,
        before,
        limit: PAGE,
      })
      setListing(previous => (before === undefined || previous === undefined
        ? page
        : { ...page, records: [...previous.records, ...page.records] }))
      setMore(page.records.length >= PAGE)
    } catch (err) {
      const message = errorText(err)
      setError(message)
      toast(message)
    } finally {
      setLoading(false)
    }
  }, [read, chat, action, query, toast])

  useEffect(() => { void loadSettings() }, [loadSettings])
  useEffect(() => { void load() }, [load])
  useEffect(() => {
    setState(undefined)
    if (chat) void read<ChatState>('chat', { chat }).then(setState, () => {})
  }, [read, chat])

  // Sync per-chat editor form when selecting a chat or when overrides update
  useEffect(() => {
    if (!editChat) {
      setChatMode('default')
      setChatNote('')
      setChatMain('')
      return
    }
    const ov = listing?.overrides.find(o => o.chat === editChat)
    setChatMode(ov?.enabled === true ? 'on' : ov?.enabled === false ? 'off' : 'default')
    setChatNote(ov?.note ?? '')
    setChatMain(ov?.style?.main ?? '')
  }, [editChat, listing?.overrides])

  const updateForm = (patch: Partial<EditorState>) => {
    setForm(prev => (prev ? { ...prev, ...patch } : prev))
  }

  const resolvedSubs = (ed: EditorState): string[] => {
    const raw = subsBulk ? subsText.split(/\r?\n/) : ed.subs
    return raw.map(s => s.trim()).filter(Boolean)
  }

  const saveSettings = async () => {
    if (!form) return
    setSaving(true)
    try {
      const subs = resolvedSubs(form)
      const patch = {
        enabled: form.enabled,
        style: {
          main: form.main,
          subs,
          pickMin: Math.max(0, Math.floor(Number(form.pickMin) || 0)),
          pickMax: Math.max(0, Math.floor(Number(form.pickMax) || 0)),
        },
        note: form.note,
        systemPrompt: form.systemPrompt,
        userPrompt: form.userPrompt,
        model: {
          provider: form.provider.trim(),
          model: form.model.trim(),
          reasoningEffort: form.reasoningEffort.trim(),
          temperature: Number(form.temperature),
          timeoutMs: Math.max(1000, Math.floor(Number(form.timeoutMs) || 20000)),
        },
        limits: {
          maxTextChars: Math.max(1, Math.floor(Number(form.maxTextChars) || 120)),
          maxInputChars: Math.max(1, Math.floor(Number(form.maxInputChars) || 400)),
          maxLines: Math.max(1, Math.floor(Number(form.maxLines) || 6)),
          minChars: Math.max(0, Math.floor(Number(form.minChars) || 1)),
        },
        context: {
          messages: Math.max(0, Math.floor(Number(form.contextMessages) || 0)),
          botMessages: Math.max(0, Math.floor(Number(form.contextBotMessages) || 0)),
          maxChars: Math.max(1, Math.floor(Number(form.contextMaxChars) || 200)),
        },
        repeat: {
          threshold: Number(form.repeatThreshold),
          minChars: Math.max(0, Math.floor(Number(form.repeatMinChars) || 0)),
          windowMs: Math.max(0, Math.floor(Number(form.repeatWindowMin) || 0)) * 60_000,
          retry: form.repeatRetry,
          drop: form.repeatDrop,
          modelDrop: form.repeatModelDrop,
          modelDropMinSimilarity: Number(form.repeatModelDropMinSimilarity),
        },
        skipMarker: form.skipMarker.trim() || '<no-send/>',
      }
      const res = await command<{ ok: boolean; text: string; settings?: SettingsView }>({ action: 'save-settings', patch })
      toast(res.text)
      if (res.settings) {
        setSettingsView(res.settings)
        const nextEd = editorFromConfig(res.settings.effective)
        setForm(nextEd)
        setSubsText(nextEd.subs.join('\n'))
      } else {
        await loadSettings()
      }
      if (chat) void read<ChatState>('chat', { chat }).then(setState, () => {})
    } catch (err) {
      toast(errorText(err))
    } finally {
      setSaving(false)
    }
  }

  const doResetSettings = async () => {
    setConfirmReset(false)
    setSaving(true)
    try {
      const res = await command<{ ok: boolean; text: string; settings?: SettingsView }>({ action: 'reset-settings' })
      toast(res.text)
      if (res.settings) {
        setSettingsView(res.settings)
        const nextEd = editorFromConfig(res.settings.effective)
        setForm(nextEd)
        setSubsText(nextEd.subs.join('\n'))
      } else {
        await loadSettings()
      }
      if (chat) void read<ChatState>('chat', { chat }).then(setState, () => {})
    } catch (err) {
      toast(errorText(err))
    } finally {
      setSaving(false)
    }
  }

  const saveChatOverride = async (targetChat: string, mode: 'default' | 'on' | 'off', noteText: string, mainText: string) => {
    if (!targetChat) return
    setChatSaving(true)
    try {
      const res = await command({
        action: 'set-chat',
        chat: targetChat,
        enabled: mode === 'default' ? null : mode === 'on',
        note: noteText.trim() || null,
        style: mainText.trim() ? { main: mainText } : null,
      })
      toast(res.text)
      void load()
      if (chat === targetChat) void read<ChatState>('chat', { chat: targetChat }).then(setState, () => {})
    } catch (err) {
      toast(errorText(err))
    } finally {
      setChatSaving(false)
    }
  }

  const clearChatOverride = async (targetChat: string) => {
    if (!targetChat) return
    setChatSaving(true)
    try {
      const res = await command({ action: 'set-chat', chat: targetChat, clear: true })
      toast(res.text)
      if (editChat === targetChat) {
        setChatMode('default')
        setChatNote('')
        setChatMain('')
      }
      void load()
      if (chat === targetChat) void read<ChatState>('chat', { chat: targetChat }).then(setState, () => {})
    } catch (err) {
      toast(errorText(err))
    } finally {
      setChatSaving(false)
    }
  }

  const switchChat = async (enabled: boolean | null) => {
    try {
      const result = await command({ action: 'set-chat', chat, enabled })
      toast(result.text)
      void read<ChatState>('chat', { chat }).then(setState, () => {})
      void load()
    } catch (err) {
      toast(errorText(err))
    }
  }

  const runPreview = async (targetChat: string) => {
    if (!draft.trim()) {
      toast('请先输入试写文本')
      return
    }
    setPreviewBusy(true)
    try {
      setPreview(await command<Preview>({ action: 'preview', chat: targetChat, text: draft }))
    } catch (err) {
      toast(errorText(err))
    } finally {
      setPreviewBusy(false)
    }
  }

  const doClear = async () => {
    setConfirmClear(false)
    try {
      const res = await command({ action: 'clear', ...chat ? { chat } : {} })
      toast(res.text)
      void load()
    } catch (err) {
      toast(errorText(err))
    }
  }

  const stats = listing?.stats
  const override = listing?.overrides.find(o => o.chat === chat)
  const overrides = listing?.overrides ?? []

  return (
    <div className="im-stack">
      <div className="im-toolbar" style={{ justifyContent: 'space-between' }}>
        <div className="im-filter-tabs" role="tablist" aria-label="润色视图切换">
          <button
            type="button"
            role="tab"
            aria-selected={viewTab === 'settings'}
            className="im-filter-tab"
            data-on={String(viewTab === 'settings')}
            onClick={() => setViewTab('settings')}
          >
            <span>风格与提示词</span>
            {settingsView?.saved ? <Tag tone="info">已自定义</Tag> : null}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={viewTab === 'records'}
            className="im-filter-tab"
            data-on={String(viewTab === 'records')}
            onClick={() => setViewTab('records')}
          >
            <span>润色记录</span>
            {stats !== undefined ? <span className="im-muted">{stats.total}</span> : null}
          </button>
        </div>
        {viewTab === 'settings' ? (
          <div className="im-row-actions">
            <Button size="sm" variant="ghost" icon={<IconRefreshOutlineRegular size={14} />} onClick={() => { void loadSettings() }} disabled={saving}>
              重新加载
            </Button>
            {settingsView?.saved ? (
              <Button size="sm" variant="outline" onClick={() => setConfirmReset(true)} disabled={saving}>
                恢复部署默认
              </Button>
            ) : null}
            <Button size="sm" variant="primary" disabled={saving || !form} onClick={() => { void saveSettings() }}>
              {saving ? '保存中…' : '保存设置'}
            </Button>
          </div>
        ) : null}
      </div>

      {viewTab === 'settings' ? (
        <>
          {settingsError ? (
            <div className="im-error">
              <span>{settingsError}</span>
              <Button size="sm" variant="outline" onClick={() => { void loadSettings() }}>重试</Button>
            </div>
          ) : null}

          {!form || !settingsView ? (
            <p className="im-empty">正在加载润色风格配置…</p>
          ) : (
            <>
              <section className="im-card">
                <header className="im-card-head">
                  <div className="im-card-head-text">
                    <div className="im-row">
                      <h3 className="im-card-title">说话风格与主提示词</h3>
                      <Tag tone={form.enabled ? 'success' : 'neutral'}>{form.enabled ? '全局开启' : '全局关闭'}</Tag>
                      {settingsView.saved ? <Tag tone="info">面板覆盖生效</Tag> : <Tag tone="quiet">部署默认</Tag>}
                    </div>
                    <p className="im-card-hint">
                      每条消息发出前按「主风格 + 随机抽到的子风格」改写一遍；保存后下一条消息立即生效，重启保留
                    </p>
                  </div>
                  <label className="im-switch-row">
                    <Switch
                      label="发送前润色总开关"
                      checked={form.enabled}
                      onChange={enabled => updateForm({ enabled })}
                    />
                    <span>{form.enabled ? '润色开启' : '润色关闭'}</span>
                  </label>
                </header>

                <div className="im-card-body">
                  <div className="im-field">
                    <div className="im-field-label">
                      <span>主风格（每条改写都必须遵守）</span>
                      <div className="im-row-actions">
                        <Button size="sm" variant="ghost" onClick={() => updateForm({ main: settingsView.seed.style.main })}>
                          还原部署配置
                        </Button>
                        <Button size="sm" variant="ghost" onClick={() => updateForm({ main: settingsView.builtin.main })}>
                          填入通用内置
                        </Button>
                      </div>
                    </div>
                    <textarea
                      className="im-textarea"
                      style={{ minHeight: 110 }}
                      value={form.main}
                      placeholder={settingsView.seed.style.main}
                      onChange={e => updateForm({ main: e.target.value })}
                    />
                  </div>

                  <div className="im-field">
                    <div className="im-field-label">
                      <span>全局额外要求（可选，会附在所有会话的润色提示词末尾）</span>
                      <span className="im-field-hint">{form.note.trim() ? `${form.note.trim().length} 字` : '留空不追加'}</span>
                    </div>
                    <textarea
                      className="im-textarea"
                      style={{ minHeight: 64 }}
                      value={form.note}
                      placeholder="例如：避免使用某些口头禅、特定时期活动语气等…"
                      onChange={e => updateForm({ note: e.target.value })}
                    />
                  </div>

                  <div className="im-toolbar">
                    <label className="im-switch-row">
                      <span>每次随机抽</span>
                      <input
                        type="number"
                        className="im-number"
                        min={0}
                        max={20}
                        value={form.pickMin}
                        onChange={e => updateForm({ pickMin: Number(e.target.value) })}
                      />
                      <span>~</span>
                      <input
                        type="number"
                        className="im-number"
                        min={0}
                        max={20}
                        value={form.pickMax}
                        onChange={e => updateForm({ pickMax: Number(e.target.value) })}
                      />
                      <span>条子风格</span>
                    </label>
                    <label className="im-switch-row">
                      <span>温度</span>
                      <input
                        type="number"
                        className="im-number"
                        min={0}
                        max={2}
                        step={0.1}
                        value={form.temperature}
                        onChange={e => updateForm({ temperature: Number(e.target.value) })}
                      />
                    </label>
                    <label className="im-switch-row">
                      <span>纯文本气泡字数上限</span>
                      <input
                        type="number"
                        className="im-number"
                        min={20}
                        max={2000}
                        value={form.maxTextChars}
                        onChange={e => updateForm({ maxTextChars: Number(e.target.value) })}
                      />
                      <span>字</span>
                    </label>
                  </div>
                </div>
              </section>

              <section className="im-card">
                <header className="im-card-head">
                  <div className="im-card-head-text">
                    <h3 className="im-card-title">{`随机子风格池（${resolvedSubs(form).length} 条）`}</h3>
                    <p className="im-card-hint">
                      每次发送随机抽取几条，让相邻发言不雷同；每条建议写成「如有需要，…」的可选口吻
                    </p>
                  </div>
                  <div className="im-card-actions">
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        if (subsBulk) {
                          const list = subsText.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
                          updateForm({ subs: list })
                          setSubsBulk(false)
                        } else {
                          setSubsText(form.subs.join('\n'))
                          setSubsBulk(true)
                        }
                      }}
                    >
                      {subsBulk ? '切回逐条编辑' : '批量文本编辑'}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        const seedSubs = [...settingsView.seed.style.subs]
                        updateForm({ subs: seedSubs })
                        setSubsText(seedSubs.join('\n'))
                      }}
                    >
                      还原部署子风格
                    </Button>
                    {!subsBulk ? (
                      <Button
                        size="sm"
                        variant="outline"
                        icon={<IconPlusOutlineRegular size={14} />}
                        onClick={() => updateForm({ subs: [...form.subs, '如有需要，'] })}
                      >
                        添加子风格
                      </Button>
                    ) : null}
                  </div>
                </header>

                <div className="im-card-body">
                  {subsBulk ? (
                    <div className="im-field">
                      <span className="im-field-hint">每行一条子风格，空行保存时自动忽略</span>
                      <textarea
                        className="im-textarea"
                        style={{ minHeight: 240 }}
                        value={subsText}
                        onChange={e => setSubsText(e.target.value)}
                      />
                    </div>
                  ) : form.subs.length === 0 ? (
                    <p className="im-note">当前没有子风格；润色将只按主风格改写。</p>
                  ) : (
                    <div className="im-stack" style={{ gap: 8 }}>
                      {form.subs.map((sub, index) => (
                        <div key={index} className="im-row" style={{ alignItems: 'flex-start', flexWrap: 'nowrap' }}>
                          <span className="im-muted im-mono" style={{ paddingTop: 8, minWidth: 24, textAlign: 'right' }}>
                            {index + 1}
                          </span>
                          <textarea
                            className="im-textarea"
                            style={{ minHeight: 46, flex: 1 }}
                            value={sub}
                            placeholder="如有需要，…"
                            onChange={e => updateForm({ subs: form.subs.map((item, j) => (j === index ? e.target.value : item)) })}
                          />
                          <Button
                            size="sm"
                            variant="ghost"
                            icon={<IconTrashOutlineRegular size={14} />}
                            onClick={() => updateForm({ subs: form.subs.filter((_, j) => j !== index) })}
                          />
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </section>

              <section className="im-card">
                <header className="im-card-head">
                  <div className="im-card-head-text">
                    <h3 className="im-card-title">润色 Prompt 模板</h3>
                    <p className="im-card-hint">留空则始终使用代码内置提示词模板；自定义模板支持占位符自动替换</p>
                  </div>
                  <div className="im-card-actions">
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        if (promptTab === 'system') updateForm({ systemPrompt: settingsView.builtin.systemPrompt })
                        else updateForm({ userPrompt: settingsView.builtin.userPrompt })
                      }}
                    >
                      填入内置模板
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        if (promptTab === 'system') updateForm({ systemPrompt: '' })
                        else updateForm({ userPrompt: '' })
                      }}
                    >
                      清空（用内置）
                    </Button>
                  </div>
                </header>
                <div className="im-card-body">
                  <div className="im-toolbar" style={{ justifyContent: 'space-between' }}>
                    <div className="im-filter-tabs">
                      <button
                        type="button"
                        className="im-filter-tab"
                        data-on={String(promptTab === 'system')}
                        onClick={() => setPromptTab('system')}
                      >
                        <span>系统提示词（System Prompt）</span>
                        <Tag tone={form.systemPrompt.trim() ? 'info' : 'quiet'}>{form.systemPrompt.trim() ? '自定义' : '内置'}</Tag>
                      </button>
                      <button
                        type="button"
                        className="im-filter-tab"
                        data-on={String(promptTab === 'user')}
                        onClick={() => setPromptTab('user')}
                      >
                        <span>用户消息模板（User Prompt）</span>
                        <Tag tone={form.userPrompt.trim() ? 'info' : 'quiet'}>{form.userPrompt.trim() ? '自定义' : '内置'}</Tag>
                      </button>
                    </div>
                    <div className="im-chips">
                      <span className="im-muted">可用占位符：</span>
                      {(promptTab === 'system' ? SYSTEM_VARS : USER_VARS).map(v => (
                        <span key={v} className="im-code">{v}</span>
                      ))}
                    </div>
                  </div>
                  <textarea
                    className="im-textarea im-textarea-mono"
                    style={{ minHeight: 240 }}
                    value={promptTab === 'system' ? form.systemPrompt : form.userPrompt}
                    placeholder={promptTab === 'system' ? settingsView.builtin.systemPrompt : settingsView.builtin.userPrompt}
                    onChange={e => (promptTab === 'system'
                      ? updateForm({ systemPrompt: e.target.value })
                      : updateForm({ userPrompt: e.target.value }))}
                  />
                </div>
              </section>

              <section className="im-card">
                <header className="im-card-head">
                  <div className="im-card-head-text">
                    <h3 className="im-card-title">在线试写预览</h3>
                    <p className="im-card-hint">测试当前已保存的润色风格与提示词效果（不会真的发送到群里，也不会写入记录）</p>
                  </div>
                </header>
                <div className="im-card-body">
                  <div className="im-toolbar">
                    <select className="im-select" value={previewChat} onChange={e => setPreviewChat(e.target.value)}>
                      <option value="">全局默认（无群上下文）</option>
                      {chats.map(c => <option key={c.chat} value={c.chat}>{shortChat(c.chat, c.name)}</option>)}
                    </select>
                    <Input
                      className="im-search-grow"
                      placeholder="输入一句待发草稿，按回车或点「试一试」看改写效果…"
                      value={draft}
                      onChange={e => setDraft(e.target.value)}
                      onKeyDown={e => { if (e.key === 'Enter') void runPreview(previewChat) }}
                    />
                    <Button size="sm" variant="primary" disabled={previewBusy || !draft.trim()} onClick={() => { void runPreview(previewChat) }}>
                      {previewBusy ? '生成中…' : '试一试'}
                    </Button>
                  </div>
                  {preview !== undefined ? (
                    <div className="im-diff-pane" data-tone={preview.action === 'dropped' ? 'dropped' : preview.action === 'rewritten' ? 'rewritten' : undefined}>
                      <div className="im-row" style={{ marginBottom: 6 }}>
                        <Tag tone={TONE[preview.action]}>{LABEL[preview.action]}</Tag>
                        {preview.reason ? <span className="im-muted">{reasonText(preview.reason)}</span> : null}
                      </div>
                      <p className="im-diff-text">{preview.action === 'dropped' ? preview.dropMessage : preview.text}</p>
                      {preview.subs.length > 0 ? (
                        <div className="im-note" style={{ marginTop: 6 }}>{`本次抽到子风格：${preview.subs.join('；')}`}</div>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              </section>

              <section className="im-card">
                <header className="im-card-head">
                  <div className="im-card-head-text">
                    <h3 className="im-card-title">{`按会话独立覆盖（${overrides.length}）`}</h3>
                    <p className="im-card-hint">可为单个群聊或私聊单独开关润色、指定专属主风格或追加该群的润色额外要求</p>
                  </div>
                </header>
                <div className="im-card-body">
                  <div className="im-toolbar">
                    <select className="im-select" value={editChat} onChange={e => setEditChat(e.target.value)}>
                      <option value="">选择一个会话进行配置…</option>
                      {chats.map(c => <option key={c.chat} value={c.chat}>{shortChat(c.chat, c.name)}</option>)}
                    </select>
                    {editChat ? (
                      <>
                        <SegmentedControl
                          id="im-polish-chat-mode"
                          value={chatMode}
                          label="本会话润色开关"
                          options={[
                            { value: 'default', label: '跟随全局' },
                            { value: 'on', label: '强制开启' },
                            { value: 'off', label: '强制关闭' },
                          ]}
                          onChange={value => setChatMode(value)}
                        />
                        <Button
                          size="sm"
                          variant="primary"
                          disabled={chatSaving}
                          onClick={() => { void saveChatOverride(editChat, chatMode, chatNote, chatMain) }}
                        >
                          保存该会话
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={chatSaving}
                          onClick={() => { void clearChatOverride(editChat) }}
                        >
                          清除覆盖
                        </Button>
                      </>
                    ) : null}
                  </div>

                  {editChat ? (
                    <div className="im-form">
                      <label className="im-field">
                        <span className="im-field-label">该会话额外润色要求（可选）</span>
                        <textarea
                          className="im-textarea"
                          style={{ minHeight: 58 }}
                          value={chatNote}
                          placeholder="例如：这个群偏正式，不要用颜文字和卖萌语气…"
                          onChange={e => setChatNote(e.target.value)}
                        />
                      </label>
                      <label className="im-field">
                        <span className="im-field-label">该会话专属主风格（留空则继承全局主风格）</span>
                        <textarea
                          className="im-textarea"
                          style={{ minHeight: 72 }}
                          value={chatMain}
                          placeholder="留空继承全局主风格"
                          onChange={e => setChatMain(e.target.value)}
                        />
                      </label>
                    </div>
                  ) : null}

                  {overrides.length > 0 ? (
                    <div className="im-list" style={{ margin: '4px -16px -14px' }}>
                      {overrides.map(ov => (
                        <div className="im-list-row" key={ov.chat}>
                          <div className="im-row-main">
                            <div className="im-row-top">
                              <span className="im-row-title">{shortChat(ov.chat, names.get(ov.chat))}</span>
                              <span className="im-code" title={ov.chat}>{shortChat(ov.chat)}</span>
                              {ov.enabled !== undefined ? (
                                <Tag tone={ov.enabled ? 'success' : 'neutral'}>{ov.enabled ? '强制开启' : '强制关闭'}</Tag>
                              ) : null}
                              {ov.style?.main ? <Tag tone="info">专属主风格</Tag> : null}
                              {ov.note ? <Tag tone="info">额外要求</Tag> : null}
                            </div>
                            {ov.note ? <div className="im-note">{`额外要求：${ov.note}`}</div> : null}
                            {ov.style?.main ? <div className="im-note">{`专属主风格：${ov.style.main}`}</div> : null}
                          </div>
                          <div className="im-row-side">
                            <Button size="sm" variant="outline" onClick={() => setEditChat(ov.chat)}>编辑</Button>
                            <Button size="sm" variant="ghost" onClick={() => { void clearChatOverride(ov.chat) }}>恢复默认</Button>
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : null}
                </div>
              </section>

              <section className="im-card im-card-pad">
                <details className="im-details">
                  <summary>高级参数：模型路由、触发边界与防重复策略</summary>
                  <div className="im-details-body" style={{ gap: 12 }}>
                    <div className="im-form-row">
                      <label className="im-field">
                        <span className="im-field-label">润色 Provider（留空跟会话）</span>
                        <Input value={form.provider} placeholder="例如 orange-llm" onChange={e => updateForm({ provider: e.target.value })} />
                      </label>
                      <label className="im-field">
                        <span className="im-field-label">润色 Model（留空跟会话）</span>
                        <Input value={form.model} placeholder="例如 deepseek/deepseek-v4-flash" onChange={e => updateForm({ model: e.target.value })} />
                      </label>
                      <label className="im-field">
                        <span className="im-field-label">Reasoning Effort</span>
                        <Input value={form.reasoningEffort} placeholder="留空自动选最低（off/low）" onChange={e => updateForm({ reasoningEffort: e.target.value })} />
                      </label>
                      <label className="im-field">
                        <span className="im-field-label">单次调用超时（ms）</span>
                        <Input type="number" min={1000} value={String(form.timeoutMs)} onChange={e => updateForm({ timeoutMs: Number(e.target.value) })} />
                      </label>
                    </div>

                    <div className="im-form-row">
                      <label className="im-field">
                        <span className="im-field-label">最大润色字数（maxInputChars）</span>
                        <Input type="number" min={1} value={String(form.maxInputChars)} onChange={e => updateForm({ maxInputChars: Number(e.target.value) })} />
                      </label>
                      <label className="im-field">
                        <span className="im-field-label">最大润色行数（maxLines）</span>
                        <Input type="number" min={1} value={String(form.maxLines)} onChange={e => updateForm({ maxLines: Number(e.target.value) })} />
                      </label>
                      <label className="im-field">
                        <span className="im-field-label">最短润色字数（minChars）</span>
                        <Input type="number" min={0} value={String(form.minChars)} onChange={e => updateForm({ minChars: Number(e.target.value) })} />
                      </label>
                      <label className="im-field">
                        <span className="im-field-label">跳过标记（skipMarker）</span>
                        <Input value={form.skipMarker} onChange={e => updateForm({ skipMarker: e.target.value })} />
                      </label>
                    </div>

                    <div className="im-form-row">
                      <label className="im-field">
                        <span className="im-field-label">附带群上下文条数</span>
                        <Input type="number" min={0} value={String(form.contextMessages)} onChange={e => updateForm({ contextMessages: Number(e.target.value) })} />
                      </label>
                      <label className="im-field">
                        <span className="im-field-label">机器人近期发言对比条数</span>
                        <Input type="number" min={0} value={String(form.contextBotMessages)} onChange={e => updateForm({ contextBotMessages: Number(e.target.value) })} />
                      </label>
                      <label className="im-field">
                        <span className="im-field-label">上下文单条最大字数</span>
                        <Input type="number" min={1} value={String(form.contextMaxChars)} onChange={e => updateForm({ contextMaxChars: Number(e.target.value) })} />
                      </label>
                      <label className="im-field">
                        <span className="im-field-label">重复判定窗口（分钟）</span>
                        <Input type="number" min={0} value={String(form.repeatWindowMin)} onChange={e => updateForm({ repeatWindowMin: Number(e.target.value) })} />
                      </label>
                    </div>

                    <div className="im-form-row">
                      <label className="im-field">
                        <span className="im-field-label">重复相似度阈值（0–1）</span>
                        <Input type="number" min={0} max={1} step={0.01} value={String(form.repeatThreshold)} onChange={e => updateForm({ repeatThreshold: Number(e.target.value) })} />
                      </label>
                      <label className="im-field">
                        <span className="im-field-label">防重复最小字数</span>
                        <Input type="number" min={0} value={String(form.repeatMinChars)} onChange={e => updateForm({ repeatMinChars: Number(e.target.value) })} />
                      </label>
                      <label className="im-field">
                        <span className="im-field-label">模型跳过最低相似度（0–1）</span>
                        <Input type="number" min={0} max={1} step={0.01} value={String(form.repeatModelDropMinSimilarity)} onChange={e => updateForm({ repeatModelDropMinSimilarity: Number(e.target.value) })} />
                      </label>
                    </div>

                    <div className="im-toolbar">
                      <label className="im-switch-row">
                        <Switch label="相似时重试一次" checked={form.repeatRetry} onChange={repeatRetry => updateForm({ repeatRetry })} />
                        <span>改写撞车时带反馈重试一次</span>
                      </label>
                      <label className="im-switch-row">
                        <Switch label="拦截重复发送" checked={form.repeatDrop} onChange={repeatDrop => updateForm({ repeatDrop })} />
                        <span>仍重复则拦截不发</span>
                      </label>
                      <label className="im-switch-row">
                        <Switch label="允许模型跳过重复" checked={form.repeatModelDrop} onChange={repeatModelDrop => updateForm({ repeatModelDrop })} />
                        <span>允许模型用跳过标记拦截重复</span>
                      </label>
                    </div>
                  </div>
                </details>
              </section>
            </>
          )}
        </>
      ) : (
        <>
          {stats !== undefined ? (
            <div className="im-stats">
              <button type="button" className="im-stat" onClick={() => setAction('')}>
                <span className="im-stat-label">总判定次数</span>
                <span className="im-stat-value">{stats.total}</span>
                <span className="im-stat-hint">{chat ? shortChat(chat, names.get(chat)) : '全部群聊'}</span>
              </button>
              <button type="button" className="im-stat" onClick={() => setAction('rewritten')}>
                <span className="im-stat-label">已改写</span>
                <span className="im-stat-value">{stats.rewritten}</span>
                <span className="im-stat-hint">{stats.total > 0 ? `占比 ${Math.round((stats.rewritten / stats.total) * 100)}%` : '—'}</span>
              </button>
              <button type="button" className="im-stat" onClick={() => setAction('kept')}>
                <span className="im-stat-label">发原文</span>
                <span className="im-stat-value">{stats.kept}</span>
                <span className="im-stat-hint">{stats.total > 0 ? `占比 ${Math.round((stats.kept / stats.total) * 100)}%` : '—'}</span>
              </button>
              <button type="button" className="im-stat" onClick={() => setAction('dropped')}>
                <span className="im-stat-label">被拦下</span>
                <span className="im-stat-value">{stats.dropped}</span>
                <span className="im-stat-hint">重复或安全拦截</span>
              </button>
            </div>
          ) : null}

          <form
            className="im-toolbar"
            onSubmit={(e) => {
              e.preventDefault()
              setQuery(searchInput.trim())
            }}
          >
            <div className="im-filter-tabs" role="group" aria-label="按结果筛选">
              {ACTIONS.map(a => (
                <button
                  type="button"
                  key={a.id || 'all'}
                  className="im-filter-tab"
                  data-on={String(action === a.id)}
                  onClick={() => setAction(a.id)}
                >
                  {a.label}
                </button>
              ))}
            </div>
            <select className="im-select" value={chat} onChange={e => setChat(e.target.value)}>
              <option value="">全部会话</option>
              {chats.map(c => <option key={c.chat} value={c.chat}>{shortChat(c.chat, c.name)}</option>)}
            </select>
            <Input
              className="im-search-grow"
              icon={<IconSearchOutlineRegular size={14} />}
              placeholder="搜索原文或改写结果（按回车）…"
              value={searchInput}
              onChange={e => setSearchInput(e.target.value)}
            />
            <Button type="submit" size="sm" variant="outline" disabled={loading}>搜索</Button>
            <Button size="sm" variant="ghost" icon={<IconRefreshOutlineRegular size={14} />} onClick={() => { void load() }} disabled={loading}>刷新</Button>
            <Button size="sm" variant="ghost" onClick={() => setConfirmClear(true)}>清空记录</Button>
          </form>

          {stats !== undefined && Object.keys(stats.reasons).length > 0 ? (
            <div className="im-chips">
              <span className="im-muted">原因分布：</span>
              {Object.entries(stats.reasons).map(([r, count]) => (
                <span key={r} className="im-chip">{`${reasonText(r)} · ${count}`}</span>
              ))}
            </div>
          ) : null}

          {error ? (
            <div className="im-error">
              <span>{error}</span>
              <Button size="sm" variant="outline" onClick={() => { void load() }}>重试</Button>
            </div>
          ) : null}

          {chat ? (
            <section className="im-card">
              <header className="im-card-head">
                <div className="im-card-head-text">
                  <div className="im-row">
                    <h3 className="im-card-title">{shortChat(chat, names.get(chat))}</h3>
                    {state !== undefined ? (
                      <Tag tone={state.enabled ? 'success' : 'neutral'}>{state.enabled ? '润色开启' : '润色关闭'}</Tag>
                    ) : null}
                    {override?.enabled !== undefined ? <Tag tone="info">面板覆盖</Tag> : null}
                  </div>
                  {state !== undefined ? (
                    <p className="im-card-hint">
                      {`子风格 ${state.style.subs.length} 条${state.note ? ` · 额外要求：${state.note}` : ''}`}
                    </p>
                  ) : null}
                </div>
                <div className="im-card-actions">
                  <Button size="sm" variant="outline" onClick={() => { void switchChat(true) }}>开启</Button>
                  <Button size="sm" variant="outline" onClick={() => { void switchChat(false) }}>关闭</Button>
                  <Button size="sm" variant="ghost" onClick={() => { void switchChat(null) }}>恢复默认</Button>
                  <Button size="sm" variant="ghost" onClick={() => { setEditChat(chat); setViewTab('settings') }}>编辑该群风格</Button>
                </div>
              </header>
              <div className="im-card-body">
                {state?.style.main ? (
                  <details className="im-details">
                    <summary>查看当前主风格提示词</summary>
                    <div className="im-details-body im-wrap">{state.style.main}</div>
                  </details>
                ) : null}
                <div className="im-toolbar">
                  <Input
                    className="im-search-grow"
                    placeholder="输入一句草稿，试运行润色效果（不会发到群里）…"
                    value={draft}
                    onChange={e => setDraft(e.target.value)}
                    onKeyDown={e => { if (e.key === 'Enter') void runPreview(chat) }}
                  />
                  <Button size="sm" variant="primary" disabled={previewBusy || !draft.trim()} onClick={() => { void runPreview(chat) }}>
                    {previewBusy ? '生成中…' : '试一试'}
                  </Button>
                </div>
                {preview !== undefined ? (
                  <div className="im-diff-pane" data-tone={preview.action === 'dropped' ? 'dropped' : preview.action === 'rewritten' ? 'rewritten' : undefined}>
                    <div className="im-row" style={{ marginBottom: 6 }}>
                      <Tag tone={TONE[preview.action]}>{LABEL[preview.action]}</Tag>
                      {preview.reason ? <span className="im-muted">{reasonText(preview.reason)}</span> : null}
                    </div>
                    <p className="im-diff-text">{preview.action === 'dropped' ? preview.dropMessage : preview.text}</p>
                  </div>
                ) : null}
              </div>
            </section>
          ) : null}

          {listing === undefined && loading ? <p className="im-empty">正在加载润色记录…</p> : null}
          {listing !== undefined && listing.records.length === 0 ? <p className="im-empty">暂无润色记录</p> : null}

          {listing !== undefined && listing.records.length > 0 ? (
            <div className="im-stack">
              {listing.records.map(record => (
                <section key={record.id} className="im-card im-card-pad">
                  <div className="im-row" style={{ justifyContent: 'space-between' }}>
                    <div className="im-row">
                      <Tag tone={TONE[record.action]}>{LABEL[record.action]}</Tag>
                      <span className="im-chip" title={record.chat}>{shortChat(record.chat, names.get(record.chat))}</span>
                      <span className="im-muted im-nowrap">{formatTime(record.at)}</span>
                      {record.reason ? <span className="im-muted">{reasonText(record.reason)}</span> : null}
                      {record.similarity !== undefined ? (
                        <span className="im-chip">{`相似度 ${record.similarity.toFixed(2)}`}</span>
                      ) : null}
                    </div>
                    <div className="im-row">
                      <span className="im-muted im-mono">{`${record.durationMs} ms${record.model ? ` · ${record.model}` : ''}`}</span>
                      {record.session ? (
                        <Button size="sm" variant="outline" onClick={() => openSession(record.session!)}>打开会话</Button>
                      ) : null}
                    </div>
                  </div>

                  <div className="im-diff-grid">
                    <div className="im-diff-pane">
                      <div className="im-diff-label">改写前</div>
                      <p className="im-diff-text">{record.original}</p>
                    </div>
                    <div className="im-diff-pane" data-tone={record.action === 'dropped' ? 'dropped' : record.action === 'rewritten' ? 'rewritten' : undefined}>
                      <div className="im-diff-label">{record.action === 'dropped' ? '已拦截（未发出）' : '最终发出'}</div>
                      <p className="im-diff-text" data-dropped={String(record.action === 'dropped')}>{record.result}</p>
                    </div>
                  </div>

                  {record.similarTo ? <div className="im-note">{`相似历史句：${record.similarTo}`}</div> : null}
                  {record.dropMessage ? <div className="im-note">{`反馈给 Agent：${record.dropMessage}`}</div> : null}

                  {record.subs.length > 0 || record.attempts.length > 0 ? (
                    <details className="im-details">
                      <summary>{`展开子风格与模型尝试（${record.attempts.length} 次）`}</summary>
                      <div className="im-details-body">
                        {record.subs.length > 0 ? <div>{`命中子风格：${record.subs.join('；')}`}</div> : null}
                        {record.attempts.map((attempt, index) => (
                          <div key={index} className="im-row">
                            <span className="im-code">{attempt.verdict}</span>
                            <span className="im-wrap">{attempt.raw}</span>
                          </div>
                        ))}
                      </div>
                    </details>
                  ) : null}
                </section>
              ))}
              {more ? (
                <div className="im-row" style={{ justifyContent: 'center' }}>
                  <Button size="sm" variant="outline" onClick={() => { void load(listing.records.at(-1)?.id) }} disabled={loading}>
                    {loading ? '加载中…' : '加载更早记录'}
                  </Button>
                </div>
              ) : null}
            </div>
          ) : null}
        </>
      )}

      <Modal
        open={confirmReset}
        onClose={() => setConfirmReset(false)}
        title="恢复部署默认润色配置？"
        tone="warning"
        description="将清除面板中保存的所有全局风格、子风格、Prompt 模板与参数覆盖，恢复为 cordis.patch.yml 中的默认配置（按群单独覆盖不受影响）。"
        closeLabel="关闭"
        footer={(
          <div className="im-row-actions">
            <Button size="sm" variant="ghost" onClick={() => setConfirmReset(false)}>取消</Button>
            <Button size="sm" variant="primary" onClick={() => { void doResetSettings() }}>确认恢复</Button>
          </div>
        )}
      />

      <Modal
        open={confirmClear}
        onClose={() => setConfirmClear(false)}
        title={chat ? '清空该会话的润色记录？' : '清空全部润色记录？'}
        tone="warning"
        description="清空后无法恢复，统计计数也会随之归零。"
        closeLabel="关闭"
        footer={(
          <div className="im-row-actions">
            <Button size="sm" variant="ghost" onClick={() => setConfirmClear(false)}>取消</Button>
            <Button size="sm" variant="primary" onClick={() => { void doClear() }}>确认清空</Button>
          </div>
        )}
      />
    </div>
  )
}

export const name = 'dsh-im-polish'

/**
 * Register the polish tab with the panel's browser half.
 * @param ctx - the client plugin context.
 */
export function apply(ctx: ClientContext): void {
  ctx.inject(['imPanel'], (scoped) => {
    const panel = scoped.get('imPanel') as PanelClient
    scoped.effect(() => panel.tab({
      id: 'polish',
      title: '润色',
      description: '编辑主风格、随机子风格池、润色 Prompt 模板与按群策略，在线试写并查看改写对比记录',
      order: 50,
      icon: IconSparkleRegular,
      component: PolishTab,
    }), 'polish tab')
  })
}
