/**
 * Operator configuration schema for `dsh-im-self-notify`.
 *
 * @module dsh-im-self-notify/config
 */

import Schema from '@deepseek-ai/schemastery'

export interface SelfNotifyPluginConfig {
  /** Master switch; `false` disables the HTTP endpoints, tool, and worker guidance. */
  enabled: boolean
  /** Loopback origin embedded into minted callback URLs (trailing slashes stripped). */
  baseUrl: string
  /** Maximum request body size in bytes accepted by `/self-notify/*`. */
  maxBytes: number
  /** Minimum interval in seconds between two notify deliveries into one session. */
  minIntervalSeconds: number
  /** Durable storage domain name (defaults to `'im_self_notify'`). */
  storageDomain: string
}

export const Config: Schema<SelfNotifyPluginConfig> = Schema.object({
  enabled: Schema.boolean().default(true).description('Enable the self_notify_link tool and loopback callback endpoints.'),
  baseUrl: Schema.string().default('http://127.0.0.1:3241').description('Origin embedded into minted callback URLs (typically the loopback GUI listener).'),
  maxBytes: Schema.natural().min(1024).default(65_536).description('Maximum request body size (bytes).'),
  minIntervalSeconds: Schema.natural().min(1).default(60).description('Minimum interval (seconds) between self-notify deliveries to the same session.'),
  storageDomain: Schema.string().default('im_self_notify').description('Durable storage domain name for minted links and keyed sessions.'),
})

export type Config = SelfNotifyPluginConfig

export interface ResolvedSelfNotifySettings {
  readonly enabled: boolean
  readonly baseUrl: string
  readonly maxBytes: number
  readonly minIntervalMs: number
  readonly storageDomain: string
}

export function resolveSettings(config: Partial<SelfNotifyPluginConfig> = {}): ResolvedSelfNotifySettings {
  const baseUrl = (config.baseUrl ?? 'http://127.0.0.1:3241').trim().replace(/\/+$/, '') || 'http://127.0.0.1:3241'
  const storageDomain = (config.storageDomain ?? 'im_self_notify').trim() || 'im_self_notify'
  return {
    enabled: config.enabled !== false,
    baseUrl,
    maxBytes: config.maxBytes ?? 65_536,
    minIntervalMs: (config.minIntervalSeconds ?? 60) * 1000,
    storageDomain,
  }
}
