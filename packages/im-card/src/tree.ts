/**
 * From a rendered card tree to platform-neutral elements.
 *
 * The runtime emits `{ t, a, c }` nodes; a card's root is `<message>` (or any flow content, which is wrapped in one).
 * The tree is validated with the vocabulary's own `normalize`, so an unknown element or a misplaced block reaches the
 * card author as one readable error instead of a refused publication.
 *
 * @module dsh-im-card/tree
 */
import { h, normalize, type Element } from '@deepseek-ai/cordis-plugin-im-core'
import type { CardNode } from './engine.ts'

/** A tree that is not valid card content. */
export class CardTreeError extends Error {
  override readonly name = 'CardTreeError'
}

/** Build one element from one node (attributes are JSON values; `text` keeps its content). */
function elementOf(node: CardNode): Element {
  if (node.t === 'text') return h.text(String(node.a.content ?? ''))
  const children = node.c.map(elementOf)
  // `h` accepts any tag at runtime; the vocabulary check happens in `normalize` below.
  const make = h as unknown as (tag: string, attrs: Record<string, unknown>, ...kids: Element[]) => Element
  return make(node.t, { ...node.a }, ...children)
}

/** Reserved token id assigned by the VM renderer to action buttons that have no `onClick` handler. */
export const INERT_BUTTON_TOKEN = 'inert'

/** Whether an element `id` refers to an inert (handler-less) action button, before or after prefixing. */
function isInertButtonId(id: unknown): boolean {
  if (typeof id !== 'string' || id === '') return true
  return id === INERT_BUTTON_TOKEN || /^dsh:card:[^:]+:inert$/.test(id)
}

/** Reject enabled action/submit buttons without a click handler so broken cards fail fast before publishing. */
function assertInteractiveButtons(nodes: readonly CardNode[]): void {
  for (const node of nodes) {
    if (
      node.t === 'button'
      && (node.a.type === 'action' || node.a.type === 'submit')
      && node.a.disabled !== true
      && isInertButtonId(node.a.id)
    ) {
      const label = textOf(node.c)
      const shown = label ? ` ${JSON.stringify(label)}` : ''
      throw new CardTreeError(
        `invalid card content: interactive <button>${shown} has no onClick handler — `
        + 'add onClick={...} (call agent.send(...) if clicks should notify you), use <PromptButton>/<PromptChoices>, '
        + 'or set disabled={true} for a non-interactive label',
      )
    }
    assertInteractiveButtons(node.c)
  }
}

/**
 * The elements of one rendered card.
 * @param tree - root nodes the runtime produced.
 * @param options - `allowInertEnabled`: permit enabled handler-less buttons (for reviving legacy stored cards).
 * @returns the children of the card's `<message>` root: what the card contributes to a message.
 * @throws CardTreeError when the tree is not valid message content.
 */
export function cardElements(tree: CardNode[], options?: { allowInertEnabled?: boolean }): Element[] {
  const roots = tree.length === 1 && tree[0]!.t === 'message' ? tree[0]!.c : tree
  if (options?.allowInertEnabled !== true) assertInteractiveButtons(roots)
  const elements = roots.map(elementOf)
  try {
    normalize(h('message', ...elements))
  } catch (error) {
    throw new CardTreeError(`invalid card content: ${error instanceof Error ? error.message : String(error)}`)
  }
  return elements
}

/**
 * The plain text a card stands for when it cannot render (a summary of its visible text).
 * @param tree - root nodes.
 * @returns the concatenated text content.
 */
export function textOf(tree: CardNode[]): string {
  const out: string[] = []
  const walk = (node: CardNode): void => {
    if (node.t === 'text') out.push(String(node.a.content ?? ''))
    else node.c.forEach(walk)
  }
  tree.forEach(walk)
  return out.join('').trim()
}
