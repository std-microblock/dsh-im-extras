/**
 * The artifact server: files the agent writes for people to open.
 *
 * The agent works in a workspace, and `./public-root/` inside it is published at
 * `/agent-artifacts/<path>` on the page origin. Browser navigations (`Accept: text/html`)
 * open non-HTML files inside the self-hosted offline `@file-viewer/*` viewer (bundled
 * under `/agent-artifacts/_viewer/`, zero external CDN requests), while `.html`/`.htm`
 * artifacts, `?raw=1` / `?download=1` requests, and subresource fetches (`<img>`,
 * `<script>`, `<link>`, `fetch()`, `curl`) receive the raw file bytes with full HTTP
 * `Range` and `ETag` support.
 *
 * `.typ` documents compile through the local `typst` binary to PDF (with bounded LRU
 * caching and in-flight deduplication) so multi-page Typst reports and local company
 * packages render cleanly inside the PDF viewer, falling back to source view when
 * `typst` is unavailable or fails.
 *
 * @module dsh-im-artifacts/artifacts
 */

import { spawn } from 'node:child_process'
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { basename, dirname, extname, join, normalize, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { markdown } from './markdown.ts'

/** URL prefix every artifact is published under. */
export const ARTIFACTS = '/agent-artifacts'

/** URL prefix for the self-hosted offline viewer static assets. */
export const VIEWER_ASSETS = `${ARTIFACTS}/_viewer`

/** Default location of the built offline viewer bundle (`packages/im-artifacts/viewer`). */
const DEFAULT_VIEWER_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'viewer')

/** Media types served as raw bytes, by extension. */
const TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.jsonc': 'application/json; charset=utf-8',
  '.json5': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.jxl': 'image/jxl',
  '.pdf': 'application/pdf',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp3': 'audio/mpeg',
  '.mpeg': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/opus',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.weba': 'audio/webm',
  '.mid': 'audio/midi',
  '.midi': 'audio/midi',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.m3u8': 'application/vnd.apple.mpegurl',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.gzip': 'application/gzip',
  '.tgz': 'application/gzip',
  '.tar': 'application/x-tar',
  '.7z': 'application/x-7z-compressed',
  '.rar': 'application/vnd.rar',
  '.bz2': 'application/x-bzip2',
  '.xz': 'application/x-xz',
  '.zst': 'application/zstd',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.doc': 'application/msword',
  '.xls': 'application/vnd.ms-excel',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.odt': 'application/vnd.oasis.opendocument.text',
  '.ods': 'application/vnd.oasis.opendocument.spreadsheet',
  '.odp': 'application/vnd.oasis.opendocument.presentation',
  '.epub': 'application/epub+zip',
  '.eml': 'message/rfc822',
  '.msg': 'application/vnd.ms-outlook',
  '.csv': 'text/csv; charset=utf-8',
  '.tsv': 'text/tab-separated-values; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.markdown': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.yaml': 'text/yaml; charset=utf-8',
  '.yml': 'text/yaml; charset=utf-8',
  '.toml': 'application/toml; charset=utf-8',
  '.sql': 'text/plain; charset=utf-8',
  '.diff': 'text/x-diff; charset=utf-8',
  '.patch': 'text/x-diff; charset=utf-8',
  '.ipynb': 'application/x-ipynb+json; charset=utf-8',
  '.sqlite': 'application/vnd.sqlite3',
  '.sqlite3': 'application/vnd.sqlite3',
  '.db': 'application/vnd.sqlite3',
  '.parquet': 'application/vnd.apache.parquet',
  '.avro': 'application/avro',
  '.psd': 'image/vnd.adobe.photoshop',
  '.drawio': 'application/xml; charset=utf-8',
  '.dio': 'application/xml; charset=utf-8',
  '.excalidraw': 'application/json; charset=utf-8',
  '.xmind': 'application/vnd.xmind.workbook',
  '.typ': 'text/plain; charset=utf-8',
}

/**
 * Web subresource extensions that default to raw bytes when the request does not
 * carry `Accept: text/html` (e.g. `<img>`, `<script>`, `<link>`, `fetch()`, `curl`,
 * or headerless programmatic calls). Direct browser navigation (`Accept: text/html`)
 * still opens them in the interactive viewer.
 */
const WEB_SUBRESOURCES = new Set([
  '.css', '.js', '.mjs', '.cjs', '.json', '.map', '.webmanifest', '.xml', '.wasm',
  '.svg', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.bmp', '.ico',
  '.woff2', '.woff', '.ttf', '.otf',
  '.mp3', '.mpeg', '.wav', '.ogg', '.oga', '.opus', '.m4a', '.aac', '.flac', '.weba',
  '.mp4', '.m4v', '.webm', '.mov', '.m3u8',
])

