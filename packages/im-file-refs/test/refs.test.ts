import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { h, normalize, type Element } from '@deepseek-ai/cordis-plugin-im-core'
import type { ImChat, ImChatKey, ImPublishContext } from '@deepseek-ai/dsh-im'
import { markdownApi } from '@deepseek-ai/dsh-im/src/markdown.ts'
import {
  apply, clearRefCache, parseGitRemoteWebUrl, resolveLocalImageSrc, resolveLocalRef, rewriteElementRefs,
  type RefRewriteOptions,
} from '../src/index.ts'

function createRepo(
  root: string,
  opts: {
    remoteUrl: string
    branch?: string
    remoteBranchSha?: string
    packedRefs?: string[]
    remoteHead?: string
    files?: string[]
  },
): void {
  const gitDir = join(root, '.git')
  mkdirSync(join(gitDir, 'refs', 'heads'), { recursive: true })
  mkdirSync(join(gitDir, 'refs', 'remotes', 'origin'), { recursive: true })
  writeFileSync(join(gitDir, 'config'), `[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = ${opts.remoteUrl}\n`)
  const branch = opts.branch ?? 'main'
  writeFileSync(join(gitDir, 'HEAD'), `ref: refs/heads/${branch}\n`)
  if (opts.remoteBranchSha) {
    const refPath = join(gitDir, 'refs', 'remotes', 'origin', ...branch.split('/'))
    mkdirSync(join(refPath, '..'), { recursive: true })
    writeFileSync(refPath, `${opts.remoteBranchSha}\n`)
  }
  if (opts.remoteHead) {
    writeFileSync(join(gitDir, 'refs', 'remotes', 'origin', 'HEAD'), `ref: refs/remotes/origin/${opts.remoteHead}\n`)
  }
  if (opts.packedRefs && opts.packedRefs.length > 0) {
    writeFileSync(join(gitDir, 'packed-refs'), `# pack-refs with: peeled\n${opts.packedRefs.join('\n')}\n`)
  }
  for (const rel of opts.files ?? []) {
    const full = join(root, rel)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, '// sample\n')
  }
}

function collectByType(node: Element, type: string, out: Element[] = []): Element[] {
  if (node.type === type) out.push(node)
  for (const child of node.children) collectByType(child, type, out)
  return out
}

function textOf(node: Element): string {
  if (node.type === 'text') return String((node.attrs as { content?: unknown }).content ?? '')
  return node.children.map(textOf).join('')
}

function expectedFileUrl(path: string): string {
  const encode = (value: string) => value
    .split('/')
    .map(segment => /^[A-Za-z]:$/.test(segment) ? segment : encodeURIComponent(segment))
    .join('/')
  const slashed = path.replace(/\\/g, '/')
  return /^[A-Za-z]:\//.test(slashed) ? `file:///${encode(slashed)}` : `file://${encode(slashed)}`
}

test('parseGitRemoteWebUrl strips credentials and supports HTTPS, SCP SSH, ssh://, GitHub & GitLab', () => {
  assert.deepEqual(
    parseGitRemoteWebUrl('https://oauth2:glpat-secret123@gitlab.example.com/team/frontend/web-app.git'),
    { webBaseUrl: 'https://gitlab.example.com/team/frontend/web-app', kind: 'gitlab' },
  )
  assert.deepEqual(
    parseGitRemoteWebUrl('git@gitlab.example.com:team/backend/chat-service.git'),
    { webBaseUrl: 'https://gitlab.example.com/team/backend/chat-service', kind: 'gitlab' },
  )
  assert.deepEqual(
    parseGitRemoteWebUrl('ssh://git@gitlab.example.com:2222/team/backend/api-gateway.git'),
    { webBaseUrl: 'https://gitlab.example.com/team/backend/api-gateway', kind: 'gitlab' },
  )
  assert.deepEqual(
    parseGitRemoteWebUrl('https://github.com/org/my-repo.git'),
    { webBaseUrl: 'https://github.com/org/my-repo', kind: 'github' },
  )
  assert.equal(parseGitRemoteWebUrl('not a url'), undefined)
})

