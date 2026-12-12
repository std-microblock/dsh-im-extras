/**
 * Bundle the offline artifact viewer (`viewer/`) from `@file-viewer/*`.
 *
 * Output layout under `packages/im-artifacts/viewer/` (served at `/agent-artifacts/_viewer/`):
 * - `viewer.js` + code-split ESM renderer chunks (loaded lazily per file format)
 * - `vendor/pdf/...` (PDF.js worker, CMaps, WASM, standard fonts, Noto Sans SC CJK fallback)
 * - `vendor/docx/...` (DOCX worker + JSZip)
 * - `vendor/xlsx/sheet.worker.js` (Spreadsheet worker)
 * - `vendor/pptx/pptx.worker.js` + `vendor/ppt/...` (PPTX + binary PPT workers/runtime)
 * - `vendor/libarchive/...` (Archive worker + libarchive.wasm)
 * - `wasm/data/sql-wasm.wasm` (SQLite sql.js WASM)
 * - `mp4v.worker.js` + `vendor/mp4v/...` (MPEG-4 software video fallback worker + WASM)
 * - `flyfish-viewer-assets.json` (manifest checked by `@file-viewer/core` copied-asset resolver)
 * - `build-meta.json` (`buildId` hash for cache busting on rebuild/HMR)
 *
 * Usage: `node scripts/build-viewer.mjs`
 */

import { createHash } from 'node:crypto'
import {
  copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const viewerDir = resolve(root, 'viewer')
const require = createRequire(import.meta.url)

function pkgDir(name) {
  try {
    return dirname(require.resolve(`${name}/package.json`))
  } catch {
    let dir = dirname(require.resolve(name))
    while (dir !== dirname(dir)) {
      const candidate = join(dir, 'package.json')
      if (existsSync(candidate)) {
        try {
          if (JSON.parse(readFileSync(candidate, 'utf8')).name === name) return dir
        } catch { /* keep walking up */ }
      }
      dir = dirname(dir)
    }
    throw new Error(`Could not locate package directory for ${name}`)
  }
}

function copyFile(src, relDest) {
  if (!existsSync(src)) {
    throw new Error(`Missing required offline viewer asset: ${src}`)
  }
  const dest = join(viewerDir, relDest)
  mkdirSync(dirname(dest), { recursive: true })
  copyFileSync(src, dest)
}

function copyDir(src, relDest) {
  if (!existsSync(src)) {
    throw new Error(`Missing required offline viewer asset directory: ${src}`)
  }
  const dest = join(viewerDir, relDest)
  mkdirSync(dest, { recursive: true })
  cpSync(src, dest, { recursive: true })
}

function dirStats(dir) {
  let bytes = 0
  let files = 0
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name)
    if (ent.isDirectory()) {
      const sub = dirStats(full)
      bytes += sub.bytes
      files += sub.files
    } else {
      bytes += statSync(full).size
      files += 1
    }
  }
  return { bytes, files }
}

rmSync(viewerDir, { recursive: true, force: true })
mkdirSync(viewerDir, { recursive: true })

// 1. Bundle viewer entrypoint + lazy code-split renderer chunks.
const result = await build({
  absWorkingDir: root,
  entryPoints: { viewer: resolve(root, 'src/viewer/index.ts') },
  outdir: viewerDir,
  bundle: true,
  splitting: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  minify: true,
  sourcemap: false,
  legalComments: 'none',
  metafile: true,
  define: {
    'process.env.NODE_ENV': '"production"',
  },
  loader: {
    '.css': 'text',
    '.svg': 'dataurl',
    '.png': 'dataurl',
    '.woff': 'file',
    '.woff2': 'file',
    '.ttf': 'file',
  },
  logLevel: 'info',
})

// 2. Copy all self-hosted offline runtime assets (workers, WASM, CMaps, fonts).
const pdfPkg = pkgDir('@file-viewer/renderer-pdf')
copyFile(join(pdfPkg, 'dist/vendor/pdfjs/legacy/build/pdf.worker.mjs'), 'vendor/pdf/pdf.worker.mjs')
copyDir(join(pdfPkg, 'dist/vendor/pdfjs/cmaps'), 'vendor/pdf/cmaps')
copyDir(join(pdfPkg, 'dist/vendor/pdfjs/wasm'), 'vendor/pdf/wasm')
copyDir(join(pdfPkg, 'dist/vendor/pdfjs/standard_fonts'), 'vendor/pdf/standard_fonts')

const notoPkg = pkgDir('@fontsource-variable/noto-sans-sc')
copyFile(join(notoPkg, 'index.css'), 'vendor/pdf/fonts/noto-sans-sc.css')
copyDir(join(notoPkg, 'files'), 'vendor/pdf/fonts/files')

const docxPkg = pkgDir('@file-viewer/docx')
const jszipPkg = pkgDir('jszip')
copyFile(join(docxPkg, 'dist/docx-preview.worker.js'), 'vendor/docx/docx.worker.js')
copyFile(join(jszipPkg, 'dist/jszip.min.js'), 'vendor/docx/jszip.min.js')