/** Extensions directly understood by our curated `@file-viewer/*` renderers. */
const DIRECT_VIEWER_TYPES = new Set([
  // Text / Markdown / Code / Diff / Notebook
  'md', 'markdown', 'txt', 'lrc', 'json', 'js', 'mjs', 'cjs', 'css', 'java', 'py',
  'html', 'htm', 'jsx', 'ts', 'tsx', 'xml', 'log', 'vue', 'yaml', 'yml', 'ini',
  'sh', 'bash', 'sql', 'go', 'rs', 'php', 'c', 'cpp', 'cc', 'h', 'hpp', 'cs',
  'diff', 'patch', 'bundle', 'bdl', 'jsonc', 'json5', 'ipynb', 'toml', 'proto',
  'hcl', 'tex', 'gv', 'http', 'react', 'rb', 'swift', 'kt',
  // PDF
  'pdf',
  // Word / ODF
  'docx', 'docm', 'dotx', 'dotm', 'doc', 'dot', 'odt', 'odp',
  // Spreadsheet
  'xlsx', 'xltx', 'xlsm', 'xlsb', 'xls', 'xlt', 'xla', 'xlam', 'xltm', 'csv', 'tsv', 'ods', 'fods', 'dbf',
  // Presentation
  'ppt', 'pot', 'pptx', 'pptm', 'potx', 'potm', 'ppsx', 'ppsm',
  // Image
  'gif', 'jpg', 'jpeg', 'bmp', 'tiff', 'tif', 'png', 'svg', 'webp', 'avif', 'ico', 'heic', 'heif', 'jxl',
  // Media
  'mp4', 'webm', 'm3u8', 'mp3', 'mpeg', 'wav', 'ogg', 'oga', 'opus', 'm4a', 'aac', 'flac', 'weba', 'midi', 'mid',
  // Archive
  'zip', 'zipx', '7z', 'rar', 'tar', 'gz', 'gzip', 'tgz', 'bz2', 'bzip2', 'tbz', 'tbz2',
  'xz', 'txz', 'lzma', 'zst', 'tzst', 'cab', 'ar', 'cpio', 'iso', 'xar', 'lha', 'lzh',
  'jar', 'war', 'ear', 'apk', 'cbz', 'cbr',
  // Data / Design / Font
  'ttf', 'otf', 'woff', 'woff2', 'psd', 'ai', 'eps', 'sqlite', 'wasm', 'parquet', 'avro', 'webarchive',
  // Drawing / Mindmap
  'excalidraw', 'drawio', 'dio', 'mermaid', 'mmd', 'plantuml', 'puml', 'xmind',
  // Ebook & Email
  'epub', 'fb2', 'umd', 'eml', 'msg', 'mbox',
])

/** Additional extensions mapped onto a compatible `@file-viewer/*` render type. */
const VIEWER_TYPE_ALIASES: Readonly<Record<string, string>> = {
  ps1: 'sh',
  zsh: 'sh',
  fish: 'sh',
  bat: 'sh',
  cmd: 'sh',
  tf: 'hcl',
  tfvars: 'hcl',
  db: 'sqlite',
  sqlite3: 'sqlite',
  mov: 'mp4',
  m4v: 'mp4',
  jsonl: 'txt',
  ndjson: 'txt',
  env: 'txt',
  conf: 'txt',
  cfg: 'txt',
  properties: 'txt',
  gitignore: 'txt',
  dockerignore: 'txt',
  editorconfig: 'txt',
  lock: 'txt',
  out: 'txt',
  err: 'txt',
  r: 'txt',
  scala: 'txt',
  lua: 'txt',
  pl: 'txt',
  zig: 'txt',
  dart: 'txt',
  ex: 'txt',
  exs: 'txt',
  hs: 'txt',
  svelte: 'html',
  astro: 'html',
  graphql: 'txt',
  gql: 'txt',
  prisma: 'txt',
  cmake: 'txt',
  gradle: 'txt',
  groovy: 'txt',
  nix: 'txt',
}

/** Extensionless filenames commonly produced as readable text. */
const TEXT_BASENAMES = new Set([
  'makefile', 'dockerfile', 'license', 'readme', 'changelog', 'authors', 'notice', 'procfile', 'gemfile', 'rakefile',
])

/** Extra MIME types for static files under `/agent-artifacts/_viewer/`. */
const VIEWER_ASSET_TYPES: Readonly<Record<string, string>> = {
  ...TYPES,
  '.bcmap': 'application/octet-stream',
  '.pfb': 'application/octet-stream',
}

/** One served artifact (buffered form, used by tests and direct callers). */
export interface Artifact {
  status: number
  headers: Record<string, string>
  body: Buffer
}

/** Request options for {@link artifact} and {@link serveArtifact}. */
export interface ArtifactRequestOptions {
  /** HTTP method (`GET` or `HEAD`). Defaults to `GET`. */
  method?: string
  /** Raw `Accept` request header, if any. */
  accept?: string
  /** Raw `Range` request header, if any. */
  range?: string
  /** Raw `If-None-Match` request header, if any. */
  ifNoneMatch?: string
  /** Override the offline viewer asset directory (defaults to `../viewer`). */
  viewerRoot?: string
}

/** Fallback document styles used only when the built offline viewer is absent. */
const FALLBACK_STYLE = `
:root{color-scheme:light dark;--bg:#f7f8fa;--panel:#fff;--ink:#16181d;--dim:#5b6472;--line:#e3e6eb;--code:#f2f4f7;--accent:#0b6bcb}
@media (prefers-color-scheme:dark){:root{--bg:#0f1216;--panel:#161a20;--ink:#e6e9ee;--dim:#98a2b3;--line:#242a33;--code:#1c222b;--accent:#5aa2ff}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.7 system-ui,-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
main{max-width:860px;margin:0 auto;padding:44px 22px 120px}
code{background:var(--code);padding:.15em .4em;border-radius:5px;font:13px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace}
pre{background:var(--code);border:1px solid var(--line);border-radius:10px;padding:14px 16px;overflow:auto}
pre code{background:none;padding:0}
table{border-collapse:collapse;width:100%;margin:1em 0;font-size:15px}
th,td{border:1px solid var(--line);padding:7px 10px;text-align:left}
img{max-width:100%}
.note{color:var(--dim);font-size:13px}
`

