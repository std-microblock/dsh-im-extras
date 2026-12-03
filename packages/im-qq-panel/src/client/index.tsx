/**
 * Browser half of `dsh-im-qq-panel`: the panel's “QQ 菜单面板” tab — platform menu & panels
 * diffed against configuration, sync & dry-run actions, and Modal delete confirmation.
 */
import {
  Button, IconLayersOutlineRegular, IconRefreshOutlineRegular, Modal, Tag, type TagTone,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { useCallback, useEffect, useState } from 'react'
import type { ClientContext, PanelClient, TabProps } from './panel.ts'

interface MenuItem { type: string; name: string; send_message?: string; link?: string; switch?: { switch_id?: string }; sub_menu_items?: unknown[] }
interface PanelRecord { panel_id: string; scope?: string; target_type?: string; version?: number; panel?: { items?: { name?: string }[]; remark?: string } }
interface DesiredPanel { key: string; scope: string; targetType: string; source: string; remark: string; labels: string[] }
interface PanelAction { type: string; panelId?: string; panel?: { key: string }; reason?: string; message?: string; remark?: string; op?: string; openIds?: string[] }
interface Report {
  bot: string
  menu: { remote: { version: number; menu: { items?: MenuItem[] } }; desired: { items: MenuItem[] }; managed: boolean; plan: { changed: boolean; remoteItemCount: number; desiredItemCount: number } }
  desired: DesiredPanel[]
  records: PanelRecord[]
  panels: PanelAction[]
  warnings: string[]
}
interface State { bots: { id: string; online: boolean }[]; bot?: string; report?: Report; error?: string }

const ACTION: Record<string, { label: string; tone: TagTone }> = {
  create: { label: '新建', tone: 'success' },
  recreate: { label: '重建', tone: 'warning' },
  update: { label: '更新', tone: 'info' },
  unchanged: { label: '一致', tone: 'neutral' },
  target: { label: '关联对象', tone: 'info' },
  delete: { label: '删除', tone: 'danger' },
  warn: { label: '提示', tone: 'warning' },
}

function menuExtra(item: MenuItem): string {
  if (item.type === 'send_message') return item.send_message ?? ''
  if (item.type === 'link') return item.link ?? ''
  if (item.type === 'switch') return `switch_id=${item.switch?.switch_id ?? ''}`
  return `${(item.sub_menu_items ?? []).length} 个子项`
}

function QqPanelTab({ read, command, toast }: TabProps) {
  const [bot, setBot] = useState('')
  const [state, setState] = useState<State | undefined>()
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState('')
  const [error, setError] = useState<string | undefined>()
  const [deleting, setDeleting] = useState<PanelRecord | undefined>()

  const load = useCallback(async () => {
    setBusy(true)
    setError(undefined)
    try {
      setState(await read<State>('', { bot: bot || undefined }))
    } catch (err) {
      const msg = String((err as Error).message ?? err)
      setError(msg)
      toast(msg)
    } finally {
      setBusy(false)
    }
  }, [read, bot, toast])

  useEffect(() => { void load() }, [load])

  const run = async (body: Record<string, unknown>) => {
    setBusy(true)
    try {
      const answer = await command({ ...body, ...state?.bot ? { bot: state.bot } : {} })
      setResult(answer.text)
      toast(answer.ok ? '操作完成' : '有失败项，详见下方结果')
    } catch (err) {
      toast(String((err as Error).message ?? err))
    } finally {
      setBusy(false)
      void load()
    }
  }

  const report = state?.report
  const pending = report?.panels.filter(action => action.type !== 'unchanged' && action.type !== 'warn') ?? []

  return (
    <div className="im-stack">
      <div className="im-toolbar">
        <select className="im-select" value={bot} onChange={e => setBot(e.target.value)}>
          <option value="">第一个在线的 QQ 机器人</option>
          {state?.bots.map(item => (
            <option key={item.id} value={item.id}>{`${item.id}${item.online ? '' : '（离线）'}`}</option>
          ))}
        </select>
        <Button size="sm" variant="primary" onClick={() => { void run({ action: 'sync' }) }} disabled={busy || !report}>
          同步菜单与面板
        </Button>
        <Button size="sm" variant="outline" onClick={() => { void run({ action: 'sync', resources: ['menu'] }) }} disabled={busy || !report}>
          只同步菜单
        </Button>
        <Button size="sm" variant="outline" onClick={() => { void run({ action: 'sync', resources: ['panels'] }) }} disabled={busy || !report}>
          只同步面板
        </Button>
        <Button size="sm" variant="ghost" onClick={() => { void run({ action: 'sync', dryRun: true }) }} disabled={busy || !report}>
          演练对比
        </Button>
        <Button size="sm" variant="ghost" icon={<IconRefreshOutlineRegular size={14} />} onClick={() => { void load() }} disabled={busy}>
          刷新
        </Button>
      </div>

      {error ? (
        <div className="im-error">
          <span>{error}</span>
          <Button size="sm" variant="outline" onClick={() => { void load() }}>重试</Button>
        </div>
      ) : null}

      {state?.error ? <div className="im-banner" data-tone="warn"><span>{state.error}</span></div> : null}

      {result ? (
        <section className="im-card">
          <header className="im-card-head">
            <h3 className="im-card-title">最近同步结果</h3>
            <Button size="sm" variant="ghost" onClick={() => setResult('')}>收起</Button>
          </header>
          <div className="im-card-body">
            <pre className="im-code-block">{result}</pre>
          </div>
        </section>
      ) : null}

      {state === undefined && busy ? <p className="im-empty">正在读取 QQ 平台菜单与面板状态…</p> : null}

      {report ? (
        <>
          <section className="im-card">
            <header className="im-card-head">
              <div className="im-row">
                <h3 className="im-card-title">自定义菜单（单聊）</h3>
                <span className="im-chip">{`平台版本 ${report.menu.remote.version}`}</span>
                {!report.menu.managed
                  ? <Tag tone="neutral">配置为空，不改动平台</Tag>
                  : report.menu.plan.changed
                    ? <Tag tone="warning">{`${report.menu.plan.remoteItemCount} → ${report.menu.plan.desiredItemCount} 项待下发`}</Tag>
                    : <Tag tone="success">与配置一致</Tag>}
              </div>
            </header>
            {(report.menu.remote.menu.items ?? []).length === 0 ? (
              <p className="im-empty">平台当前没有菜单项</p>
            ) : (
              <div className="im-list">
                {(report.menu.remote.menu.items ?? []).map((item, index) => (
                  <div className="im-list-row" key={index}>
                    <div className="im-row-main">
                      <div className="im-row-top">
                        <span className="im-code">{`#${index + 1}`}</span>
                        <Tag tone="outline">{item.type}</Tag>
                        <span className="im-row-title">{item.name}</span>
                        {menuExtra(item) ? <span className="im-muted">{`→ ${menuExtra(item)}`}</span> : null}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="im-card">
            <header className="im-card-head">
              <div className="im-row">
                <h3 className="im-card-title">平台已生效指令面板</h3>
                <span className="im-chip">{`${report.records.length} 个`}</span>
              </div>
            </header>
            {report.records.length === 0 ? (
              <p className="im-empty">平台当前没有已生效的指令面板</p>
            ) : (
              <div className="im-list">
                {report.records.map(record => (
                  <div className="im-list-row" key={record.panel_id}>
                    <div className="im-row-main">
                      <div className="im-row-top">
                        <span className="im-code">{record.panel_id}</span>
                        {record.scope ? <Tag tone="info">{record.scope}</Tag> : null}
                        {record.target_type ? <Tag tone="outline">{record.target_type}</Tag> : null}
                        <span className="im-chip">{`v${record.version ?? '-'}`}</span>
                        {record.panel?.remark ? <span className="im-row-title">{record.panel.remark}</span> : null}
                      </div>
                      {(record.panel?.items ?? []).length > 0 ? (
                        <div className="im-chips">
                          {(record.panel?.items ?? []).map((item, idx) => (
                            <span className="im-chip" key={idx}>{item.name ?? '未命名'}</span>
                          ))}
                        </div>
                      ) : null}
                    </div>
                    <div className="im-row-side">
                      <Button size="sm" variant="ghost" disabled={busy} onClick={() => setDeleting(record)}>删除</Button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="im-card">
            <header className="im-card-head">
              <div className="im-row">
                <h3 className="im-card-title">本地配置面板对比</h3>
                {pending.length > 0 ? <Tag tone="warning">{`${pending.length} 个待处理动作`}</Tag> : <Tag tone="success">与平台一致</Tag>}
              </div>
            </header>
            {report.desired.length === 0 ? (
              <p className="im-empty">配置中没有面板</p>
            ) : (
              <div className="im-list">
                {report.desired.map((panel) => {
                  const actions = report.panels.filter(action => action.panel?.key === panel.key)
                  return (
                    <div className="im-list-row" key={panel.key}>
                      <div className="im-row-main">
                        <div className="im-row-top">
                          <span className="im-row-title">{panel.key}</span>
                          <Tag tone="info">{panel.scope}</Tag>
                          <Tag tone="outline">{panel.targetType}</Tag>
                          <span className="im-chip">{panel.source === 'commands' ? '按命令生成' : '手填'}</span>
                          {actions.map((action, index) => (
                            <Tag key={index} tone={ACTION[action.type]?.tone ?? 'neutral'}>
                              {`${ACTION[action.type]?.label ?? action.type}${action.op ? ` ${action.op} ${action.openIds?.length ?? 0}` : ''}${action.reason ? `：${action.reason}` : ''}`}
                            </Tag>
                          ))}
                        </div>
                        {panel.labels.length > 0 ? (
                          <div className="im-chips">
                            {panel.labels.map((label, idx) => <span className="im-chip" key={idx}>{label}</span>)}
                          </div>
                        ) : (
                          <span className="im-muted">（无元素）</span>
                        )}
                      </div>
                    </div>
                  )
                })}
                {report.panels.filter(action => action.type === 'delete').map(action => (
                  <div className="im-list-row" key={action.panelId}>
                    <div className="im-row-top">
                      <Tag tone="danger">待删除</Tag>
                      <span className="im-code">{action.panelId}</span>
                      <span>{action.remark}</span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          {report.warnings.length > 0 ? (
            <div className="im-banner" data-tone="warn">
              <div className="im-stack" style={{ gap: 4 }}>
                {report.warnings.map((warning, index) => <span key={index}>{`警告：${warning}`}</span>)}
              </div>
            </div>
          ) : null}
        </>
      ) : null}

      <Modal
        open={deleting !== undefined}
        onClose={() => setDeleting(undefined)}
        title={deleting ? `删除平台指令面板 ${deleting.panel_id}？` : ''}
        tone="warning"
        description={deleting?.panel?.remark ? `备注：${deleting.panel.remark}` : '删除后该指令面板将在 QQ 客户端中移除。'}
        closeLabel="关闭"
        footer={(
          <div className="im-row-actions">
            <Button size="sm" variant="ghost" onClick={() => setDeleting(undefined)}>取消</Button>
            <Button
              size="sm"
              variant="primary"
              disabled={busy}
              onClick={() => {
                const id = deleting?.panel_id
                setDeleting(undefined)
                if (id) void run({ action: 'delete', panelId: id })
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

export const name = 'dsh-im-qq-panel'

/**
 * Register the tab with the panel's browser half.
 * @param ctx - the client plugin context.
 */
export function apply(ctx: ClientContext): void {
  ctx.inject(['imPanel'], (scoped) => {
    const panel = scoped.get('imPanel') as PanelClient
    scoped.effect(() => panel.tab({
      id: 'qq-panel',
      title: 'QQ 菜单面板',
      description: '对比并同步 QQ 官方机器人的自定义单聊菜单与群/私聊指令面板',
      order: 70,
      icon: IconLayersOutlineRegular,
      component: QqPanelTab,
    }), 'qq-panel tab')
  })
}
