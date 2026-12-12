/**
 * Configuration schema for `dsh-im-artifacts`.
 *
 * @module dsh-im-artifacts/config
 */

import Schema from '@deepseek-ai/schemastery'

export interface Config {
  /** Absolute or cwd-relative directory published at `/agent-artifacts/` (default `'public-root'`). */
  publicRoot: string
  /** Optional public origin override written into artifact links; defaults to `ctx.imPages.baseUrl` or standalone listener. */
  baseUrl: string
  /** Optional standalone bind host used only when `port > 0` (when `dsh-im-session-pages` is not mounted). */
  host: string
  /** Optional standalone HTTP port (`0` = disabled; mount onto `ctx.imPages` instead). */
  port: number
}

export const Config: Schema<Config> = Schema.object({
  publicRoot: Schema.string().default('public-root')
    .description('Directory published under /agent-artifacts/.'),
  baseUrl: Schema.string().default('')
    .description('Public origin for artifact URLs. Empty inherits ctx.imPages.baseUrl when mounted.'),
  host: Schema.string().default('127.0.0.1')
    .description('Standalone HTTP bind host when port > 0.'),
  port: Schema.natural().max(65_535).default(0)
    .description('Optional standalone HTTP port (0 = serve through ctx.imPages).'),
})