/** Styles for the universal offline viewer shell page. */
const VIEWER_SHELL_STYLE = `
:root{color-scheme:light dark;--bar-bg:#f8f9fb;--bar-ink:#1f2328;--bar-dim:#59636e;--bar-line:#d8dee4;--bar-hover:#eaeef2;--accent:#0969da;--warn-bg:#fff8c5;--warn-ink:#9a6700;--warn-line:#d4a72c;--page-bg:#ffffff}
:root[data-theme="dark"]{--bar-bg:#161b22;--bar-ink:#e6edf3;--bar-dim:#8b949e;--bar-line:#30363d;--bar-hover:#21262d;--accent:#58a6ff;--warn-bg:#3b2e00;--warn-ink:#e3b341;--warn-line:#9e6a03;--page-bg:#0d1117}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]){--bar-bg:#161b22;--bar-ink:#e6edf3;--bar-dim:#8b949e;--bar-line:#30363d;--bar-hover:#21262d;--accent:#58a6ff;--warn-bg:#3b2e00;--warn-ink:#e3b341;--warn-line:#9e6a03;--page-bg:#0d1117}}
*{box-sizing:border-box}
html,body{margin:0;padding:0;height:100%;overflow:hidden;background:var(--page-bg);color:var(--bar-ink);font:13px/1.4 system-ui,-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
.im-artifact-shell{display:flex;flex-direction:column;height:100vh;width:100vw}
.im-artifact-bar{display:flex;align-items:center;gap:10px;height:38px;padding:0 12px;background:var(--bar-bg);border-bottom:1px solid var(--bar-line);flex:0 0 auto;min-width:0}
.im-artifact-path{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12.5px;color:var(--bar-ink);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;flex:1 1 auto}
.im-artifact-notice{font-size:12px;padding:2px 8px;border-radius:999px;white-space:nowrap;flex:0 0 auto;background:var(--bar-hover);color:var(--bar-dim);border:1px solid var(--bar-line)}
.im-artifact-notice[data-tone="warn"]{background:var(--warn-bg);color:var(--warn-ink);border-color:var(--warn-line)}
.im-artifact-actions{display:flex;align-items:center;gap:6px;flex:0 0 auto}
.im-artifact-btn{display:inline-flex;align-items:center;height:24px;padding:0 9px;border-radius:6px;border:1px solid var(--bar-line);background:transparent;color:var(--bar-ink);text-decoration:none;font-size:12px;white-space:nowrap}
.im-artifact-btn:hover{background:var(--bar-hover)}
.im-artifact-mount{position:relative;flex:1 1 auto;min-height:0;width:100%}
.im-artifact-loading{display:flex;align-items:center;justify-content:center;height:100%;color:var(--bar-dim);font-size:14px}
.im-artifact-error-box{max-width:640px;margin:48px auto;padding:20px 24px;border:1px solid var(--bar-line);border-radius:10px;background:var(--bar-bg)}
.im-artifact-error-box h2{margin:0 0 10px;font-size:16px}
.im-artifact-error-box pre{margin:0 0 14px;padding:10px 12px;border-radius:6px;background:var(--page-bg);border:1px solid var(--bar-line);overflow:auto;font-size:12px;white-space:pre-wrap}
.im-artifact-error-actions{display:flex;gap:10px}
.im-artifact-error-actions a{color:var(--accent);text-decoration:none;font-size:13px}
.im-artifact-error-actions a:hover{text-decoration:underline}
`

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function escapeJsonScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
}

function encodeArtifactPath(relative: string): string {
  const segments = relative.split('/').filter(segment => segment !== '').map(encodeURIComponent)
  return `${ARTIFACTS}/${segments.join('/')}`
}

