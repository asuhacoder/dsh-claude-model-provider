import { AccountController } from './ui/controller.js'
import { registerClaudeLoginCommand, type ClaudeLoginCommands } from './login-command.js'
import { registerAccountUi } from './ui/rpc.js'
import { SubscriptionProvider, prepareDshRequest } from './sessions/provider.js'
import { isAbsolute } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import {
  LlmAdapter,
  offloadedImageText,
  projectOffloadedImages,
  resolveImageAttachmentAccess,
} from '@deepseek-ai/dsh-llm'
import type {
  GenerateOptions,
  ImageAttachmentAccessResolver,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { SENSITIVE_ENV_PATTERN } from '@deepseek-ai/dsh-subprocess'
import { BridgeManager, defaultQueryFactory } from './bridge.js'
import { MAX_DEGRADED_REPLAY_BYTES } from './replay.js'
import { ClaudeDiagnostics } from './diagnostics.js'
import {
  abortError,
  ClaudePluginError,
  invalidConfig,
  protocolError,
  transportError,
} from './errors.js'
import {
  modelCatalog,
  accountModelCatalog,
  accountModelInfo,
  listedModelId,
  PROVIDER_ID,
  PROVIDER_NAME,
  resolvedModelInfo,
  resolveClaudeModel,
  validateModelId,
} from './models.js'

export * from './errors.js'
export * from './models.js'
export * from './bridge.js'
export * from './content.js'
export * from './diagnostics.js'
export * from './doctor.js'
export * from './input.js'
export * from './output.js'
export * from './process.js'
export * from './replay.js'
export * from './pending-tools.js'
export * from './tool-server.js'
export * from './usage.js'
export * from './json.js'
export * from './profile-verifier.js'

export const name = '@asuha/dsh-claude-model-provider'
export const inject = ['llm', 'subprocess', 'attachments']

export const DEFAULT_CLAUDE_COMMAND = 'claude'
export const DEFAULT_EXECUTABLE_POLICY = 'host-only'
export const DEFAULT_MODEL = 'opus'
export const DEFAULT_SESSION_IDLE_MS = 15 * 60 * 1_000
export const DEFAULT_TOOL_ROUND_TRIP_TIMEOUT_MS = 30 * 60 * 1_000
export const DEFAULT_SHUTDOWN_GRACE_MS = 5_000
export const MAX_TIMER_DELAY_MS = 2_147_483_647

export const EXECUTABLE_POLICIES = ['host-only', 'host-then-bundled', 'bundled-only'] as const

export type ExecutablePolicy = (typeof EXECUTABLE_POLICIES)[number]

export interface Config {
  claudeCommand?: string
  executablePolicy?: ExecutablePolicy
  defaultModel?: string
  sessionIdleMs?: number
  toolRoundTripTimeoutMs?: number
  shutdownGraceMs?: number
  passEnv?: string[]
  debug?: boolean
  profileRef?: string
  portableColdStart?: boolean
  maxGenerations?: number
  sessionMaxGenerationsFile?: string
  maxSessionGenerations?: number
  stateDirectory?: string
  requestTimeoutMs?: number
  queueTimeoutMs?: number
  maxReplayBytes?: number
}

export const Config: z<Config> = z.object({
  claudeCommand: z.string().min(1).default(DEFAULT_CLAUDE_COMMAND),
  executablePolicy: z.union([...EXECUTABLE_POLICIES]).default(DEFAULT_EXECUTABLE_POLICY),
  defaultModel: z.string().min(1).default(DEFAULT_MODEL),
  sessionIdleMs: z
    .number()
    .min(Number.MIN_VALUE)
    .max(MAX_TIMER_DELAY_MS)
    .default(DEFAULT_SESSION_IDLE_MS),
  toolRoundTripTimeoutMs: z
    .number()
    .min(Number.MIN_VALUE)
    .max(MAX_TIMER_DELAY_MS)
    .default(DEFAULT_TOOL_ROUND_TRIP_TIMEOUT_MS),
  shutdownGraceMs: z
    .number()
    .min(Number.MIN_VALUE)
    .max(MAX_TIMER_DELAY_MS)
    .default(DEFAULT_SHUTDOWN_GRACE_MS),
  passEnv: z.array(z.string()).default([]),
  debug: z.boolean().default(false),
  profileRef: z.string().default('default'),
  portableColdStart: z.boolean().default(false),
  maxGenerations: z.number().min(1).max(1000).default(50),
  sessionMaxGenerationsFile: z.string().default(''),
  maxSessionGenerations: z.number().min(1).max(1000),
  stateDirectory: z.string().default(''),
  requestTimeoutMs: z.number().min(1).max(MAX_TIMER_DELAY_MS).default(600000),
  queueTimeoutMs: z.number().min(1).max(MAX_TIMER_DELAY_MS).default(120000),
  maxReplayBytes: z
    .number()
    .min(1024)
    .max(64 * 1024 * 1024)
    .default(MAX_DEGRADED_REPLAY_BYTES),
})

export interface ResolvedConfig {
  readonly claudeCommand: string
  readonly executablePolicy: ExecutablePolicy
  readonly defaultModel: string
  readonly sessionIdleMs: number
  readonly toolRoundTripTimeoutMs: number
  readonly shutdownGraceMs: number
  readonly passEnv: readonly string[]
  readonly debug: boolean
  readonly profileRef: string
  readonly portableColdStart: boolean
  readonly maxGenerations: number
  readonly sessionMaxGenerationsFile: string
  readonly maxSessionGenerations: number
  readonly stateDirectory: string
  readonly requestTimeoutMs: number
  readonly queueTimeoutMs: number
  readonly maxReplayBytes: number
}

const ENVIRONMENT_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message.length > 0
    ? error.message
    : 'unknown validation error'
}

