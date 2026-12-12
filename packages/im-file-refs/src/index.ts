/**
 * `dsh-im-file-refs` — Outbound local file reference rewriter for `dsh-im`.
 *
 * Hooks `im/streaming-message` and `im/before-send` so local relative paths and `file://` links
 * emitted by coding agents become clickable artifact URLs, GitHub/GitLab blob/tree URLs pinned to
 * remote commit SHAs, or clean inline code instead of broken links in IM chats.
 *
 * @module dsh-im-file-refs
 */

import { resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-im'
import { Config } from './config.ts'
import {
  clearRefCache, parseGitRemoteWebUrl, resolveLocalRef, rewriteContentRefs, rewriteMarkdownRefs,
  type GitRemoteWeb, type RefRewriteOptions,
} from './refs.ts'

export { Config }
export {
  clearRefCache, parseGitRemoteWebUrl, resolveLocalRef, rewriteContentRefs, rewriteMarkdownRefs,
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

  const emitter = ctx as unknown as {
    on(event: 'im/streaming-message', listener: (message: unknown, next: () => unknown[]) => unknown[]): () => void
    on(event: 'im/before-send', listener: (outgoing: { content: unknown }, next: () => Promise<void>) => Promise<void>): () => void
  }

  emitter.on('im/streaming-message', (_message, next) => {
    return rewriteContentRefs(next(), resolveOptions())
  })
  emitter.on('im/before-send', async (outgoing, next) => {
    await next()
    outgoing.content = rewriteContentRefs(outgoing.content, resolveOptions())
  })
}
