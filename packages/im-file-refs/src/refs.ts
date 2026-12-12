/**
 * Rewriting local file references in outbound IM messages.
 *
 * The harness's built-in system prompt instructs models to link every file
 * mention as a relative Markdown path (`[appConfig.tsx:421](work/.../appConfig.tsx)`),
 * which opens a preview pane in the local GUI. In Feishu, however, relative
 * paths and `file://` URLs are unclickable dead links.
 *
 * Before a message leaves for the chat (`im/streaming-message` and
 * `im/before-send`), this module resolves each local file link:
 *
 * 1. Under `public-root/` → published artifact URL (`<pageBaseUrl>/agent-artifacts/<path>`).
 * 2. Inside a git repository with an HTTP/SSH remote → GitLab/GitHub blob or tree
 *    URL pinned to a commit SHA that exists on the remote (never exposing credentials
 *    embedded in the remote URL, and preserving `:line` / `#Lline` anchors).
 * 3. Anything else → degraded to inline code (`` `label` ``) so the chat never
 *    renders a broken link.
 *
 * External URLs, anchors, images (`![...](...)`), inline code spans, and fenced
 * code blocks are left untouched.
 *
 * @module dsh-im-file-refs/refs
 */

import { readFileSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

const DEFAULT_ARTIFACTS_PREFIX = '/agent-artifacts'

/** Options controlling how local file links are resolved. */
export interface RefRewriteOptions {
  /** Absolute workspace root where the agent's relative paths resolve (e.g. `/home/agent/work`). */
  workspaceRoot: string
  /** Optional origin of the read-only page/artifact server (e.g. `https://bot.example.com`). */
  pageBaseUrl?: string
  /** Absolute directory published as `/agent-artifacts`, if different from `<workspaceRoot>/public-root`. */
  publicRoot?: string
  /** Harness-side alias for `workspaceRoot` (e.g. `/srv/bot/workspace`). */
  workspaceAlias?: string
  /** Home directory for expanding `~/` paths; defaults to `dirname(workspaceRoot)` when it ends with `work`. */
  agentHome?: string
  /** URL path prefix for published artifacts (default `'/agent-artifacts'`). */
  artifactsPrefix?: string
}

/** Parsed remote web base URL and forge dialect. */
export interface GitRemoteWeb {
  webBaseUrl: string
  kind: 'gitlab' | 'github'
}

interface RepoInfo {
  repoRoot: string
  webBaseUrl: string
  kind: 'gitlab' | 'github'
  ref: string
  checkedAt: number
}

const REPO_CACHE_TTL_MS = 10_000
const repoCache = new Map<string, RepoInfo | null>()

/** Clear the internal git-repo metadata cache (primarily for tests). */
export function clearRefCache(): void {
  repoCache.clear()
}

/**
 * Parse a git remote URL (HTTPS, HTTP, SCP-style SSH, or `ssh://`) into a clean
 * web base URL with any embedded credentials and trailing `.git` removed.
 */
export function parseGitRemoteWebUrl(remoteUrl: string): GitRemoteWeb | undefined {
  const trimmed = remoteUrl.trim()
  if (trimmed === '') return undefined

  let protocol = 'https:'
  let host = ''
  let pathPart = ''

  // SCP-style: git@gitlab.example.com:group/repo.git
  const scp = /^(?:[^@\s/]+@)?([a-zA-Z0-9.-]+):([^\s]+)$/.exec(trimmed)
  if (scp !== null && !trimmed.includes('://')) {
    host = scp[1] as string
    pathPart = scp[2] as string
  } else {
    let parsed: URL
    try {
      parsed = new URL(trimmed)
    } catch {
      return undefined
    }
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      protocol = parsed.protocol
      host = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname
    } else if (parsed.protocol === 'ssh:' || parsed.protocol === 'git:') {
      protocol = 'https:'
      host = parsed.hostname
    } else {
      return undefined
    }
    pathPart = parsed.pathname
  }

  const cleanedPath = pathPart.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/i, '')
  if (host === '' || cleanedPath === '') return undefined

  const hostname = host.split(':')[0]?.toLowerCase() ?? ''
  const kind: 'gitlab' | 'github' = hostname === 'github.com' ? 'github' : 'gitlab'
  return { webBaseUrl: `${protocol}//${host}/${cleanedPath}`, kind }
}

