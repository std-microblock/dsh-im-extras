/**
 * Shared JSON payload types for the `artifacts` tab in `dsh-im-panel`. Types only.
 *
 * @module dsh-im-artifacts/panel-types
 */

export interface ArtifactsRuntime {
  readonly publicRoot: string
  readonly baseUrl: string
  readonly prefix: string
  readonly mountedOnPages: boolean
  readonly standalonePort?: number
  readonly pages?: {
    readonly host: string
    readonly guiPort: number
    readonly pagePort: number
    readonly baseUrl: string
    readonly linkReplies: boolean
  }
}

export interface ArtifactEntry {
  readonly name: string
  readonly directory: boolean
  readonly size: number
  readonly modifiedAt: number
  readonly url: string
}

export interface ArtifactListing {
  readonly path: string
  readonly parent?: string
  readonly entries: readonly ArtifactEntry[]
}
