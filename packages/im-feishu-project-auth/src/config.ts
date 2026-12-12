/**
 * Operator configuration schema and host normalization for `dsh-im-feishu-project-auth`.
 *
 * @module dsh-im-feishu-project-auth/config
 */
import z from '@deepseek-ai/schemastery'

/** Operator configuration of `dsh-im-feishu-project-auth`. */
export interface FeishuProjectAuthConfig {
  /** Feishu Project hostname (default `'project.feishu.cn'`). */
  host: string
  /** OAuth dynamic client registration `client_name` (default `'dsh-feishu-project-auth'`). */
  clientName: string
  /** Refresh access tokens this many milliseconds before expiration (default 5 minutes). */
  refreshAheadMs: number
  /** Maximum Device Code flow lifetime before timing out (default 10 minutes). */
  pollTimeoutMs: number
  /** Minimum interval in milliseconds between device_code polls (default 5 seconds). */
  pollIntervalFloorMs: number
}

/** Validated operator configuration schema. */
export const Config = z.object({
  host: z.string().default('project.feishu.cn'),
  clientName: z.string().default('dsh-feishu-project-auth'),
  refreshAheadMs: z.natural().min(0).default(300_000),
  pollTimeoutMs: z.natural().min(100).default(600_000),
  pollIntervalFloorMs: z.natural().min(10).default(5000),
})

/** Exported configuration type. */
export type Config = FeishuProjectAuthConfig

/** Normalize a configured Feishu Project hostname by stripping scheme and trailing slashes. */
export function normalizeHost(raw: string): string {
  const trimmed = raw.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '')
  return trimmed || 'project.feishu.cn'
}
