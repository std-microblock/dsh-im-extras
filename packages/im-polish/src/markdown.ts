/**
 * Exact GFM Markdown AST inspection for `dsh-im-polish`, powered by `ctx.im.markdown.parse`.
 *
 * A send tool publishes text through `ctx.im.sendMarkdown`, where the IM host picks the cheapest platform mode that
 * renders the parsed Satori element tree. Plain paragraphs (`<p>`, `<text>`, `<br>`) render natively as a single plain
 * text bubble, whereas any richer element (`<b>`, `<i>`, `<s>`, `<u>`, `<code>`, `<pre>`, `<a>`, `<img>`, `<h1>`..`<h6>`,
 * `<ul>`, `<ol>`, `<li>`, `<blockquote>`, `<table>`, `<hr>`, `<details>`, `<span>`, `<small>`, `<at>`, `<emoji>`,
 * `<channel>`, etc.) activates rich/markdown rendering.
 *
 * This distinction powers three polish guards without fragile regex heuristics:
 * 1. The plain-text bubble length guard (`limits.maxTextChars`): refuses long plain text bubbles while letting real
 *    markdown documents through.
 * 2. Code/table skip: skips LLM wording polish when the parsed AST contains `<pre>` or `<table>`.
 * 3. Plain-text rich-element guard: rejects any LLM rewrite that introduces rich elements into an originally plain draft.
 *
 * @module dsh-im-polish/markdown
 */
import type { Element } from '@deepseek-ai/cordis-plugin-im-core'
import type { ImMarkdownApi, ImParsedMarkdown } from '@deepseek-ai/dsh-im'

const PLAIN_ELEMENT_TAGS: ReadonlySet<string> = new Set(['p', 'text', 'br'])
const CODE_OR_TABLE_TAGS: ReadonlySet<string> = new Set(['pre', 'table'])

/** Either `ctx.im.markdown` or a plain parse function returning parsed elements (useful in unit tests). */
export type MarkdownParser =
  | Pick<ImMarkdownApi, 'parse'>
  | ((source: string) => ImParsedMarkdown | readonly Element[])

/**
 * Whether a parsed Satori element tree contains any element other than `'p'`, `'text'`, or `'br'`.
 * @param elements - parsed block or inline Satori elements.
 * @returns `true` iff any element in the tree is not `'p'`, `'text'`, or `'br'`.
 */
export function hasRichElements(elements: readonly Element[]): boolean {
  for (const el of elements) {
    if (!PLAIN_ELEMENT_TAGS.has(el.type)) return true
    if (el.children.length > 0 && hasRichElements(el.children)) return true
  }
  return false
}

/**
 * Whether a parsed Satori element tree contains any `<pre>` code block or `<table>`.
 * @param elements - parsed block or inline Satori elements.
 * @returns `true` iff any node in the tree is `'pre'` or `'table'`.
 */
export function hasCodeOrTable(elements: readonly Element[]): boolean {
  for (const el of elements) {
    if (CODE_OR_TABLE_TAGS.has(el.type)) return true
    if (el.children.length > 0 && hasCodeOrTable(el.children)) return true
  }
  return false
}

function parseElements(source: string, parser: MarkdownParser): readonly Element[] {
  const result = typeof parser === 'function' ? parser(source) : parser.parse(source)
  return Array.isArray(result) ? result : (result as ImParsedMarkdown).elements
}

/**
 * Whether GFM markdown `source` parses into any rich Satori element beyond plain `'p'`/`'text'`/`'br'`.
 * @param source - raw GFM markdown text.
 * @param parser - `ctx.im.markdown` or a parser function returning elements.
 * @returns `true` when the text carries any rich markdown/HTML construct.
 */
export function hasRichMarkdown(source: string, parser: MarkdownParser): boolean {
  const text = String(source ?? '')
  if (text.trim() === '') return false
  return hasRichElements(parseElements(text, parser))
}

/** Alias of {@link hasRichMarkdown}. */
export const usesMarkdown = hasRichMarkdown

/**
 * The sentence the agent reads when its plain text bubble was too long to send.
 * @param length - how many characters the message carried.
 * @param limit - the configured `limits.maxTextChars`.
 * @returns the reason recorded on the dropped send.
 */
export function tooLongMessage(length: number, limit: number): string {
  return `这条 ${length} 个字，超过 ${limit} 字的纯文本上限，没有发出。超过 ${limit} 字的内容别当普通气泡发：`
    + `要么写成 markdown（标题、列表、代码块、表格、链接，平台会按 markdown 渲染），`
    + `要么用 typst 渲成图片再发（\`typ2img -e '…'\` 出 PNG，再用 im_send_file 发出去），`
    + `要么压到 ${limit} 字以内只说要紧的那句。`
}
