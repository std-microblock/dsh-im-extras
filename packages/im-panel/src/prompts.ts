/**
 * Durable overrides and live inspection of global system prompt sections (`@deepseek-ai/dsh-system-prompt`) for the
 * built-in `prompts` tab of `dsh-im-panel`.
 *
 * Zero runtime dependencies: declares the `im_panel` storage domain with a plain parser matching
 * `@deepseek-ai/dsh-storage-domain`'s structural contract, and attaches to `system-prompt/assemble` whenever
 * `ctx.systemPrompt` is mounted. Both `storageDomain` and `systemPrompt` are optional, so profiles without them keep
 * working unchanged.
 *
 * @module dsh-im-panel/prompts
 */

import type { Context } from '@deepseek-ai/cordis'
import type {
  ImPanelDispatchPrompts, ImPanelPromptsCommand, ImPanelPromptsState, ImPanelResult, ImPanelSystemPrompts,
  ImPanelSystemSection,
} from './protocol.ts'

/** Section name registered by `@deepseek-ai/dsh-system-prompt` for `config.personaPrefix`. */
export const PERSONA_PREFIX_SECTION = 'deployment:persona-prefix'
/** Section name registered by `@deepseek-ai/dsh-system-prompt` for `config.personaSuffix`. */
export const PERSONA_SUFFIX_SECTION = 'deployment:persona-suffix'
/** Custom global prompt section injected by `dsh-im-panel` when the operator configures `extraPrompt`. */
export const CUSTOM_PROMPT_SECTION = 'im-panel:custom-prompt'
/** Order right before `DEPLOYMENT_PERSONA_SUFFIX` (10200). */
const CUSTOM_PROMPT_ORDER = 10150

/** Stored override record in `im_panel.prompts['system']`. */
export interface SystemPromptOverrides {
  personaPrefix?: string
  personaSuffix?: string
  extraPrompt?: string
  sectionOverrides?: Record<string, string>
  updatedAt: number
}

interface PromptSectionLike {
  name: string
  order: number
  text: string
  interpolate?: boolean
  retire?: boolean
  complete?: boolean
  replacement?: string
}

interface PromptPresentationLike {
  sections: PromptSectionLike[]
  contexts: unknown[]
  variables: Record<string, string | undefined>
}

interface SystemPromptServiceLike {
  assemble(context?: Record<string, unknown>): Promise<PromptPresentationLike>
}

interface KvTableLike<V> {
  get(key: string): V | undefined
  put(key: string, value: V): Promise<void>
  delete(key: string): Promise<boolean>
}

interface DomainLike {
  table(name: string): KvTableLike<unknown>
  close(): Promise<void>
}

interface StorageDomainLike {
  open(spec: unknown): Promise<DomainLike>
}

/** Dispatch prompt API slice read from `ctx.imDispatch` when present. */
export interface PanelDispatchPrompts {
  promptConfig?(): Promise<ImPanelDispatchPrompts>
  setPrompts?(patch: {
    main?: string | null
    worker?: string | null
    chronicleCompact?: string | null
    chronicleQuery?: string | null
    reset?: boolean
  }): Promise<ImPanelDispatchPrompts>
}

function parseOverrides(raw: unknown): SystemPromptOverrides {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('im_panel prompts record must be an object')
  }
  const obj = raw as Record<string, unknown>
  const out: SystemPromptOverrides = {
    updatedAt: typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) ? obj.updatedAt : 0,
  }
  if (typeof obj.personaPrefix === 'string') out.personaPrefix = obj.personaPrefix
  if (typeof obj.personaSuffix === 'string') out.personaSuffix = obj.personaSuffix
  if (typeof obj.extraPrompt === 'string') out.extraPrompt = obj.extraPrompt
  if (typeof obj.sectionOverrides === 'object' && obj.sectionOverrides !== null && !Array.isArray(obj.sectionOverrides)) {
    const clean: Record<string, string> = {}
    for (const [k, v] of Object.entries(obj.sectionOverrides as Record<string, unknown>)) {
      if (typeof v === 'string') clean[k] = v
    }
    if (Object.keys(clean).length > 0) out.sectionOverrides = clean
  }
  return out
}

/** Storage domain descriptor (`im_panel`, version 1, single layout). */
export const imPanelDomain = {
  name: 'im_panel',
  version: 1,
  layout: 'single' as const,
  tables: {
    prompts: { valueSchema: { parse: parseOverrides } },
  },
} as const

