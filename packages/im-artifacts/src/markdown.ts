/**
 * A compact Markdown renderer for artifact previews.
 *
 * Artifacts are read by people in a browser, so a `.md` file has to arrive as
 * HTML. The renderer covers what a report actually uses — headings, paragraphs,
 * emphasis, inline and fenced code, lists, quotes, rules, links, images, and
 * tables — and escapes everything else, so the preview cannot inject markup.
 *
 * @module dsh-im-artifacts/markdown
 */

/**
 * Escape text for HTML.
 * @param text - raw text.
 * @returns the escaped text.
 */
function escape(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/**
 * Render inline spans: code, links, images, bold, italic.
 * @param text - raw inline text.
 * @returns the escaped HTML.
 */
function inline(text: string): string {
  const codes: string[] = []
  let out = text.replace(/`([^`]+)`/g, (_match, code: string) => {
    codes.push(`<code>${escape(code)}</code>`)
    return `\u0000${String(codes.length - 1)}\u0000`
  })
  out = escape(out)
    .replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_match, alt: string, src: string) => `<img src="${src}" alt="${alt}">`)
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_match, label: string, href: string) => `<a href="${href}">${label}</a>`)
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*]+)\*/g, '$1<em>$2</em>')
  return out.replace(/\u0000(\d+)\u0000/g, (_match, index: string) => codes[Number(index)] ?? '')
}

/**
 * Render a Markdown document.
 * @param source - the document text.
 * @returns an HTML fragment.
 */
export function markdown(source: string): string {
  const lines = source.replace(/\r\n?/g, '\n').split('\n')
  const out: string[] = []
  let index = 0
  const flushParagraph = (paragraph: string[]): void => {
    if (paragraph.length > 0) out.push(`<p>${inline(paragraph.join(' '))}</p>`)
    paragraph.length = 0
  }
  const paragraph: string[] = []

  while (index < lines.length) {
    const line = lines[index] as string
    const fence = /^\s*```(\w*)\s*$/.exec(line)
    if (fence !== null) {
      flushParagraph(paragraph)
      const language = fence[1] ?? ''
      const body: string[] = []
      index += 1
      while (index < lines.length && !/^\s*```\s*$/.test(lines[index] as string)) {
        body.push(lines[index] as string)
        index += 1
      }
      index += 1
      out.push(`<pre><code${language === '' ? '' : ` class="language-${language}"`}>${escape(body.join('\n'))}</code></pre>`)
      continue
    }
    if (/^\s*$/.test(line)) {
      flushParagraph(paragraph)
      index += 1
      continue
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line)
    if (heading !== null) {
      flushParagraph(paragraph)
      const level = (heading[1] as string).length
      out.push(`<h${String(level)}>${inline(heading[2] as string)}</h${String(level)}>`)
      index += 1
      continue
    }
    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
      flushParagraph(paragraph)
      out.push('<hr>')
      index += 1
      continue
    }
    if (/^\s*>/.test(line)) {
      flushParagraph(paragraph)
      const quoted: string[] = []
      while (index < lines.length && /^\s*>/.test(lines[index] as string)) {
        quoted.push((lines[index] as string).replace(/^\s*>\s?/, ''))
        index += 1
      }
      out.push(`<blockquote>${markdown(quoted.join('\n'))}</blockquote>`)
      continue
    }
    if (/^\s*([-*+]|\d+\.)\s+/.test(line)) {
      flushParagraph(paragraph)
      const ordered = /^\s*\d+\./.test(line)
      const items: string[] = []
      while (index < lines.length && /^\s*([-*+]|\d+\.)\s+/.test(lines[index] as string)) {
        items.push(`<li>${inline((lines[index] as string).replace(/^\s*([-*+]|\d+\.)\s+/, ''))}</li>`)
        index += 1
      }
      out.push(`<${ordered ? 'ol' : 'ul'}>${items.join('')}</${ordered ? 'ol' : 'ul'}>`)
      continue
    }
    if (/^\s*\|.*\|\s*$/.test(line) && /^\s*\|[\s|:-]*-[\s|:-]*\|\s*$/.test(lines[index + 1] ?? '')) {
      flushParagraph(paragraph)
      const cells = (row: string): string[] => row.trim().replace(/^\||\|$/g, '').split('|').map(cell => cell.trim())
      const head = cells(line).map(cell => `<th>${inline(cell)}</th>`).join('')
      index += 2
      const rows: string[] = []
      while (index < lines.length && /^\s*\|.*\|\s*$/.test(lines[index] as string)) {
        rows.push(`<tr>${cells(lines[index] as string).map(cell => `<td>${inline(cell)}</td>`).join('')}</tr>`)
        index += 1
      }
      out.push(`<table><thead><tr>${head}</tr></thead><tbody>${rows.join('')}</tbody></table>`)
      continue
    }
    paragraph.push(line.trim())
    index += 1
  }
  flushParagraph(paragraph)
  return out.join('\n')
}