function contentDisposition(filename: string): string {
  const asciiFallback = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'download'
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`
}

function makeEtag(size: number, mtimeMs: number): string {
  return `W/"${size.toString(16)}-${Math.trunc(mtimeMs).toString(16)}"`
}

function etagMatches(ifNoneMatch: string | undefined, etag: string): boolean {
  if (!ifNoneMatch) return false
  if (ifNoneMatch.trim() === '*') return true
  const bare = etag.replace(/^W\//, '')
  return ifNoneMatch.split(',').some((candidate) => {
    const trimmed = candidate.trim()
    return trimmed === etag || trimmed.replace(/^W\//, '') === bare
  })
}

function acceptsHtml(accept: string | undefined): boolean {
  return accept !== undefined && /\btext\/html\b/i.test(accept)
}

/** Resolve the `@file-viewer/*` render type for a filename, or `undefined` if unknown binary. */
export function viewerRenderTypeFor(filePath: string): string | undefined {
  const extension = extname(filePath).toLowerCase().replace(/^\./, '')
  if (extension !== '') {
    if (DIRECT_VIEWER_TYPES.has(extension)) return extension
    return VIEWER_TYPE_ALIASES[extension]
  }
  const base = basename(filePath).toLowerCase()
  return TEXT_BASENAMES.has(base) ? 'txt' : undefined
}

/** Cached viewer build id (reloaded automatically if `build-meta.json` mtime changes). */
const viewerBuildCache = new Map<string, { mtimeMs: number; buildId: string }>()

function viewerBuildId(viewerRoot: string): string | undefined {
  const entry = join(viewerRoot, 'viewer.js')
  if (!existsSync(entry)) return undefined
  const metaPath = join(viewerRoot, 'build-meta.json')
  try {
    const info = statSync(metaPath)
    const cached = viewerBuildCache.get(viewerRoot)
    if (cached !== undefined && cached.mtimeMs === info.mtimeMs) return cached.buildId
    const parsed = JSON.parse(readFileSync(metaPath, 'utf8')) as { buildId?: unknown }
    const buildId = typeof parsed.buildId === 'string' && parsed.buildId.length > 0
      ? parsed.buildId
      : String(Math.trunc(info.mtimeMs))
    viewerBuildCache.set(viewerRoot, { mtimeMs: info.mtimeMs, buildId })
    return buildId
  } catch {
    try {
      return String(Math.trunc(statSync(entry).mtimeMs))
    } catch {
      return undefined
    }
  }
}

interface ViewerShellParams {
  readonly relativePath: string
  readonly filename: string
  readonly src: string
  readonly rawUrl: string
  readonly downloadUrl: string
  readonly renderType: string
  readonly buildId: string
  readonly notice?: string
  readonly noticeTone?: 'info' | 'warn'
  readonly altLink?: { readonly label: string; readonly href: string }
}

function viewerShellPage(params: ViewerShellParams): string {
  const config = {
    src: params.src,
    downloadUrl: params.downloadUrl,
    rawUrl: params.rawUrl,
    filename: params.filename,
    relativePath: params.relativePath,
    renderType: params.renderType,
    assetBase: `${VIEWER_ASSETS}/`,
    ...(params.notice === undefined ? {} : { notice: params.notice }),
    ...(params.noticeTone === undefined ? {} : { noticeTone: params.noticeTone }),
    ...(params.altLink === undefined ? {} : { altLink: params.altLink }),
  }
  const noticeHtml = params.notice === undefined
    ? ''
    : `<span class="im-artifact-notice" data-tone="${escapeHtml(params.noticeTone ?? 'info')}">${escapeHtml(params.notice)}</span>`
  const altHtml = params.altLink === undefined
    ? ''
    : `<a class="im-artifact-btn" href="${escapeHtml(params.altLink.href)}">${escapeHtml(params.altLink.label)}</a>`

  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(params.relativePath)}</title>
<style>${VIEWER_SHELL_STYLE}</style></head><body>
<div class="im-artifact-shell">
  <header class="im-artifact-bar">
    <span class="im-artifact-path" title="${escapeHtml(params.relativePath)}">${escapeHtml(params.relativePath)}</span>
    ${noticeHtml}
    <nav class="im-artifact-actions">
      ${altHtml}
      <a class="im-artifact-btn" href="${escapeHtml(params.rawUrl)}" target="_blank" rel="noopener">原文件</a>
      <a class="im-artifact-btn" href="${escapeHtml(params.downloadUrl)}">下载</a>
    </nav>
  </header>
  <main id="im-viewer-mount" class="im-artifact-mount"><div class="im-artifact-loading">正在加载预览…</div></main>
</div>
<script id="im-artifact-config" type="application/json">${escapeJsonScript(config)}</script>
<script type="module" src="${VIEWER_ASSETS}/viewer.js?v=${encodeURIComponent(params.buildId)}"></script>
</body></html>`
}

function fallbackPage(title: string, body: string): string {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title><style>${FALLBACK_STYLE}</style></head><body><main>${body}</main></body></html>`
}

function fallbackCodePage(title: string, source: string): string {
  const escaped = source.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  return fallbackPage(title, `<p class="note">${escapeHtml(title)}</p><pre><code>${escaped}</code></pre>`)
}

// ── Local Typst → PDF compiler with bounded LRU cache & deduplication ────────

type TypstCompileResult =
  | { readonly ok: true; readonly pdf: Buffer }
  | { readonly ok: false; readonly reason: 'missing' | 'timeout' | 'failed'; readonly detail?: string }

const TYPST_TIMEOUT_MS = 30_000
const TYPST_CACHE_MAX_ENTRIES = 16
const TYPST_CACHE_MAX_BYTES = 32 * 1024 * 1024

const typstPdfCache = new Map<string, Buffer>()
let typstCacheBytes = 0
const typstInFlight = new Map<string, Promise<TypstCompileResult>>()

function putTypstCache(key: string, pdf: Buffer): void {
  if (pdf.byteLength > TYPST_CACHE_MAX_BYTES) return
  const existing = typstPdfCache.get(key)
  if (existing !== undefined) {
    typstCacheBytes -= existing.byteLength
    typstPdfCache.delete(key)
  }
  typstPdfCache.set(key, pdf)
  typstCacheBytes += pdf.byteLength
  while (typstPdfCache.size > TYPST_CACHE_MAX_ENTRIES || typstCacheBytes > TYPST_CACHE_MAX_BYTES) {
    const oldest = typstPdfCache.keys().next().value
    if (oldest === undefined) break
    const evicted = typstPdfCache.get(oldest)
    typstPdfCache.delete(oldest)
    if (evicted !== undefined) typstCacheBytes -= evicted.byteLength
  }
}