/** Read a UTF-8 file, returning `undefined` on any I/O error. */
function tryReadText(filePath: string): string | undefined {
  try {
    return readFileSync(filePath, 'utf8')
  } catch {
    return undefined
  }
}

/** Resolve the `.git` directory and common git directory for `repoRoot`, supporting worktrees. */
function resolveGitDirs(repoRoot: string): { gitDir: string; commonDir: string } | undefined {
  const dotGit = join(repoRoot, '.git')
  let st
  try {
    st = statSync(dotGit)
  } catch {
    return undefined
  }
  if (st.isDirectory()) {
    return { gitDir: dotGit, commonDir: dotGit }
  }
  if (!st.isFile()) return undefined
  const content = tryReadText(dotGit)
  const match = content === undefined ? null : /^gitdir:\s*(.+)$/m.exec(content)
  if (match === null) return undefined
  const gitDir = resolve(repoRoot, (match[1] as string).trim())
  const commonRef = tryReadText(join(gitDir, 'commondir'))?.trim()
  const commonDir = commonRef ? resolve(gitDir, commonRef) : gitDir
  return { gitDir, commonDir }
}

/** Extract `[remote "origin"]` (or first remote) URL and name from `.git/config`. */
function readRemoteFromConfig(configText: string): { name: string; url: string } | undefined {
  let currentRemote: string | undefined
  let first: { name: string; url: string } | undefined
  for (const rawLine of configText.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line === '' || line.startsWith('#') || line.startsWith(';')) continue
    if (line.startsWith('[')) {
      const section = /^\[remote\s+"([^"]+)"\]$/i.exec(line)
      currentRemote = section === null ? undefined : section[1]
      continue
    }
    if (currentRemote !== undefined) {
      const kv = /^url\s*=\s*(.+)$/i.exec(line)
      if (kv !== null) {
        const entry = { name: currentRemote, url: (kv[1] as string).trim() }
        if (currentRemote === 'origin') return entry
        if (first === undefined) first = entry
      }
    }
  }
  return first
}

const HEX_SHA = /^[0-9a-f]{40}$/i

/** Resolve a git ref name (e.g. `refs/remotes/origin/main`) via loose ref or `packed-refs`. */
function resolveGitRef(gitDir: string, commonDir: string, refName: string, depth = 0): string | undefined {
  if (depth > 5) return undefined
  const candidates = gitDir === commonDir ? [join(gitDir, refName)] : [join(gitDir, refName), join(commonDir, refName)]
  for (const file of candidates) {
    const text = tryReadText(file)?.trim()
    if (text === undefined || text === '') continue
    if (text.startsWith('ref:')) {
      return resolveGitRef(gitDir, commonDir, text.slice(4).trim(), depth + 1)
    }
    if (HEX_SHA.test(text)) return text
  }

  const packed = tryReadText(join(commonDir, 'packed-refs'))
  if (packed !== undefined) {
    for (const rawLine of packed.split(/\r?\n/)) {
      if (rawLine === '' || rawLine.startsWith('#') || rawLine.startsWith('^')) continue
      const space = rawLine.indexOf(' ')
      if (space === -1) continue
      const sha = rawLine.slice(0, space).trim()
      const name = rawLine.slice(space + 1).trim()
      if (name === refName && HEX_SHA.test(sha)) return sha
    }
  }
  return undefined
}

