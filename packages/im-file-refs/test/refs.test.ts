import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  clearRefCache, parseGitRemoteWebUrl, resolveLocalRef, rewriteContentRefs, rewriteMarkdownRefs,
  type RefRewriteOptions,
} from '../src/refs.ts'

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

test('rewrites local repo links to GitHub/GitLab blob URLs pinned to remote SHAs without leaking tokens', () => {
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

    const input = [
      '- Web [appConfig.tsx:421](web/apps/chat/src/appConfig.tsx) and [http.ts:12-20](web/packages/protocol/src/http.ts)',
      '- GitHub [Http.swift:70-80](<repos/client/Client App/Http.swift>)',
      '- Unpushed branch [handler.rs:306](api/src/handler.rs)',
    ].join('\n')

    const output = rewriteMarkdownRefs(input, options)
    assert.ok(output.includes(`[appConfig.tsx:421](https://gitlab.example.com/team/web/-/blob/${webSha}/apps/chat/src/appConfig.tsx#L421)`))
    assert.ok(output.includes(`[http.ts:12-20](https://gitlab.example.com/team/web/-/blob/${webSha}/packages/protocol/src/http.ts#L12-20)`))
    assert.ok(output.includes(`[Http.swift:70-80](https://github.com/org/client-app/blob/${ghSha}/Client%20App/Http.swift#L70-L80)`))
    assert.ok(output.includes(`[handler.rs:306](https://gitlab.example.com/team/api/-/blob/${apiMainSha}/src/handler.rs#L306)`))
    assert.ok(!output.includes('secret'))
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('rewrites public-root files to artifact URLs, degrades non-repo files, and preserves code/images/external URLs', () => {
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
      'See [notes.md](notes.md), ![chart](file:///tmp/chart.png), `[raw](local.ts)`, and [ext](https://example.com).',
      '```md',
      '[inside-fence](local.ts)',
      '```',
      'Artifact: [report](public-root/2026-11-23/report%201.html).',
    ].join('\n')

    const out = rewriteMarkdownRefs(md, options)
    assert.ok(out.includes('See `notes.md`, ![chart](file:///tmp/chart.png), `[raw](local.ts)`, and [ext](https://example.com).'))
    assert.ok(out.includes('[inside-fence](local.ts)'))
    assert.ok(out.includes('[report](https://bot.example.com/agent-artifacts/2026-11-23/report%201.html)'))

    // Without pageBaseUrl, artifact files degrade cleanly instead of emitting broken relative URLs.
    const noBaseOut = rewriteMarkdownRefs('[report](public-root/2026-11-23/report%201.html)', { workspaceRoot, publicRoot })
    assert.equal(noBaseOut, '`report`')
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('rewriteContentRefs rewrites markdown and <a> elements inside Satori element trees', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'im-file-refs-tree-'))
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

    const options: RefRewriteOptions = { workspaceRoot, pageBaseUrl: 'https://bot.example.com' }
    const tree = [
      { type: 'markdown', attrs: { content: 'Check [main.rs:12](app/src/main.rs) and [tmp.txt](tmp.txt)' }, children: [] },
      {
        type: 'details',
        attrs: {},
        children: [
          { type: 'a', attrs: { href: 'https://bot.example.com/sessions/s1' }, children: [{ type: 'text', attrs: { content: 'session' }, children: [] }] },
          { type: 'a', attrs: { href: 'app/src/main.rs:9' }, children: [{ type: 'text', attrs: { content: 'main.rs:9' }, children: [] }] },
          { type: 'a', attrs: { href: 'missing.txt' }, children: [{ type: 'text', attrs: { content: 'missing.txt' }, children: [] }] },
        ],
      },
    ]

    const rewritten = rewriteContentRefs(tree, options)
    assert.equal(
      (rewritten[0] as { attrs: { content: string } }).attrs.content,
      `Check [main.rs:12](https://gitlab.example.com/team/app/-/blob/${sha}/src/main.rs#L12) and \`tmp.txt\``,
    )
    const detailsChildren = (rewritten[1] as { children: { type: string; attrs: { href?: string } }[] }).children
    assert.equal(detailsChildren[0]?.attrs.href, 'https://bot.example.com/sessions/s1')
    assert.equal(detailsChildren[1]?.attrs.href, `https://gitlab.example.com/team/app/-/blob/${sha}/src/main.rs#L9`)
    assert.equal(detailsChildren[2]?.type, 'code')
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