function validateCommand(command: string): string {
  if (command !== command.trim() || command.includes('\u0000')) {
    throw invalidConfig('claudeCommand must contain no surrounding whitespace or NUL bytes')
  }
  if ((command.includes('/') || command.includes('\\')) && !isAbsolute(command)) {
    throw invalidConfig('claudeCommand must be an absolute path or a bare executable name')
  }
  return command
}

function validatePassEnv(entries: readonly string[]): readonly string[] {
  if (entries.length > 64) throw invalidConfig('passEnv may contain at most 64 names')
  const seen = new Set<string>()
  const checked = entries.map((entry, index) => {
    if (!ENVIRONMENT_NAME.test(entry)) {
      throw invalidConfig(`passEnv[${index}] must be a portable environment-variable name`)
    }
    const folded = entry.toUpperCase()
    if (folded.startsWith('DSH_') || SENSITIVE_ENV_PATTERN.test(entry)) {
      throw invalidConfig(`passEnv[${index}] is security-sensitive and cannot be forwarded`)
    }
    if (seen.has(folded)) {
      throw invalidConfig(`passEnv contains duplicate name ${JSON.stringify(entry)}`)
    }
    seen.add(folded)
    return entry
  })
  return Object.freeze(checked)
}

function validateSessionMaxGenerationsFile(path: string): string {
  if (path !== '' && !isAbsolute(path)) {
    throw invalidConfig('sessionMaxGenerationsFile must be empty or an absolute path')
  }
  return path
}

export function resolveConfig(input: Config = {}): ResolvedConfig {
  let parsed: Required<Config>
  try {
    parsed = Config(input) as Required<Config>
  } catch (error: unknown) {
    throw invalidConfig(`configuration schema validation failed: ${errorMessage(error)}`, error)
  }

  let defaultModel: string
  try {
    defaultModel = validateModelId(parsed.defaultModel, 'defaultModel')
    resolveClaudeModel('default', defaultModel)
  } catch (error: unknown) {
    throw invalidConfig(`defaultModel is invalid: ${errorMessage(error)}`, error)
  }
  const resolved: ResolvedConfig = {
    claudeCommand: validateCommand(parsed.claudeCommand),
    executablePolicy: parsed.executablePolicy,
    defaultModel,
    sessionIdleMs: parsed.sessionIdleMs,
    toolRoundTripTimeoutMs: parsed.toolRoundTripTimeoutMs,
    shutdownGraceMs: parsed.shutdownGraceMs,
    passEnv: validatePassEnv(parsed.passEnv),
    debug: parsed.debug,
    profileRef: parsed.profileRef,
    portableColdStart: parsed.portableColdStart,
    maxGenerations: parsed.maxGenerations,
    sessionMaxGenerationsFile: validateSessionMaxGenerationsFile(parsed.sessionMaxGenerationsFile),
    maxSessionGenerations: parsed.maxSessionGenerations ?? parsed.maxGenerations,
    stateDirectory: parsed.stateDirectory,
    requestTimeoutMs: parsed.requestTimeoutMs,
    queueTimeoutMs: parsed.queueTimeoutMs,
    maxReplayBytes: parsed.maxReplayBytes,
  }
  return Object.freeze(resolved)
}

