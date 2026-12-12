/**
 * OAuth 2.0 metadata discovery, Dynamic Client Registration (RFC 7591),
 * Device Authorization Grant (RFC 8628), and Refresh Token exchange for Feishu Project.
 *
 * @module dsh-feishu-project-auth/oauth
 */
import { normalizeHost } from './config.ts'

/** Fetch function type (injectable for unit tests). */
export type FetchLike = typeof fetch

/** Discovered OAuth authorization server endpoints for one Feishu Project host. */
export interface OAuthMetadata {
  readonly issuer: string
  readonly authorizationEndpoint: string
  readonly registrationEndpoint: string
  readonly tokenEndpoint: string
  readonly deviceAuthorizationEndpoint: string
}

/** Device Authorization response values needed for user verification and polling. */
export interface DeviceAuthorization {
  readonly deviceCode: string
  readonly userCode: string
  readonly verificationUrl: string
  readonly expiresIn: number
  readonly intervalSeconds: number
}

/** Successful OAuth token response. */
export interface OAuthTokenSet {
  readonly accessToken: string
  readonly refreshToken?: string
  readonly expiresIn: number
  readonly scope?: string
  readonly tokenType?: string
}

/** Result of one Device Code token poll attempt. */
export type DevicePollResult =
  | { kind: 'pending' }
  | { kind: 'slow_down' }
  | { kind: 'token'; token: OAuthTokenSet }
  | { kind: 'expired'; message: string }
  | { kind: 'denied'; message: string }
  | { kind: 'error'; code?: string; message: string }

/** Result of a refresh_token exchange. */
export type RefreshTokenResult =
  | { kind: 'token'; token: OAuthTokenSet }
  | { kind: 'rejected'; code?: string; message: string }
  | { kind: 'transient'; message: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function asPositiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

/**
 * Feishu Project endpoints sometimes wrap JSON responses in `{ code, msg, data }`.
 * Unwrap `.data` when it is an object, and preserve outer `error` / `code` metadata.
 */
function unwrapEnvelope(raw: unknown): {
  body: Record<string, unknown>
  code?: number
  outerError?: string
  outerMsg?: string
} {
  if (!isRecord(raw)) return { body: {} }
  const code = typeof raw.code === 'number' ? raw.code : undefined
  const outerError = asString(raw.error)
  const outerMsg = asString(raw.error_description) ?? asString(raw.msg) ?? asString(raw.message)
  const body = isRecord(raw.data) ? raw.data : raw
  return {
    body,
    ...code === undefined ? {} : { code },
    ...outerError === undefined ? {} : { outerError },
    ...outerMsg === undefined ? {} : { outerMsg },
  }
}

async function readJsonSafe(response: Response): Promise<unknown> {
  const text = await response.text()
  if (!text.trim()) return {}
  try {
    return JSON.parse(text) as unknown
  } catch {
    return { msg: text.slice(0, 300) }
  }
}

/** Fetch OAuth 2.0 server metadata from `https://<host>/.well-known/oauth-authorization-server`. */
export async function discoverOAuth(
  host: string,
  fetchImpl: FetchLike = globalThis.fetch,
  signal?: AbortSignal,
): Promise<OAuthMetadata> {
  const normalized = normalizeHost(host)
  const url = `https://${normalized}/.well-known/oauth-authorization-server`
  const response = await fetchImpl(url, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    ...signal === undefined ? {} : { signal },
  })
  const raw = await readJsonSafe(response)
  const { body, code, outerError, outerMsg } = unwrapEnvelope(raw)
  if (!response.ok || (code !== undefined && code !== 0 && body.token_endpoint === undefined)) {
    throw new Error(outerMsg ?? outerError ?? `OAuth discovery failed (${response.status})`)
  }
  const issuer = asString(body.issuer) ?? `https://${normalized}`
  const registrationEndpoint = asString(body.registration_endpoint)
  const tokenEndpoint = asString(body.token_endpoint)
  const deviceAuthorizationEndpoint = asString(body.device_authorization_endpoint)
  const authorizationEndpoint = asString(body.authorization_endpoint) ?? `https://${normalized}/b/auth/mcp`
  if (!registrationEndpoint || !tokenEndpoint || !deviceAuthorizationEndpoint) {
    throw new Error('OAuth metadata missing registration_endpoint, token_endpoint, or device_authorization_endpoint')
  }
  return {
    issuer,
    authorizationEndpoint,
    registrationEndpoint,
    tokenEndpoint,
    deviceAuthorizationEndpoint,
  }
}

