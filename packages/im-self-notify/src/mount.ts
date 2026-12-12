/**
 * Mounts the self-notify surface: its endpoints on the Web host and the `self_notify_link` tool.
 *
 * @module dsh-im-self-notify/mount
 */

import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { ResolvedSelfNotifySettings } from './config.ts'
import type {
  DispatchServiceLike, ImCardsLike, ImService, ImStoredMessage, ImTasksLike,
  Logger, StorageDomainLike, ToolsLike,
} from './types.ts'
import { createSelfNotifyRoute } from './route.ts'
import { SelfNotify, type SelfNotifyAgent, type SelfNotifyDeps } from './service.ts'
import { applySelfNotifyTool, SELF_NOTIFY_TOOL } from './tool.ts'

interface WebServerLike {
  register(route: {
    readonly kind: 'prefix'
    readonly path: string
    readonly handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>
  }): () => void
}

interface AgentsLike {
  get(sessionId: string): SelfNotifyAgent | undefined
}

interface ImSessionsOpener {
  readonly sessions?: { agent?(target: string): Promise<SelfNotifyAgent> }
}

export function applySelfNotify(ctx: Context, settings: ResolvedSelfNotifySettings, logger: Logger): void {
  if (!settings.enabled) return
  ctx.inject(['webServer', 'tools'], (scoped) => {
    const service = new SelfNotify({
      logger,
      agents: () => scoped.get('agents') as AgentsLike | undefined,
      hosted: hostedOpener(scoped),
      im: () => scoped.get('im') as ImService | undefined,
      tasks: () => scoped.get('imTasks') as ImTasksLike | undefined,
      cards: () => scoped.get('imCards') as ImCardsLike | undefined,
      dispatch: () => scoped.get('imDispatch') as DispatchServiceLike | undefined,
      storage: () => scoped.get('storageDomain') as StorageDomainLike | undefined,
    }, {
      origin: settings.baseUrl,
      minIntervalMs: settings.minIntervalMs,
      storageDomain: settings.storageDomain,
    })
    scoped.effect(() => () => { void service.dispose() }, 'im-self-notify: key store')
    if (typeof scoped.on === 'function') {
      scoped.on('im/stored', (message) => { service.onStored(message as ImStoredMessage) })
    }
    const webServer = scoped.get('webServer') as WebServerLike | undefined
    const tools = scoped.get('tools') as ToolsLike | undefined
    if (webServer === undefined || tools === undefined) {
      logger.info('im-self-notify: no Web host or tool registry; the self-notify surface stays off')
      return
    }
    scoped.effect(
      () => webServer.register(createSelfNotifyRoute(service, { logger, maxBytes: settings.maxBytes })),
      'im-self-notify: endpoint',
    )
    scoped.effect(
      () => applySelfNotifyTool(tools, service, settings.minIntervalMs),
      `im-self-notify: ${SELF_NOTIFY_TOOL} tool`,
    )
    logger.info(
      'im-self-notify: endpoints answer on %s/self-notify/<token>{,/sessions/upsert,/messages} (domain=%s)',
      settings.baseUrl, settings.storageDomain,
    )
  })
}

function hostedOpener(ctx: Context): SelfNotifyDeps['hosted'] {
  return () => {
    const im = ctx.get('im') as ImSessionsOpener | undefined
    const sessions = im?.sessions
    const open = sessions?.agent
    if (sessions === undefined || open === undefined) return undefined
    return { agent: target => open.call(sessions, target) }
  }
}