/** Validate `{{var}}` placeholders in an interpolated section so a typo cannot break model turns. */
function validateInterpolation(text: string, allowedVariables: ReadonlySet<string>): void {
  const validName = /^[a-z][a-z0-9_]*$/
  const groupAt = /^\{\{([^{}]*)\}\}/
  let last = 0
  for (let open = text.indexOf('{{', last); open >= 0; open = text.indexOf('{{', last)) {
    const group = groupAt.exec(text.slice(open))
    if (group === null) {
      if (text.indexOf('}}', open + 2) >= 0) {
        throw new Error(`提示词里包含格式错误的变量占位符 "${text.slice(open, open + 16)}…"（变量只能写 {{name}}）`)
      }
      last = open + 2
      continue
    }
    const name = group[1] ?? ''
    if (!validName.test(name)) {
      throw new Error(`提示词里的变量名 "{{${name}}}" 不合法（仅支持小写字母、数字与下划线）`)
    }
    if (!allowedVariables.has(name)) {
      throw new Error(`提示词里引用了未注册的变量 "{{${name}}}"（当前可用：${[...allowedVariables].sort().join(', ') || '无'}）`)
    }
    last = open + group[0].length
  }
}

interface CapturedSection {
  name: string
  order: number
  seedText: string
  interpolate: boolean
}

/** Manages runtime overrides of `dsh-system-prompt` sections and coordinates `im-dispatch` prompt edits. */
export class PanelPrompts {
  private domain: DomainLike | undefined
  private saved: SystemPromptOverrides | undefined
  private seedPrefix = ''
  private seedSuffix = ''
  private readonly seenSections = new Map<string, CapturedSection>()
  private readonly knownVariables = new Set<string>(['model'])
  private ready: Promise<void> = Promise.resolve()

  constructor(private readonly ctx: Context) {
    ctx.inject(['storageDomain' as never], (scoped) => {
      const storage = scoped.get('storageDomain' as never) as StorageDomainLike | undefined
      if (storage === undefined) return
      let closed = false
      const opening = storage.open(imPanelDomain).then((domain) => {
        if (closed) {
          void domain.close()
          return
        }
        this.domain = domain
        const table = domain.table('prompts') as KvTableLike<SystemPromptOverrides>
        this.saved = table.get('system')
        this.notifyChanged()
      }).catch((error: unknown) => {
        ctx.logger('im-panel').warn('im-panel: could not open im_panel storage domain: %s', String(error))
      })
      this.ready = opening
      scoped.effect(() => async () => {
        closed = true
        await opening.catch(() => {})
        const current = this.domain
        this.domain = undefined
        await current?.close()
      }, 'im-panel: prompts storage')
    })

    ctx.inject(['systemPrompt' as never], (scoped) => {
      scoped.on('system-prompt/assemble' as never, (async (
        assembly: PromptPresentationLike,
        _context: unknown,
        next: () => Promise<PromptPresentationLike>,
      ) => {
        const result = await next()
        return this.applyAssembly(result)
      }) as never)
    })
  }

