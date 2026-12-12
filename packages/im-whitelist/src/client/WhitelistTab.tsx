/**
 * The「白名单权限」tab in `dsh-im-panel`:
 * - Whitelisted chats & DMs with per-chat usage statistics & drill-down Session list modal
 * - Approval request queue & immutable audit log (approve / reject / revoke right from panel)
 * - Admin management (pick from approval chat members / known users, or add by open_id)
 *
 * @module dsh-im-whitelist/client/WhitelistTab
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  Button, IconCopyOutlineRegular, IconPlusOutlineRegular, IconRefreshOutlineRegular,
  IconSearchOutlineRegular, IconTrashOutlineRegular, Input, Modal, SegmentedControl, Tag,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  PanelActor, PanelApprovalRequest, PanelAuditEntry, PanelChatSessionsResponse,
  PanelCommandResult, PanelRequestStatus, PanelUserCandidatesResponse, PanelWhitelistItem,
  PanelWhitelistOverview, WhitelistChatType,
} from '../panel-types.ts'
import type { PanelTabProps } from './context.ts'

type SubView = 'whitelist' | 'requests' | 'admins' | 'audit'
type ChatTypeFilter = 'all' | 'group' | 'direct'
type RequestFilter = 'all' | PanelRequestStatus
type SessionRoleFilter = 'all' | 'router' | 'task' | 'other'
type AddChatMode = 'pick' | 'manual'
type AddAdminMode = 'pick' | 'manual'

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function formatTime(at: number | undefined): string {
  if (at === undefined) return '—'
  try {
    return new Date(at).toLocaleString('zh-CN', { hour12: false })
  } catch {
    return new Date(at).toISOString()
  }
}

function ago(at: number | undefined, now: number): string {
  if (at === undefined) return '暂无活动'
  const sec = Math.max(0, Math.round((now - at) / 1000))
  if (sec < 60) return '刚刚'
  if (sec < 3600) return `${String(Math.round(sec / 60))} 分钟前`
  if (sec < 86_400) return `${String(Math.round(sec / 3600))} 小时前`
  return `${String(Math.round(sec / 86_400))} 天前`
}

function chatTypeTag(type: WhitelistChatType): { label: string; tone: 'info' | 'neutral' | 'outline' | 'quiet' } {
  if (type === 'direct') return { label: '私聊', tone: 'info' }
  if (type === 'topic') return { label: '话题群', tone: 'neutral' }
  if (type === 'group') return { label: '群聊', tone: 'neutral' }
  return { label: '未知', tone: 'quiet' }
}

function sourceTag(source: PanelWhitelistItem['source']): { label: string; tone: 'success' | 'info' | 'quiet' } {
  if (source === 'approval') return { label: '飞书审批', tone: 'success' }
  if (source === 'panel') return { label: '后台添加', tone: 'info' }
  return { label: '默认内置', tone: 'quiet' }
}

function requestStatusTag(status: PanelRequestStatus): { label: string; tone: 'warning' | 'success' | 'danger' | 'quiet' } {
  switch (status) {
    case 'pending': return { label: '申请中 · 待审批', tone: 'warning' }
    case 'approved': return { label: '已同意授权', tone: 'success' }
    case 'rejected': return { label: '已拒绝', tone: 'danger' }
    case 'revoked': return { label: '已撤销', tone: 'quiet' }
  }
}

function auditActionTag(action: PanelAuditEntry['action']): { label: string; tone: 'info' | 'success' | 'danger' | 'warning' | 'quiet' } {
  switch (action) {
    case 'request': return { label: '发起申请', tone: 'info' }
    case 'approve': return { label: '同意授权', tone: 'success' }
    case 'reject': return { label: '拒绝申请', tone: 'danger' }
    case 'revoke': return { label: '撤销权限', tone: 'warning' }
    case 'panel_add': return { label: '后台加白', tone: 'success' }
    case 'panel_remove': return { label: '后台移出', tone: 'warning' }
    case 'admin_add': return { label: '添加管理员', tone: 'info' }
    case 'admin_remove': return { label: '移除管理员', tone: 'quiet' }
  }
}

function formatActor(actor: PanelActor | undefined): string {
  if (actor === undefined) return '—'
  if (actor.kind === 'panel') return actor.name ? `${actor.name}（后台）` : '后台运维'
  if (actor.kind === 'system') return actor.name ?? '默认配置'
  return actor.name ? `${actor.name} (${actor.id})` : actor.id
}

function shortId(raw: string, head = 10, tail = 6): string {
  if (raw.length <= head + tail + 1) return raw
  return `${raw.slice(0, head)}…${raw.slice(-tail)}`
}

function CopyChip({ label, raw, onCopied }: {
  readonly label: string
  readonly raw: string
  readonly onCopied: (text: string) => void
}): ReactNode {
  return (
    <button
      type="button"
      className="im-copyable"
      title={`${raw}\n点击复制`}
      onClick={() => {
        void navigator.clipboard?.writeText(raw).then(() => {
          onCopied(`已复制：${label}`)
        }).catch(() => {})
      }}
    >
      <span>{label}</span>
      <IconCopyOutlineRegular size={11} />
    </button>
  )
}

/** Main tab component. */
export function WhitelistTab({ read, command, toast, openSession, refresh }: PanelTabProps): ReactNode {
  const [data, setData] = useState<PanelWhitelistOverview | undefined>(undefined)
  const [error, setError] = useState<string | undefined>(undefined)
  const [busy, setBusy] = useState(false)

  const [view, setView] = useState<SubView>('whitelist')
  const [chatFilter, setChatFilter] = useState<ChatTypeFilter>('all')
  const [search, setSearch] = useState('')
  const [reqFilter, setReqFilter] = useState<RequestFilter>('all')

  // Per-chat session drill-down modal
  const [sessionModalChat, setSessionModalChat] = useState<string | undefined>(undefined)
  const [sessionData, setSessionData] = useState<PanelChatSessionsResponse | undefined>(undefined)
  const [sessionLoading, setSessionLoading] = useState(false)
  const [sessionError, setSessionError] = useState<string | undefined>(undefined)
  const [sessionRole, setSessionRole] = useState<SessionRoleFilter>('all')
  const [sessionQuery, setSessionQuery] = useState('')

  // Add whitelist modal
  const [addChatOpen, setAddChatOpen] = useState(false)
  const [addChatMode, setAddChatMode] = useState<AddChatMode>('pick')
  const [pickChatQuery, setPickChatQuery] = useState('')
  const [manualChatId, setManualChatId] = useState('')
  const [manualChatName, setManualChatName] = useState('')
  const [manualChatType, setManualChatType] = useState<'group' | 'direct' | 'topic'>('group')
  const [manualChatNote, setManualChatNote] = useState('')

  // Revoke confirm modal
  const [revokeTarget, setRevokeTarget] = useState<{ chatKey: string; label: string; requestId?: number } | undefined>(undefined)
  const [revokeNote, setRevokeNote] = useState('')

  // Add admin modal
  const [addAdminOpen, setAddAdminOpen] = useState(false)
  const [addAdminMode, setAddAdminMode] = useState<AddAdminMode>('pick')
  const [userCandidates, setUserCandidates] = useState<PanelUserCandidatesResponse | undefined>(undefined)
  const [usersLoading, setUsersLoading] = useState(false)
  const [pickUserQuery, setPickUserQuery] = useState('')
  const [manualAdminId, setManualAdminId] = useState('')
  const [manualAdminName, setManualAdminName] = useState('')
  const [manualAdminNote, setManualAdminNote] = useState('')

  const load = useCallback(async () => {
    try {
      const next = await read<PanelWhitelistOverview>('')
      setData(next)
      setError(undefined)
    } catch (err) {
      setError(errorText(err))
    }
  }, [read])

  useEffect(() => {
    void load()
  }, [load])

  const loadChatSessions = useCallback(async (chatKey: string) => {
    setSessionModalChat(chatKey)
    setSessionLoading(true)
    setSessionError(undefined)
    setSessionRole('all')
    setSessionQuery('')
    try {
      const res = await read<PanelChatSessionsResponse>('sessions', { chat: chatKey })
      setSessionData(res)
    } catch (err) {
      setSessionError(errorText(err))
      setSessionData(undefined)
    } finally {
      setSessionLoading(false)
    }
  }, [read])

  const loadUserCandidates = useCallback(async () => {
    setUsersLoading(true)
    try {
      const res = await read<PanelUserCandidatesResponse>('users')
      setUserCandidates(res)
    } catch (err) {
      toast(`加载候选人失败：${errorText(err)}`)
    } finally {
      setUsersLoading(false)
    }
  }, [read, toast])

  const exec = useCallback(async (body: Record<string, unknown>): Promise<boolean> => {
    setBusy(true)
    try {
      const res = await command<PanelCommandResult>(body)
      toast(res.text)
      await load()
      refresh()
      return res.ok
    } catch (err) {
      toast(`操作失败：${errorText(err)}`)
      return false
    } finally {
      setBusy(false)
    }
  }, [command, load, refresh, toast])

  // Filtered whitelist items
  const filteredWhitelist = useMemo(() => {
    if (!data) return []
    const q = search.trim().toLowerCase()
    return data.whitelist.filter((item) => {
      if (chatFilter === 'group' && item.chatType === 'direct') return false
      if (chatFilter === 'direct' && item.chatType !== 'direct') return false
      if (!q) return true
      const hay = [
        item.name ?? '',
        item.chatId,
        item.chatKey,
        item.note ?? '',
        formatActor(item.addedBy),
      ].join(' ').toLowerCase()
      return hay.includes(q)
    })
  }, [data, chatFilter, search])

  // Non-whitelisted known chat candidates for picker
  const pickableChats = useMemo(() => {
    if (!data) return []
    const q = pickChatQuery.trim().toLowerCase()
    return data.knownChats
      .filter(c => !c.whitelisted)
      .filter((c) => {
        if (!q) return true
        return `${c.name ?? ''} ${c.chatId} ${c.chatKey}`.toLowerCase().includes(q)
      })
  }, [data, pickChatQuery])

  // Filtered approval requests
  const filteredRequests = useMemo(() => {
    if (!data) return []
    const q = search.trim().toLowerCase()
    return data.requests.filter((req) => {
      if (reqFilter !== 'all' && req.status !== reqFilter) return false
      if (!q) return true
      const hay = [
        `#${String(req.id)}`,
        req.chatName ?? '',
        req.chatId,
        formatActor(req.applicant),
        formatActor(req.decidedBy),
        formatActor(req.revokedBy),
      ].join(' ').toLowerCase()
      return hay.includes(q)
    })
  }, [data, reqFilter, search])

  // Filtered audit log
  const filteredAudit = useMemo(() => {
    if (!data) return []
    const q = search.trim().toLowerCase()
    if (!q) return data.audit
    return data.audit.filter((item) => {
      const hay = [
        item.action,
        item.chatName ?? '',
        item.chatId ?? '',
        formatActor(item.actor),
        formatActor(item.applicant),
        formatActor(item.targetUser),
        item.note ?? '',
      ].join(' ').toLowerCase()
      return hay.includes(q)
    })
  }, [data, search])

  // Filtered sessions inside drill-down modal
  const filteredSessions = useMemo(() => {
    if (!sessionData) return []
    const q = sessionQuery.trim().toLowerCase()
    return sessionData.sessions.filter((s) => {
      if (sessionRole !== 'all' && s.role !== sessionRole) return false
      if (!q) return true
      const hay = `${s.title ?? ''} ${s.key} ${s.sessionId} ${s.owner} ${s.taskTitle ?? ''}`.toLowerCase()
      return hay.includes(q)
    })
  }, [sessionData, sessionRole, sessionQuery])

  // Filtered candidate users for admin picker
  const pickableUsers = useMemo(() => {
    const list = userCandidates?.users ?? []
    const q = pickUserQuery.trim().toLowerCase()
    if (!q) return list
    return list.filter(u => `${u.name ?? ''} ${u.userId}`.toLowerCase().includes(q))
  }, [userCandidates, pickUserQuery])

  const now = data?.now ?? Date.now()

  return (
    <div className="im-stack">
      {error ? (
        <div className="im-error">
          <span>{error}</span>
          <Button size="sm" variant="outline" onClick={() => { void load() }}>重试</Button>
        </div>
      ) : null}

      {data && !data.enabled ? (
        <div className="im-banner" data-tone="warn">
          <span>白名单拦截当前已关闭（enabled=false），所有群和私聊均直接放行。</span>
        </div>
      ) : null}

      {data && data.summary.adminCount === 0 ? (
        <div className="im-banner" data-tone="warn">
          <span>尚未配置审批管理员：目前无人可在「{data.approvalChatName}」审批卡片上点击同意/拒绝/撤销，请先添加管理员。</span>
          <Button
            size="sm"
            variant="primary"
            onClick={() => {
              setView('admins')
              setAddAdminOpen(true)
              setAddAdminMode('pick')
              void loadUserCandidates()
            }}
          >
            立即添加管理员
          </Button>
        </div>
      ) : null}

      {/* Top KPI Tiles */}
      {data ? (
        <div className="im-stats">
          <button type="button" className="im-stat" onClick={() => { setView('whitelist') }}>
            <span className="im-stat-label">白名单会话</span>
            <span className="im-stat-value">{data.summary.whitelistedTotal}</span>
            <span className="im-stat-hint">
              {`${String(data.summary.whitelistedGroups)} 群聊 · ${String(data.summary.whitelistedDirects)} 私聊`}
            </span>
          </button>
          <button type="button" className="im-stat" onClick={() => { setView('requests'); setReqFilter('pending') }}>
            <span className="im-stat-label">待审批申请</span>
            <span className="im-stat-value">{data.summary.pendingRequests}</span>
            <span className="im-stat-hint">
              {`累计 ${String(data.requests.length)} 条申请 · 发往「${data.approvalChatName}」`}
            </span>
          </button>
          <button type="button" className="im-stat" onClick={() => { setView('admins') }}>
            <span className="im-stat-label">审批管理员</span>
            <span className="im-stat-value">{data.summary.adminCount}</span>
            <span className="im-stat-hint">仅管理员可在飞书卡片上审批/撤销</span>
          </button>
          <div className="im-stat">
            <span className="im-stat-label">白名单使用统计</span>
            <span className="im-stat-value">{data.summary.totalSessions}</span>
            <span className="im-stat-hint">
              {`会话 · ${String(data.summary.totalTasks)} 任务 · ${String(data.summary.totalTriggers)} 触发 · ${String(data.summary.totalBlocked)} 拦截`}
            </span>
          </div>
        </div>
      ) : null}

      {/* Sub-navigation & global toolbar */}
      <div className="im-toolbar">
        <div className="im-filter-tabs" role="tablist">
          {([
            ['whitelist', '白名单与统计', data?.summary.whitelistedTotal],
            ['requests', '审批记录', data?.requests.length],
            ['admins', '管理员', data?.summary.adminCount],
            ['audit', '审计留档', data?.audit.length],
          ] as const).map(([id, label, count]) => (
            <button
              type="button"
              key={id}
              className="im-filter-tab"
              data-on={String(view === id)}
              onClick={() => { setView(id) }}
            >
              <span>{label}</span>
              {count === undefined ? null : <span className="im-muted">{count}</span>}
            </button>
          ))}
        </div>

        {view !== 'admins' ? (
          <Input
            className="im-search-grow"
            icon={<IconSearchOutlineRegular size={14} />}
            placeholder={
              view === 'whitelist'
                ? '搜索群名、私聊、chat_id 或备注…'
                : view === 'requests'
                  ? '搜索单号、群名、申请人、审批人…'
                  : '搜索审计事件、操作人、会话…'
            }
            value={search}
            onChange={(e) => { setSearch(e.target.value) }}
          />
        ) : <div style={{ flex: 1 }} />}

        <div className="im-row-actions">
          {view === 'whitelist' ? (
            <Button
              size="sm"
              variant="primary"
              icon={<IconPlusOutlineRegular size={14} />}
              disabled={busy}
              onClick={() => {
                setAddChatOpen(true)
                setAddChatMode('pick')
                setPickChatQuery('')
                setManualChatId('')
                setManualChatName('')
                setManualChatNote('')
              }}
            >
              添加白名单
            </Button>
          ) : null}
          {view === 'admins' ? (
            <Button
              size="sm"
              variant="primary"
              icon={<IconPlusOutlineRegular size={14} />}
              disabled={busy}
              onClick={() => {
                setAddAdminOpen(true)
                setAddAdminMode('pick')
                setPickUserQuery('')
                setManualAdminId('')
                setManualAdminName('')
                setManualAdminNote('')
                void loadUserCandidates()
              }}
            >
              添加管理员
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="outline"
            icon={<IconRefreshOutlineRegular size={14} />}
            disabled={busy}
            onClick={() => { void load(); refresh() }}
          >
            刷新
          </Button>
        </div>
      </div>

      {/* VIEW 1: Whitelisted Chats + Usage Stats */}
      {view === 'whitelist' ? (
        <section className="im-card">
          <header className="im-card-head">
            <div className="im-card-head-text">
              <h3 className="im-card-title">{`白名单群聊 / 私聊（${String(filteredWhitelist.length)}）`}</h3>
              <p className="im-card-hint">
                {data?.approvalChatId
                  ? `白名单外群/私聊触发时自动引导申请，审批卡片发送至「${data.approvalChatName}」(${data.approvalChatId})`
                  : '展示当前已授权的群聊与私聊、使用统计，以及按群/私聊查看对应 Session 列表'}
              </p>
            </div>
            <div className="im-card-actions">
              <SegmentedControl
                id="tw-chat-type-filter"
                value={chatFilter}
                label="会话类型筛选"
                options={[
                  { value: 'all', label: '全部' },
                  { value: 'group', label: '群聊' },
                  { value: 'direct', label: '私聊' },
                ]}
                onChange={(v) => { setChatFilter(v as ChatTypeFilter) }}
              />
            </div>
          </header>

          {!data ? (
            <p className="im-empty">读取中…</p>
          ) : filteredWhitelist.length === 0 ? (
            <p className="im-empty">
              {data.whitelist.length === 0 ? '白名单为空，点击右上角「添加白名单」授权群聊或私聊' : '没有匹配当前筛选条件的白名单会话'}
            </p>
          ) : (
            <div className="im-list">
              {filteredWhitelist.map((item) => {
                const ct = chatTypeTag(item.chatType)
                const src = sourceTag(item.source)
                const label = item.name || item.chatId
                return (
                  <div className="im-list-row" key={item.chatKey}>
                    <div className="im-row-main">
                      <div className="im-row-top">
                        <span className="im-row-title">{label}</span>
                        <Tag tone={ct.tone}>{ct.label}</Tag>
                        <Tag tone={src.tone}>{src.label}</Tag>
                        {item.requestId !== undefined ? <Tag tone="outline">{`单号 #${String(item.requestId)}`}</Tag> : null}
                      </div>

                      <div className="im-row-meta">
                        <CopyChip label={item.chatId} raw={item.chatKey} onCopied={toast} />
                        <span>{`授权人：${formatActor(item.addedBy)}`}</span>
                        <span>{`加入时间：${formatTime(item.addedAt)}`}</span>
                        <span>{`最近活跃：${ago(item.stats.lastActiveAt, now)}`}</span>
                      </div>

                      {item.note ? <div className="im-note">{`备注：${item.note}`}</div> : null}

                      <div className="tw-metrics">
                        <span className="tw-metric">
                          会话 <strong>{item.stats.totalSessions}</strong>
                          <span className="im-muted">{`(${String(item.stats.routerSessions)} 路由 / ${String(item.stats.taskSessions)} 任务)`}</span>
                        </span>
                        <span className="tw-metric">
                          24h 活跃会话 <strong>{item.stats.activeSessions24h}</strong>
                        </span>
                        <span className="tw-metric">
                          任务 <strong>{item.stats.totalTasks}</strong>
                          {item.stats.tasks7d > 0 ? <span className="im-muted">{`(7日 +${String(item.stats.tasks7d)})`}</span> : null}
                        </span>
                        <span className="tw-metric">
                          触发 <strong>{item.stats.addressedTriggers}</strong>
                          {item.stats.triggers7d > 0 ? <span className="im-muted">{`(7日 ${String(item.stats.triggers7d)})`}</span> : null}
                        </span>
                        <span className="tw-metric">
                          完成轮次 <strong>{item.stats.turnsCompleted}</strong>
                          {item.stats.turnsErrored > 0 ? <span className="im-error-text">{`(${String(item.stats.turnsErrored)} 异常)`}</span> : null}
                        </span>
                        <span className="tw-metric">
                          历史消息 <strong>{Math.max(item.stats.storedMessageSeq, item.stats.totalMessages)}</strong>
                        </span>
                        {item.stats.uniqueUsers > 0 ? (
                          <span className="tw-metric">
                            活跃成员 <strong>{item.stats.uniqueUsers}</strong>
                          </span>
                        ) : null}
                      </div>
                    </div>

                    <div className="im-row-side">
                      <div className="im-row-actions">
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => { void loadChatSessions(item.chatKey) }}
                        >
                          {`查看会话 (${String(item.stats.totalSessions)})`}
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={busy}
                          onClick={() => {
                            setRevokeTarget({ chatKey: item.chatKey, label, requestId: item.requestId })
                            setRevokeNote('')
                          }}
                        >
                          撤销权限
                        </Button>
                      </div>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </section>
      ) : null}

      {/* VIEW 2: Approval Requests */}
      {view === 'requests' ? (
        <section className="im-card">
          <header className="im-card-head">
            <div className="im-card-head-text">
              <h3 className="im-card-title">{`白名单审批记录（${String(filteredRequests.length)}）`}</h3>
              <p className="im-card-hint">记录每一次白名单申请的群名、申请人、同意/拒绝审批人及撤销人，所有操作均同步更新飞书卡片并留档</p>
            </div>
            <div className="im-card-actions">
              <SegmentedControl
                id="tw-req-filter"
                value={reqFilter}
                label="审批状态筛选"
                options={[
                  { value: 'all', label: '全部' },
                  { value: 'pending', label: '待审批' },
                  { value: 'approved', label: '已同意' },
                  { value: 'rejected', label: '已拒绝' },
                  { value: 'revoked', label: '已撤销' },
                ]}
                onChange={(v) => { setReqFilter(v as RequestFilter) }}
              />
            </div>
          </header>

          {!data ? (
            <p className="im-empty">读取中…</p>
          ) : filteredRequests.length === 0 ? (
            <p className="im-empty">暂无符合条件的白名单申请记录</p>
          ) : (
            <div className="im-list">
              {filteredRequests.map((req: PanelApprovalRequest) => {
                const st = requestStatusTag(req.status)
                const ct = chatTypeTag(req.chatType)
                const label = req.chatName || req.chatId
                return (
                  <div className="im-list-row" key={req.id}>
                    <div className="im-row-main">
                      <div className="im-row-top">
                        <Tag tone="outline">{`#${String(req.id)}`}</Tag>
                        <span className="im-row-title">{label}</span>
                        <Tag tone={ct.tone}>{ct.label}</Tag>
                        <Tag tone={st.tone}>{st.label}</Tag>
                      </div>
                      <div className="im-row-meta">
                        <CopyChip label={req.chatId} raw={req.chatKey} onCopied={toast} />
                        <span>{`申请人：${formatActor(req.applicant)}`}</span>
                        <span>{`申请时间：${formatTime(req.requestedAt)}`}</span>
                      </div>
                      {req.decidedBy ? (
                        <div className="im-row-meta">
                          <span>{`${req.status === 'rejected' ? '拒绝人' : '审批人'}：${formatActor(req.decidedBy)}`}</span>
                          <span>{`审批时间：${formatTime(req.decidedAt)}`}</span>
                          {req.decisionNote ? <span>{`备注：${req.decisionNote}`}</span> : null}
                        </div>
                      ) : null}
                      {req.revokedBy ? (
                        <div className="im-row-meta">
                          <span>{`撤销人：${formatActor(req.revokedBy)}`}</span>
                          <span>{`撤销时间：${formatTime(req.revokedAt)}`}</span>
                          {req.revokeNote ? <span>{`撤销原因：${req.revokeNote}`}</span> : null}
                        </div>
                      ) : null}
                    </div>

                    <div className="im-row-side">
                      <div className="im-row-actions">
                        {req.status === 'pending' ? (
                          <>
                            <Button
                              size="sm"
                              variant="primary"
                              disabled={busy}
                              onClick={() => { void exec({ action: 'request-approve', requestId: req.id }) }}
                            >
                              同意授权
                            </Button>
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={busy}
                              onClick={() => { void exec({ action: 'request-reject', requestId: req.id }) }}
                            >
                              拒绝
                            </Button>
                          </>
                        ) : null}
                        {req.status === 'approved' ? (
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={busy}
                            onClick={() => {
                              setRevokeTarget({ chatKey: req.chatKey, label, requestId: req.id })
                              setRevokeNote('')
                            }}
                          >
                            撤销权限
                          </Button>
                        ) : null}
                      </div>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </section>
      ) : null}

      {/* VIEW 3: Admins */}
      {view === 'admins' ? (
        <section className="im-card">
          <header className="im-card-head">
            <div className="im-card-head-text">
              <h3 className="im-card-title">{`审批管理员（${String(data?.admins.length ?? 0)}）`}</h3>
              <p className="im-card-hint">只有管理员可以在「{data?.approvalChatName ?? '审批群'}」的飞书审批卡片上点击同意授权、拒绝或撤销权限</p>
            </div>
          </header>

          {!data ? (
            <p className="im-empty">读取中…</p>
          ) : data.admins.length === 0 ? (
            <p className="im-empty">当前未配置任何管理员，请点击右上角「添加管理员」</p>
          ) : (
            <div className="im-list">
              {data.admins.map((admin) => (
                <div className="im-list-row" key={admin.userId}>
                  <div className="im-row-main">
                    <div className="im-row-top">
                      <span className="im-row-title">{admin.name || admin.userId}</span>
                      <Tag tone={admin.source === 'panel' ? 'info' : 'quiet'}>
                        {admin.source === 'panel' ? '后台添加' : '静态配置'}
                      </Tag>
                    </div>
                    <div className="im-row-meta">
                      <CopyChip label={admin.userId} raw={admin.userId} onCopied={toast} />
                      <span>{`添加时间：${formatTime(admin.addedAt)}`}</span>
                      {admin.note ? <span>{`备注：${admin.note}`}</span> : null}
                    </div>
                  </div>
                  <div className="im-row-side">
                    <Button
                      size="sm"
                      variant="ghost"
                      icon={<IconTrashOutlineRegular size={14} />}
                      disabled={busy}
                      onClick={() => { void exec({ action: 'admin-remove', userId: admin.userId }) }}
                    >
                      移除
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      ) : null}

      {/* VIEW 4: Audit Log */}
      {view === 'audit' ? (
        <section className="im-card">
          <header className="im-card-head">
            <div className="im-card-head-text">
              <h3 className="im-card-title">{`权限审计留档（${String(filteredAudit.length)}）`}</h3>
              <p className="im-card-hint">不可篡改的操作流水，按时间倒序记录每一次申请、同意、拒绝、撤销及管理员变更</p>
            </div>
          </header>
          {!data ? (
            <p className="im-empty">读取中…</p>
          ) : filteredAudit.length === 0 ? (
            <p className="im-empty">暂无审计记录</p>
          ) : (
            <div className="im-list">
              {filteredAudit.map((entry) => {
                const tag = auditActionTag(entry.action)
                return (
                  <div className="im-list-row" key={entry.id}>
                    <div className="im-row-main">
                      <div className="im-row-top">
                        <Tag tone={tag.tone}>{tag.label}</Tag>
                        {entry.chatName || entry.chatId ? (
                          <span className="im-row-title">{entry.chatName || entry.chatId}</span>
                        ) : null}
                        {entry.targetUser ? (
                          <span className="im-row-title">{formatActor(entry.targetUser)}</span>
                        ) : null}
                        {entry.requestId !== undefined ? <Tag tone="outline">{`单号 #${String(entry.requestId)}`}</Tag> : null}
                      </div>
                      <div className="im-row-meta">
                        <span>{`操作人：${formatActor(entry.actor)}`}</span>
                        {entry.applicant ? <span>{`申请人：${formatActor(entry.applicant)}`}</span> : null}
                        {entry.chatId ? <CopyChip label={entry.chatId} raw={entry.chatKey ?? entry.chatId} onCopied={toast} /> : null}
                        <span>{formatTime(entry.at)}</span>
                      </div>
                      {entry.note ? <div className="im-note">{`备注：${entry.note}`}</div> : null}
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </section>
      ) : null}

      {/* MODAL 1: Per-Chat Session List & Stats */}
      <Modal
        open={sessionModalChat !== undefined}
        onClose={() => { setSessionModalChat(undefined) }}
        className="tw-modal-wide"
        title={sessionData ? `会话列表 · ${sessionData.chatName || sessionData.chatId}` : '会话列表'}
        description={sessionModalChat}
        closeLabel="关闭"
        footer={(
          <div className="im-row-actions">
            {sessionModalChat ? (
              <Button size="sm" variant="outline" onClick={() => { void loadChatSessions(sessionModalChat) }}>
                刷新会话
              </Button>
            ) : null}
            <Button size="sm" variant="primary" onClick={() => { setSessionModalChat(undefined) }}>关闭</Button>
          </div>
        )}
      >
        {sessionLoading ? (
          <p className="im-empty">正在读取该群/私聊的会话列表…</p>
        ) : sessionError ? (
          <div className="im-error"><span>{sessionError}</span></div>
        ) : sessionData ? (
          <div className="im-stack" style={{ gap: 10 }}>
            <div className="tw-modal-stats">
              <div className="tw-mini-stat">
                <span className="tw-mini-stat-label">总会话</span>
                <span className="tw-mini-stat-value">{sessionData.stats.totalSessions}</span>
              </div>
              <div className="tw-mini-stat">
                <span className="tw-mini-stat-label">24h 活跃</span>
                <span className="tw-mini-stat-value">{sessionData.stats.activeSessions24h}</span>
              </div>
              <div className="tw-mini-stat">
                <span className="tw-mini-stat-label">任务总数</span>
                <span className="tw-mini-stat-value">{sessionData.stats.totalTasks}</span>
              </div>
              <div className="tw-mini-stat">
                <span className="tw-mini-stat-label">触发 / 轮次</span>
                <span className="tw-mini-stat-value">
                  {`${String(sessionData.stats.addressedTriggers)} / ${String(sessionData.stats.turnsCompleted)}`}
                </span>
              </div>
              <div className="tw-mini-stat">
                <span className="tw-mini-stat-label">历史消息</span>
                <span className="tw-mini-stat-value">
                  {Math.max(sessionData.stats.storedMessageSeq, sessionData.stats.totalMessages)}
                </span>
              </div>
            </div>

            <div className="tw-inline-bar">
              <SegmentedControl
                id="tw-session-role"
                value={sessionRole}
                label="按角色筛选"
                options={[
                  { value: 'all', label: `全部 (${String(sessionData.sessions.length)})` },
                  { value: 'router', label: `群路由 (${String(sessionData.stats.routerSessions)})` },
                  { value: 'task', label: `任务 (${String(sessionData.stats.taskSessions)})` },
                  { value: 'other', label: '其他' },
                ]}
                onChange={(v) => { setSessionRole(v as SessionRoleFilter) }}
              />
              <Input
                className="im-search-grow"
                icon={<IconSearchOutlineRegular size={14} />}
                placeholder="搜索会话标题、key 或 sessionId…"
                value={sessionQuery}
                onChange={(e) => { setSessionQuery(e.target.value) }}
              />
            </div>

            {filteredSessions.length === 0 ? (
              <p className="im-empty">该会话下暂无匹配的 Session</p>
            ) : (
              <div className="tw-session-scroll">
                {filteredSessions.map((s) => (
                  <div className="tw-subrow" key={s.sessionId}>
                    <div className="tw-subrow-main">
                      <div className="im-row-top">
                        <span className="im-row-title">{s.title ?? s.key}</span>
                        <Tag tone={s.role === 'router' ? 'info' : s.role === 'task' ? 'neutral' : 'quiet'}>
                          {s.role === 'router' ? '群路由' : s.role === 'task' ? '任务 Worker' : s.owner}
                        </Tag>
                        {s.taskId !== undefined ? <Tag tone="outline">{`#${String(s.taskId)}`}</Tag> : null}
                        {s.auth?.exclusive ? (
                          <Tag tone="warning">{`独占：${s.auth.owner?.name ?? s.auth.owner?.id ?? '?'}`}</Tag>
                        ) : null}
                      </div>
                      <div className="im-row-meta">
                        <CopyChip label={shortId(s.sessionId, 10, 6)} raw={s.sessionId} onCopied={toast} />
                        <span>{`第 ${String(s.generation)} 代`}</span>
                        <span>{`创建：${formatTime(s.createdAt)}`}</span>
                        <span>{`活跃：${ago(s.lastActiveAt, now)}`}</span>
                      </div>
                    </div>
                    <div className="im-row-actions">
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => {
                          setSessionModalChat(undefined)
                          openSession(s.sessionId)
                        }}
                      >
                        打开会话
                      </Button>
                      {s.pageUrl ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => { window.open(s.pageUrl, '_blank', 'noopener') }}
                        >
                          只读页
                        </Button>
                      ) : null}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : null}
      </Modal>

      {/* MODAL 2: Add Whitelist Chat/DM */}
      <Modal
        open={addChatOpen}
        onClose={() => { setAddChatOpen(false) }}
        className="tw-modal-wide"
        title="添加白名单群聊 / 私聊"
        description="可直接从线上已有会话中一键勾选添加，或手动输入飞书 chat_id（oc_xxx）"
        closeLabel="关闭"
        footer={(
          <div className="im-row-actions">
            <Button size="sm" variant="ghost" onClick={() => { setAddChatOpen(false) }}>关闭</Button>
            {addChatMode === 'manual' ? (
              <Button
                size="sm"
                variant="primary"
                disabled={busy || !manualChatId.trim()}
                onClick={() => {
                  void exec({
                    action: 'whitelist-add',
                    chat: manualChatId.trim(),
                    name: manualChatName.trim() || undefined,
                    chatType: manualChatType,
                    note: manualChatNote.trim() || undefined,
                  }).then((ok) => { if (ok) setAddChatOpen(false) })
                }}
              >
                确认添加
              </Button>
            ) : null}
          </div>
        )}
      >
        <div className="im-stack" style={{ gap: 12 }}>
          <SegmentedControl
            id="tw-add-chat-mode"
            value={addChatMode}
            label="添加方式"
            options={[
              { value: 'pick', label: `从已知群/私聊选择 (${String(pickableChats.length)})` },
              { value: 'manual', label: '手动输入 chat_id' },
            ]}
            onChange={(v) => { setAddChatMode(v as AddChatMode) }}
          />

          {addChatMode === 'pick' ? (
            <div className="im-stack" style={{ gap: 10 }}>
              <Input
                icon={<IconSearchOutlineRegular size={14} />}
                placeholder="按群名、私聊用户名或 oc_xxx 搜索…"
                value={pickChatQuery}
                onChange={(e) => { setPickChatQuery(e.target.value) }}
              />
              {pickableChats.length === 0 ? (
                <p className="im-empty">没有未入白名单的已知会话（可切换到「手动输入 chat_id」）</p>
              ) : (
                <div className="tw-scroll-box">
                  {pickableChats.map((c) => {
                    const ct = chatTypeTag(c.chatType)
                    return (
                      <div className="tw-subrow" key={c.chatKey}>
                        <div className="tw-subrow-main">
                          <div className="im-row-top">
                            <span className="im-row-title">{c.name || c.chatId}</span>
                            <Tag tone={ct.tone}>{ct.label}</Tag>
                            {c.pendingRequestId !== undefined ? (
                              <Tag tone="warning">{`申请中 #${String(c.pendingRequestId)}`}</Tag>
                            ) : null}
                          </div>
                          <div className="im-row-meta">
                            <span className="im-mono">{c.chatId}</span>
                            <span>{`历史会话 ${String(c.totalSessions)}`}</span>
                            {c.blockedTriggers > 0 ? <span>{`已拦截 ${String(c.blockedTriggers)} 次`}</span> : null}
                            {c.lastActiveAt ? <span>{`最近：${ago(c.lastActiveAt, now)}`}</span> : null}
                          </div>
                        </div>
                        <Button
                          size="sm"
                          variant="primary"
                          disabled={busy}
                          onClick={() => {
                            void exec({
                              action: 'whitelist-add',
                              chat: c.chatKey,
                              name: c.name,
                              chatType: c.chatType,
                            })
                          }}
                        >
                          加入白名单
                        </Button>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          ) : (
            <div className="im-form">
              <label className="im-field">
                <span className="im-field-label">群聊 / 私聊 ID（必填）</span>
                <Input
                  placeholder="例如：oc_xxxxxxxxxxxxxxxx"
                  value={manualChatId}
                  onChange={(e) => { setManualChatId(e.target.value) }}
                />
              </label>
              <label className="im-field">
                <span className="im-field-label">类型</span>
                <SegmentedControl
                  id="tw-manual-chat-type"
                  value={manualChatType}
                  label="会话类型"
                  options={[
                    { value: 'group', label: '群聊' },
                    { value: 'direct', label: '私聊' },
                    { value: 'topic', label: '话题群' },
                  ]}
                  onChange={(v) => { setManualChatType(v as 'group' | 'direct' | 'topic') }}
                />
              </label>
              <label className="im-field">
                <span className="im-field-label">显示名称（可选，留空自动拉取群名）</span>
                <Input
                  placeholder="例如：研发值班群"
                  value={manualChatName}
                  onChange={(e) => { setManualChatName(e.target.value) }}
                />
              </label>
              <label className="im-field">
                <span className="im-field-label">备注（可选）</span>
                <Input
                  placeholder="例如：值班排查使用"
                  value={manualChatNote}
                  onChange={(e) => { setManualChatNote(e.target.value) }}
                />
              </label>
            </div>
          )}
        </div>
      </Modal>

      {/* MODAL 3: Revoke Confirmation */}
      <Modal
        open={revokeTarget !== undefined}
        onClose={() => { setRevokeTarget(undefined) }}
        className="im-modal"
        title={revokeTarget ? `确认撤销白名单权限 · ${revokeTarget.label}` : '确认撤销'}
        description={revokeTarget?.chatKey}
        closeLabel="取消"
        footer={(
          <div className="im-row-actions">
            <Button size="sm" variant="ghost" onClick={() => { setRevokeTarget(undefined) }}>取消</Button>
            <Button
              size="sm"
              variant="primary"
              disabled={busy}
              onClick={() => {
                if (!revokeTarget) return
                const target = revokeTarget
                void exec({
                  action: 'whitelist-remove',
                  chatKey: target.chatKey,
                  note: revokeNote.trim() || undefined,
                }).then((ok) => { if (ok) setRevokeTarget(undefined) })
              }}
            >
              确认撤销
            </Button>
          </div>
        )}
      >
        <div className="im-form">
          <p className="im-note">
            撤销后该群/私聊将立即无法触发 {data?.agentName ?? 'IM Agent'}，正在运行的会话会被中止，已关联的飞书审批卡片也将同步更新为「已撤销」并记录留档。
          </p>
          <label className="im-field">
            <span className="im-field-label">撤销原因（可选，写入留档）</span>
            <Input
              placeholder="例如：临时排查已结束"
              value={revokeNote}
              onChange={(e) => { setRevokeNote(e.target.value) }}
            />
          </label>
        </div>
      </Modal>

      {/* MODAL 4: Add Admin */}
      <Modal
        open={addAdminOpen}
        onClose={() => { setAddAdminOpen(false) }}
        className="tw-modal-wide"
        title="添加审批管理员"
        description={`从「${data?.approvalChatName ?? '审批群'}」群成员及已知用户中直接选择，或手动输入飞书 open_id（ou_xxx）`}
        closeLabel="关闭"
        footer={(
          <div className="im-row-actions">
            <Button size="sm" variant="ghost" onClick={() => { setAddAdminOpen(false) }}>关闭</Button>
            {addAdminMode === 'manual' ? (
              <Button
                size="sm"
                variant="primary"
                disabled={busy || !manualAdminId.trim()}
                onClick={() => {
                  void exec({
                    action: 'admin-add',
                    userId: manualAdminId.trim(),
                    name: manualAdminName.trim() || undefined,
                    note: manualAdminNote.trim() || undefined,
                  }).then((ok) => { if (ok) setAddAdminOpen(false) })
                }}
              >
                确认添加
              </Button>
            ) : null}
          </div>
        )}
      >
        <div className="im-stack" style={{ gap: 12 }}>
          <SegmentedControl
            id="tw-add-admin-mode"
            value={addAdminMode}
            label="添加方式"
            options={[
              { value: 'pick', label: '从群成员 / 已知用户选择' },
              { value: 'manual', label: '手动输入 open_id' },
            ]}
            onChange={(v) => { setAddAdminMode(v as AddAdminMode) }}
          />

          {addAdminMode === 'pick' ? (
            <div className="im-stack" style={{ gap: 10 }}>
              <div className="tw-inline-bar">
                <Input
                  className="im-search-grow"
                  icon={<IconSearchOutlineRegular size={14} />}
                  placeholder="按姓名或 ou_xxx 搜索…"
                  value={pickUserQuery}
                  onChange={(e) => { setPickUserQuery(e.target.value) }}
                />
                <Button size="sm" variant="outline" disabled={usersLoading} onClick={() => { void loadUserCandidates() }}>
                  重新拉取成员
                </Button>
              </div>
              {userCandidates?.approvalChatError ? (
                <div className="im-banner" data-tone="warn">
                  <span>{`拉取「${data?.approvalChatName ?? '审批群'}」成员失败：${userCandidates.approvalChatError}`}</span>
                </div>
              ) : null}
              {usersLoading ? (
                <p className="im-empty">正在读取群成员列表…</p>
              ) : pickableUsers.length === 0 ? (
                <p className="im-empty">未找到匹配成员，请切换到「手动输入 open_id」添加</p>
              ) : (
                <div className="tw-scroll-box">
                  {pickableUsers.map((u) => {
                    const already = data?.admins.some(a => a.userId === u.userId) ?? u.isAdmin
                    return (
                      <div className="tw-subrow" key={u.userId}>
                        <div className="tw-subrow-main">
                          <div className="im-row-top">
                            <span className="im-row-title">{u.name || u.userId}</span>
                            <Tag tone={u.source === 'approval-chat' ? 'info' : 'quiet'}>
                              {u.source === 'approval-chat' ? data?.approvalChatName ?? '审批群成员' : '已知用户'}
                            </Tag>
                            {already ? <Tag tone="success">已是管理员</Tag> : null}
                          </div>
                          <div className="im-row-meta">
                            <span className="im-mono">{u.userId}</span>
                          </div>
                        </div>
                        <Button
                          size="sm"
                          variant={already ? 'ghost' : 'primary'}
                          disabled={busy || already}
                          onClick={() => {
                            void exec({ action: 'admin-add', userId: u.userId, name: u.name })
                          }}
                        >
                          {already ? '已添加' : '设为管理员'}
                        </Button>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          ) : (
            <div className="im-form">
              <label className="im-field">
                <span className="im-field-label">飞书用户 open_id（必填）</span>
                <Input
                  placeholder="例如：ou_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
                  value={manualAdminId}
                  onChange={(e) => { setManualAdminId(e.target.value) }}
                />
              </label>
              <label className="im-field">
                <span className="im-field-label">姓名（可选）</span>
                <Input
                  placeholder="例如：张三"
                  value={manualAdminName}
                  onChange={(e) => { setManualAdminName(e.target.value) }}
                />
              </label>
              <label className="im-field">
                <span className="im-field-label">备注（可选）</span>
                <Input
                  placeholder="例如：团队管理员"
                  value={manualAdminNote}
                  onChange={(e) => { setManualAdminNote(e.target.value) }}
                />
              </label>
            </div>
          )}
        </div>
      </Modal>
    </div>
  )
}
