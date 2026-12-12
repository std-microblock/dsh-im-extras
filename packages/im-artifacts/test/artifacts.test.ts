import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ARTIFACTS, VIEWER_ASSETS, artifact, viewerRenderTypeFor } from '../src/artifacts.ts'

const BROWSER_ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'

function extractViewerConfig(html: string): Record<string, unknown> {
  const match = /<script id="im-artifact-config" type="application\/json">([\s\S]*?)<\/script>/u.exec(html)
  assert.ok(match !== null, 'expected #im-artifact-config script tag')
  return JSON.parse(match[1] as string) as Record<string, unknown>
}

test('artifacts open previewable documents in offline viewer for browsers and serve raw bytes for subresources/raw', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'im-artifacts-'))
  t.after(async () => { await rm(root, { recursive: true, force: true }) })

  const binary = Buffer.from([0x80, 0xff, 0x00, 0xfe, 0x01])
  await writeFile(join(root, 'archive.zip'), binary)
  await writeFile(join(root, 'report.docx'), binary)
  await writeFile(join(root, 'sheet.xlsx'), binary)
  await writeFile(join(root, 'raw.bin'), binary)
  await writeFile(join(root, 'notes.md'), '# Hello\n')
  await writeFile(join(root, 'sample.txt'), 'plain text\n')
  await writeFile(join(root, 'data.json'), '{"ok":true}\n')
  await writeFile(join(root, 'pic.png'), binary)
  await writeFile(join(root, 'page.html'), '<p>ok</p>')
  await mkdir(join(root, '2026-12-03'))
  await writeFile(join(root, '2026-12-03', '上线报告.md'), '# 上线\n')
  await writeFile(join(root, '2026-12-03', 'report.html'), '<h1>nested</h1>')

  for (const [file, expectedType] of [
    ['notes.md', 'md'],
    ['sample.txt', 'txt'],
    ['archive.zip', 'zip'],
    ['report.docx', 'docx'],
    ['sheet.xlsx', 'xlsx'],
    ['data.json', 'json'],
    ['pic.png', 'png'],
  ] as const) {
    const res = await artifact(root, `${ARTIFACTS}/${file}`, { accept: BROWSER_ACCEPT })
    assert.equal(res?.status, 200, `expected 200 for ${file}`)
    assert.equal(res?.headers['content-type'], 'text/html; charset=utf-8')
    const html = res?.body.toString('utf8') ?? ''
    const cfg = extractViewerConfig(html)
    assert.equal(cfg.renderType, expectedType)
    assert.equal(cfg.src, `${ARTIFACTS}/${file}?raw=1`)
    assert.equal(cfg.downloadUrl, `${ARTIFACTS}/${file}?download=1`)
    assert.equal(cfg.assetBase, `${VIEWER_ASSETS}/`)
    assert.ok(html.includes(`${VIEWER_ASSETS}/viewer.js?v=`))
  }

  const zipRaw = await artifact(root, `${ARTIFACTS}/archive.zip`, { accept: '*/*' })
  assert.equal(zipRaw?.status, 200)
  assert.equal(zipRaw?.headers['content-type'], 'application/zip')
  assert.deepEqual(zipRaw?.body, binary)

  const dl = await artifact(root, `${ARTIFACTS}/2026-12-03/${encodeURIComponent('上线报告.md')}?download=1`)
  assert.equal(dl?.status, 200)
  assert.match(dl?.headers['content-disposition'] ?? '', /^attachment; filename="[^"]+"; filename\*=UTF-8''%E4%B8%8A%E7%BA%BF%E6%8A%A5%E5%91%8A\.md$/u)

  const html = await artifact(root, `${ARTIFACTS}/page.html`, { accept: BROWSER_ACCEPT })
  assert.equal(html?.status, 200)
  assert.equal(html?.body.toString('utf8'), '<p>ok</p>')

  const htmlViewer = await artifact(root, `${ARTIFACTS}/page.html?viewer=1`, { accept: BROWSER_ACCEPT })
  assert.equal(htmlViewer?.status, 200)
  assert.equal(extractViewerConfig(htmlViewer?.body.toString('utf8') ?? '').renderType, 'html')
})

test('artifacts support HTTP Range, HEAD, ETag 304, traversal protection, and viewer assets', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'im-artifacts-range-'))
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  await writeFile(join(root, 'bytes.bin'), '0123456789')

  const part = await artifact(root, `${ARTIFACTS}/bytes.bin?raw=1`, { range: 'bytes=2-5' })
  assert.equal(part?.status, 206)
  assert.equal(part?.headers['content-range'], 'bytes 2-5/10')
  assert.equal(part?.body.toString('utf8'), '2345')

  const suffix = await artifact(root, `${ARTIFACTS}/bytes.bin?raw=1`, { range: 'bytes=-3' })
  assert.equal(suffix?.status, 206)
  assert.equal(suffix?.body.toString('utf8'), '789')

  const oob = await artifact(root, `${ARTIFACTS}/bytes.bin?raw=1`, { range: 'bytes=50-60' })
  assert.equal(oob?.status, 416)

  const head = await artifact(root, `${ARTIFACTS}/bytes.bin?raw=1`, { method: 'HEAD' })
  assert.equal(head?.status, 200)
  assert.equal(head?.body.byteLength, 0)
  const etag = head?.headers.etag
  assert.ok(etag)
  const notModified = await artifact(root, `${ARTIFACTS}/bytes.bin?raw=1`, { ifNoneMatch: etag })
  assert.equal(notModified?.status, 304)

  const viewerJs = await artifact(root, `${VIEWER_ASSETS}/viewer.js?v=test`)
  assert.equal(viewerJs?.status, 200)
  assert.match(viewerJs?.headers['cache-control'] ?? '', /immutable/u)

  assert.equal((await artifact(root, `${ARTIFACTS}/`))?.status, 404)
  assert.equal((await artifact(root, `${ARTIFACTS}/../outside`))?.status, 403)
  assert.equal((await artifact(root, `${VIEWER_ASSETS}/../package.json`))?.status, 403)
})

test('viewerRenderTypeFor maps common aliases and extensionless text files', () => {
  assert.equal(viewerRenderTypeFor('notes.md'), 'md')
  assert.equal(viewerRenderTypeFor('script.ps1'), 'sh')
  assert.equal(viewerRenderTypeFor('data.db'), 'sqlite')
  assert.equal(viewerRenderTypeFor('Dockerfile'), 'txt')
  assert.equal(viewerRenderTypeFor('unknown.bin'), undefined)
})
