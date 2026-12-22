/**
 * The read-only session-page HTTP origin.
 *
 * Serves single-session read-only pages at `/sessions/<id>` by structurally dispatching `/api`
 * against an explicit read-only allowlist (refusing mutations and operator panel routes),
 * while forwarding frontend assets, plugin bundles, and WebSocket upgrades to the complete GUI
 * listener in the same process. Sibling plugins (such as `dsh-im-artifacts`) may register
 * additional read-only route prefixes on this same origin via `registerRoute`.
 *
 * @module dsh-im-session-pages/proxy
 */

import { createServer, request as httpRequest } from 'node:http'
import type { IncomingHttpHeaders, IncomingMessage, Server, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { connect } from 'node:net'
import type { Duplex } from 'node:stream'
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib'
import type { Logger } from './types.ts'

function decoded(body: Buffer, encoding: string | undefined): string {
  const kind = (encoding ?? '').toLowerCase()
  try {
    if (kind === 'gzip') return gunzipSync(body).toString('utf8')
    if (kind === 'br') return brotliDecompressSync(body).toString('utf8')
    if (kind === 'deflate') return inflateSync(body).toString('utf8')
  } catch {
    // Best-effort raw fallback when upstream mislabels content-encoding.
  }
  return body.toString('utf8')
}

/** API calls a read-only session page may invoke (`<channel>/<method>`). */
export const READ_ONLY_CALLS: ReadonlySet<string> = new Set([
  'settings/describe',
  'credentials/describe',
  'dynamicCordisRunner/inventory',
  'dynamicCordisRunner/syncInspectManifest',
  'agentPresets/list',
  'commands/list',
  'permissionPresets/catalog',
  'schedule/catalog',
  'schedule/list',
  'session/list',
  'session/open',
  'session/read',
  'session/page',
  'session/history',
  'session/projections',
  'session/subscribe',
  'session/modelCatalog',
  'workspace/list',
  'workspaces/list',
  // File previews the GUI opens from a Session's messages and tool results.
  // Every workspaceFiles method is read-only; officeKit only renders documents.
  'workspaceFiles/read',
  'workspaceFiles/readBytes',
  'workspaceFiles/stat',
  'workspaceFiles/list',
  'workspaceFiles/search',
  'workspaceFiles/changes',
  'officeKit/render',
  'officeKit/generation',
])

/** Channels whose `mutate` writes purely local viewing preferences (theme, locale, layout). */
const PREFERENCE_CHANNELS: ReadonlySet<string> = new Set(['settings', 'locale', 'theme', 'layout', 'ui', 'onboarding'])

function allowed(call: string): boolean {
  if (READ_ONLY_CALLS.has(call)) return true
  const [channel, verb] = call.split('/')
  return verb === 'mutate' && channel !== undefined && PREFERENCE_CHANNELS.has(channel)
}

const REFUSAL_QUIET_MS = 60_000

function quietWarnings(logger: Logger): Logger['warn'] {
  const reported = new Map<string, number>()
  return (format, ...args) => {
    const key = `${format}\u0000${String(args[0] ?? '')}`
    const now = Date.now()
    const last = reported.get(key)
    if (last !== undefined && now - last < REFUSAL_QUIET_MS) return
    reported.set(key, now)
    logger.warn(format, ...args)
  }
}

const API = '/api'
const PANEL = /^\/api\/(?:toc-panel|im-panel)(?:\/|$)/
const PAGE = /^\/sessions\/([^/]+)\/?$/

/** One custom HTTP prefix handler mounted on the read-only page origin (e.g. `/agent-artifacts`). */
export type PageRouteHandler = (request: IncomingMessage, response: ServerResponse) => Promise<boolean | void>

export interface RegisteredPageRoute {
  readonly prefix: string
  readonly handler: PageRouteHandler
}

export interface ApiDispatch {
  peer: unknown
  handler: { fetch(request: Request, peer: unknown): Promise<Response> }
}

export interface PageOriginOptions {
  host: string
  port: number
  guiHost: string
  guiPort: number
  publicOrigin: string
  api: () => ApiDispatch | undefined
  readIndex?: () => Promise<Response | undefined>
  launchToken?: () => string | undefined
  /** Dynamic list of extra prefix routes registered by sibling plugins (such as `dsh-im-artifacts`). */
  routes?: () => readonly RegisteredPageRoute[]
  logger: Logger
}

export interface PageOrigin {
  origin: string
  port: number
  stop(): Promise<void>
}

function callOf(url: string | undefined): string | undefined {
  if (url === undefined) return undefined
  const path = new URL(url, 'http://api.invalid').pathname
  if (!path.startsWith(`${API}/`)) return undefined
  const rest = path.slice(API.length + 1).replace(/\/+$/, '')
  return rest.length === 0 ? undefined : rest
}

async function bodyOf(request: IncomingMessage): Promise<Buffer | undefined> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  return chunks.length === 0 ? undefined : Buffer.concat(chunks)
}

