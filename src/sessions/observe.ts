import type { ModelUsage, SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { authRequired, type QuotaWindow } from '../accounts/account.js'
import { observeCapacity } from '../accounts/model-metadata.js'
import { assistantFailure, type FailureKind } from '../claude/sdk-failure.js'
import { sdkEventKind, type SdkTrail } from '../failure-evidence.js'
import type { StickyRouter } from '../routing/router.js'
import { RouteBlocked, type Binding } from '../routing/types.js'
import { updateAccount, type StateStore } from '../storage/store.js'

export interface AttemptObservation {
  failure?: FailureKind
  retryAt?: number
  sdkRetries: number
  actualModel?: string
  trail?: SdkTrail
}

/** What one official SDK event says, before anything is written. */
export type SdkSignal =
  | { readonly type: 'actual-model'; readonly model: string }
  | { readonly type: 'capacity'; readonly usage: ModelUsage | undefined }
  | { readonly type: 'overage' }
  | {
      readonly type: 'quota-window'
      readonly window: QuotaWindow
      readonly rejected: boolean
      readonly retryAt?: number
    }
  | {
      readonly type: 'api-retry'
      readonly failure?: 'server' | 'temporary'
      readonly retryAt?: number
      readonly exhausted: boolean
    }
  | { readonly type: 'assistant-failure'; readonly failure?: FailureKind }
  | { readonly type: 'none' }

export interface SdkEventContext {
  /** The bound model, and the other ids the SDK may report its usage under. */
  readonly model: string
  readonly resolvedModel?: string | undefined
  readonly actualModel?: string | undefined
  readonly now: number
}

/** Typed official events, never text-matched account rotation. */
export function classifySdkEvent(event: SDKMessage, context: SdkEventContext): SdkSignal {
  if (event.type === 'system' && event.subtype === 'init')
    return { type: 'actual-model', model: event.model }
  if (event.type === 'result') {
    const usage = Object.entries(event.modelUsage ?? {}).find(
      ([id]) => id === context.model || id === context.resolvedModel || id === context.actualModel,
    )?.[1]
    return { type: 'capacity', usage }
  }
  if (event.type === 'rate_limit_event') {
    const info = event.rate_limit_info
    if (
      info.isUsingOverage ||
      info.overageInUse ||
      info.errorCode === 'credits_required' ||
      info.rateLimitType === 'overage'
    )
      return { type: 'overage' }
    const key = info.rateLimitType ?? 'unknown',
      reset = info.resetsAt === undefined ? undefined : info.resetsAt * 1000,
      rejected = info.status === 'rejected'
    return {
      type: 'quota-window',
      window: {
        key,
        scope: key.includes('opus') ? 'opus' : key.includes('sonnet') ? 'sonnet' : '*',
        epoch: String(reset ?? 'unknown'),
        observedAt: context.now,
        source: 'sdk',
        ...(reset === undefined ? {} : { resetsAt: reset }),
        ...(info.utilization === undefined ? {} : { utilization: info.utilization }),
        ...(rejected ? { hardBlockedUntil: reset ?? Number.MAX_SAFE_INTEGER } : {}),
      },
      rejected,
      ...(rejected && reset !== undefined ? { retryAt: reset } : {}),
    }
  }
  if (event.type === 'system' && event.subtype === 'api_retry') {
    const kind = assistantFailure(event.error).kind
    // The SDK owns its retry delay; outer layers share a strict attempt ceiling.
    return {
      type: 'api-retry',
      exhausted: event.attempt >= 3,
      ...(kind === 'server' ? { failure: kind } : {}),
      ...(kind === 'temporary'
        ? { failure: kind, retryAt: context.now + Math.max(0, event.retry_delay_ms) }
        : {}),
    }
  }
  if (event.type === 'assistant' && event.error) {
    const kind = assistantFailure(event.error).kind
    return { type: 'assistant-failure', ...(kind === undefined ? {} : { failure: kind }) }
  }
  return { type: 'none' }
}

/** A temporary limit never hides a confirmed quota rejection. */
function noteFailure(state: AttemptObservation, failure: FailureKind | undefined): boolean {
  if (failure === undefined || (failure === 'temporary' && state.failure === 'quota')) return false
  state.failure = failure
  return true
}

export function observeSdk(
  store: StateStore,
  router: StickyRouter,
  binding: Binding,
  state: AttemptObservation,
  event: SDKMessage,
  now: number,
): void {
  state.trail = { events: (state.trail?.events ?? 0) + 1, last: sdkEventKind(event), lastAt: now }
  router.fence(binding.key, binding.generation)
  const signal = classifySdkEvent(event, {
    model: binding.model,
    resolvedModel:
      event.type === 'result'
        ? store.get('accounts', binding.identity)!.modelMetadata?.[binding.model]?.resolvedModel
        : undefined,
    actualModel: state.actualModel,
    now,
  })
  switch (signal.type) {
    case 'actual-model':
      state.actualModel = signal.model
      return
    case 'capacity':
      updateAccount(store, binding.identity, (account) =>
        observeCapacity(account, binding.model, signal.usage),
      )
      return
    case 'overage':
      updateAccount(store, binding.identity, (account) =>
        authRequired(account, { revokeExtraUsage: true }),
      )
      state.failure = 'billing'
      throw new RouteBlocked('EXTRA_USAGE_DETECTED')
    case 'quota-window':
      router.observe(binding.identity, signal.window)
      if (signal.rejected) {
        state.failure = 'quota'
        if (signal.retryAt !== undefined) state.retryAt = signal.retryAt
      }
      return
    case 'api-retry':
      state.sdkRetries++
      if (noteFailure(state, signal.failure) && signal.retryAt !== undefined)
        state.retryAt = signal.retryAt
      if (signal.exhausted) throw new RouteBlocked('SDK_RETRY_BUDGET_EXHAUSTED')
      return
    case 'assistant-failure':
      noteFailure(state, signal.failure)
      return
    case 'none':
      return
  }
}
