/**
 * `dsh-im-artifacts` — Published agent artifact server & offline universal file viewer.
 *
 * Provides `ctx.imArtifacts` ({@link ImArtifactsService}):
 * - Publishes files under `publicRoot` at `/agent-artifacts/<path>` with full HTTP Range/ETag
 *   streaming, offline `@file-viewer/*` document previews (Markdown/Mermaid/KaTeX, Office, PDF,
 *   archives, code/Diff/ipynb, images/media, Draw.io/Excalidraw/XMind, SQLite/Parquet), and local
 *   Typst-to-PDF compilation with bounded LRU cache.
 * - Automatically mounts onto `ctx.imPages` (`dsh-im-session-pages`) when available so session
 *   pages and artifacts share the same read-only origin listener.
 * - Optionally listens on its own `host:port` when `port > 0`.
 * - Contributes the「公开产物」tab (`#im/artifacts`) to `dsh-im-panel`.
 *
 * @module dsh-im-artifacts
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { resolve } from 'node:path'
import { Service, type Context } from '@deepseek-ai/cordis'
import {
  ARTIFACTS, VIEWER_ASSETS, artifact, serveArtifact, viewerRenderTypeFor,
  type Artifact, type ArtifactRequestOptions,
} from './artifacts.ts'
import { Config } from './config.ts'
import { markdown } from './markdown.ts'
import { PANEL_TAB, artifactUrl, listing, readTab, registerPanelTab } from './panel.ts'
import type { ArtifactEntry, ArtifactListing, ArtifactsRuntime } from './panel-types.ts'

export {
  ARTIFACTS, VIEWER_ASSETS, artifact, serveArtifact, viewerRenderTypeFor,
  type Artifact, type ArtifactRequestOptions,
}
export { Config }
export { markdown }
export { PANEL_TAB, artifactUrl, listing, readTab, registerPanelTab }
export type { ArtifactEntry, ArtifactListing, ArtifactsRuntime }

interface ImPagesServiceLike {
  readonly host?: string
  readonly guiPort?: number
  readonly pagePort?: number
  readonly baseUrl: string
  readonly linkReplies?: boolean
  registerRoute(
    prefix: string,
    handler: (request: IncomingMessage, response: ServerResponse) => Promise<boolean | void>,
  ): () => void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Published agent artifact server (`dsh-im-artifacts`). */
    imArtifacts: ImArtifactsService
  }
}

export class ImArtifactsService extends Service {
  static Config = Config

  readonly publicRoot: string
  readonly prefix = ARTIFACTS

  private readonly home: Context
  private readonly configuredBaseUrl: string
  private readonly host: string
  private readonly configuredPort: number
  private boundPort: number | undefined
  private mountedOnPages = false

  constructor(ctx: Context, readonly config: Config) {
    super(ctx, 'imArtifacts')
    this.home = ctx
    this.publicRoot = resolve(config.publicRoot.trim() || 'public-root')
    this.configuredBaseUrl = config.baseUrl.trim().replace(/\/+$/, '')
    this.host = config.host.trim() || '127.0.0.1'
    this.configuredPort = config.port
  }

  private pages(): ImPagesServiceLike | undefined {
    return this.home.get('imPages') as ImPagesServiceLike | undefined
  }

  /** Public origin where `/agent-artifacts/` is reachable. */
  get baseUrl(): string {
    if (this.configuredBaseUrl !== '') return this.configuredBaseUrl
    const pages = this.pages()
    if (pages?.baseUrl) return pages.baseUrl.replace(/\/+$/, '')
    if (this.boundPort !== undefined) {
      const urlHost = this.host.includes(':') ? `[${this.host}]` : this.host
      return `http://${urlHost}:${String(this.boundPort)}`
    }
    return ''
  }

  /** Build the public URL for one relative path under `publicRoot`. */
  urlFor(relativePath: string, directory = false): string {
    return artifactUrl(this.baseUrl, relativePath, directory)
  }

  runtime(): ArtifactsRuntime {
    const pages = this.pages()
    return {
      publicRoot: this.publicRoot,
      baseUrl: this.baseUrl,
      prefix: this.prefix,
      mountedOnPages: this.mountedOnPages,
      ...this.boundPort === undefined ? {} : { standalonePort: this.boundPort },
      ...pages === undefined ? {} : {
        pages: {
          host: pages.host ?? '127.0.0.1',
          guiPort: pages.guiPort ?? 3241,
          pagePort: pages.pagePort ?? 3242,
          baseUrl: pages.baseUrl,
          linkReplies: pages.linkReplies ?? true,
        },
      },
    }
  }

  async* [Service.init](): AsyncGenerator<() => Promise<void>, void> {
    const logger = this.home.logger('im-artifacts')

    this.home.inject(['imPages'], (scoped) => {
      const pages = scoped.get('imPages') as ImPagesServiceLike | undefined
      if (pages === undefined) return
      this.mountedOnPages = true
      const off = pages.registerRoute(ARTIFACTS, async (req, res) => {
        await serveArtifact(this.publicRoot, req, res)
      })
      logger.info('im-artifacts: %s%s/<path> publishes files under %s (via im-session-pages)',
        this.baseUrl || pages.baseUrl, ARTIFACTS, this.publicRoot)
      scoped.effect(() => () => {
        off()
        this.mountedOnPages = false
      }, 'im-artifacts: imPages route')
    })

    let standalone: Server | undefined
    if (this.configuredPort > 0) {
      const server = createServer((req, res) => {
        serveArtifact(this.publicRoot, req, res).then((handled) => {
          if (!handled && !res.headersSent) {
            res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
            res.end('not found\n')
          }
        }).catch((error: unknown) => {
          logger.warn('im-artifacts: artifact %s could not be served: %s', req.url ?? '/', error)
          if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
          res.end('the artifact could not be served\n')
        })
      })
      await new Promise<void>((resolveListen, rejectListen) => {
        server.once('error', rejectListen)
        server.listen(this.configuredPort, this.host, () => {
          server.off('error', rejectListen)
          resolveListen()
        })
      })
      this.boundPort = (server.address() as AddressInfo).port
      standalone = server
      logger.info('im-artifacts: standalone server listening at %s%s/<path> for %s',
        this.baseUrl, ARTIFACTS, this.publicRoot)
    }

    registerPanelTab(this.home, () => this.runtime())

    yield async () => {
      if (standalone !== undefined) {
        const srv = standalone
        standalone = undefined
        this.boundPort = undefined
        await new Promise<void>((done) => {
          srv.close(() => { done() })
          srv.closeAllConnections()
        })
      }
    }
  }
}

export const name = 'im-artifacts'
export default ImArtifactsService