async function forwardApi(
  request: IncomingMessage,
  response: ServerResponse,
  dispatch: ApiDispatch,
  warn: Logger['warn'],
): Promise<void> {
  const call = callOf(request.url)
  const method = request.method ?? 'GET'
  const read = method === 'GET' || method === 'HEAD'
  if (call === undefined) {
    response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    response.end('not found\n')
    return
  }
  if (!read && !allowed(call)) {
    warn('im-session-pages: a read-only page asked for %s; it was refused', call)
    response.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
    response.end(`this page is read-only: ${call} is not available\n`)
    return
  }
  const body = read ? undefined : await bodyOf(request)
  const answer = await dispatch.handler.fetch(new Request(new URL(request.url ?? '/', 'http://page.invalid'), {
    method,
    headers: Object.entries(request.headers).flatMap(([name, value]) =>
      value === undefined ? [] : [[name, Array.isArray(value) ? value.join(', ') : value] as [string, string]]),
    ...(body === undefined ? {} : { body }),
  }), dispatch.peer)
  response.writeHead(answer.status, Object.fromEntries(answer.headers.entries()))
  if (answer.body === null) {
    response.end()
    return
  }
  for await (const chunk of answer.body) response.write(chunk)
  response.end()
}

function matchesPrefix(pathname: string, rawPath: string, prefix: string): boolean {
  const clean = prefix.replace(/\/+$/, '')
  return pathname === clean
    || pathname.startsWith(`${clean}/`)
    || rawPath === clean
    || rawPath.startsWith(`${clean}/`)
}

