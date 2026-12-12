/**
 * `dsh-im-file-via-fs`: route `file:` fetches on `im-http` through `ctx.fs`
 * (the mounted execution environment) instead of reading the harness host's local disk directly.
 *
 * Security & correctness:
 * - When `dsh-plugin-environments` runs in deployment mode, agent files live in the isolated
 *   execution environment, NOT on the harness host.
 * - Without this plugin, `im_send`/`im_reply` inline `![](file:///...)` both fails to locate
 *   files created inside the execution environment and allows reading arbitrary host files.
 * - An optional `allowHostDirs` allowlist permits host-side `file:` reads strictly inside
 *   trusted asset directories (e.g. `$DSH_HOME/im-stickers`), checked after realpath canonicalization.
 * - Every other `file:` URL is resolved and read exclusively via `ctx.fs.readBytes()`, never calling `next()`.
 *
 * @module dsh-im-file-via-fs
 */

import { existsSync, realpathSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { extname, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'

export interface Config {
  /** Trusted host directories allowed to serve `file:` URLs directly from the harness host (e.g. sticker assets). */
  allowHostDirs: string[]
  /** Maximum file size in bytes (default 32 MiB). */
  maxBytes: number
}

export const Config: Schema<Config> = Schema.object({
  allowHostDirs: Schema.array(Schema.string()).default([])
    .description('Trusted host directories permitted for direct host-side file: reads after realpath validation.'),
  maxBytes: Schema.natural().min(1).default(32 * 1024 * 1024)
    .description('Maximum file size in bytes allowed for file: fetches (default 32 MiB).'),
})

export const name = 'im-file-via-fs'
export const inject = ['http', 'fs'] as const

const MIME: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.avif': 'image/avif',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
  '.silk': 'audio/silk',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
}

interface FsLike {
  resolve(path: string, options?: { signal?: AbortSignal }): Promise<string>
  stat(path: string, signal?: AbortSignal): Promise<{ type?: string; size?: number } | undefined>
  readBytes(path: string, signal?: AbortSignal, maxBytes?: number): Promise<Uint8Array>
}

function mimeOf(filePath: string): string {
  return MIME[extname(filePath).toLowerCase()] ?? 'application/octet-stream'
}

function canonicalDir(dir: string): string {
  const abs = resolve(dir)
  try {
    return existsSync(abs) ? realpathSync.native(abs) : abs
  } catch {
    return abs
  }
}

function insideAny(filePath: string, allowedDirs: readonly string[]): boolean {
  if (allowedDirs.length === 0) return false
  let real: string
  try {
    real = realpathSync.native(filePath)
  } catch {
    return false
  }
  const win = process.platform === 'win32'
  const normFile = win ? real.toLowerCase() : real
  return allowedDirs.some((dir) => {
    const base = win ? dir.toLowerCase() : dir
    const prefix = base.endsWith(sep) ? base : base + sep
    return normFile.startsWith(prefix)
  })
}

export function apply(ctx: Context, config: Partial<Config> = {}): void {
  const maxBytes = typeof config.maxBytes === 'number' && config.maxBytes > 0 ? config.maxBytes : 32 * 1024 * 1024
  const allowHostDirs = Array.isArray(config.allowHostDirs)
    ? config.allowHostDirs.filter((d): d is string => typeof d === 'string' && d.trim().length > 0).map(canonicalDir)
    : []
  const logger = ctx.logger('im-file-via-fs')
  const fs = ctx.get('fs') as FsLike

  ;(ctx as unknown as {
    on(
      event: 'http/fetch',
      listener: (url: URL, init: RequestInit | undefined, cfg: unknown, next: () => Promise<Response>) => Promise<Response>,
      options?: { prepend?: boolean },
    ): () => void
  }).on('http/fetch', async (url, init, _cfg, next) => {
    if (url.protocol !== 'file:') return await next()
    const method = String(init?.method ?? 'GET').toUpperCase()
    if (method !== 'GET' && method !== 'HEAD') {
      return new Response(null, { status: 405, statusText: 'Method Not Allowed' })
    }

    // 1. Trusted host asset directories (e.g. $DSH_HOME/im-stickers).
    if (allowHostDirs.length > 0) {
      let hostPath: string | undefined
      try {
        hostPath = fileURLToPath(url)
      } catch {
        hostPath = undefined
      }
      if (hostPath && insideAny(hostPath, allowHostDirs)) {
        try {
          const data = await readFile(hostPath)
          if (data.byteLength > maxBytes) {
            return new Response('File too large', { status: 413, statusText: 'Payload Too Large' })
          }
          return new Response(method === 'HEAD' ? null : new Uint8Array(data), {
            status: 200,
            statusText: 'OK',
            headers: {
              'content-type': mimeOf(hostPath),
              'content-length': String(data.byteLength),
            },
          })
        } catch (err: unknown) {
          logger.warn('host allowed file read failed (%s): %s', hostPath, String(err))
          return new Response('Not Found', { status: 404, statusText: 'Not Found' })
        }
      }
    }

    // 2. Everything else resolves strictly inside ctx.fs (execution environment), never host disk.
    let remotePath: string
    try {
      remotePath = decodeURIComponent(url.pathname)
    } catch {
      return new Response('Bad file URL', { status: 400, statusText: 'Bad Request' })
    }
    try {
      const signal = init?.signal ?? undefined
      const target = await fs.resolve(remotePath, { ...signal === undefined ? {} : { signal } })
      const info = await fs.stat(target, signal)
      if (!info || info.type !== 'file') {
        return new Response('Not Found', { status: 404, statusText: 'Not Found' })
      }
      if (info.size !== undefined && info.size > maxBytes) {
        return new Response('File too large', { status: 413, statusText: 'Payload Too Large' })
      }
      const data = method === 'HEAD'
        ? new Uint8Array(0)
        : await fs.readBytes(target, signal, maxBytes)
      const body = method === 'HEAD' ? null : new Uint8Array(data)
      return new Response(body, {
        status: 200,
        statusText: 'OK',
        headers: {
          'content-type': mimeOf(remotePath),
          'content-length': String(method === 'HEAD' ? (info.size ?? 0) : data.byteLength),
        },
      })
    } catch (err: unknown) {
      logger.warn('remote ctx.fs file read failed (%s): %s', remotePath, String(err))
      return new Response('Not Found', { status: 404, statusText: 'Not Found' })
    }
  }, { prepend: true })

  logger.info('im-file-via-fs: file: URLs routed to ctx.fs (allowHostDirs: %d)', allowHostDirs.length)
}
