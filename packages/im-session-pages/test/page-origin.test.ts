import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { connect as netConnect } from 'node:net'
import { test } from 'node:test'
import { startPageOrigin, type ApiDispatch, type RegisteredPageRoute } from '../src/proxy.ts'
import type { Logger } from '../src/types.ts'

const INDEX = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"></head>'
  + '<body><div id="root"></div></body></html>'

const logger: Logger = { info() {}, warn() {}, error() {} }

async function gui(status: number) {
  const seen: string[] = []
  const server: Server = createServer((request, response) => {
    seen.push(`${request.url ?? '/'} ${String(status)}`)
    if (status === 200) {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      response.end(INDEX)
      return
    }
    response.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', location: './' })
    response.end('refused\n')
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  return {
    port: address.port,
    seen,
    close: () => new Promise<void>((resolve) => { server.close(() => { resolve() }) }),
  }
}

async function origin(
  guiPort: number,
  options: {
    readIndex?: () => Promise<Response | undefined>
    launchToken?: () => string | undefined
    routes?: () => readonly RegisteredPageRoute[]
    api?: () => ApiDispatch | undefined
  } = {},
) {
  const page = await startPageOrigin({
    host: '127.0.0.1',
    port: 0,
    guiHost: '127.0.0.1',
    guiPort,
    publicOrigin: 'http://127.0.0.1:3242',
    api: options.api ?? (() => undefined),
    ...options.readIndex === undefined ? {} : { readIndex: options.readIndex },
    ...options.launchToken === undefined ? {} : { launchToken: options.launchToken },
    ...options.routes === undefined ? {} : { routes: options.routes },
    logger,
  })
  return {
    url: `http://127.0.0.1:${String(page.port)}`,
    close: () => page.stop(),
  }
}

test('serves Web host index with injected read-only session globals and rewritten base href', async () => {
  const refused = await gui(303)
  const page = await origin(refused.port, {
    readIndex: () => Promise.resolve(new Response(INDEX.replace('<head>', '<head><base href="./">'), { status: 200 })),
  })
  try {
    const answer = await fetch(`${page.url}/sessions/im-abc`)
    assert.equal(answer.status, 200)
    assert.equal(answer.headers.get('cache-control'), 'no-store')
    const body = await answer.text()
    assert.match(body, /window\.__DSH_IM_PAGE__=true;window\.__DSH_IM_SESSION__="im-abc"/u)
    assert.ok(body.includes('<base href="/">'))
    assert.deepEqual(refused.seen, [])
  } finally {
    await page.close()
    await refused.close()
  }
})

test('forwards read-only workspace file preview calls while refusing mutations', async () => {
  const served = await gui(200)
  const calls: string[] = []
  const dispatch: ApiDispatch = {
    peer: 'page-reader',
    handler: {
      fetch: async (request) => {
        calls.push(`${request.method} ${new URL(request.url).pathname} ${await request.text()}`)
        return Response.json({ ok: true })
      },
    },
  }
  const page = await origin(served.port, { api: () => dispatch })
  try {
    for (const call of ['workspaceFiles/read', 'workspaceFiles/readBytes', 'workspaceFiles/stat', 'workspaceFiles/list', 'workspaceFiles/search', 'workspaceFiles/changes', 'officeKit/render', 'officeKit/generation']) {
      const answer = await fetch(`${page.url}/api/${call}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"type":"client-request"}',
      })
      assert.equal(answer.status, 200, call)
    }
    assert.deepEqual(calls, [
      'POST /api/workspaceFiles/read {"type":"client-request"}',
      'POST /api/workspaceFiles/readBytes {"type":"client-request"}',
      'POST /api/workspaceFiles/stat {"type":"client-request"}',
      'POST /api/workspaceFiles/list {"type":"client-request"}',
      'POST /api/workspaceFiles/search {"type":"client-request"}',
      'POST /api/workspaceFiles/changes {"type":"client-request"}',
      'POST /api/officeKit/render {"type":"client-request"}',
      'POST /api/officeKit/generation {"type":"client-request"}',
    ])
    for (const call of ['workspaceFiles/delete', 'desktopFiles/open', 'session/prompt', 'im-panel/action']) {
      const answer = await fetch(`${page.url}/api/${call}`, { method: 'POST', body: '{}' })
      assert.equal(answer.status, 403, call)
    }
    assert.equal(calls.length, 8)
  } finally {
    await page.close()
    await served.close()
  }
})

test('falls back to GUI listener when Web host read is absent or fails', async () => {
  const served = await gui(200)
  const page = await origin(served.port, {
    readIndex: () => Promise.reject(new Error('no Web host')),
  })
  try {
    const answer = await fetch(`${page.url}/sessions/im-abc`)
    assert.equal(answer.status, 200)
    assert.match(await answer.text(), /__DSH_IM_SESSION__="im-abc"/u)
    assert.deepEqual(served.seen, ['/ 200'])
  } finally {
    await page.close()
    await served.close()
  }
})

test('refuses root, index.html, and management panel APIs, while dispatching registered custom routes', async () => {
  const served = await gui(200)
  const routes: RegisteredPageRoute[] = [
    {
      prefix: '/agent-artifacts',
      handler: async (req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end(`custom:${req.url ?? ''}`)
      },
    },
  ]
  const page = await origin(served.port, { routes: () => routes })
  try {
    assert.equal((await fetch(`${page.url}/`)).status, 404)
    assert.equal((await fetch(`${page.url}/index.html`)).status, 404)
    assert.equal((await fetch(`${page.url}/api/im-panel`)).status, 403)
    const custom = await fetch(`${page.url}/agent-artifacts/report.md`)
    assert.equal(custom.status, 200)
    assert.equal(await custom.text(), 'custom:/agent-artifacts/report.md')
  } finally {
    await page.close()
    await served.close()
  }
})

test('exchanges launch token once per authority for WebSocket upgrades and closes cleanly on stop()', async () => {
  const seen: string[] = []
  const openServerSockets = new Set<import('node:stream').Duplex>()
  const guiServer: Server = createServer((request, response) => {
    seen.push(`${request.method ?? 'GET'} ${request.url ?? '/'}`)
    if (request.url === '/?token=launch-token') {
      response.writeHead(302, { 'set-cookie': 'dsh-auth-page=v1.ticket; Path=/; HttpOnly', location: './' })
      response.end()
      return
    }
    response.writeHead(404)
    response.end()
  })
  guiServer.on('upgrade', (request, socket) => {
    openServerSockets.add(socket)
    socket.once('close', () => { openServerSockets.delete(socket) })
    seen.push(`${request.url ?? '/'} cookie=${request.headers.cookie ?? ''}`)
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
  })
  await new Promise<void>((resolve) => { guiServer.listen(0, '127.0.0.1', resolve) })
  const guiPort = (guiServer.address() as { port: number }).port
  const page = await origin(guiPort, { launchToken: () => 'launch-token' })

  const target = new URL(page.url)
  const client = netConnect(Number(target.port), target.hostname)
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { reject(new Error('upgrade timeout')) }, 5000)
      client.on('connect', () => {
        client.write([
          'GET /api/remote.mux HTTP/1.1',
          `Host: ${target.host}`,
          'Connection: Upgrade',
          'Upgrade: websocket',
          'Sec-WebSocket-Version: 13',
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
          '',
          '',
        ].join('\r\n'))
      })
      client.once('data', (chunk) => {
        clearTimeout(timer)
        assert.match(chunk.toString('latin1'), /HTTP\/1\.1 101 Switching Protocols/u)
        resolve()
      })
      client.on('error', (error) => { clearTimeout(timer); reject(error) })
    })
    assert.deepEqual(seen, [
      'GET /?token=launch-token',
      '/api/remote.mux cookie=dsh-auth-page=v1.ticket',
    ])
    await Promise.race([
      page.close(),
      new Promise<never>((_, reject) => { setTimeout(() => { reject(new Error('stop() hung')) }, 2000) }),
    ])
  } finally {
    client.destroy()
    for (const s of openServerSockets) s.destroy()
    await new Promise<void>((resolve) => { guiServer.close(() => { resolve() }) })
  }
})