function normalizeTransportFailure(error: unknown, signal?: AbortSignal): ClaudePluginError {
  if (error instanceof ClaudePluginError) return error
  if (signal?.aborted === true) return abortError(error)
  return transportError('unexpected Claude transport failure', error)
}

/** Provider metadata and managed Claude Agent SDK stream entry point. */
export class ClaudeCodeAdapter extends LlmAdapter {
  constructor(
    readonly config: ResolvedConfig,
    readonly bridges: Pick<BridgeManager, 'stream'> &
      Partial<Pick<SubscriptionProvider, 'accounts' | 'defaultModel' | 'refreshStaleModels'>>,
    readonly resolveImageAccess?: ImageAttachmentAccessResolver,
  ) {
    super()
  }

  override providerInfo(provider: string): LlmProviderInfo {
    if (provider !== PROVIDER_ID) return super.providerInfo(provider)
    return { id: PROVIDER_ID, name: PROVIDER_NAME }
  }

  override listModels(_provider: string): Promise<readonly LlmModelInfo[]> {
    void this.bridges.refreshStaleModels?.()
    return Promise.resolve(
      this.bridges.accounts
        ? accountModelCatalog(
            this.bridges.accounts(),
            this.bridges.defaultModel?.() ?? this.config.defaultModel,
          )
        : modelCatalog(this.config.defaultModel),
    )
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve(
      this.bridges.accounts
        ? accountModelInfo(
            this.bridges.accounts(),
            provider,
            model,
            this.bridges.defaultModel?.() ?? this.config.defaultModel,
          )
        : resolvedModelInfo(provider, model, this.config.defaultModel),
    )
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const requested = resolveClaudeModel(
      options.model,
      this.bridges.defaultModel?.() ?? this.config.defaultModel,
    )
    const model = this.bridges.accounts
      ? listedModelId(this.bridges.accounts(), requested)
      : requested
    let finished = false
    try {
      const request = prepareDshRequest(options)
      // DSH's durable offload marks must reach Claude as placeholders on every path.
      const messages = projectOffloadedImages(request.messages, (ref) =>
        offloadedImageText(ref, this.resolveImageAccess?.(ref)),
      )
      for await (const chunk of this.bridges.stream(
        { ...request, messages: [...messages] },
        model,
      )) {
        if (chunk.type === 'finish') finished = true
        yield chunk
      }
      if (!finished) throw protocolError('Claude bridge completed without a terminal finish')
    } catch (error: unknown) {
      if (finished) return
      const normalized = normalizeTransportFailure(error, options.signal)
      yield {
        type: 'finish',
        reason:
          normalized.code === 'CLAUDE_ABORTED'
            ? { kind: 'aborted', failure: normalized.failure }
            : { kind: 'error', failure: normalized.failure },
      }
    }
  }
}

export function apply(ctx: Context, config: Config = {}): void {
  const resolved = resolveConfig(config)
  const bridges = new SubscriptionProvider(ctx.subprocess, resolved, ctx.attachments, {
    logger: ctx.logger,
  })
  const accounts = new AccountController(
    () => bridges.store,
    resolved.claudeCommand,
    { model: resolved.defaultModel },
    {
      pending: () => bridges.pendingRequests(),
      retireIdle: (profileRef) => bridges.retireIdle(profileRef),
    },
  )
  ctx.effect(
    () => () => {
      accounts.dispose()
      return bridges.dispose()
    },
    'dsh-claude-plugin: bridge teardown',
  )
  registerAccountUi(ctx, accounts)
  ctx.inject(['commands'], (scoped) => {
    const commands = scoped.get('commands') as ClaudeLoginCommands
    scoped.effect(() => registerClaudeLoginCommand(commands))
  })
  const hostPathMapper = (hostPath: string): string | undefined => {
    const fs: unknown = ctx.get('fs')
    if (fs === null || typeof fs !== 'object' || !('processPathFromHostPath' in fs))
      return undefined
    const map = fs.processPathFromHostPath
    if (typeof map !== 'function') return undefined
    const mapped: unknown = map.call(fs, hostPath)
    return typeof mapped === 'string' ? mapped : undefined
  }
  ctx.llm.registerAdapter(
    [PROVIDER_ID],
    new ClaudeCodeAdapter(resolved, bridges, (ref) =>
      resolveImageAttachmentAccess(ctx.attachments, hostPathMapper, ref),
    ),
  )
}
