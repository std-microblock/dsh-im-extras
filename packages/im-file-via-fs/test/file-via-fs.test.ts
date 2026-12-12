import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import * as ImFileViaFs from '../src/index.ts'

const roots: Context[] = []
const temps: string[] = []
afterEach(async () => {
  for (const ctx of roots.splice(0)) await ctx.fiber.dispose()
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
})

test('routes file: URLs through ctx.fs and allows configured host asset directories', async () => {
  const hostDir = mkdtempSync(join(tmpdir(), 'im-file-via-fs-'))
  temps.push(hostDir)
  const stickerPath = join(hostDir, 'hi.png')
  writeFileSync(stickerPath, Buffer.from([1, 2, 3, 4]))

  const remoteCalls: string[] = []
  const ctx = new Context()
  roots.push(ctx)
  ctx.provide('http', {})
  ctx.provide('fs', {
    resolve: async (p: string) => { remoteCalls.push(p); return p },
    stat: async (p: string) => (p === '/remote/chart.png' ? { type: 'file', size: 3 } : undefined),
    readBytes: async () => new Uint8Array([9, 8, 7]),
  })

  const fiber = ctx.plugin(ImFileViaFs, { allowHostDirs: [hostDir], maxBytes: 1024 })
  await fiber.await()

  const dispatch = async (url: string, method = 'GET'): Promise<Response> => {
    return await (ctx as unknown as {
      waterfall(event: string, url: URL, init: RequestInit, cfg: unknown, next: () => Promise<Response>): Promise<Response>
    }).waterfall('http/fetch', new URL(url), { method }, {}, async () => new Response('fell-through', { status: 200 }))
  }

  const httpRes = await dispatch('https://example.com/a.png')
  assert.equal(await httpRes.text(), 'fell-through')

  const allowedRes = await dispatch(pathToFileURL(stickerPath).href)
  assert.equal(allowedRes.status, 200)
  assert.equal(allowedRes.headers.get('content-type'), 'image/png')
  assert.deepEqual(new Uint8Array(await allowedRes.arrayBuffer()), new Uint8Array([1, 2, 3, 4]))
  assert.equal(remoteCalls.length, 0)

  const remoteRes = await dispatch('file:///remote/chart.png')
  assert.equal(remoteRes.status, 200)
  assert.deepEqual(new Uint8Array(await remoteRes.arrayBuffer()), new Uint8Array([9, 8, 7]))
  assert.deepEqual(remoteCalls, ['/remote/chart.png'])

  const missingRes = await dispatch('file:///etc/passwd')
  assert.equal(missingRes.status, 404)
})