const sheetPkg = pkgDir('@file-viewer/renderer-spreadsheet')
copyFile(join(sheetPkg, 'dist/worker/sheet.worker.js'), 'vendor/xlsx/sheet.worker.js')

const pptxPkg = pkgDir('@file-viewer/pptx')
copyFile(join(pptxPkg, 'dist/worker/pptx.worker.js'), 'vendor/pptx/pptx.worker.js')

const pptPkg = pkgDir('@file-viewer/ppt')
copyDir(join(pptPkg, 'dist'), 'vendor/ppt/dist')
for (const meta of ['package.json', 'LICENSE', 'NOTICE.md', 'README.md']) {
  const src = join(pptPkg, meta)
  if (existsSync(src)) copyFile(src, `vendor/ppt/${meta}`)
}

const archivePkg = pkgDir('libarchive.js')
copyFile(join(archivePkg, 'dist/worker-bundle.js'), 'vendor/libarchive/worker-bundle.js')
copyFile(join(archivePkg, 'dist/libarchive.wasm'), 'vendor/libarchive/libarchive.wasm')

const sqlPkg = pkgDir('sql.js')
copyFile(join(sqlPkg, 'dist/sql-wasm.wasm'), 'wasm/data/sql-wasm.wasm')

const mediaPkg = pkgDir('@file-viewer/renderer-media')
copyFile(join(mediaPkg, 'dist/mp4v.worker.js'), 'mp4v.worker.js')
copyDir(join(mediaPkg, 'dist/vendor/mp4v'), 'vendor/mp4v')

// 3. Emit `flyfish-viewer-assets.json` so `@file-viewer/core`'s copied-asset discovery sees every asset.
const manifestAssets = [
  { id: 'pdf-worker', rendererId: 'pdf', relativePath: 'vendor/pdf/pdf.worker.mjs' },
  { id: 'pdf-cmaps', rendererId: 'pdf', relativePath: 'vendor/pdf/cmaps/' },
  { id: 'pdf-wasm', rendererId: 'pdf', relativePath: 'vendor/pdf/wasm/' },
  { id: 'pdf-standard-fonts', rendererId: 'pdf', relativePath: 'vendor/pdf/standard_fonts/' },
  { id: 'pdf-cjk-font-fallback', rendererId: 'pdf', relativePath: 'vendor/pdf/fonts/' },
  { id: 'docx-worker', rendererId: 'office-word-openxml', relativePath: 'vendor/docx/docx.worker.js' },
  { id: 'docx-worker-jszip', rendererId: 'office-word-openxml', relativePath: 'vendor/docx/jszip.min.js' },
  { id: 'spreadsheet-worker', rendererId: 'spreadsheet-openxml', relativePath: 'vendor/xlsx/sheet.worker.js' },
  { id: 'pptx-worker', rendererId: 'office-presentation', relativePath: 'vendor/pptx/pptx.worker.js' },
  { id: 'ppt-module', rendererId: 'office-presentation-binary', relativePath: 'vendor/ppt/dist/pptjs.mjs' },
  { id: 'ppt-worker', rendererId: 'office-presentation-binary', relativePath: 'vendor/ppt/dist/pptjs.worker.js' },
  { id: 'ppt-runtime-dist', rendererId: 'office-presentation-binary', relativePath: 'vendor/ppt/dist' },
  { id: 'libarchive-worker', rendererId: 'archive', relativePath: 'vendor/libarchive/worker-bundle.js' },
  { id: 'libarchive-wasm', rendererId: 'archive', relativePath: 'vendor/libarchive/libarchive.wasm' },
  { id: 'data-sql-wasm', rendererId: 'data', relativePath: 'wasm/data/sql-wasm.wasm' },
].map(entry => ({
  ...entry,
  exists: existsSync(join(viewerDir, entry.relativePath.replace(/\/$/, ''))),
}))

for (const item of manifestAssets) {
  if (!item.exists) {
    throw new Error(`Copied asset check failed for ${item.id} (${item.relativePath})`)
  }
}

writeFileSync(
  join(viewerDir, 'flyfish-viewer-assets.json'),
  JSON.stringify({
    schemaVersion: 1,
    packageName: 'file-viewer-copy-assets',
    validation: { assets: manifestAssets },
  }, null, 2) + '\n',
)

// 4. Write build metadata with deterministic content hash for cache busting.
const hash = createHash('sha256')
for (const outPath of Object.keys(result.metafile.outputs).sort()) {
  hash.update(outPath)
  hash.update(readFileSync(resolve(root, outPath)))
}
const buildId = hash.digest('hex').slice(0, 12)
writeFileSync(
  join(viewerDir, 'build-meta.json'),
  JSON.stringify({ buildId, version: '3.3.7' }, null, 2) + '\n',
)

const stats = dirStats(viewerDir)
console.log(`Built offline viewer (${stats.files} files, ${(stats.bytes / 1048576).toFixed(2)} MB, buildId=${buildId})`)