test('rewriteElementRefs rewrites local repo <a> elements to GitHub/GitLab blob URLs pinned to remote SHAs without leaking tokens', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'im-file-refs-'))
  try {
    clearRefCache()
    const workspaceRoot = join(tmp, 'work')
    const publicRoot = join(tmp, 'srv-public-root')
    mkdirSync(workspaceRoot, { recursive: true })
    mkdirSync(publicRoot, { recursive: true })

    const webSha = 'c3f880e977c15241377e773e84723fdfdd29cb96'
    const ghSha = 'a3b0c92d7c58b5689ed603a6cd9f3588ffeddb03'
    const apiMainSha = '378f2d3147ae28ba1624f3503153aa6553e433c8'

    createRepo(join(workspaceRoot, 'web'), {
      remoteUrl: 'https://oauth2:secret@gitlab.example.com/team/web.git',
      branch: 'main',
      packedRefs: [`${webSha} refs/remotes/origin/main`],
      files: ['apps/chat/src/appConfig.tsx', 'packages/protocol/src/http.ts'],
    })
    createRepo(join(workspaceRoot, 'repos/client'), {
      remoteUrl: 'git@github.com:org/client-app.git',
      branch: 'develop',
      remoteBranchSha: ghSha,
      files: ['Client App/Http.swift'],
    })
    createRepo(join(workspaceRoot, 'api'), {
      remoteUrl: 'https://gitlab.example.com/team/api.git',
      branch: 'local-unpushed-branch',
      remoteHead: 'main',
      packedRefs: [`${apiMainSha} refs/remotes/origin/main`],
      files: ['src/handler.rs'],
    })

    const options: RefRewriteOptions = {
      workspaceRoot,
      publicRoot,
      workspaceAlias: '/srv/bot/workspace',
      pageBaseUrl: 'https://bot.example.com',
    }

    const md = [
      '- Web [appConfig.tsx:421](web/apps/chat/src/appConfig.tsx) and [http.ts:12-20](web/packages/protocol/src/http.ts)',
      '- GitHub [Http.swift:70-80](<repos/client/Client App/Http.swift>)',
      '- Unpushed branch [handler.rs:306](api/src/handler.rs)',
    ].join('\n')

    const expanded = markdownApi.expand(h.markdown(md)).content
    const output = rewriteElementRefs(expanded, options)
    // Result must still be valid normalized Satori element tree.
    assert.doesNotThrow(() => normalize(output))

    const links = collectByType(output, 'a').map(el => ({
      label: textOf(el),
      href: (el.attrs as { href: string }).href,
    }))
    assert.deepEqual(links, [
      { label: 'appConfig.tsx:421', href: `https://gitlab.example.com/team/web/-/blob/${webSha}/apps/chat/src/appConfig.tsx#L421` },
      { label: 'http.ts:12-20', href: `https://gitlab.example.com/team/web/-/blob/${webSha}/packages/protocol/src/http.ts#L12-20` },
      { label: 'Http.swift:70-80', href: `https://github.com/org/client-app/blob/${ghSha}/Client%20App/Http.swift#L70-L80` },
      { label: 'handler.rs:306', href: `https://gitlab.example.com/team/api/-/blob/${apiMainSha}/src/handler.rs#L306` },
    ])
    assert.ok(!JSON.stringify(output).includes('secret'))
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('rewrites public-root files to artifact URLs, degrades non-repo links (including nested code labels), and normalizes local image src', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'im-file-refs-art-'))
  try {
    clearRefCache()
    const workspaceRoot = join(tmp, 'work')
    const publicRoot = join(tmp, 'public-root')
    mkdirSync(join(publicRoot, '2026-11-23'), { recursive: true })
    writeFileSync(join(publicRoot, '2026-11-23', 'report 1.html'), '<h1>ok</h1>')

    const options: RefRewriteOptions = {
      workspaceRoot,
      publicRoot,
      workspaceAlias: '/srv/bot/workspace',
      pageBaseUrl: 'https://bot.example.com/',
    }

    assert.equal(
      resolveLocalRef('public-root/2026-11-23/report 1.html', 'report', options),
      'https://bot.example.com/agent-artifacts/2026-11-23/report%201.html',
    )
    assert.equal(
      resolveLocalRef('/srv/bot/workspace/public-root/2026-11-23/report 1.html', 'report', options),
      'https://bot.example.com/agent-artifacts/2026-11-23/report%201.html',
    )

    const md = [
      'See [notes.md](notes.md), [`nested.ts`](nested.ts), ![chart](file:///tmp/chart.png), `[raw](local.ts)`, and [ext](https://example.com).',
      '',
      '```md',
      '[inside-fence](local.ts)',
      '```',
      '',
      'Artifact: [report](public-root/2026-11-23/report%201.html).',
    ].join('\n')

    const expanded = markdownApi.expand(h.markdown(md)).content
    const out = rewriteElementRefs(expanded, options)
    // Verify nested `<code>` inside degraded `<a>` flattened cleanly so normalize() accepts it.
    assert.doesNotThrow(() => normalize(out))

    const links = collectByType(out, 'a').map(el => ({
      label: textOf(el),
      href: (el.attrs as { href: string }).href,
    }))
    assert.deepEqual(links, [
      { label: 'ext', href: 'https://example.com' },
      { label: 'report', href: 'https://bot.example.com/agent-artifacts/2026-11-23/report%201.html' },
    ])

    const codes = collectByType(out, 'code').map(textOf)
    assert.deepEqual(codes, ['notes.md', 'nested.ts', '[raw](local.ts)'])

    const images = collectByType(out, 'img')
    assert.equal(images.length, 1)
    assert.equal((images[0]!.attrs as { src: string }).src, 'file:///tmp/chart.png')

    const pres = collectByType(out, 'pre').map(textOf)
    assert.equal(pres.length, 1)
    assert.match(pres[0]!, /\[inside-fence\]\(local\.ts\)/)

    // Without pageBaseUrl, artifact files degrade cleanly to <code> instead of emitting broken relative URLs.
    const noBaseTree = markdownApi.expand(h.markdown('[report](public-root/2026-11-23/report%201.html)')).content
    const noBaseOut = rewriteElementRefs(noBaseTree, { workspaceRoot, publicRoot })
    assert.equal(collectByType(noBaseOut, 'a').length, 0)
    assert.deepEqual(collectByType(noBaseOut, 'code').map(textOf), ['report'])

    // Returns the exact same object reference when nothing changes.
    const pureExt = markdownApi.expand(h.markdown('Only [ext](https://example.com) and `code`')).content
    assert.equal(rewriteElementRefs(pureExt, options), pureExt)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('normalizes bare, relative, aliased, home and file image sources to usable URLs while leaving non-local sources untouched', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'im-file-refs-img-'))
  try {
    const workspaceRoot = join(tmp, 'work')
    const publicRoot = join(tmp, 'published')
    const agentHome = join(tmp, 'home')
    mkdirSync(join(workspaceRoot, '2026-12-16'), { recursive: true })
    mkdirSync(join(publicRoot, 'charts'), { recursive: true })
    mkdirSync(join(agentHome, 'pics'), { recursive: true })

    const options: RefRewriteOptions = {
      workspaceRoot,
      publicRoot,
      workspaceAlias: '/srv/bot/workspace',
      agentHome,
      pageBaseUrl: 'https://bot.example.com/',
    }
    const chartAbs = join(workspaceRoot, '2026-12-16', 'slow query 图.png')
    const artifactUrl = 'https://bot.example.com/agent-artifacts/charts/rate%201.png'

    // Bare absolute, workspace-relative, aliased, home-relative and Windows drive paths.
    assert.equal(resolveLocalImageSrc(chartAbs, options), expectedFileUrl(chartAbs))
    assert.equal(resolveLocalImageSrc('2026-12-16/slow query 图.png', options), expectedFileUrl(chartAbs))
    assert.equal(
      resolveLocalImageSrc('/srv/bot/workspace/2026-12-16/slow query 图.png', options),
      expectedFileUrl(chartAbs),
    )
    assert.equal(resolveLocalImageSrc('~/pics/a b.png', options), expectedFileUrl(join(agentHome, 'pics', 'a b.png')))
    assert.equal(resolveLocalImageSrc('C:\\work\\a b.png', options), 'file:///C:/work/a%20b.png')
    assert.equal(resolveLocalImageSrc('C:/work/图.png', options), `file:///C:/work/${encodeURIComponent('图')}.png`)

    // Existing file: URLs are canonicalized without double-encoding.
    assert.equal(resolveLocalImageSrc('file:///tmp/chart.png', options), 'file:///tmp/chart.png')
    assert.equal(resolveLocalImageSrc('file:///tmp/a%20b.png', options), 'file:///tmp/a%20b.png')
    assert.equal(resolveLocalImageSrc('file:///C:/work/a%20b.png', options), 'file:///C:/work/a%20b.png')

    // Published artifacts use their public URL; other local paths fall through to file:.
    assert.equal(
      resolveLocalImageSrc(join(publicRoot, 'charts', 'rate 1.png'), options),
      artifactUrl,
    )
    assert.equal(
      resolveLocalImageSrc('public-root/charts/rate 1.png', options),
      artifactUrl,
    )
    for (const src of [
      'https://example.com/a.png?x=1',
      '//cdn.example.com/a.png',
      'data:image/png;base64,AAAA',
      'base64://AAAA',
      'satori:app/images/key',
      '',
    ]) {
      assert.equal(resolveLocalImageSrc(src, options), undefined, src)
    }

    const md = [
      '![chart](</home/agent/work/chart 1.png>)',
      '![remote](https://example.com/x.png)',
      '![inline](data:image/png;base64,AAAA)',
      '![artifact](<public-root/charts/rate 1.png>)',
      '![relative](2026-12-16/slow%20query%20%E5%9B%BE.png)',
      '![already](file:///tmp/chart.png)',
    ].join('\n\n')
    const out = rewriteElementRefs(markdownApi.expand(h.markdown(md)).content, options)
    assert.doesNotThrow(() => normalize(out))
    const images = collectByType(out, 'img').map(el => ({
      src: (el.attrs as { src: string }).src,
      alt: (el.attrs as { alt?: string }).alt,
    }))
    assert.deepEqual(images, [
      { src: 'file:///home/agent/work/chart%201.png', alt: 'chart' },
      { src: 'https://example.com/x.png', alt: 'remote' },
      { src: 'data:image/png;base64,AAAA', alt: 'inline' },
      { src: artifactUrl, alt: 'artifact' },
      { src: expectedFileUrl(chartAbs), alt: 'relative' },
      { src: 'file:///tmp/chart.png', alt: 'already' },
    ])

    // External-only images keep the exact original tree reference.
    const externalOnly = markdownApi.expand(h.markdown('![remote](https://example.com/x.png)')).content
    assert.equal(rewriteElementRefs(externalOnly, options), externalOnly)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('im/publish hook covers both single sends (final=true) and streaming updates (final=false) in one listener', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'im-file-refs-hook-'))
  try {
    clearRefCache()
    const workspaceRoot = join(tmp, 'work')
    const sha = '1111111111111111111111111111111111111111'
    createRepo(join(workspaceRoot, 'app'), {
      remoteUrl: 'https://gitlab.example.com/team/app.git',
      branch: 'main',
      remoteBranchSha: sha,
      files: ['src/main.rs'],
    })

    const ctx = new Context()
    apply(ctx, { workspaceRoot, pageBaseUrl: 'https://bot.example.com' })

    const chat = 'lark:app|oc_1' as ImChatKey
    const chatInfo: ImChat = {
      key: chat,
      bot: 'lark:app',
      ref: { id: 'oc_1', type: 'group' },
      source: 'team' as ImChat['source'],
    }

    // 1. Single send (`final: true`, no `stream`).
    const singleCtx: ImPublishContext = {
      chat,
      chatInfo,
      options: {},
      content: h('message', h('details',
        h('p',
          h('a', { href: 'https://bot.example.com/sessions/s1' }, 'session'),
          h('a', { href: 'app/src/main.rs:9' }, 'main.rs:9'),
          h('a', { href: 'missing.txt' }, 'missing.txt'),
        ),
      )),
      directives: {},
      final: true,
    }
    const singleResult = await ctx.waterfall('im/publish', singleCtx, async () => ({ status: 'confirmed' as const }))
    assert.equal(singleResult.status, 'confirmed')
    assert.deepEqual(
      collectByType(singleCtx.content, 'a').map(el => (el.attrs as { href: string }).href),
      [
        'https://bot.example.com/sessions/s1',
        `https://gitlab.example.com/team/app/-/blob/${sha}/src/main.rs#L9`,
      ],
    )
    assert.deepEqual(collectByType(singleCtx.content, 'code').map(textOf), ['missing.txt'])

    // 2. Streaming update frame (`final: false`, with `stream`).
    const streamCtx: ImPublishContext = {
      chat,
      chatInfo,
      options: {},
      content: markdownApi.expand(h.markdown('Checking [main.rs:12](app/src/main.rs) and [tmp.txt](tmp.txt)')).content,
      directives: {},
      final: false,
      stream: {
        id: 'stream-1',
        strategy: 'patch',
        final: false,
        frame: 1,
        unclosedFences: new Set(),
        refresh() {},
        onAbort: () => () => {},
      },
    }
    const streamResult = await ctx.waterfall('im/publish', streamCtx, async () => ({ status: 'queued' as const }))
    assert.equal(streamResult.status, 'queued')
    assert.deepEqual(
      collectByType(streamCtx.content, 'a').map(el => (el.attrs as { href: string }).href),
      [`https://gitlab.example.com/team/app/-/blob/${sha}/src/main.rs#L12`],
    )
    assert.deepEqual(collectByType(streamCtx.content, 'code').map(textOf), ['tmp.txt'])
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