function runTypstPdf(target: string): Promise<TypstCompileResult> {
  return new Promise((done) => {
    const child = spawn('typst', ['compile', target, '-', '--format', 'pdf'], { windowsHide: true })
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let stderrBytes = 0
    let settled = false
    const finish = (result: TypstCompileResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      done(result)
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* ignore */ }
      finish({ ok: false, reason: 'timeout' })
    }, TYPST_TIMEOUT_MS)
    child.on('error', (error: NodeJS.ErrnoException) => {
      finish({ ok: false, reason: error.code === 'ENOENT' ? 'missing' : 'failed', detail: error.message })
    })
    child.stdout.on('data', (chunk: Buffer) => { stdoutChunks.push(chunk) })
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderrBytes >= 4096) return
      stderrChunks.push(chunk)
      stderrBytes += chunk.byteLength
    })
    child.on('close', (code) => {
      const pdf = Buffer.concat(stdoutChunks)
      if (code === 0 && pdf.byteLength >= 5 && pdf.subarray(0, 5).toString('ascii') === '%PDF-') {
        finish({ ok: true, pdf })
        return
      }
      const detail = Buffer.concat(stderrChunks).toString('utf8').trim()
      finish({ ok: false, reason: 'failed', ...(detail === '' ? {} : { detail }) })
    })
  })
}

async function compileTypstPdf(target: string, mtimeMs: number, size: number): Promise<TypstCompileResult> {
  const key = `${target}\0${String(mtimeMs)}\0${String(size)}`
  const hit = typstPdfCache.get(key)
  if (hit !== undefined) {
    // Refresh LRU order.
    typstPdfCache.delete(key)
    typstPdfCache.set(key, hit)
    return { ok: true, pdf: hit }
  }
  const running = typstInFlight.get(key)
  if (running !== undefined) return await running
  const promise = runTypstPdf(target).then((result) => {
    if (result.ok) putTypstCache(key, result.pdf)
    return result
  }).finally(() => {
    typstInFlight.delete(key)
  })
  typstInFlight.set(key, promise)
  return await promise
}

// ── HTTP Range helper ────────────────────────────────────────────────────────

interface ByteRange {
  readonly start: number
  readonly end: number
}

type RangeParse =
  | { readonly kind: 'none' }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'ok'; readonly range: ByteRange }

function parseSingleByteRange(header: string | undefined, size: number): RangeParse {
  if (!header) return { kind: 'none' }
  const match = /^bytes=([^,]+)$/i.exec(header.trim())
  if (match === null) return { kind: 'none' }
  const spec = (match[1] as string).trim()
  const dash = spec.indexOf('-')
  if (dash === -1) return { kind: 'invalid' }
  const startRaw = spec.slice(0, dash).trim()
  const endRaw = spec.slice(dash + 1).trim()
  if (size <= 0) return { kind: 'invalid' }

  if (startRaw === '') {
    const suffix = Number(endRaw)
    if (!Number.isInteger(suffix) || suffix <= 0) return { kind: 'invalid' }
    const start = Math.max(0, size - suffix)
    return { kind: 'ok', range: { start, end: size - 1 } }
  }

  const start = Number(startRaw)
  if (!Number.isInteger(start) || start < 0 || start >= size) return { kind: 'invalid' }
  if (endRaw === '') {
    return { kind: 'ok', range: { start, end: size - 1 } }
  }
  const end = Number(endRaw)
  if (!Number.isInteger(end) || end < start) return { kind: 'invalid' }
  return { kind: 'ok', range: { start, end: Math.min(end, size - 1) } }
}

// ── Path resolution & response planning ──────────────────────────────────────

type ArtifactPlan =
  | { readonly kind: 'none' }
  | { readonly kind: 'memory'; readonly status: number; readonly headers: Record<string, string>; readonly body: Buffer }
  | {
      readonly kind: 'file'
      readonly status: number
      readonly headers: Record<string, string>
      readonly filePath: string
      readonly start?: number
      readonly end?: number
      readonly headOnly: boolean
    }

function notFound(): ArtifactPlan {
  return {
    kind: 'memory',
    status: 404,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
    body: Buffer.from('no such artifact\n'),
  }
}

function forbidden(): ArtifactPlan {
  return {
    kind: 'memory',
    status: 403,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
    body: Buffer.from('forbidden\n'),
  }
}

function safeResolveUnder(baseRoot: string, rawRelative: string): { ok: true; target: string; relative: string } | { ok: false; plan: ArtifactPlan } {
  let relative: string
  try {
    relative = decodeURIComponent(rawRelative)
  } catch {
    return { ok: false, plan: notFound() }
  }
  if (relative === '' || relative.endsWith('/')) {
    return { ok: false, plan: notFound() }
  }
  const base = resolve(baseRoot)
  const target = resolve(join(base, normalize(relative)))
  if (target !== base && !target.startsWith(base + sep)) {
    return { ok: false, plan: forbidden() }
  }
  return { ok: true, target, relative }
}

function planBufferResponse(
  data: Buffer,
  contentType: string,
  extraHeaders: Record<string, string>,
  options: ArtifactRequestOptions,
): ArtifactPlan {
  const headOnly = (options.method ?? 'GET').toUpperCase() === 'HEAD'
  const baseHeaders: Record<string, string> = {
    'content-type': contentType,
    'accept-ranges': 'bytes',
    ...extraHeaders,
  }
  const parsedRange = parseSingleByteRange(options.range, data.byteLength)
  if (parsedRange.kind === 'invalid') {
    return {
      kind: 'memory',
      status: 416,
      headers: {
        ...baseHeaders,
        'content-range': `bytes */${String(data.byteLength)}`,
        'content-length': '0',
      },
      body: Buffer.alloc(0),
    }
  }
  if (parsedRange.kind === 'ok') {
    const { start, end } = parsedRange.range
    const slice = data.subarray(start, end + 1)
    return {
      kind: 'memory',
      status: 206,
      headers: {
        ...baseHeaders,
        'content-range': `bytes ${String(start)}-${String(end)}/${String(data.byteLength)}`,
        'content-length': String(slice.byteLength),
      },
      body: headOnly ? Buffer.alloc(0) : slice,
    }
  }
  return {
    kind: 'memory',
    status: 200,
    headers: {
      ...baseHeaders,
      'content-length': String(data.byteLength),
    },
    body: headOnly ? Buffer.alloc(0) : data,
  }
}

