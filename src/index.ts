import { AccountController } from './ui/controller.js'
import { registerClaudeLoginCommand, type ClaudeLoginCommands } from './login-command.js'
import { registerAccountUi } from './ui/rpc.js'
import { SubscriptionProvider, prepareDshRequest } from './sessions/provider.js'
import type { Context } from '@deepseek-ai/cordis'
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
import type { BridgeManager } from './bridge.js'
import { resolveConfig, type Config, type ResolvedConfig } from './config.js'
import { abortError, ClaudePluginError, protocolError, transportError } from './errors.js'
import {
  modelCatalog,
  accountModelCatalog,
  accountModelInfo,
  listedModelId,
  PROVIDER_ID,
  PROVIDER_NAME,
  resolvedModelInfo,
  resolveClaudeModel,
} from './models.js'

export * from './config.js'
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
