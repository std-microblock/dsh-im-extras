/**
 * The handle of a self-notify link: 16 random bytes printed as 22-character base64url.
 *
 * @module dsh-im-self-notify/handle
 */

import { randomBytes } from 'node:crypto'

const HANDLE_BYTES = 16
const HANDLE_CHARS = 22

export function newHandle(): string {
  return randomBytes(HANDLE_BYTES).toString('base64url')
}

export function isHandle(value: string): boolean {
  return value.length === HANDLE_CHARS && /^[A-Za-z0-9_-]+$/.test(value)
}