function planFileResponse(
  target: string,
  size: number,
  mtimeMs: number,
  contentType: string,
  extraHeaders: Record<string, string>,
  options: ArtifactRequestOptions,
): ArtifactPlan {
  const headOnly = (options.method ?? 'GET').toUpperCase() === 'HEAD'
  const etag = makeEtag(size, mtimeMs)
  if (etagMatches(options.ifNoneMatch, etag) && !options.range) {
    return {
      kind: 'memory',
      status: 304,
      headers: { etag, ...extraHeaders },
      body: Buffer.alloc(0),
    }
  }

  const baseHeaders: Record<string, string> = {
    'content-type': contentType,
    'accept-ranges': 'bytes',
    etag,
    ...extraHeaders,
  }
  const parsedRange = parseSingleByteRange(options.range, size)
  if (parsedRange.kind === 'invalid') {
    return {
      kind: 'memory',
      status: 416,
      headers: {
        ...baseHeaders,
        'content-range': `bytes */${String(size)}`,
        'content-length': '0',
      },
      body: Buffer.alloc(0),
    }
  }
  if (parsedRange.kind === 'ok') {
    const { start, end } = parsedRange.range
    return {
      kind: 'file',
      status: 206,
      headers: {
        ...baseHeaders,
        'content-range': `bytes ${String(start)}-${String(end)}/${String(size)}`,
        'content-length': String(end - start + 1),
      },
      filePath: target,
      start,
      end,
      headOnly,
    }
  }
  return {
    kind: 'file',
    status: 200,
    headers: {
      ...baseHeaders,
      'content-length': String(size),
    },
    filePath: target,
    headOnly,
  }
}

async function planViewerAsset(
  viewerRoot: string,
  pathname: string,
  searchParams: URLSearchParams,
  options: ArtifactRequestOptions,
): Promise<ArtifactPlan> {
  if (pathname === VIEWER_ASSETS || pathname.endsWith('/')) return notFound()
  const resolved = safeResolveUnder(viewerRoot, pathname.slice(VIEWER_ASSETS.length + 1))
  if (!resolved.ok) return resolved.plan
  let info
  try {
    info = await stat(resolved.target)
  } catch {
    return notFound()
  }
  if (!info.isFile()) return notFound()
  const extension = extname(resolved.target).toLowerCase()
  const contentType = VIEWER_ASSET_TYPES[extension] ?? 'application/octet-stream'
  const isImmutable = searchParams.has('v') || /-[A-Z0-9]{8}\.(?:js|woff2?|ttf|otf)$/.test(basename(resolved.target))
  const cacheControl = isImmutable ? 'public, max-age=31536000, immutable' : 'public, max-age=3600, must-revalidate'
  return planFileResponse(resolved.target, info.size, info.mtimeMs, contentType, { 'cache-control': cacheControl }, options)
}

function splitRequestUrl(requestUrl: string): { pathname: string; searchParams: URLSearchParams } {
  const hashIdx = requestUrl.indexOf('#')
  const withoutHash = hashIdx === -1 ? requestUrl : requestUrl.slice(0, hashIdx)
  const queryIdx = withoutHash.indexOf('?')
  if (queryIdx === -1) return { pathname: withoutHash, searchParams: new URLSearchParams() }
  return {
    pathname: withoutHash.slice(0, queryIdx),
    searchParams: new URLSearchParams(withoutHash.slice(queryIdx + 1)),
  }
}

