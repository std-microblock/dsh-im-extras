/**
 * The panel's data access and formatting. Every call is same-origin against the routes of `../protocol.ts`, which sit
 * on the harness's authenticated `/api` channel.
 *
 * @module dsh-im-panel/client/api
 */

import {
  CHRONICLE_PATH, PANEL_PATH, PROMPTS_PATH, TAB_PATH, type ImPanelChroniclePage, type ImPanelCommand,
  type ImPanelPromptsCommand, type ImPanelPromptsState, type ImPanelQuery, type ImPanelResult, type ImPanelState,
} from '../protocol.ts'

/** A read or write the page could not complete. */
export class ApiError extends Error {}

function failureOf(text: string): string {
  try {
    const parsed = JSON.parse(text) as { text?: unknown }
    return typeof parsed.text === 'string' ? parsed.text : text
  } catch {
    return text
  }
}

/**
 * Read one JSON answer, keeping the API's own message on a failure.
 * @param response - the response to read.
 * @throws {ApiError} when the carrier refused the call or the body is not JSON.
 */
export async function bodyOf<T>(response: Response): Promise<T> {
  const text = await response.text()
  if (!response.ok) {
    const described = text.trim()
    throw new ApiError(described === ''
      ? `请求失败（HTTP ${String(response.status)}）`
      : described.startsWith('{') ? failureOf(described) : `请求失败（HTTP ${String(response.status)}）：${described}`)
  }
  try {
    return JSON.parse(text) as T
  } catch {
    throw new ApiError('面板 API 没有返回 JSON：这个部署可能没有挂上 dsh-im-panel')
  }
}

/**
 * A query string.
 * @param query - values; `undefined` is dropped.
 */
export function queryString(query: ImPanelQuery | undefined): string {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined) params.set(key, String(value))
  }
  const text = params.toString()
  return text === '' ? '' : `&${text}`
}

/** Read one snapshot. */
export async function readState(signal?: AbortSignal): Promise<ImPanelState> {
  return await bodyOf<ImPanelState>(await fetch(PANEL_PATH, { signal, headers: { accept: 'application/json' } }))
}

/** Run one built-in command. */
export async function send(command: ImPanelCommand): Promise<ImPanelResult> {
  return await bodyOf<ImPanelResult>(await fetch(PANEL_PATH, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(command),
  }))
}

/** Read one page of the chronicle. */
export async function readChronicle(query: ImPanelQuery, signal?: AbortSignal): Promise<ImPanelChroniclePage> {
  return await bodyOf<ImPanelChroniclePage>(await fetch(`${CHRONICLE_PATH}?${queryString(query).slice(1)}`, {
    signal, headers: { accept: 'application/json' },
  }))
}

/** Read system & dispatch prompt configuration. */
export async function readPrompts(signal?: AbortSignal): Promise<ImPanelPromptsState> {
  return await bodyOf<ImPanelPromptsState>(await fetch(PROMPTS_PATH, {
    signal, headers: { accept: 'application/json' },
  }))
}

/** Save or reset system / dispatch prompt settings. */
export async function sendPromptCommand(
  command: ImPanelPromptsCommand,
): Promise<ImPanelResult & { state?: ImPanelPromptsState }> {
  return await bodyOf<ImPanelResult & { state?: ImPanelPromptsState }>(await fetch(PROMPTS_PATH, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(command),
  }))
}

/**
 * The URL of one extension tab's route.
 * @param id - the tab id.
 * @param path - the sub path.
 * @param query - extra parameters.
 */
export function tabUrl(id: string, path = '', query?: ImPanelQuery): string {
  return `${TAB_PATH}?id=${encodeURIComponent(id)}${path === '' ? '' : `&path=${encodeURIComponent(path)}`}${queryString(query)}`
}

const pad = (value: number): string => String(value).padStart(2, '0')

/** A moment as the page writes it. */
export function formatTime(at: number, full = true): string {
  const date = new Date(at)
  const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  return full ? `${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${clock}` : clock
}

/** How long ago a moment was. */
export function ago(at: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - at) / 1000))
  if (seconds < 60) return '刚刚'
  if (seconds < 3600) return `${String(Math.round(seconds / 60))} 分钟前`
  if (seconds < 86_400) return `${String(Math.round(seconds / 3600))} 小时前`
  return `${String(Math.round(seconds / 86_400))} 天前`
}

/** The message of a thrown value. */
export function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Compactly format a tab badge count so four-digit counts never bloat the navigation bar. */
export function formatCount(count: number): string {
  if (count >= 10_000) return `${(count / 1000).toFixed(0)}k`
  if (count >= 1000) return `${(count / 1000).toFixed(1)}k`
  return String(count)
}

/** Shorten a long hex/uuid identifier (`prefix:A1B2C3…DEF90`) while keeping it recognizable. */
export function shortId(value: string, head = 6, tail = 4): string {
  if (value.length <= head + tail + 3) return value
  return `${value.slice(0, head)}…${value.slice(-tail)}`
}

/**
 * Human-readable short form of a global chat key (`bot|chat`), preferring its known name.
 * For unnamed chats such as `qq:100000001|group:A1B2C3D4...DEF90`, strips the bot prefix and shortens the long id.
 */
export function shortChat(chat: string, name?: string): string {
  if (name !== undefined && name.trim() !== '') return name.trim()
  const bar = chat.indexOf('|')
  const local = bar === -1 ? chat : chat.slice(bar + 1)
  const colon = local.indexOf(':')
  if (colon !== -1 && colon < 12) {
    const prefix = local.slice(0, colon + 1)
    const rest = local.slice(colon + 1)
    return rest.length > 14 ? `${prefix}${shortId(rest, 6, 4)}` : local
  }
  return local.length > 18 ? shortId(local, 8, 5) : local
}

/** Copy plain text to the clipboard without throwing if unavailable. */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    return false
  }
}
