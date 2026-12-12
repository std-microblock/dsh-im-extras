/**
 * Configuration schema for `dsh-im-session-pages`.
 *
 * @module dsh-im-session-pages/config
 */

import Schema from '@deepseek-ai/schemastery'

export interface Config {
  /** Bind address of the read-only page origin listener (default `'127.0.0.1'`). */
  host: string
  /** Port of the read-only single-session page origin (default `3242`). */
  pagePort: number
  /** Port of the complete GUI webserver listener to forward static assets and WebSocket upgrades to (default `3241`). */
  guiPort: number
  /** Public base URL written into session links (e.g. `https://bot.example.com`). Empty defaults to `http://<host>:<pagePort>`. */
  baseUrl: string
  /** Whether to publish temporary link replies on non-streaming turns and advertise links to status-panel contributors. */
  linkReplies: boolean
}

export const Config: Schema<Config> = Schema.object({
  host: Schema.string().default('127.0.0.1')
    .description('Bind address of the read-only page origin listener.'),
  pagePort: Schema.natural().max(65_535).default(3242)
    .description('Port of the read-only session page origin listener.'),
  guiPort: Schema.natural().max(65_535).default(3241)
    .description('Port of the complete GUI webserver listener in the same process.'),
  baseUrl: Schema.string().default('')
    .description('Public origin written into session links (e.g. behind a reverse proxy). Defaults to http://<host>:<pagePort>.'),
  linkReplies: Schema.boolean().default(true)
    .description('Publish temporary link replies for non-streaming turns and enable session links in status panels.'),
})

export function resolvePageBaseUrl(config: Pick<Config, 'host' | 'pagePort' | 'baseUrl'>): string {
  const configured = config.baseUrl.trim()
  if (configured !== '') return configured.replace(/\/+$/, '')
  const urlHost = config.host.includes(':') ? `[${config.host}]` : config.host
  return `http://${urlHost}:${String(config.pagePort)}`
}
