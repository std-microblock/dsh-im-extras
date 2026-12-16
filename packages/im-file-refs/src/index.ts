/**
 * `dsh-im-file-refs` — Outbound local file reference rewriter for `dsh-im`.
 *
 * Hooks `im/publish` so local paths inside `<a>` links and `<img>` sources emitted by coding
 * agents (across single sends AND every streaming update/close frame) become usable IM URLs:
 * clickable artifact URLs, GitHub/GitLab blob/tree URLs pinned to remote commit SHAs, clean
 * inline code, or local image sources normalized to artifact / `file:` URLs instead of broken
 * links or unreadable bare paths in IM chats.
 *
 * @module dsh-im-file-refs
 */

import { resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-im'
import { Config } from './config.ts'
import {
  clearRefCache, parseGitRemoteWebUrl, resolveLocalImageSrc, resolveLocalRef, rewriteElementRefs,
  type GitRemoteWeb, type RefRewriteOptions,
} from './refs.ts'

export { Config }
export {
  clearRefCache, parseGitRemoteWebUrl, resolveLocalImageSrc, resolveLocalRef, rewriteElementRefs,
  type GitRemoteWeb, type RefRewriteOptions,
}

export const name = 'im-file-refs'
export const inject = ['im'] as const

interface ImArtifactsLike {
  readonly publicRoot?: string
  readonly baseUrl?: string
  readonly prefix?: string
}

interface ImPagesLike {
  readonly baseUrl?: string
}

export function apply(ctx: Context, config: Partial<Config> = {}): void {
  if (config.enabled === false) return

  const configuredWorkspace = config.workspaceRoot?.trim() || ''
  const workspaceAlias = config.workspaceAlias?.trim() || ''
  const configuredBaseUrl = config.pageBaseUrl?.trim().replace(/\/+$/, '') || ''
  const configuredPublicRoot = config.publicRoot?.trim() || ''
  const configuredPrefix = config.artifactsPrefix?.trim() || '/agent-artifacts'
  const agentHome = config.agentHome?.trim() || ''

  const resolveOptions = (): RefRewriteOptions => {
    const artifacts = ctx.get('imArtifacts') as ImArtifactsLike | undefined
    const pages = ctx.get('imPages') as ImPagesLike | undefined
    const pageBaseUrl = configuredBaseUrl || artifacts?.baseUrl?.trim() || pages?.baseUrl?.trim() || ''
    const publicRoot = configuredPublicRoot || artifacts?.publicRoot?.trim() || ''
    const artifactsPrefix = artifacts?.prefix?.trim() || configuredPrefix
    return {
      workspaceRoot: configuredWorkspace !== '' ? configuredWorkspace : resolve('.'),
      ...pageBaseUrl !== '' ? { pageBaseUrl } : {},
      ...publicRoot !== '' ? { publicRoot } : {},
      ...workspaceAlias !== '' ? { workspaceAlias } : {},
      ...agentHome !== '' ? { agentHome } : {},
      artifactsPrefix,
    }
  }

  ctx.on('im/publish', async (req, next) => {
    req.content = rewriteElementRefs(req.content, resolveOptions())
    return await next()
  })
}