/** Dynamically register a public OAuth client supporting device_code + refresh_token grants. */
export async function registerClient(
  metadata: OAuthMetadata,
  fetchImpl: FetchLike = globalThis.fetch,
  signal?: AbortSignal,
  clientName = 'dsh-feishu-project-auth',
): Promise<string> {
  const response = await fetchImpl(metadata.registrationEndpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      client_name: clientName.trim() || 'dsh-feishu-project-auth',
      grant_types: ['urn:ietf:params:oauth:grant-type:device_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }),
    ...signal === undefined ? {} : { signal },
  })
  const raw = await readJsonSafe(response)
  const { body, code, outerError, outerMsg } = unwrapEnvelope(raw)
  if (!response.ok || (code !== undefined && code !== 0 && body.client_id === undefined)) {
    throw new Error(outerMsg ?? outerError ?? `OAuth client registration failed (${response.status})`)
  }
  const clientId = asString(body.client_id)
  if (!clientId) throw new Error('OAuth client registration returned no client_id')
  return clientId
}

/**
 * Normalize Feishu Project verification URL to match `larksuite/meegle-cli`:
 * rewrite `user_code` parameter to `usercode` and append `channel=meegle-cli`.
 */
export function formatVerificationUrl(
  metadata: OAuthMetadata,
  rawVerificationUriComplete: string | undefined,
  rawVerificationUri: string | undefined,
  userCode: string,
): string {
  const base = rawVerificationUriComplete ?? rawVerificationUri ?? metadata.authorizationEndpoint
  const url = new URL(base)
  const existingUserCode = url.searchParams.get('user_code')
  if (existingUserCode !== null) url.searchParams.delete('user_code')
  const code = userCode || existingUserCode || url.searchParams.get('usercode') || ''
  if (code) url.searchParams.set('usercode', code)
  url.searchParams.set('channel', 'meegle-cli')
  return url.toString()
}

/** Start an RFC 8628 Device Authorization flow for one dynamically registered client. */
export async function startDeviceCode(
  metadata: OAuthMetadata,
  clientId: string,
  fetchImpl: FetchLike = globalThis.fetch,
  signal?: AbortSignal,
): Promise<DeviceAuthorization> {
  const form = new URLSearchParams({
    client_id: clientId,
    scope: 'offline_access',
  })
  const response = await fetchImpl(metadata.deviceAuthorizationEndpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: form.toString(),
    ...signal === undefined ? {} : { signal },
  })
  const raw = await readJsonSafe(response)
  const { body, code, outerError, outerMsg } = unwrapEnvelope(raw)
  const bodyError = asString(body.error) ?? outerError
  if (!response.ok || (code !== undefined && code !== 0 && body.device_code === undefined) || bodyError !== undefined) {
    throw new Error(asString(body.error_description) ?? outerMsg ?? bodyError ?? `Device code request failed (${response.status})`)
  }
  const deviceCode = asString(body.device_code)
  const userCode = asString(body.user_code) ?? ''
  if (!deviceCode) throw new Error('Device code response returned no device_code')
  const verificationUrl = formatVerificationUrl(
    metadata,
    asString(body.verification_uri_complete),
    asString(body.verification_uri),
    userCode,
  )
  return {
    deviceCode,
    userCode,
    verificationUrl,
    expiresIn: asPositiveNumber(body.expires_in) ?? 600,
    intervalSeconds: asPositiveNumber(body.interval) ?? 5,
  }
}