export async function startPageOrigin(options: PageOriginOptions): Promise<PageOrigin> {
  const { guiHost, guiPort, logger } = options
  const refuse = quietWarnings(logger)

  const forward = (request: IncomingMessage, response: ServerResponse): void => {
    const upstream = httpRequest({
      host: guiHost,
      port: guiPort,
      method: request.method,
      path: request.url,
      headers: request.headers,
    }, (answer) => {
      response.writeHead(answer.statusCode ?? 502, answer.headers)
      answer.pipe(response)
      answer.on('error', () => { response.destroy() })
    })
    upstream.on('error', (error: unknown) => {
      logger.warn('im-session-pages: the page origin could not reach the GUI: %s', error)
      if (!response.headersSent) response.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
      response.end('the GUI is not reachable\n')
    })
    request.pipe(upstream)
    request.on('error', () => { upstream.destroy() })
  }

  const guiGet = (path: string, authority: string, cookie?: string): Promise<{
    status: number
    headers: IncomingHttpHeaders
    body: Buffer
  }> => new Promise((done, fail) => {
    const call = httpRequest({
      host: guiHost,
      port: guiPort,
      method: 'GET',
      path,
      headers: {
        host: authority,
        accept: 'text/html',
        'accept-encoding': 'identity',
        ...(cookie === undefined ? {} : { cookie }),
      },
    }, (answer) => {
      const chunks: Buffer[] = []
      answer.on('data', (chunk: Buffer) => { chunks.push(chunk) })
      answer.on('end', () => {
        done({ status: answer.statusCode ?? 502, headers: answer.headers, body: Buffer.concat(chunks) })
      })
      answer.on('error', fail)
    })
    call.on('error', fail)
    call.end()
  })

  const browserCredentials = new Map<string, string>()

  const browserCookie = async (authority: string): Promise<string | undefined> => {
    const known = browserCredentials.get(authority)
    if (known !== undefined) return known
    if (options.launchToken === undefined) return undefined
    const token = options.launchToken()
    if (token === undefined) return undefined
    try {
      const exchange = await guiGet(`/?token=${encodeURIComponent(token)}`, authority)
      const issued = exchange.headers['set-cookie']?.[0]
      if (issued === undefined) {
        logger.warn('im-session-pages: the GUI issued no browser credential for %s (status %s)', authority, String(exchange.status))
        return undefined
      }
      const pair = issued.split(';', 1)[0] ?? ''
      if (pair.length === 0) return undefined
      browserCredentials.set(authority, pair)
      return pair
    } catch (error: unknown) {
      logger.warn('im-session-pages: the page origin could not exchange the launch token: %s', error)
      return undefined
    }
  }

  const pageIndex = (body: string, sessionId: string): string => {
    const script = `<script>window.__DSH_IM_PAGE__=true;window.__DSH_IM_SESSION__=${JSON.stringify(sessionId)}</script>`
    return body
      .replace(/<base\s+href="\.\/"\s*>/i, '<base href="/">')
      .replace(/<head>/i, `<head>${script}`)
  }

  const respond = (response: ServerResponse, body: string): void => {
    response.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': String(Buffer.byteLength(body)),
    })
    response.end(body)
  }

  const readIndex = async (): Promise<string | undefined> => {
    if (options.readIndex === undefined) return undefined
    try {
      const answer = await options.readIndex()
      if (answer === undefined) return undefined
      if (answer.status !== 200) {
        logger.warn('im-session-pages: the GUI host answered %s to the page origin\'s index read', String(answer.status))
        return undefined
      }
      return await answer.text()
    } catch (error: unknown) {
      logger.warn('im-session-pages: the page origin could not read the GUI index in-process: %s', error)
      return undefined
    }
  }

  const servePage = async (request: IncomingMessage, response: ServerResponse, sessionId: string): Promise<void> => {
    const authority = request.headers.host ?? `${options.host}:${String(options.port)}`
    const inProcess = await readIndex()
    if (inProcess !== undefined) {
      respond(response, pageIndex(inProcess, sessionId))
      return
    }
    const index = await guiGet('/', authority, request.headers.cookie)
    if (index.status !== 200) {
      response.writeHead(index.status === 401 ? 401 : 502, { 'content-type': 'text/plain; charset=utf-8' })
      response.end(index.status === 401 ? 'the page could not authenticate this browser\n' : 'the GUI did not serve its index\n')
      return
    }
    respond(response, pageIndex(decoded(index.body, index.headers['content-encoding']), sessionId))
  }

  const server: Server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const rawUrl = request.url ?? '/'
    const path = new URL(rawUrl, 'http://page.invalid').pathname
    const rawPath = rawUrl.split('?', 1)[0] ?? rawUrl

    const customRoutes = options.routes?.() ?? []
    for (const route of customRoutes) {
      if (matchesPrefix(path, rawPath, route.prefix)) {
        Promise.resolve(route.handler(request, response)).catch((error: unknown) => {
          logger.warn('im-session-pages: custom route %s failed for %s: %s', route.prefix, path, error)
          if (!response.headersSent) response.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
          response.end('route handler failed\n')
        })
        return
      }
    }

    if (PANEL.test(path)) {
      refuse('im-session-pages: a read-only page asked for the management panel API (%s); it was refused', path)
      response.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
      response.end('the management panel belongs to the complete GUI\n')
      return
    }
    if (path === API || path.startsWith(`${API}/`)) {
      const dispatch = options.api()
      if (dispatch === undefined) {
        response.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' })
        response.end('the GUI transport is not ready\n')
        return
      }
      forwardApi(request, response, dispatch, refuse).catch((error: unknown) => {
        refuse('im-session-pages: a page API call failed: %s', error)
        if (!response.headersSent) response.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
        response.end('the call failed\n')
      })
      return
    }
    if (path === '/' || path === '/index.html') {
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
      response.end('not found\n')
      return
    }
    const match = PAGE.exec(path)
    if (match === null) {
      forward(request, response)
      return
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' })
      response.end('')
      return
    }
    servePage(request, response, decodeURIComponent(match[1] as string)).catch((error: unknown) => {
      logger.warn('im-session-pages: the session page could not be served: %s', error)
      if (!response.headersSent) response.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
      response.end('the page could not be served\n')
    })
  })

  // Track upgraded sockets explicitly so HMR disposal never wedges on open WebSockets.
  let stopped = false
  const upgradeSockets = new Set<Duplex>()
  const trackSocket = (stream: Duplex): void => {
    if (stopped || stream.destroyed) {
      stream.destroy()
      return
    }
    upgradeSockets.add(stream)
    stream.once('close', () => { upgradeSockets.delete(stream) })
  }

  server.on('upgrade', (request, socket, head) => {
    trackSocket(socket)
    if (stopped || socket.destroyed) return
    const authority = request.headers.host ?? `${options.host}:${String(options.port)}`
    void browserCookie(authority).then((cookie) => {
      if (stopped || socket.destroyed) {
        socket.destroy()
        return
      }
      const upstream = connect(guiPort, guiHost, () => {
        const lines = [`${request.method ?? 'GET'} ${request.url ?? '/'} HTTP/1.1`]
        for (const [name, value] of Object.entries(request.headers)) {
          if (Array.isArray(value)) for (const item of value) lines.push(`${name}: ${item}`)
          else if (value === undefined) continue
          else if (name.toLowerCase() === 'cookie' && cookie !== undefined) lines.push(`${name}: ${value}; ${cookie}`)
          else lines.push(`${name}: ${value}`)
        }
        if (cookie !== undefined && request.headers.cookie === undefined) lines.push(`Cookie: ${cookie}`)
        upstream.write(`${lines.join('\r\n')}\r\n\r\n`)
        if (head.length > 0) upstream.write(head)
        upstream.pipe(socket)
        socket.pipe(upstream)
      })
      trackSocket(upstream)
      const fail = (): void => { socket.destroy(); upstream.destroy() }
      upstream.on('error', fail)
      socket.on('error', fail)
      upstream.on('close', () => { socket.destroy() })
      socket.on('close', () => { upstream.destroy() })
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port, options.host, () => {
      server.off('error', reject)
      resolve()
    })
  })
  const bound = (server.address() as AddressInfo).port
  return {
    origin: options.publicOrigin,
    port: bound,
    async stop(): Promise<void> {
      stopped = true
      const closed = new Promise<void>((resolve) => { server.close(() => { resolve() }) })
      for (const stream of upgradeSockets) stream.destroy()
      server.closeAllConnections()
      await closed
    },
  }
}
