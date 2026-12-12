/**
 * Browser-side universal artifact viewer powered by `@file-viewer/*`.
 *
 * Bundled as an offline ESM bundle (`viewer/viewer.js` + split renderer chunks)
 * with all workers, WASM modules, CMaps, and CJK fallback fonts hosted locally
 * under `/agent-artifacts/_viewer/` — zero external CDN requests.
 *
 * @module dsh-im-artifacts/viewer
 */

import {
  setDefaultFileViewerAssetBaseUrl,
  type FileViewerRendererPluginInput,
  type FileViewerThemeMode,
} from '@file-viewer/core'
import { mountViewer, type ViewerController } from '@file-viewer/web'

interface AltLink {
  readonly label: string
  readonly href: string
}

interface ViewerBootConfig {
  readonly src: string
  readonly downloadUrl: string
  readonly rawUrl: string
  readonly filename: string
  readonly relativePath: string
  readonly renderType: string
  readonly assetBase: string
  readonly notice?: string
  readonly noticeTone?: 'info' | 'warn'
  readonly altLink?: AltLink
}

const PDF_EXTS = new Set(['pdf'])
const WORD_EXTS = new Set(['docx', 'docm', 'dotx', 'dotm', 'doc', 'dot', 'odt', 'odp'])
const SPREADSHEET_EXTS = new Set(['xlsx', 'xltx', 'xlsm', 'xlsb', 'xls', 'xlt', 'xla', 'xlam', 'xltm', 'csv', 'tsv', 'ods', 'fods', 'dbf'])
const PRESENTATION_EXTS = new Set(['ppt', 'pot', 'pptx', 'pptm', 'potx', 'potm', 'ppsx', 'ppsm'])
const IMAGE_EXTS = new Set(['gif', 'jpg', 'jpeg', 'bmp', 'tiff', 'tif', 'png', 'svg', 'webp', 'avif', 'ico', 'heic', 'heif', 'jxl'])
const MEDIA_EXTS = new Set(['mp4', 'webm', 'm3u8', 'mp3', 'mpeg', 'wav', 'ogg', 'oga', 'opus', 'm4a', 'aac', 'flac', 'weba', 'midi', 'mid'])
const DRAWING_EXTS = new Set(['excalidraw', 'drawio', 'dio', 'mermaid', 'mmd', 'plantuml', 'puml'])
const MINDMAP_EXTS = new Set(['xmind'])
const EPUB_EXTS = new Set(['epub', 'fb2', 'umd'])
const DATA_EXTS = new Set(['ttf', 'otf', 'woff', 'woff2', 'psd', 'ai', 'eps', 'sqlite', 'wasm', 'parquet', 'avro', 'webarchive'])
const ARCHIVE_EXTS = new Set([
  'zip', 'zipx', '7z', 'rar', 'tar', 'gz', 'gzip', 'tgz', 'bz2', 'bzip2',
  'tbz', 'tbz2', 'xz', 'txz', 'lzma', 'zst', 'tzst', 'cab', 'ar', 'cpio',
  'iso', 'xar', 'lha', 'lzh', 'jar', 'war', 'ear', 'apk', 'cbz', 'cbr',
])
const EMAIL_EXTS = new Set(['eml', 'msg', 'mbox'])
const MARKDOWN_EXTS = new Set(['md', 'markdown'])
const DIFF_EXTS = new Set(['diff', 'patch'])