/** Pick a ref (preferring a remote-tracked commit SHA) that exists on the remote. */
function resolveRemoteRef(gitDir: string, commonDir: string, remoteName: string): string | undefined {
  const headText = tryReadText(join(gitDir, 'HEAD'))?.trim()
  if (headText === undefined || headText === '') return undefined

  if (headText.startsWith('ref:')) {
    const fullRef = headText.slice(4).trim()
    const branch = fullRef.startsWith('refs/heads/') ? fullRef.slice('refs/heads/'.length) : undefined
    if (branch !== undefined) {
      // 1. Prefer the remote-tracking commit of the current branch.
      const tracked = resolveGitRef(gitDir, commonDir, `refs/remotes/${remoteName}/${branch}`)
      if (tracked !== undefined) return tracked
    }
    // 2. Current branch is local-only (unpushed): fall back to remote HEAD (e.g. origin/main).
    const remoteHead = resolveGitRef(gitDir, commonDir, `refs/remotes/${remoteName}/HEAD`)
    if (remoteHead !== undefined) return remoteHead
    // 3. Fall back to common default remote branches.
    for (const fallback of ['main', 'master', 'develop']) {
      const sha = resolveGitRef(gitDir, commonDir, `refs/remotes/${remoteName}/${fallback}`)
      if (sha !== undefined) return sha
    }
    return branch
  }

  if (HEX_SHA.test(headText)) return headText
  return undefined
}

/** Read and cache git repository metadata for `repoRoot`. */
function loadRepoInfo(repoRoot: string): RepoInfo | null {
  const now = Date.now()
  const cached = repoCache.get(repoRoot)
  if (cached !== undefined && (cached === null || now - cached.checkedAt < REPO_CACHE_TTL_MS)) {
    return cached
  }
  const dirs = resolveGitDirs(repoRoot)
  if (dirs === undefined) return null
  const configText = tryReadText(join(dirs.commonDir, 'config'))
  if (configText === undefined) {
    repoCache.set(repoRoot, null)
    return null
  }
  const remote = readRemoteFromConfig(configText)
  if (remote === undefined) {
    repoCache.set(repoRoot, null)
    return null
  }
  const web = parseGitRemoteWebUrl(remote.url)
  if (web === undefined) {
    repoCache.set(repoRoot, null)
    return null
  }
  const ref = resolveRemoteRef(dirs.gitDir, dirs.commonDir, remote.name)
  if (ref === undefined) {
    repoCache.set(repoRoot, null)
    return null
  }
  const info: RepoInfo = { repoRoot, webBaseUrl: web.webBaseUrl, kind: web.kind, ref, checkedAt: now }
  repoCache.set(repoRoot, info)
  return info
}

