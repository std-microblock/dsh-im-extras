/**
 * Operator panel tab (`#im/artifacts`) registered into `dsh-im-panel`.
 *
 * @module dsh-im-artifacts/panel
 */

import { readdir, stat } from 'node:fs/promises'
import { join, normalize, resolve, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { ARTIFACTS } from './artifacts.ts'
import type { ArtifactEntry, ArtifactListing, ArtifactsRuntime } from './panel-types.ts'

export type { ArtifactEntry, ArtifactListing, ArtifactsRuntime }

export const PANEL_TAB = 'artifacts'

export interface PanelServiceLike {
  tab(definition: {
    id: string
    title: string
    order?: number
    read?: (request: { path: string; query: URLSearchParams; request: Request }) => unknown
  }): () => void
}

function scoped(root: string, relative: string): string {
  const base = resolve(root)
  const target = resolve(join(base, normalize(relative)))
  if (target !== base && !target.startsWith(base + sep)) throw new Error('这条路径在产物目录之外')
  return target
}

export function artifactUrl(origin: string, relative: string, directory: boolean): string {
  const encoded = relative.split('/').filter(segment => segment !== '').map(encodeURIComponent).join('/')
  const path = encoded === '' ? `${ARTIFACTS}/` : `${ARTIFACTS}/${encoded}${directory ? '/' : ''}`
  const cleanOrigin = origin.replace(/\/+$/, '')
  return cleanOrigin === '' ? path : `${cleanOrigin}${path}`
}

export async function listing(publicRoot: string, baseUrl: string, relative: string): Promise<ArtifactListing> {
  const clean = relative.split('/').filter(segment => segment !== '').join('/')
  const target = scoped(publicRoot, clean)
  const entries: ArtifactEntry[] = []
  for (const entry of await readdir(target, { withFileTypes: true })) {
    const path = clean === '' ? entry.name : `${clean}/${entry.name}`
    const details = await stat(join(target, entry.name))
    entries.push({
      name: entry.name,
      directory: entry.isDirectory(),
      size: entry.isDirectory() ? 0 : details.size,
      modifiedAt: details.mtimeMs,
      url: artifactUrl(baseUrl, path, entry.isDirectory()),
    })
  }
  entries.sort((left, right) => (left.directory === right.directory
    ? left.name.localeCompare(right.name)
    : left.directory ? -1 : 1))
  const parent = clean === '' ? undefined : clean.includes('/') ? clean.slice(0, clean.lastIndexOf('/')) : ''
  return { path: clean, ...parent === undefined ? {} : { parent }, entries }
}

export async function readTab(
  getRuntime: () => ArtifactsRuntime,
  path: string,
  query: URLSearchParams,
): Promise<unknown> {
  const runtime = getRuntime()
  if (path === 'artifacts') return await listing(runtime.publicRoot, runtime.baseUrl, query.get('dir') ?? '')
  return runtime
}

export function registerPanelTab(ctx: Context, getRuntime: () => ArtifactsRuntime): void {
  ctx.inject(['imPanel'], (scopedCtx) => {
    const panel = scopedCtx.get('imPanel') as PanelServiceLike | undefined
    if (panel === undefined) return
    panel.tab({
      id: PANEL_TAB,
      title: '公开产物',
      order: 70,
      read: async ({ path, query }) => await readTab(getRuntime, path, query),
    })
  })
}