/** Poll the token endpoint once for a pending Device Code flow. */
export async function pollDeviceCodeOnce(
  metadata: OAuthMetadata,
  clientId: string,
  deviceCode: string,
  fetchImpl: FetchLike = globalThis.fetch,
  signal?: AbortSignal,
): Promise<DevicePollResult> {
  const form = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    device_code: deviceCode,
    client_id: clientId,
  })
  const response = await fetchImpl(metadata.tokenEndpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: form.toString(),
    ...signal === undefined ? {} : { signal },
  })
  const raw = await readJsonSafe(response)
  const { body, code, outerError, outerMsg } = unwrapEnvelope(raw)
  const errorCode = asString(body.error) ?? outerError
  const message = asString(body.error_description) ?? outerMsg

  if (errorCode === 'authorization_pending') return { kind: 'pending' }
  if (errorCode === 'slow_down') return { kind: 'slow_down' }
  if (errorCode === 'expired_token') return { kind: 'expired', message: message ?? '授权链接已过期，请重新发起登录' }
  if (errorCode === 'access_denied') return { kind: 'denied', message: message ?? '您已取消飞书项目授权' }
  if (errorCode !== undefined) {
    return { kind: 'error', code: errorCode, message: message ?? errorCode }
  }

  const accessToken = asString(body.access_token)
  if (accessToken !== undefined) {
    const refreshToken = asString(body.refresh_token)
    const scope = asString(body.scope)
    const tokenType = asString(body.token_type)
    return {
      kind: 'token',
      token: {
        accessToken,
        ...refreshToken === undefined ? {} : { refreshToken },
        expiresIn: asPositiveNumber(body.expires_in) ?? 7200,
        ...scope === undefined ? {} : { scope },
        ...tokenType === undefined ? {} : { tokenType },
      },
    }
  }

  if (!response.ok || (code !== undefined && code !== 0)) {
    return { kind: 'error', message: message ?? `Token poll failed (${response.status})` }
  }
  return { kind: 'pending' }
}

const REJECTED_TOKEN_ERRORS = new Set([
  'invalid_grant',
  'invalid_token',
  'invalid_client',
  'unauthorized_client',
  'access_denied',
])

/** Exchange a stored `refresh_token` for a fresh access token, distinguishing hard rejection from transient faults. */
export async function refreshAccessToken(
  metadata: OAuthMetadata,
  clientId: string,
  refreshToken: string,
  fetchImpl: FetchLike = globalThis.fetch,
  signal?: AbortSignal,
): Promise<RefreshTokenResult> {
  const form = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: clientId,
  })
  let response: Response
  try {
    response = await fetchImpl(metadata.tokenEndpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: form.toString(),
      ...signal === undefined ? {} : { signal },
    })
  } catch (error) {
    return { kind: 'transient', message: error instanceof Error ? error.message : String(error) }
  }

  const raw = await readJsonSafe(response)
  const { body, code, outerError, outerMsg } = unwrapEnvelope(raw)
  const accessToken = asString(body.access_token)
  if (accessToken !== undefined) {
    const nextRefresh = asString(body.refresh_token) ?? refreshToken
    const scope = asString(body.scope)
    const tokenType = asString(body.token_type)
    return {
      kind: 'token',
      token: {
        accessToken,
        refreshToken: nextRefresh,
        expiresIn: asPositiveNumber(body.expires_in) ?? 7200,
        ...scope === undefined ? {} : { scope },
        ...tokenType === undefined ? {} : { tokenType },
      },
    }
  }

  if (response.status >= 500 || response.status === 429) {
    return { kind: 'transient', message: outerMsg ?? `HTTP ${response.status}` }
  }

  const errorCode = asString(body.error) ?? outerError
  const message = asString(body.error_description) ?? outerMsg ?? errorCode ?? `HTTP ${response.status}`
  if ((errorCode !== undefined && REJECTED_TOKEN_ERRORS.has(errorCode))
    || response.status === 400
    || response.status === 401
    || response.status === 403
    || (code !== undefined && code !== 0)) {
    return {
      kind: 'rejected',
      ...errorCode === undefined ? {} : { code: errorCode },
      message,
    }
  }
  return { kind: 'transient', message }
}
