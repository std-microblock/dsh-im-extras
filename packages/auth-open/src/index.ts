/**
 * Admit every request the carrier's source policy lets through as this
 * deployment's owner.
 *
 * Designed for deployments reachable only through a trusted loopback listener or
 * reverse proxy (e.g. Caddy / Nginx basic auth) in front of the harness. A
 * launch token and per-browser Cookie on top of that proxy add no new security
 * boundary and break surfaces that have no browser cookie of their own — such as
 * read-only session pages served by `dsh-im-session-pages` forwarding
 * `/api/remote.mux` upgrades.
 *
 * Registered as an authentication provider, this row answers every request that
 * reaches it with one owner Peer. Connection's Host/Origin trust fence still runs
 * before any provider, so a DNS-rebound or cross-site request is still refused
 * with 403.
 *
 * @module dsh-auth-open
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'

/** Plugin identity. */
export const name = 'auth-open'

/** Services this plugin needs: the Peer factory and the credential registry. */
export const inject = ['connection', 'connection.authentication']

/**
 * Register the open provider.
 * @param ctx - plugin context owning the registration and the shared Peer.
 */
export function apply(ctx: Context): void {
  const peer = ctx.connection.createPeer({ principal: { kind: 'owner' } })
  ctx.connection.authentication.register({ authenticate: () => peer })
}
