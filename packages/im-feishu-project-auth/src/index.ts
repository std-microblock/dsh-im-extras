/**
 * `dsh-im-feishu-project-auth`: Feishu Project (`meegle`) OAuth Device Code capability provider.
 *
 * @module dsh-im-feishu-project-auth
 */
import { Service, type Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-im-core'
import type {} from '@deepseek-ai/dsh-im'
import type {} from '@deepseek-ai/dsh-storage-domain'
import { Config, normalizeHost, type FeishuProjectAuthConfig } from './config.ts'
import { CAPABILITY_ID } from './dm.ts'
import {
  feishuProjectAuthDomain, scopedUserKey, type DmLoginCardRecord,
  type FeishuProjectAuthDomain, type FeishuProjectCredential, type OAuthClientRecord,
} from './domain.ts'
import {
  discoverOAuth, formatVerificationUrl, pollDeviceCodeOnce, refreshAccessToken, registerClient,
  startDeviceCode, type DeviceAuthorization, type DevicePollResult, type FetchLike,
  type OAuthMetadata, type OAuthTokenSet, type RefreshTokenResult,
} from './oauth.ts'
import { FeishuProjectAuthHost, type FeishuProjectHostOptions } from './provider.ts'
import type { CapabilityProvider } from './types.ts'

export * from './types.ts'
export { Config, normalizeHost, type FeishuProjectAuthConfig } from './config.ts'
export { CAPABILITY_ID, CLEAR_BUTTON_PREFIX, RETRY_BUTTON_PREFIX } from './dm.ts'
export {
  feishuProjectAuthDomain, scopedUserKey, type DmLoginCardRecord,
  type FeishuProjectAuthDomain, type FeishuProjectCredential, type OAuthClientRecord,
} from './domain.ts'
export {
  discoverOAuth, formatVerificationUrl, pollDeviceCodeOnce, refreshAccessToken, registerClient,
  startDeviceCode, type DeviceAuthorization, type DevicePollResult, type FetchLike,
  type OAuthMetadata, type OAuthTokenSet, type RefreshTokenResult,
} from './oauth.ts'
export { FeishuProjectAuthHost, type FeishuProjectHostOptions } from './provider.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Feishu Project capability provider service. */
    feishuProjectAuth: FeishuProjectAuthService
  }
}

export const name = 'im-feishu-project-auth'

/** Cordis service plugin mounting the `feishu-project` capability provider onto `ctx.imAuth`. */
export class FeishuProjectAuthService extends Service {
  static inject = ['satori', 'im', 'storageDomain']
  static Config = Config

  readonly hostService: FeishuProjectAuthHost

  constructor(ctx: Context, readonly config: FeishuProjectAuthConfig) {
    super(ctx, 'feishuProjectAuth')
    this.hostService = new FeishuProjectAuthHost(ctx, config)
  }

  /** Exposed capability provider definition (`id: 'feishu-project'`). */
  get provider(): CapabilityProvider {
    return this.hostService.provider
  }

  async* [Service.init](): AsyncGenerator<() => Promise<void>, void> {
    await this.hostService.open()
    yield async () => { await this.hostService.dispose() }
  }
}

export default FeishuProjectAuthService