async function loadRenderersFor(type: string): Promise<FileViewerRendererPluginInput> {
  const ext = type.toLowerCase()

  // Container formats (archives & emails) support clicking into nested files of arbitrary types,
  // so load the full curated renderer suite when opening one.
  if (ARCHIVE_EXTS.has(ext) || EMAIL_EXTS.has(ext)) {
    const [
      textMod,
      mermaidMod,
      textToolsMod,
      pdfMod,
      wordMod,
      sheetMod,
      presMod,
      pptxChartsMod,
      imageMod,
      mediaMod,
      drawingMod,
      mindmapMod,
      epubMod,
      dataMod,
      archiveMod,
      emailMod,
    ] = await Promise.all([
      import('@file-viewer/renderer-text'),
      import('@file-viewer/capability-mermaid'),
      import('@file-viewer/capability-text-tools'),
      import('@file-viewer/renderer-pdf'),
      import('@file-viewer/renderer-word'),
      import('@file-viewer/renderer-spreadsheet'),
      import('@file-viewer/renderer-presentation'),
      import('@file-viewer/capability-pptx-charts'),
      import('@file-viewer/renderer-image'),
      import('@file-viewer/renderer-media'),
      import('@file-viewer/renderer-drawing'),
      import('@file-viewer/renderer-mindmap'),
      import('@file-viewer/renderer-epub'),
      import('@file-viewer/renderer-data'),
      import('@file-viewer/renderer-archive'),
      import('@file-viewer/renderer-email'),
    ])
    mermaidMod.enableFileViewerMermaid()
    textToolsMod.enableFileViewerTextTools()
    pptxChartsMod.enableFileViewerPptxCharts()
    return [
      archiveMod.archiveRenderer,
      emailMod.emailRenderer,
      textMod.textRenderer,
      pdfMod.pdfRenderer,
      wordMod.wordRenderer,
      sheetMod.spreadsheetRenderer,
      presMod.presentationRenderer,
      imageMod.imageRenderer,
      mediaMod.mediaRenderer,
      drawingMod.drawingRenderer,
      mindmapMod.mindmapRenderer,
      epubMod.epubRenderer,
      dataMod.dataRenderer,
    ]
  }

  if (PDF_EXTS.has(ext)) {
    const { pdfRenderer } = await import('@file-viewer/renderer-pdf')
    return [pdfRenderer]
  }
  if (WORD_EXTS.has(ext)) {
    const { wordRenderer } = await import('@file-viewer/renderer-word')
    return [wordRenderer]
  }
  if (SPREADSHEET_EXTS.has(ext)) {
    const { spreadsheetRenderer } = await import('@file-viewer/renderer-spreadsheet')
    return [spreadsheetRenderer]
  }
  if (PRESENTATION_EXTS.has(ext)) {
    const [{ presentationRenderer }, { enableFileViewerPptxCharts }] = await Promise.all([
      import('@file-viewer/renderer-presentation'),
      import('@file-viewer/capability-pptx-charts'),
    ])
    enableFileViewerPptxCharts()
    return [presentationRenderer]
  }
  if (IMAGE_EXTS.has(ext)) {
    const { imageRenderer } = await import('@file-viewer/renderer-image')
    return [imageRenderer]
  }
  if (MEDIA_EXTS.has(ext)) {
    const { mediaRenderer } = await import('@file-viewer/renderer-media')
    return [mediaRenderer]
  }
  if (DRAWING_EXTS.has(ext)) {
    const [{ drawingRenderer }, { enableFileViewerMermaid }] = await Promise.all([
      import('@file-viewer/renderer-drawing'),
      import('@file-viewer/capability-mermaid'),
    ])
    enableFileViewerMermaid()
    return [drawingRenderer]
  }
  if (MINDMAP_EXTS.has(ext)) {
    const { mindmapRenderer } = await import('@file-viewer/renderer-mindmap')
    return [mindmapRenderer]
  }
  if (EPUB_EXTS.has(ext)) {
    const { epubRenderer } = await import('@file-viewer/renderer-epub')
    return [epubRenderer]
  }
  if (DATA_EXTS.has(ext)) {
    const { dataRenderer } = await import('@file-viewer/renderer-data')
    return [dataRenderer]
  }

  // Default: text / Markdown / code / diff / JSON / YAML / XML / ipynb
  const { textRenderer } = await import('@file-viewer/renderer-text')
  if (MARKDOWN_EXTS.has(ext)) {
    const { enableFileViewerMermaid } = await import('@file-viewer/capability-mermaid')
    enableFileViewerMermaid()
  }
  if (DIFF_EXTS.has(ext)) {
    const { enableFileViewerTextTools } = await import('@file-viewer/capability-text-tools')
    enableFileViewerTextTools()
  }
  return [textRenderer]
}

function readBootConfig(): ViewerBootConfig {
  const el = document.getElementById('im-artifact-config')
  if (el === null || !el.textContent) {
    throw new Error('缺少预览配置 (#im-artifact-config)')
  }
  return JSON.parse(el.textContent) as ViewerBootConfig
}