/** Walk upwards from `startDir` to find the enclosing git repository root. */
function findRepoRoot(startDir: string): string | undefined {
  let dir = resolve(startDir)
  while (true) {
    try {
      statSync(join(dir, '.git'))
      return dir
    } catch {
      // Not a git root; continue up.
    }
    const parent = dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

/** Encode a relative POSIX path segment by segment. */
function encodePathSegments(relPath: string): string {
  return relPath
    .split('/')
    .filter(seg => seg.length > 0)
    .map(encodeURIComponent)
    .join('/')
}

/** True when `candidate` is strictly inside `root` (or equal to `root`). */
function relativeInside(root: string, candidate: string): string | undefined {
  const resolvedRoot = resolve(root)
  const resolvedCandidate = resolve(candidate)
  const rel = relative(resolvedRoot, resolvedCandidate)
  if (rel === '' || rel === '.') return ''
  if (rel.startsWith('..') || isAbsolute(rel)) return undefined
  return rel.split(sep).join('/')
}

/** Safely decode percent-encoded characters without throwing on malformed `%`. */
function safeDecode(text: string): string {
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}

/** Check whether a link destination is an external/non-file URL that should stay untouched. */
function isExternalHref(href: string): boolean {
  const trimmed = href.trim()
  if (trimmed === '' || trimmed.startsWith('#') || trimmed.startsWith('//')) return true
  if (/^file:\/\//i.test(trimmed)) return false
  // Windows drive letter like C:\foo is a local path, not a URL scheme.
  if (/^[a-zA-Z]:[\\/]/.test(trimmed)) return false
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)
}

interface ParsedRefTarget {
  filePath: string
  lineStart?: number
  lineEnd?: number
}

/** Extract line range from a fragment like `#L421` or `#L123-L140` or `#L123-140`. */
function parseLineFragment(fragment: string): { lineStart: number; lineEnd?: number } | undefined {
  const match = /^L(\d+)(?:-L?(\d+))?$/i.exec(fragment)
  if (match === null) return undefined
  const lineStart = Number(match[1])
  const lineEnd = match[2] === undefined ? undefined : Number(match[2])
  return lineEnd !== undefined && lineEnd !== lineStart ? { lineStart, lineEnd } : { lineStart }
}

/** Extract line range from the end of a label like `appConfig.tsx:421` or `context.rs:123-140`. */
function parseLineFromLabel(label: string): { lineStart: number; lineEnd?: number } | undefined {
  const cleaned = label.trim().replace(/^`+|`+$/g, '').trim()
  const colon = /:(\d+)(?:-(\d+))?$/.exec(cleaned)
  if (colon !== null) {
    const lineStart = Number(colon[1])
    const lineEnd = colon[2] === undefined ? undefined : Number(colon[2])
    return lineEnd !== undefined && lineEnd !== lineStart ? { lineStart, lineEnd } : { lineStart }
  }
  const hash = /#L(\d+)(?:-L?(\d+))?$/i.exec(cleaned)
  if (hash !== null) {
    const lineStart = Number(hash[1])
    const lineEnd = hash[2] === undefined ? undefined : Number(hash[2])
    return lineEnd !== undefined && lineEnd !== lineStart ? { lineStart, lineEnd } : { lineStart }
  }
  return undefined
}

/** Parse a local link destination and label into file path + optional line range. */
function parseTarget(rawTarget: string, label: string): ParsedRefTarget {
  let target = rawTarget.trim()
  let lineStart: number | undefined
  let lineEnd: number | undefined

  const hashIndex = target.indexOf('#')
  if (hashIndex !== -1) {
    const fragment = target.slice(hashIndex + 1)
    const parsed = parseLineFragment(fragment)
    if (parsed !== undefined) {
      lineStart = parsed.lineStart
      lineEnd = parsed.lineEnd
    }
    target = target.slice(0, hashIndex)
  }

  // Strip optional query string if present on a local path.
  const queryIndex = target.indexOf('?')
  if (queryIndex !== -1) {
    target = target.slice(0, queryIndex)
  }

  if (/^file:\/\//i.test(target)) {
    target = target.replace(/^file:\/\//i, '')
    // Handle file:///C:/... on Windows.
    if (/^\/[a-zA-Z]:\//.test(target)) target = target.slice(1)
  }

  target = safeDecode(target)

  // Trailing :line or :start-end on the path itself.
  if (lineStart === undefined) {
    const colon = /:(\d+)(?:-(\d+))?$/.exec(target)
    if (colon !== null) {
      lineStart = Number(colon[1])
      const end = colon[2] === undefined ? undefined : Number(colon[2])
      if (end !== undefined && end !== lineStart) lineEnd = end
      target = target.slice(0, colon.index)
    }
  }

  if (lineStart === undefined) {
    const fromLabel = parseLineFromLabel(label)
    if (fromLabel !== undefined) {
      lineStart = fromLabel.lineStart
      lineEnd = fromLabel.lineEnd
    }
  }

  return { filePath: target, lineStart, lineEnd }
}

/** Map a parsed local path to an absolute host path. */
function resolveHostPath(filePath: string, options: RefRewriteOptions): string {
  const workspaceRoot = resolve(options.workspaceRoot)
  const normalized = filePath.replace(/\\/g, '/')

  if (options.workspaceAlias) {
    const alias = options.workspaceAlias.replace(/\\/g, '/').replace(/\/+$/, '')
    if (normalized === alias) return workspaceRoot
    if (normalized.startsWith(`${alias}/`)) {
      return resolve(workspaceRoot, normalized.slice(alias.length + 1))
    }
  }

  if (normalized === '~' || normalized.startsWith('~/')) {
    const home = options.agentHome
      ?? (basename(workspaceRoot) === 'work' ? dirname(workspaceRoot) : workspaceRoot)
    const rest = normalized === '~' ? '' : normalized.slice(2)
    return resolve(home, rest)
  }

  if (isAbsolute(filePath)) return resolve(filePath)
  return resolve(workspaceRoot, filePath)
}

/**
 * Resolve one local file link to a clickable HTTP(S) URL:
 * - Published artifact under `public-root/` → `<pageBaseUrl>/agent-artifacts/<path>`
 * - File inside a git repo with an HTTP/SSH remote → GitLab/GitHub blob/tree URL
 * - Otherwise `undefined`.
 */
export function resolveLocalRef(
  rawTarget: string,
  label: string,
  options: RefRewriteOptions,
): string | undefined {
  if (isExternalHref(rawTarget)) return undefined
  const { filePath, lineStart, lineEnd } = parseTarget(rawTarget, label)
  if (filePath.trim() === '') return undefined

  const absPath = resolveHostPath(filePath, options)
  const baseUrl = options.pageBaseUrl?.replace(/\/+$/, '') ?? ''
  const artifactsPrefix = (options.artifactsPrefix ?? DEFAULT_ARTIFACTS_PREFIX).replace(/\/+$/, '')

  // 1. Published artifact under public-root (only when a public origin is configured).
  if (baseUrl !== '') {
    const artifactRoots = [
      ...(options.publicRoot ? [options.publicRoot] : []),
      join(options.workspaceRoot, 'public-root'),
    ]
    for (const root of artifactRoots) {
      const rel = relativeInside(root, absPath)
      if (rel !== undefined) {
        if (rel === '') return undefined
        try {
          if (statSync(absPath).isDirectory()) return undefined
        } catch {
          // File may not exist locally at the same path; still resolve to its artifact URL.
        }
        return `${baseUrl}${artifactsPrefix}/${encodePathSegments(rel)}`
      }
    }
  }

  // 2. Git repository with remote.
  let isDir = false
  let exists = false
  try {
    const st = statSync(absPath)
    exists = true
    isDir = st.isDirectory()
  } catch {
    // Even if the exact file isn't present on disk (or was moved), check parent dirs for a git repo.
  }

  const startDir = isDir ? absPath : dirname(absPath)
  const repoRoot = findRepoRoot(startDir)
  if (repoRoot === undefined) return undefined

  const info = loadRepoInfo(repoRoot)
  if (info === null) return undefined

  const relInRepo = relativeInside(repoRoot, absPath)
  if (relInRepo === undefined) return undefined

  if (relInRepo === '') {
    return `${info.webBaseUrl}/${info.kind === 'gitlab' ? '-/tree' : 'tree'}/${encodeURIComponent(info.ref)}`
  }

  const encodedPath = encodePathSegments(relInRepo)
  const segment = isDir
    ? (info.kind === 'gitlab' ? '-/tree' : 'tree')
    : (info.kind === 'gitlab' ? '-/blob' : 'blob')
  let url = `${info.webBaseUrl}/${segment}/${encodeURIComponent(info.ref)}/${encodedPath}`

  if (!isDir && lineStart !== undefined && (exists || !filePath.endsWith('/'))) {
    if (lineEnd !== undefined) {
      url += info.kind === 'github' ? `#L${lineStart}-L${lineEnd}` : `#L${lineStart}-${lineEnd}`
    } else {
      url += `#L${lineStart}`
    }
  }
  return url
}

/** Degrade an unresolvable local link `[label](local/path)` into clean inline code. */
function degradeLink(label: string): string {
  if (label.includes('`')) return label
  return `\`${label}\``
}

/**
 * Scan `[label](destination)` starting at `start` (where `md[start] === '['`).
 * Returns the parsed link and end index (exclusive), or `undefined` if not a valid link.
 */
function scanMarkdownLink(
  md: string,
  start: number,
): { label: string; destination: string; title: string; end: number } | undefined {
  let i = start + 1
  let bracketDepth = 1
  while (i < md.length && bracketDepth > 0) {
    const ch = md[i]
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === '\n' && md[i + 1] === '\n') return undefined
    if (ch === '[') bracketDepth += 1
    else if (ch === ']') bracketDepth -= 1
    i += 1
  }
  if (bracketDepth !== 0) return undefined
  const labelEnd = i - 1
  if (md[i] !== '(') return undefined

  const label = md.slice(start + 1, labelEnd)
  i += 1 // skip '('
  while (i < md.length && (md[i] === ' ' || md[i] === '\t')) i += 1
  if (i >= md.length) return undefined

  let destination = ''
  if (md[i] === '<') {
    i += 1
    const destStart = i
    while (i < md.length && md[i] !== '>' && md[i] !== '\n') {
      if (md[i] === '\\') i += 2
      else i += 1
    }
    if (md[i] !== '>') return undefined
    destination = md.slice(destStart, i)
    i += 1 // skip '>'
  } else {
    const destStart = i
    let parenDepth = 0
    while (i < md.length) {
      const ch = md[i]
      if (ch === '\\') {
        i += 2
        continue
      }
      if (ch === '\n' || ch === ' ' || ch === '\t') break
      if (ch === '(') {
        parenDepth += 1
      } else if (ch === ')') {
        if (parenDepth === 0) break
        parenDepth -= 1
      }
      i += 1
    }
    destination = md.slice(destStart, i)
  }

  const afterDest = i
  while (i < md.length && (md[i] === ' ' || md[i] === '\t')) i += 1

  let title = ''
  if (i < md.length && md[i] !== ')') {
    const quote = md[i]
    if (quote === '"' || quote === '\'' || quote === '(') {
      const close = quote === '(' ? ')' : quote
      const titleStart = afterDest
      i += 1
      while (i < md.length && md[i] !== close && md[i] !== '\n') {
        if (md[i] === '\\') i += 2
        else i += 1
      }
      if (md[i] !== close) return undefined
      i += 1
      title = md.slice(titleStart, i)
      while (i < md.length && (md[i] === ' ' || md[i] === '\t')) i += 1
    }
  }

  if (md[i] !== ')') return undefined
  return { label, destination, title, end: i + 1 }
}

/**
 * Rewrite all local file Markdown links in `markdown`, leaving fenced code blocks,
 * inline code spans, images, and external URLs untouched.
 */
export function rewriteMarkdownRefs(markdown: string, options: RefRewriteOptions): string {
  if (!markdown.includes('](')) return markdown

  let out = ''
  let i = 0
  let atLineStart = true
  let changed = false

  while (i < markdown.length) {
    // 1. Fenced code blocks (``` or ~~~) at start of line.
    if (atLineStart) {
      const fenceMatch = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(markdown.slice(i))
      if (fenceMatch !== null) {
        const fence = fenceMatch[1] as string
        const fenceChar = fence[0] as string
        const fenceLen = fence.length
        const blockStart = i
        let nl = markdown.indexOf('\n', i)
        if (nl === -1) {
          out += markdown.slice(blockStart)
          return changed ? out : markdown
        }
        i = nl + 1
        while (i < markdown.length) {
          nl = markdown.indexOf('\n', i)
          const lineEnd = nl === -1 ? markdown.length : nl
          const line = markdown.slice(i, lineEnd)
          const closeRe = new RegExp(`^[ \\t]{0,3}${fenceChar}{${String(fenceLen)},}[ \\t]*\\r?$`)
          i = nl === -1 ? markdown.length : nl + 1
          if (closeRe.test(line)) break
        }
        out += markdown.slice(blockStart, i)
        atLineStart = true
        continue
      }
    }

    const ch = markdown[i] as string

    // 2. Backslash escape.
    if (ch === '\\' && i + 1 < markdown.length) {
      out += markdown.slice(i, i + 2)
      i += 2
      atLineStart = false
      continue
    }

    // 3. Inline code span.
    if (ch === '`') {
      let tickEnd = i
      while (tickEnd < markdown.length && markdown[tickEnd] === '`') tickEnd += 1
      const ticks = markdown.slice(i, tickEnd)
      const close = markdown.indexOf(ticks, tickEnd)
      if (close !== -1) {
        const spanEnd = close + ticks.length
        out += markdown.slice(i, spanEnd)
        atLineStart = markdown.slice(i, spanEnd).endsWith('\n')
        i = spanEnd
        continue
      }
      out += ticks
      i = tickEnd
      atLineStart = false
      continue
    }

    // 4. Image syntax `![alt](src)` — keep verbatim so IM media upload still works.
    if (ch === '!' && markdown[i + 1] === '[') {
      const img = scanMarkdownLink(markdown, i + 1)
      if (img !== undefined) {
        out += markdown.slice(i, img.end)
        atLineStart = false
        i = img.end
        continue
      }
    }

    // 5. Markdown link `[label](destination)`.
    if (ch === '[') {
      const link = scanMarkdownLink(markdown, i)
      if (link !== undefined && !isExternalHref(link.destination)) {
        const resolved = resolveLocalRef(link.destination, link.label, options)
        if (resolved !== undefined) {
          out += `[${link.label}](${resolved}${link.title})`
        } else {
          out += degradeLink(link.label)
        }
        changed = true
        atLineStart = false
        i = link.end
        continue
      }
    }

    out += ch
    atLineStart = ch === '\n'
    i += 1
  }

  return changed ? out : markdown
}

interface ElementNode {
  type: string
  attrs?: Record<string, unknown>
  children?: unknown[]
}

function isElementNode(value: unknown): value is ElementNode {
  return typeof value === 'object' && value !== null && typeof (value as { type?: unknown }).type === 'string'
}

/**
 * Recursively rewrite local file references inside a Satori v4 element / fragment tree.
 * Returns the original reference unchanged when nothing was rewritten.
 */
export function rewriteContentRefs<T>(content: T, options: RefRewriteOptions): T {
  if (typeof content === 'string') {
    return rewriteMarkdownRefs(content, options) as T
  }
  if (Array.isArray(content)) {
    let changed = false
    const next = content.map((item) => {
      const rewritten = rewriteContentRefs(item, options)
      if (rewritten !== item) changed = true
      return rewritten
    })
    return (changed ? next : content) as T
  }
  if (!isElementNode(content)) return content

  if (content.type === 'markdown' && typeof content.attrs?.content === 'string') {
    const rewritten = rewriteMarkdownRefs(content.attrs.content, options)
    if (rewritten === content.attrs.content) return content
    return {
      ...content,
      attrs: { ...content.attrs, content: rewritten },
    } as T
  }

  if (content.type === 'a' && typeof content.attrs?.href === 'string' && !isExternalHref(content.attrs.href)) {
    const label = extractText(content.children)
    const resolved = resolveLocalRef(content.attrs.href, label, options)
    if (resolved !== undefined) {
      return {
        ...content,
        attrs: { ...content.attrs, href: resolved },
      } as T
    }
    return {
      type: 'code',
      attrs: {},
      children: content.children ?? [],
    } as T
  }

  if (Array.isArray(content.children) && content.children.length > 0) {
    const rewrittenChildren = rewriteContentRefs(content.children, options)
    if (rewrittenChildren === content.children) return content
    return { ...content, children: rewrittenChildren } as T
  }

  return content
}

function extractText(children: unknown[] | undefined): string {
  if (!Array.isArray(children)) return ''
  let out = ''
  for (const child of children) {
    if (typeof child === 'string') out += child
    else if (isElementNode(child)) {
      if (child.type === 'text' && typeof child.attrs?.content === 'string') out += child.attrs.content
      else out += extractText(child.children)
    }
  }
  return out
}
