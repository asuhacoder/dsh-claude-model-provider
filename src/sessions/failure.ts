import { LlmError, type LlmFailure, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { profileLoginHeld } from '../accounts/login-hold.js'
import { publicFailureMessage } from '../errors.js'
import { describeError, summarizeUnclassified, type FailureEvidence } from '../failure-evidence.js'
import { RouteBlocked } from '../routing/types.js'
import type { Turn } from './turn.js'

export type FinishChunk = Extract<StreamChunk, { type: 'finish' }>

/** The string `code` an error carries, or `fallback`. */
export function failureCode(error: unknown, fallback: string): string {
  return error instanceof Error && 'code' in error && typeof error.code === 'string'
    ? error.code
    : fallback
}

export function finishFailure(kind: 'aborted' | 'error', failure: LlmFailure): FinishChunk {
  return { type: 'finish', reason: { kind, failure } }
}

function requestFailure(
  error: unknown,
  code: string,
  detail: string | undefined,
  retryAfterMs: number | undefined,
): LlmFailure {
  return {
    code,
    message: publicFailureMessage(error, code, detail),
    ...(error instanceof LlmError && error.failure.offloadImages !== undefined
      ? { offloadImages: error.failure.offloadImages }
      : {}),
    ...(retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs > 0
      ? { providerRetryAfterMs: retryAfterMs }
      : {}),
  }
}

interface FailureIo {
  evidence(code: string, error: unknown): FailureEvidence
  /** Disposes the session's bridge; the request still ends when that fails. */
  release(key: string): Promise<{ ok: true } | { ok: false; error: unknown }>
  now(): number
}

/** The terminal finish for an error that ended the request; `locked` means it held the session. */
export async function failedRequest(
  turn: Turn,
  error: unknown,
  locked: boolean,
  io: FailureIo,
): Promise<FinishChunk> {
  const { store, key, deadline } = turn
  if (turn.signal.aborted) {
    turn.outcome = deadline.fired ? 'error' : 'aborted'
    const old = locked ? store.get('bindings', key) : undefined
    if (old) {
      old.generation++
      old.reason = 'cancelled'
      store.set('bindings', key, old)
    }
  }
  const code =
    deadline.fired || (error instanceof RouteBlocked && error.code === 'REQUEST_DEADLINE')
      ? deadline.code
      : failureCode(error, 'SUBSCRIPTION_PROVIDER_FAILED')
  const evidence = io.evidence(code, error)
  if (turn.attempt) turn.attempt.evidence = evidence
  const pinned = store.get('bindings', key)
  const pinnedAccount = pinned ? store.get('accounts', pinned.identity) : undefined
  const observedLogin =
    error instanceof RouteBlocked &&
    error.code === 'SUBSCRIPTION_LOGIN_REQUIRED' &&
    pinnedAccount !== undefined &&
    profileLoginHeld(store, pinnedAccount.profileRef)
  if (locked && !observedLogin) {
    const released = await io.release(key)
    if (!released.ok) evidence.cleanup = describeError(released.error)
  }
  const retryAfterMs =
    error instanceof RouteBlocked &&
    error.retryAt !== undefined &&
    error.retryAt < Number.MAX_SAFE_INTEGER
      ? error.retryAt - io.now()
      : undefined
  const detail =
    error instanceof RouteBlocked
      ? undefined
      : summarizeUnclassified(
          error,
          turn.attempt === undefined ? undefined : `${turn.requestId}:${turn.attempt.number}`,
        )
  return finishFailure(
    turn.outcome === 'aborted' ? 'aborted' : 'error',
    requestFailure(error, code, detail, retryAfterMs),
  )
}