  private applyAssembly(result: PromptPresentationLike): PromptPresentationLike {
    for (const key of Object.keys(result.variables ?? {})) {
      this.knownVariables.add(key)
    }
    for (const section of result.sections) {
      if (section.retire || section.name === CUSTOM_PROMPT_SECTION) continue
      if (section.name === PERSONA_PREFIX_SECTION) this.seedPrefix = section.text
      if (section.name === PERSONA_SUFFIX_SECTION) this.seedSuffix = section.text
      this.seenSections.set(section.name, {
        name: section.name,
        order: section.order,
        seedText: section.text,
        interpolate: section.interpolate !== false,
      })
    }
    const saved = this.saved
    if (saved === undefined) return result
    const nextSections: PromptSectionLike[] = result.sections.map((section) => {
      if (section.retire) return section
      if (section.name === PERSONA_PREFIX_SECTION && saved.personaPrefix !== undefined) {
        return { ...section, text: saved.personaPrefix }
      }
      if (section.name === PERSONA_SUFFIX_SECTION && saved.personaSuffix !== undefined) {
        return { ...section, text: saved.personaSuffix }
      }
      const override = saved.sectionOverrides?.[section.name]
      if (override !== undefined) {
        return { ...section, text: override, interpolate: false }
      }
      return section
    })
    if (saved.extraPrompt !== undefined && saved.extraPrompt.trim() !== '') {
      nextSections.push({
        name: CUSTOM_PROMPT_SECTION,
        order: CUSTOM_PROMPT_ORDER,
        text: saved.extraPrompt,
        interpolate: false,
      })
      nextSections.sort((a, b) => a.order - b.order || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    }
    return { ...result, sections: nextSections }
  }

  private notifyChanged(): void {
    try {
      ;(this.ctx as unknown as { emit(event: string): void }).emit('system-prompt/change')
    } catch { /* ignore when systemPrompt is not mounted */ }
  }

  /** Probe current registered system prompt sections without a session. */
  private async inspectSystem(): Promise<ImPanelSystemPrompts> {
    await this.ready
    const systemPrompt = this.ctx.get('systemPrompt' as never) as SystemPromptServiceLike | undefined
    if (systemPrompt === undefined) {
      return {
        available: false,
        persistent: this.domain !== undefined,
        personaPrefix: { effective: '', seed: '', saved: null },
        personaSuffix: { effective: '', seed: '', saved: null },
        extraPrompt: '',
        sectionOverrides: {},
        sections: [],
        variables: [],
      }
    }
    try {
      await systemPrompt.assemble({})
    } catch (error: unknown) {
      this.ctx.logger('im-panel').warn('im-panel: registry-only prompt assemble failed: %s', String(error))
    }
    const saved = this.saved
    const overrides = saved?.sectionOverrides ?? {}
    const sections: ImPanelSystemSection[] = [...this.seenSections.values()]
      .sort((a, b) => a.order - b.order || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      .map((entry) => {
        let effectiveText = entry.seedText
        let overridden = false
        if (entry.name === PERSONA_PREFIX_SECTION && saved?.personaPrefix !== undefined) {
          effectiveText = saved.personaPrefix
          overridden = true
        } else if (entry.name === PERSONA_SUFFIX_SECTION && saved?.personaSuffix !== undefined) {
          effectiveText = saved.personaSuffix
          overridden = true
        } else if (overrides[entry.name] !== undefined) {
          effectiveText = overrides[entry.name]!
          overridden = true
        }
        return {
          name: entry.name,
          order: entry.order,
          seedText: entry.seedText,
          effectiveText,
          overridden,
          interpolate: entry.interpolate,
        }
      })
    return {
      available: true,
      persistent: this.domain !== undefined,
      personaPrefix: {
        effective: saved?.personaPrefix ?? this.seedPrefix,
        seed: this.seedPrefix,
        saved: saved?.personaPrefix ?? null,
      },
      personaSuffix: {
        effective: saved?.personaSuffix ?? this.seedSuffix,
        seed: this.seedSuffix,
        saved: saved?.personaSuffix ?? null,
      },
      extraPrompt: saved?.extraPrompt ?? '',
      sectionOverrides: { ...overrides },
      sections,
      variables: [...this.knownVariables].sort(),
    }
  }

  /** Read the full Prompts tab payload (system prompt + dispatch prompts). */
  async read(dispatch?: PanelDispatchPrompts): Promise<ImPanelPromptsState> {
    const system = await this.inspectSystem()
    const dispatchPrompts = dispatch?.promptConfig === undefined ? undefined : await dispatch.promptConfig()
    return {
      system,
      ...dispatchPrompts === undefined ? {} : { dispatch: dispatchPrompts },
    }
  }

  /** Persist a system prompt override patch. */
  private async saveSystem(next: Partial<SystemPromptOverrides> | null): Promise<void> {
    await this.ready
    if (next === null) {
      this.saved = undefined
      if (this.domain !== undefined) {
        const table = this.domain.table('prompts') as KvTableLike<SystemPromptOverrides>
        await table.delete('system')
      }
      this.notifyChanged()
      return
    }
    const clean: Partial<SystemPromptOverrides> = {}
    if (next.personaPrefix !== undefined) clean.personaPrefix = next.personaPrefix
    if (next.personaSuffix !== undefined) clean.personaSuffix = next.personaSuffix
    if (next.extraPrompt !== undefined && next.extraPrompt.trim() !== '') clean.extraPrompt = next.extraPrompt
    if (next.sectionOverrides !== undefined && Object.keys(next.sectionOverrides).length > 0) {
      clean.sectionOverrides = { ...next.sectionOverrides }
    }
    if (Object.keys(clean).length === 0) {
      await this.saveSystem(null)
      return
    }
    const stored: SystemPromptOverrides = { ...clean, updatedAt: Date.now() }
    if (this.domain !== undefined) {
      const table = this.domain.table('prompts') as KvTableLike<SystemPromptOverrides>
      await table.put('system', stored)
    }
    this.saved = stored
    this.notifyChanged()
  }

  /** Handle one Prompts tab command (`POST /api/im-panel/prompts`). */
  async run(body: unknown, dispatch?: PanelDispatchPrompts): Promise<ImPanelResult & { state?: ImPanelPromptsState }> {
    const cmd = parseCommand(body)
    switch (cmd.action) {
      case 'save-system': {
        await this.inspectSystem()
        const current: Partial<SystemPromptOverrides> = { ...this.saved }
        if ('personaPrefix' in cmd) {
          if (cmd.personaPrefix === null || cmd.personaPrefix === undefined) delete current.personaPrefix
          else {
            validateInterpolation(cmd.personaPrefix, this.knownVariables)
            current.personaPrefix = cmd.personaPrefix
          }
        }
        if ('personaSuffix' in cmd) {
          if (cmd.personaSuffix === null || cmd.personaSuffix === undefined) delete current.personaSuffix
          else {
            validateInterpolation(cmd.personaSuffix, this.knownVariables)
            current.personaSuffix = cmd.personaSuffix
          }
        }
        if ('extraPrompt' in cmd) {
          if (cmd.extraPrompt === null || cmd.extraPrompt === undefined || cmd.extraPrompt.trim() === '') delete current.extraPrompt
          else current.extraPrompt = cmd.extraPrompt
        }
        if (cmd.sectionOverrides !== undefined) {
          const nextMap: Record<string, string> = { ...current.sectionOverrides }
          for (const [sectionName, value] of Object.entries(cmd.sectionOverrides)) {
            if (sectionName === PERSONA_PREFIX_SECTION || sectionName === PERSONA_SUFFIX_SECTION || sectionName === CUSTOM_PROMPT_SECTION) {
              continue
            }
            if (value === null || value === '') delete nextMap[sectionName]
            else nextMap[sectionName] = value
          }
          if (Object.keys(nextMap).length === 0) delete current.sectionOverrides
          else current.sectionOverrides = nextMap
        }
        await this.saveSystem(current)
        return { ok: true, text: '已保存系统提示词设置，下一轮对话立即生效', state: await this.read(dispatch) }
      }
      case 'reset-system': {
        await this.saveSystem(null)
        return { ok: true, text: '已恢复部署默认系统提示词', state: await this.read(dispatch) }
      }
      case 'save-dispatch': {
        if (dispatch?.setPrompts === undefined) throw new Error('当前部署未挂载支持动态提示词的 dsh-im-dispatch')
        await dispatch.setPrompts({
          ...'main' in cmd ? { main: cmd.main } : {},
          ...'worker' in cmd ? { worker: cmd.worker } : {},
          ...'chronicleCompact' in cmd ? { chronicleCompact: cmd.chronicleCompact } : {},
          ...'chronicleQuery' in cmd ? { chronicleQuery: cmd.chronicleQuery } : {},
        })
        return { ok: true, text: '已保存调度提示词，下一轮唤醒生效', state: await this.read(dispatch) }
      }
      case 'reset-dispatch': {
        if (dispatch?.setPrompts === undefined) throw new Error('当前部署未挂载支持动态提示词的 dsh-im-dispatch')
        await dispatch.setPrompts({ reset: true })
        return { ok: true, text: '已恢复调度提示词默认配置', state: await this.read(dispatch) }
      }
    }
  }
}

function optionalNullableString(source: Record<string, unknown>, field: string): string | null | undefined {
  if (!(field in source)) return undefined
  const value = source[field]
  if (value === null || value === undefined) return null
  if (typeof value !== 'string') throw new Error(`${field} 必须是字符串或 null`)
  return value
}

function parseCommand(value: unknown): ImPanelPromptsCommand {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('请求体不是一个对象')
  const body = value as Record<string, unknown>
  switch (body.action) {
    case 'save-system': {
      const personaPrefix = optionalNullableString(body, 'personaPrefix')
      const personaSuffix = optionalNullableString(body, 'personaSuffix')
      const extraPrompt = optionalNullableString(body, 'extraPrompt')
      let sectionOverrides: Record<string, string | null> | undefined
      if (body.sectionOverrides !== undefined) {
        if (typeof body.sectionOverrides !== 'object' || body.sectionOverrides === null || Array.isArray(body.sectionOverrides)) {
          throw new Error('sectionOverrides 必须是对象')
        }
        sectionOverrides = {}
        for (const [k, v] of Object.entries(body.sectionOverrides as Record<string, unknown>)) {
          if (v !== null && typeof v !== 'string') throw new Error(`sectionOverrides.${k} 必须是字符串或 null`)
          sectionOverrides[k] = v
        }
      }
      return {
        action: 'save-system',
        ...personaPrefix === undefined ? {} : { personaPrefix },
        ...personaSuffix === undefined ? {} : { personaSuffix },
        ...extraPrompt === undefined ? {} : { extraPrompt },
        ...sectionOverrides === undefined ? {} : { sectionOverrides },
      }
    }
    case 'reset-system':
      return { action: 'reset-system' }
    case 'save-dispatch': {
      const main = optionalNullableString(body, 'main')
      const worker = optionalNullableString(body, 'worker')
      const chronicleCompact = optionalNullableString(body, 'chronicleCompact')
      const chronicleQuery = optionalNullableString(body, 'chronicleQuery')
      return {
        action: 'save-dispatch',
        ...main === undefined ? {} : { main },
        ...worker === undefined ? {} : { worker },
        ...chronicleCompact === undefined ? {} : { chronicleCompact },
        ...chronicleQuery === undefined ? {} : { chronicleQuery },
      }
    }
    case 'reset-dispatch':
      return { action: 'reset-dispatch' }
    default:
      throw new Error(`未知提示词命令 ${String(body.action)}`)
  }
}
