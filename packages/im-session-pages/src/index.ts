/**
 * `dsh-im-session-pages` — Read-only single-session web pages for `dsh-im`.
 *
 * Provides the `ctx.imPages` Cordis service ({@link ImPagesService}):
 * - Starts the dedicated read-only HTTP page origin (`/sessions/<id>`).
 * - Exposes `pageUrl(sessionId)` / `subagentPageUrl(childId, parentId)` / `baseUrl` / `linkReplies`
 *   to sibling plugins (such as `dsh-im-status-panel`, `dsh-im-file-refs`, `dsh-im-whitelist`).
 * - Exposes `registerRoute(prefix, handler)` so sibling plugins (such as `dsh-im-artifacts`) can
 *   mount read-only static or preview routes on the same listener without opening a third port.
 * - Publishes temporary link replies (`⌨️ 正在工作中`) for non-streaming turns and withdraws them on end.
 *
 * @module dsh-im-session-pages
 */

import { Service, type Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-im'
import { Config, resolvePageBaseUrl } from './config.ts'
import { TriggerLinks, type LinkOptions } from './link.ts'
import {
  READ_ONLY_CALLS, startPageOrigin,
  type ApiDispatch, type PageOrigin, type PageOriginOptions, type PageRouteHandler, type RegisteredPageRoute,
} from './proxy.ts'
import {
  pageUrl, subagentPageUrl,
  type ConnectionLike, type DispatchServiceLike, type ImActivityChange, type ImActivityLike,
  type ImServiceLike, type WebServerLike,
} from './types.ts'

export { Config, resolvePageBaseUrl }
export { TriggerLinks, type LinkOptions }
export {
  READ_ONLY_CALLS, startPageOrigin,
  type ApiDispatch, type PageOrigin, type PageOriginOptions, type PageRouteHandler, type RegisteredPageRoute,
}
export { pageUrl, subagentPageUrl }
export type * from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Read-only session page origin service (`dsh-im-session-pages`). */
    imPages: ImPagesService
  }
}

function isOwnStatusLine(text: string): boolean {
  return text.startsWith('🔗 查看工作过程') || text === '查看工作过程'
    || text.startsWith('正在工作中') || text.startsWith('⌨️ 正在工作中')
}

export class ImPagesService extends Service {
  static inject = ['im'] as const
  static Config = Config

  readonly host: string
  readonly pagePort: number
  readonly guiPort: number
  readonly baseUrl: string
  readonly linkReplies: boolean

  private readonly routes: RegisteredPageRoute[] = []
  private readonly home: Context
  private origin: PageOrigin | undefined
  private links: TriggerLinks | undefined

  constructor(ctx: Context, readonly config: Config) {
    super(ctx, 'imPages')
    this.home = ctx
    this.host = config.host.trim() || '127.0.0.1'
    this.pagePort = config.pagePort
    this.guiPort = config.guiPort
    this.baseUrl = resolvePageBaseUrl({ host: this.host, pagePort: this.pagePort, baseUrl: config.baseUrl })
    this.linkReplies = config.linkReplies
  }

  /** Absolute URL of one session's read-only page. */
  pageUrl(sessionId: string): string {
    return pageUrl(this.baseUrl, sessionId)
  }

  /** Absolute URL of one subagent session's read-only page, carrying its parent hint for back navigation. */
  subagentPageUrl(childSessionId: string, parentSessionId?: string): string {
    return subagentPageUrl(this.baseUrl, childSessionId, parentSessionId)
  }

  /**
   * Register a read-only HTTP prefix route on the page origin listener (for example `/agent-artifacts`).
   * Automatically unregistered when the returned disposer runs.
   */
  registerRoute(prefix: string, handler: PageRouteHandler): () => void {
    const clean = prefix.startsWith('/') ? prefix.replace(/\/+$/, '') : `/${prefix.replace(/\/+$/, '')}`
    const entry: RegisteredPageRoute = { prefix: clean, handler }
    this.routes.push(entry)
    return () => {
      const idx = this.routes.indexOf(entry)
      if (idx >= 0) this.routes.splice(idx, 1)
    }
  }

  async* [Service.init](): AsyncGenerator<() => Promise<void>, void> {
    const logger = this.home.logger('im-session-pages')
    const urlHost = this.host.includes(':') ? `[${this.host}]` : this.host
    const guiOrigin = `http://${urlHost}:${String(this.guiPort)}`
    const connection = (): ConnectionLike | undefined => this.home.get('connection') as ConnectionLike | undefined
    const webServer = (): WebServerLike | undefined => this.home.get('webServer') as WebServerLike | undefined
    const dispatch = (): DispatchServiceLike | undefined => this.home.get('imDispatch') as DispatchServiceLike | undefined

    this.home.inject(['imDispatch'], (scoped) => {
      const service = scoped.get('imDispatch') as DispatchServiceLike | undefined
      if (service?.ephemeral !== undefined) {
        const off = service.ephemeral(isOwnStatusLine)
        scoped.effect(() => off, 'im-session-pages: ephemeral markers')
      }
    })

    const origin = await startPageOrigin({
      host: this.host,
      port: this.pagePort,
      guiHost: this.host,
      guiPort: this.guiPort,
      publicOrigin: this.baseUrl,
      routes: () => this.routes,
      api: () => {
        const live = connection()
        return live === undefined
          ? undefined
          : { peer: live.browserPeer, handler: live.createSharedFetchHandler('/api') }
      },
      readIndex: () => {
        const live = connection()
        const web = webServer()
        if (live === undefined || web === undefined) return Promise.resolve(undefined)
        return web.readResource(new Request(`${guiOrigin}/`, { headers: { accept: 'text/html' } }), live.browserPeer)
      },
      launchToken: () => {
        const live = connection()
        if (live?.authenticatedUrl === undefined) return undefined
        try {
          return new URL(live.authenticatedUrl(`${guiOrigin}/`)).searchParams.get('token') ?? undefined
        } catch (error: unknown) {
          logger.warn('im-session-pages: launch token could not be read from printed URL: %s', error)
          return undefined
        }
      },
      logger,
    })
    this.origin = origin
    logger.info('im-session-pages: read-only session pages served at %s/sessions/<session id> (GUI at %s/)',
      origin.origin, guiOrigin)

    const links = new TriggerLinks(this.home.im as unknown as ImServiceLike, {
      baseUrl: this.baseUrl,
      logger,
      ephemeral: { mark: (key) => { dispatch()?.markEphemeral?.(key) } },
    })
    this.links = links

    const offActivity = this.home.on('im/activity', (activity, change) => {
      if (this.linkReplies) {
        links.consider(activity as unknown as ImActivityLike, change as ImActivityChange)
      }
    })

    yield async () => {
      offActivity()
      links.dispose()
      this.links = undefined
      this.origin = undefined
      await origin.stop()
    }
  }
}

export const name = 'im-session-pages'
export default ImPagesService
