import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { h } from '@deepseek-ai/cordis-plugin-im-core'
import { markdownApi } from '@deepseek-ai/dsh-im/src/markdown.ts'
import { hasCodeOrTable, hasRichElements, hasRichMarkdown, tooLongMessage, usesMarkdown } from '../src/index.ts'

describe('hasRichElements / hasRichMarkdown', () => {
  it('calls plain prose a plain text bubble', () => {
    assert.equal(hasRichMarkdown('驱动太旧了 更新一下就好', markdownApi), false)
    assert.equal(hasRichMarkdown('好 我看看', markdownApi), false)
    assert.equal(hasRichMarkdown('第一行\n第二行\n\n第二段', markdownApi), false)
    assert.equal(hasRichMarkdown('版本 1.2.3 修了，见 example.com', markdownApi), false)
    assert.equal(hasRichMarkdown('   ', markdownApi), false)
    assert.equal(hasRichMarkdown('', markdownApi), false)
    assert.equal(usesMarkdown('纯文本', markdownApi.parse), false)
  })

  it('detects every rich markdown and HTML element via exact AST parsing', () => {
    const cases = [
      '```\nnpm i\n```',
      '~~~\nnpm i\n~~~',
      '    indentedCode()',
      '# 标题\n正文',
      '- 一\n- 二',
      '1. 先装依赖\n2. 再跑构建',
      '> 引用一句',
      '| a | b |\n| - | - |\n| 1 | 2 |',
      '---',
      '跑一下 `npm run build`',
      '这是 **重点**',
      '这是 __重点__',
      '这是 *斜体*',
      '这是 ~~删除线~~',
      '这是 <u>下划线</u>',
      '见 [文档](https://a.b/c)',
      '![图](https://a.b/c.png)',
      '<at type="user" id="ou_1">张三</at> 看看',
    ]
    for (const text of cases) {
      assert.equal(hasRichMarkdown(text, markdownApi), true, `should be rich markdown: ${JSON.stringify(text)}`)
    }
  })

  it('does not mistake ordinary punctuation for markdown', () => {
    assert.equal(hasRichMarkdown('他说不是 - 而是', markdownApi), false)
    assert.equal(hasRichMarkdown('5 * 3 = 15', markdownApi), false)
    assert.equal(hasRichMarkdown('答案：a.b-c', markdownApi), false)
    assert.equal(hasRichMarkdown('第一个 1. 这样的行中间不算列表', markdownApi), false)
    assert.equal(hasRichMarkdown('范围是 10~20 之间', markdownApi), false)
    assert.equal(hasRichMarkdown('变量 foo_bar_baz 没问题', markdownApi), false)
  })

  it('inspects Satori element trees purely in hasRichElements and hasCodeOrTable', () => {
    assert.equal(hasRichElements([h('p', h.text('hello'), h('br'), h.text('world'))]), false)
    assert.equal(hasRichElements([h('p', h('b', 'bold'))]), true)
    assert.equal(hasRichElements([h('p', h('at', { type: 'user', id: 'u1', name: '甲' }))]), true)
    assert.equal(hasCodeOrTable(markdownApi.parse('```\nnpm i\n```').elements), true)
    assert.equal(hasCodeOrTable(markdownApi.parse('~~~\nnpm i\n~~~').elements), true)
    assert.equal(hasCodeOrTable(markdownApi.parse('| a | b |\n| - | - |\n| 1 | 2 |').elements), true)
    assert.equal(hasCodeOrTable(markdownApi.parse('不是表格 | 只是竖线 | 而已').elements), false)
    assert.equal(hasCodeOrTable(markdownApi.parse('行内 `code` 不算代码块').elements), false)
  })
})

describe('tooLongMessage', () => {
  it('names the length, the limit and the two ways to publish it', () => {
    const message = tooLongMessage(187, 120)
    assert.match(message, /187 个字/)
    assert.match(message, /超过 120 字/)
    assert.match(message, /没有发出/)
    assert.match(message, /markdown/)
    assert.match(message, /typ2img/)
    assert.match(message, /im_send_file/)
  })
})