async function planArtifact(
  root: string,
  requestUrl: string,
  options: ArtifactRequestOptions = {},
): Promise<ArtifactPlan> {
  // Split raw path and query without `new URL()` dot-segment normalization so
  // `..` traversal attempts still reach `safeResolveUnder()` and receive 403.
  const { pathname, searchParams } = splitRequestUrl(requestUrl)
  if (pathname !== ARTIFACTS && !pathname.startsWith(`${ARTIFACTS}/`)) return { kind: 'none' }

  const viewerRoot = options.viewerRoot ?? DEFAULT_VIEWER_ROOT
  if (pathname === VIEWER_ASSETS || pathname.startsWith(`${VIEWER_ASSETS}/`)) {
    return await planViewerAsset(viewerRoot, pathname, searchParams, options)
  }

  if (pathname === ARTIFACTS || pathname.endsWith('/')) return notFound()
  const resolved = safeResolveUnder(root, pathname.slice(ARTIFACTS.length + 1))
  if (!resolved.ok) return resolved.plan

  let info
  try {
    info = await stat(resolved.target)
  } catch {
    return notFound()
  }
  if (!info.isFile()) return notFound()

  const relative = resolved.relative.replace(/\\/g, '/')
  const filename = basename(resolved.target)
  const extension = extname(resolved.target).toLowerCase()
  const rawType = TYPES[extension] ?? 'application/octet-stream'
  const query = searchParams
  const wantsDownload = query.get('download') === '1'
  const wantsRaw = query.get('raw') === '1' || wantsDownload
  const wantsViewer = query.get('viewer') === '1'
  const wantsSource = query.get('source') === '1'
  const wantsCompiledPdf = query.get('compiled') === 'pdf'
  const headOnly = (options.method ?? 'GET').toUpperCase() === 'HEAD'

  // 1. Local Typst → PDF binary endpoint (`?compiled=pdf`).
  if (extension === '.typ' && wantsCompiledPdf) {
    const compiled = await compileTypstPdf(resolved.target, info.mtimeMs, info.size)
    if (!compiled.ok) {
      const msg = compiled.reason === 'missing'
        ? 'typst binary is not installed on this host\n'
        : `typst compile failed${compiled.detail ? `: ${compiled.detail}` : ''}\n`
      return {
        kind: 'memory',
        status: 502,
        headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
        body: headOnly ? Buffer.alloc(0) : Buffer.from(msg),
      }
    }
    const pdfName = `${filename.slice(0, -4) || 'document'}.pdf`
    const headers: Record<string, string> = {
      'cache-control': 'no-cache',
      ...(wantsDownload ? { 'content-disposition': contentDisposition(pdfName) } : {}),
    }
    return planBufferResponse(compiled.pdf, 'application/pdf', headers, options)
  }

  // 2. Explicit raw / download request always streams original bytes.
  if (wantsRaw) {
    const headers: Record<string, string> = {
      'cache-control': 'no-cache',
      ...(wantsDownload ? { 'content-disposition': contentDisposition(filename) } : {}),
    }
    return planFileResponse(resolved.target, info.size, info.mtimeMs, rawType, headers, options)
  }

  // 3. `.html` / `.htm` interactive artifacts always serve directly unless `?viewer=1`.
  if ((extension === '.html' || extension === '.htm') && !wantsViewer && !wantsSource) {
    return planFileResponse(resolved.target, info.size, info.mtimeMs, rawType, { 'cache-control': 'no-cache' }, options)
  }

  const encodedPath = encodeArtifactPath(relative)
  const rawUrl = `${encodedPath}?raw=1`
  const downloadUrl = `${encodedPath}?download=1`
  const buildId = viewerBuildId(viewerRoot)
  const browserHtmlRequest = acceptsHtml(options.accept)
  const explicitNonHtml = options.accept !== undefined && !browserHtmlRequest

  // 4. `.typ` preview: compile locally to PDF for browser viewing, fallback to source view.
  if (extension === '.typ') {
    if (explicitNonHtml && !wantsViewer && !wantsSource) {
      return planFileResponse(resolved.target, info.size, info.mtimeMs, rawType, { 'cache-control': 'no-cache' }, options)
    }
    if (wantsSource) {
      if (buildId !== undefined) {
        const html = viewerShellPage({
          relativePath: relative,
          filename,
          src: rawUrl,
          rawUrl,
          downloadUrl,
          renderType: 'txt',
          buildId,
          altLink: { label: 'PDF 预览', href: encodedPath },
        })
        return {
          kind: 'memory',
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
          body: headOnly ? Buffer.alloc(0) : Buffer.from(html),
        }
      }
      const text = await readFile(resolved.target, 'utf8')
      return {
        kind: 'memory',
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
        body: headOnly ? Buffer.alloc(0) : Buffer.from(fallbackCodePage(relative, text)),
      }
    }

    const compiled = await compileTypstPdf(resolved.target, info.mtimeMs, info.size)
    if (buildId !== undefined) {
      if (compiled.ok) {
        const pdfName = `${filename.slice(0, -4) || 'document'}.pdf`
        const html = viewerShellPage({
          relativePath: relative,
          filename: pdfName,
          src: `${encodedPath}?compiled=pdf`,
          rawUrl,
          downloadUrl: `${encodedPath}?compiled=pdf&download=1`,
          renderType: 'pdf',
          buildId,
          altLink: { label: '查看 .typ 源码', href: `${encodedPath}?source=1` },
        })
        return {
          kind: 'memory',
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
          body: headOnly ? Buffer.alloc(0) : Buffer.from(html),
        }
      }
      const notice = compiled.reason === 'missing'
        ? '本机没有 typst，当前显示源码'
        : compiled.reason === 'timeout'
          ? 'typst 编译超时，当前显示源码'
          : 'typst 编译失败，当前显示源码'
      const html = viewerShellPage({
        relativePath: relative,
        filename,
        src: rawUrl,
        rawUrl,
        downloadUrl,
        renderType: 'txt',
        buildId,
        notice,
        noticeTone: 'warn',
      })
      return {
        kind: 'memory',
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
        body: headOnly ? Buffer.alloc(0) : Buffer.from(html),
      }
    }

    if (compiled.ok) {
      return planBufferResponse(compiled.pdf, 'application/pdf', { 'cache-control': 'no-cache' }, options)
    }
    const text = await readFile(resolved.target, 'utf8')
    return {
      kind: 'memory',
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
      body: headOnly ? Buffer.alloc(0) : Buffer.from(fallbackCodePage(`${relative} · 本机没有 typst，显示源码`, text)),
    }
  }

  // 5. Decide between interactive viewer shell and raw bytes for all other files.
  const renderType = wantsSource ? 'txt' : viewerRenderTypeFor(resolved.target)
  const shouldOpenViewer = renderType !== undefined && (
    wantsViewer
    || wantsSource
    || (WEB_SUBRESOURCES.has(extension) ? browserHtmlRequest : !explicitNonHtml)
  )

  if (shouldOpenViewer) {
    if (buildId !== undefined) {
      const html = viewerShellPage({
        relativePath: relative,
        filename,
        src: rawUrl,
        rawUrl,
        downloadUrl,
        renderType,
        buildId,
        ...(extension === '.html' || extension === '.htm' ? { altLink: { label: '直接运行 HTML', href: encodedPath } } : {}),
      })
      return {
        kind: 'memory',
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
        body: headOnly ? Buffer.alloc(0) : Buffer.from(html),
      }
    }
    // Graceful fallback if the offline viewer bundle has not been built yet.
    if (extension === '.md' || extension === '.markdown') {
      const text = await readFile(resolved.target, 'utf8')
      return {
        kind: 'memory',
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
        body: headOnly ? Buffer.alloc(0) : Buffer.from(fallbackPage(relative, markdown(text))),
      }
    }
    if (renderType === 'txt' || !TYPES[extension]) {
      const text = await readFile(resolved.target, 'utf8')
      return {
        kind: 'memory',
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
        body: headOnly ? Buffer.alloc(0) : Buffer.from(fallbackCodePage(relative, text)),
      }
    }
  }

  // 6. Serve raw file bytes (unknown binaries, subresources, non-HTML fetches).
  return planFileResponse(resolved.target, info.size, info.mtimeMs, rawType, { 'cache-control': 'no-cache' }, options)
}