function showFatalError(host: HTMLElement, config: ViewerBootConfig | undefined, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error)
  host.innerHTML = ''
  const box = document.createElement('div')
  box.className = 'im-artifact-error-box'
  const heading = document.createElement('h2')
  heading.textContent = '文件预览加载失败'
  const detail = document.createElement('pre')
  detail.textContent = message
  box.append(heading, detail)
  if (config !== undefined) {
    const actions = document.createElement('div')
    actions.className = 'im-artifact-error-actions'
    const download = document.createElement('a')
    download.href = config.downloadUrl
    download.textContent = '下载原文件'
    const raw = document.createElement('a')
    raw.href = config.rawUrl
    raw.textContent = '直接打开原始内容'
    actions.append(download, raw)
    box.append(actions)
  }
  host.append(box)
}

function applyThemeAttr(theme: FileViewerThemeMode): void {
  const dark = theme === 'dark'
    || (theme === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches)
  document.documentElement.dataset.theme = dark ? 'dark' : 'light'
}

async function boot(): Promise<void> {
  const host = document.getElementById('im-viewer-mount')
  if (host === null) return

  let config: ViewerBootConfig | undefined
  try {
    config = readBootConfig()
  } catch (error: unknown) {
    showFatalError(host, undefined, error)
    return
  }

  applyThemeAttr('system')
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if (!document.documentElement.dataset.themePinned) {
      applyThemeAttr('system')
    }
  })

  const assetBase = config.assetBase.endsWith('/') ? config.assetBase : `${config.assetBase}/`
  setDefaultFileViewerAssetBaseUrl(assetBase)

  let controller: ViewerController | undefined
  try {
    const renderers = await loadRenderersFor(config.renderType)
    host.innerHTML = ''
    controller = mountViewer(host, {
      url: config.src,
      filename: config.filename,
      type: config.renderType,
      options: {
        locale: 'zh-CN',
        theme: 'system',
        styleIsolation: 'shadow',
        rendererMode: 'replace',
        builtinRenderers: 'none',
        renderers,
        toolbar: {
          position: 'top',
          download: true,
          print: true,
          exportHtml: true,
          zoom: true,
          search: true,
          theme: true,
        },
        text: {
          lineNumbers: true,
          wrapLongLines: true,
          prettyPrint: true,
          markdownHighlight: true,
        },
        pdf: {
          assetBaseUrl: assetBase,
          workerUrl: `${assetBase}vendor/pdf/pdf.worker.mjs`,
          cMapUrl: `${assetBase}vendor/pdf/cmaps/`,
          wasmUrl: `${assetBase}vendor/pdf/wasm/`,
          standardFontDataUrl: `${assetBase}vendor/pdf/standard_fonts/`,
          cjkFontFallback: true,
          cjkFontFallbackPath: `${assetBase}vendor/pdf/fonts/`,
          streaming: 'same-origin',
        },
        docx: {
          worker: true,
          workerUrl: `${assetBase}vendor/docx/docx.worker.js`,
          workerJsZipUrl: `${assetBase}vendor/docx/jszip.min.js`,
        },
        spreadsheet: {
          worker: 'auto',
          workerUrl: `${assetBase}vendor/xlsx/sheet.worker.js`,
        },
        presentation: {
          workerUrl: `${assetBase}vendor/pptx/pptx.worker.js`,
          pptModuleUrl: `${assetBase}vendor/ppt/dist/pptjs.mjs`,
          pptWorkerUrl: `${assetBase}vendor/ppt/dist/pptjs.worker.js`,
        },
        archive: {
          workerUrl: `${assetBase}vendor/libarchive/worker-bundle.js`,
          wasmUrl: `${assetBase}vendor/libarchive/libarchive.wasm`,
        },
        data: {
          sqlWasmUrl: `${assetBase}wasm/data/sql-wasm.wasm`,
        },
      },
      onEvent: (event) => {
        if (event.type === 'theme-change') {
          const next = (event as { theme?: FileViewerThemeMode; resolvedTheme?: FileViewerThemeMode }).resolvedTheme
            ?? (event as { theme?: FileViewerThemeMode }).theme
          if (next === 'dark' || next === 'light') {
            document.documentElement.dataset.themePinned = '1'
            applyThemeAttr(next)
          }
        }
      },
    })
  } catch (error: unknown) {
    controller?.destroy()
    showFatalError(host, config, error)
  }
}

void boot()
