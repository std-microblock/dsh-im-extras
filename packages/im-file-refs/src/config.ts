/**
 * Configuration schema for `dsh-im-file-refs`.
 *
 * @module dsh-im-file-refs/config
 */

import Schema from '@deepseek-ai/schemastery'

export interface Config {
  /** Whether outbound local file link and image source rewriting is active. */
  enabled: boolean
  /** Absolute workspace root where agent relative paths resolve (defaults to process cwd). */
  workspaceRoot: string
  /** Optional harness-side alias path for `workspaceRoot` (e.g. when running with a mounted remote environment). */
  workspaceAlias: string
  /** Optional explicit public origin for `/agent-artifacts/` links; empty inherits `ctx.imArtifacts.baseUrl` / `ctx.imPages.baseUrl`. */
  pageBaseUrl: string
  /** Optional explicit `public-root` directory; empty inherits `ctx.imArtifacts.publicRoot` or `<workspaceRoot>/public-root`. */
  publicRoot: string
  /** URL path prefix for published artifacts (default `'/agent-artifacts'`). */
  artifactsPrefix: string
  /** Optional home directory for expanding `~/` links. */
  agentHome: string
}

export const Config: Schema<Config> = Schema.object({
  enabled: Schema.boolean().default(true)
    .description('Rewrite local relative and file:// links and image sources in outbound IM messages.'),
  workspaceRoot: Schema.string().default('')
    .description('Absolute workspace root where relative links resolve (defaults to process cwd).'),
  workspaceAlias: Schema.string().default('')
    .description('Optional host-side alias path for workspaceRoot.'),
  pageBaseUrl: Schema.string().default('')
    .description('Optional public origin for artifact URLs. Empty inherits ctx.imArtifacts / ctx.imPages.'),
  publicRoot: Schema.string().default('')
    .description('Optional published artifact root directory. Empty inherits ctx.imArtifacts or <workspaceRoot>/public-root.'),
  artifactsPrefix: Schema.string().default('/agent-artifacts')
    .description('URL prefix under which artifacts are served.'),
  agentHome: Schema.string().default('')
    .description('Optional home directory for expanding ~/ paths.'),
})