/**
 * Serve one artifact request into a buffered {@link Artifact} object.
 *
 * Only regular files under {@link root} (and static assets under `/agent-artifacts/_viewer/`)
 * are served; directories return 404 instead of a public file listing.
 * @param root - absolute directory published at {@link ARTIFACTS}.
 * @param requestUrl - the request's pathname (and optional query string).
 * @param options - optional HTTP headers (`accept`, `range`, `ifNoneMatch`) and `viewerRoot`.
 * @returns the artifact response, or `undefined` when the request is not an artifact request.
 */
export async function artifact(
  root: string,
  requestUrl: string,
  options: ArtifactRequestOptions = {},
): Promise<Artifact | undefined> {
  const plan = await planArtifact(root, requestUrl, options)
  if (plan.kind === 'none') return undefined
  if (plan.kind === 'memory') {
    return { status: plan.status, headers: plan.headers, body: plan.body }
  }
  if (plan.headOnly) {
    return { status: plan.status, headers: plan.headers, body: Buffer.alloc(0) }
  }
  const full = await readFile(plan.filePath)
  const body = plan.start !== undefined && plan.end !== undefined
    ? full.subarray(plan.start, plan.end + 1)
    : full
  return { status: plan.status, headers: plan.headers, body }
}

/**
 * Stream one HTTP artifact request directly onto `response`, supporting `GET`, `HEAD`,
 * HTTP `Range` requests, `ETag` revalidation, and static offline viewer assets.
 * @param root - absolute directory published at {@link ARTIFACTS}.
 * @param request - incoming HTTP request.
 * @param response - outgoing HTTP response owned to completion when `true` is returned.
 * @param viewerRoot - optional override for the built viewer directory.
 * @returns `true` if the request targeted `/agent-artifacts`, `false` otherwise.
 */
export async function serveArtifact(
  root: string,
  request: IncomingMessage,
  response: ServerResponse,
  viewerRoot?: string,
): Promise<boolean> {
  const url = request.url ?? '/'
  const { pathname } = splitRequestUrl(url)
  if (pathname !== ARTIFACTS && !pathname.startsWith(`${ARTIFACTS}/`)) return false

  const method = (request.method ?? 'GET').toUpperCase()
  if (method !== 'GET' && method !== 'HEAD') {
    response.writeHead(405, { 'content-type': 'text/plain; charset=utf-8', allow: 'GET, HEAD' })
    response.end('method not allowed\n')
    return true
  }

  const accept = Array.isArray(request.headers.accept) ? request.headers.accept.join(', ') : request.headers.accept
  const range = Array.isArray(request.headers.range) ? request.headers.range[0] : request.headers.range
  const ifNoneMatch = Array.isArray(request.headers['if-none-match'])
    ? request.headers['if-none-match'].join(', ')
    : request.headers['if-none-match']

  const plan = await planArtifact(root, url, {
    method,
    ...(accept === undefined ? {} : { accept }),
    ...(range === undefined ? {} : { range }),
    ...(ifNoneMatch === undefined ? {} : { ifNoneMatch }),
    ...(viewerRoot === undefined ? {} : { viewerRoot }),
  })
  if (plan.kind === 'none') return false

  if (plan.kind === 'memory') {
    response.writeHead(plan.status, plan.headers)
    response.end(plan.body)
    return true
  }

  if (plan.headOnly) {
    response.writeHead(plan.status, plan.headers)
    response.end()
    return true
  }

  const stream = createReadStream(
    plan.filePath,
    plan.start !== undefined && plan.end !== undefined ? { start: plan.start, end: plan.end } : undefined,
  )
  await new Promise<void>((resolveStream, rejectStream) => {
    let headersWritten = false
    const writeHeadersOnce = (): void => {
      if (headersWritten) return
      headersWritten = true
      response.writeHead(plan.status, plan.headers)
    }
    stream.once('open', () => {
      writeHeadersOnce()
      stream.pipe(response)
    })
    stream.once('error', (error) => {
      if (!headersWritten) {
        rejectStream(error)
        return
      }
      response.destroy(error)
      resolveStream()
    })
    response.once('finish', resolveStream)
    response.once('close', () => {
      stream.destroy()
      resolveStream()
    })
  })
  return true
}
