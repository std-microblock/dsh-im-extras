/**
 * The "公开产物" tab of `dsh-im-panel`: shows listener/path configuration and an interactive
 * directory browser of `publicRoot` whose files open on the read-only artifact origin.
 *
 * @module dsh-im-artifacts/client/Artifacts
 */

import { useEffect, useState, type ReactNode } from 'react'
import { Button, FileTypeIcon, IconRefreshOutlineRegular, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ArtifactListing, ArtifactsRuntime } from '../panel-types.ts'

export interface PanelTabProps {
  read<T = unknown>(path?: string, query?: Readonly<Record<string, string | number | boolean | undefined>>): Promise<T>
  toast(text: string): void
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function ago(at: number): string {
  const seconds = Math.max(0, Math.round((Date.now() - at) / 1000))
  if (seconds < 60) return '刚刚'
  if (seconds < 3600) return `${String(Math.round(seconds / 60))} 分钟前`
  if (seconds < 86_400) return `${String(Math.round(seconds / 3600))} 小时前`
  return `${String(Math.round(seconds / 86_400))} 天前`
}

function Row({ label, children }: { readonly label: string; readonly children: ReactNode }): ReactNode {
  return (
    <div className="im-kv-row">
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  )
}

export function ArtifactsTab({ read }: PanelTabProps): ReactNode {
  const [runtime, setRuntime] = useState<ArtifactsRuntime | undefined>(undefined)
  const [path, setPath] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [listing, setListing] = useState<ArtifactListing | undefined>(undefined)
  const [error, setError] = useState<string | undefined>(undefined)

  useEffect(() => {
    void read<ArtifactsRuntime>().then(setRuntime, (failure: unknown) => { setError(reason(failure)) })
  }, [read])

  useEffect(() => {
    let live = true
    setError(undefined)
    read<ArtifactListing>('artifacts', { dir: path }).then((next) => {
      if (live) setListing(next)
    }, (failure: unknown) => {
      if (live) setError(reason(failure))
    })
    return () => { live = false }
  }, [read, path, attempt])

  const segments = path === '' ? [] : path.split('/')
  const trail: readonly (readonly [string, string])[] = [
    ['根目录', ''],
    ...segments.map((segment, index) => [segment, segments.slice(0, index + 1).join('/')] as const),
  ]
  const origin = location.origin

  return (
    <div className="im-stack">
      {runtime === undefined ? null : (
        <section className="im-card">
          <header className="im-card-head">
            <div className="im-card-head-text">
              <h3 className="im-card-title">页面与产物服务</h3>
            </div>
          </header>
          <div className="im-card-body">
            <dl className="im-kv">
              <Row label="完整 GUI"><a className="im-link im-mono" href={`${origin}/`} target="_blank" rel="noreferrer">{`${origin}/`}</a></Row>
              {runtime.pages === undefined ? null : (
                <>
                  <Row label="只读会话页"><span className="im-mono">{`${runtime.pages.baseUrl}/sessions/<id>`}</span></Row>
                  <Row label="链接回复">{runtime.pages.linkReplies ? <Tag tone="success">已开启</Tag> : <Tag tone="quiet">已关闭</Tag>}</Row>
                </>
              )}
              <Row label="产物目录"><span className="im-mono">{runtime.publicRoot}</span></Row>
              <Row label="挂载方式">
                {runtime.mountedOnPages
                  ? <Tag tone="success">挂载于只读页面端口</Tag>
                  : runtime.standalonePort !== undefined
                    ? <Tag tone="info">{`独立端口 :${String(runtime.standalonePort)}`}</Tag>
                    : <Tag tone="quiet">仅本地目录</Tag>}
              </Row>
            </dl>
          </div>
        </section>
      )}

      <section className="im-card">
        <header className="im-card-head">
          <div className="im-card-head-text">
            <h3 className="im-card-title">公开产物浏览</h3>
            {runtime === undefined || runtime.baseUrl === '' ? null : (
              <p className="im-card-hint">{`发布在 ${runtime.baseUrl}${runtime.prefix}/ 下，读者直接访问该地址`}</p>
            )}
          </div>
          <div className="im-card-actions">
            <Button size="sm" variant="outline" icon={<IconRefreshOutlineRegular size={14} />} onClick={() => { setAttempt(value => value + 1) }}>
              重新读取
            </Button>
          </div>
        </header>
        <div className="im-card-body">
          <div className="im-breadcrumb">
            {trail.map(([label, target], index) => (
              <span className="im-crumb" key={target === '' ? '/' : target}>
                {index === 0 ? null : <span className="im-crumb-sep">/</span>}
                <button type="button" className="im-crumb-link" onClick={() => { setPath(target) }}>{label}</button>
              </span>
            ))}
          </div>
          {error === undefined ? null : (
            <div className="im-error"><span>{error}</span></div>
          )}
          {listing === undefined
            ? <p className="im-empty">读取中…</p>
            : listing.entries.length === 0
              ? <p className="im-empty">这个目录是空的</p>
              : (
                  <ul className="im-filelist">
                    {listing.entries.map(entry => (
                      <li key={entry.name}>
                        <button
                          type="button"
                          className="im-file"
                          data-directory={String(entry.directory)}
                          onClick={() => {
                            if (!entry.directory) {
                              window.open(entry.url, '_blank', 'noopener')
                              return
                            }
                            setPath(listing.path === '' ? entry.name : `${listing.path}/${entry.name}`)
                          }}
                        >
                          <FileTypeIcon path={entry.directory ? `${entry.name}/` : entry.name} size={18} />
                          <span className="im-file-name">{entry.name}</span>
                          <span className="im-file-size">{entry.directory ? '目录' : formatBytes(entry.size)}</span>
                          <span className="im-file-time">{ago(entry.modifiedAt)}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
        </div>
      </section>
    </div>
  )
}
