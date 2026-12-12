import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { PANEL_TAB, listing, readTab, registerPanelTab } from '../src/panel.ts'
import type { ArtifactListing, ArtifactsRuntime } from '../src/panel-types.ts'

async function scratch(t: { after(callback: () => Promise<void>): void }): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'im-artifacts-panel-'))
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  return root
}

test('artifact listing sorts directories first, builds artifact URLs, and rejects path traversal', async (t) => {
  const root = await scratch(t)
  await mkdir(join(root, '2026-10-23'))
  await writeFile(join(root, '2026-10-23', 'report.md'), '# report\n')
  await writeFile(join(root, 'a.html'), '<!doctype html>')

  const top = await listing(root, 'http://127.0.0.1:3242', '')
  assert.deepEqual(top.entries.map(e => [e.name, e.directory]), [['2026-10-23', true], ['a.html', false]])
  assert.equal(top.entries[1]?.url, 'http://127.0.0.1:3242/agent-artifacts/a.html')

  const runtime: ArtifactsRuntime = {
    publicRoot: root,
    baseUrl: 'http://127.0.0.1:3242',
    prefix: '/agent-artifacts',
    mountedOnPages: true,
  }
  const nested = await readTab(() => runtime, 'artifacts', new URLSearchParams({ dir: '2026-10-23' })) as ArtifactListing
  assert.equal(nested.parent, '')
  assert.equal(nested.entries[0]?.url, 'http://127.0.0.1:3242/agent-artifacts/2026-10-23/report.md')

  await assert.rejects(listing(root, 'http://127.0.0.1:3242', '../..'), /产物目录之外/)
})

test('panel tab registers when ctx.imPanel appears', async (t) => {
  const root = await scratch(t)
  const ctx = new Context()
  const tabs: { id: string; read?: (req: { path: string; query: URLSearchParams; request: Request }) => unknown }[] = []
  const runtime: ArtifactsRuntime = {
    publicRoot: root,
    baseUrl: 'http://127.0.0.1:3242',
    prefix: '/agent-artifacts',
    mountedOnPages: true,
  }
  registerPanelTab(ctx, () => runtime)
  await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(tabs.length, 0)

  ctx.provide('imPanel', { tab: (tab: typeof tabs[number]) => { tabs.push(tab); return () => {} } })
  await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(tabs.length, 1)
  assert.equal(tabs[0]!.id, PANEL_TAB)
  const reported = await tabs[0]!.read!({ path: '', query: new URLSearchParams(), request: new Request('http://x/') }) as ArtifactsRuntime
  assert.equal(reported.publicRoot, root)
})
