import assert from 'node:assert/strict'
import test from 'node:test'
import { markdown } from '../src/markdown.ts'

test('a pipe table renders with a header and body rows', () => {
  const html = markdown('# T\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n')
  assert.equal(html, '<h1>T</h1>\n'
    + '<table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>')
})

test('alignment colons and a single column still count as a separator', () => {
  const html = markdown('| left | right |\n| :--- | ---: |\n| 1 | 2 |\n')
  assert.match(html, /^<table><thead><tr><th>left<\/th><th>right<\/th><\/tr><\/thead>/u)
  assert.match(markdown('| only |\n| --- |\n| 1 |'), /<th>only<\/th>/u)
})

test('a row without a separator stays a paragraph', () => {
  assert.equal(markdown('| a | b |\n| 1 | 2 |'), '<p>| a | b | | 1 | 2 |</p>')
})

test('markup in the source is escaped, not injected', () => {
  assert.equal(markdown('<script>x</script>'), '<p>&lt;script&gt;x&lt;/script&gt;</p>')
})

test('a fenced block keeps its language and its text verbatim', () => {
  assert.equal(markdown('```sh\nls <dir>\n```'), '<pre><code class="language-sh">ls &lt;dir&gt;</code></pre>')
})
