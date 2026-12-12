/**
 * Configuration schema for `dsh-im-status-panel`.
 *
 * @module dsh-im-status-panel/config
 */

import Schema from '@deepseek-ai/schemastery'

export interface Config {
  /** Whether to attach the collapsible status/control panel to streamed cards (`im/streaming-message`). */
  enabled: boolean
  /** Optional explicit page origin override; leave empty to inherit `ctx.imPages.baseUrl` when `dsh-im-session-pages` is mounted. */
  pageBaseUrl: string
  /** Whether to include clickable session/subagent page links when a page origin is available (default `true`). */
  linkPages: boolean
}

export const Config: Schema<Config> = Schema.object({
  enabled: Schema.boolean().default(true)
    .description('Attach the collapsible status/control panel to streamed IM cards.'),
  pageBaseUrl: Schema.string().default('')
    .description('Optional explicit base URL for session pages. Empty inherits ctx.imPages.baseUrl when mounted.'),
  linkPages: Schema.boolean().default(true)
    .description('Include clickable session/subagent page links in the panel when a page origin is available.'),
})
