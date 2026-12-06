import { createHash, randomUUID } from 'node:crypto'
import type { GenerateOptions, StreamChunk, TokenUsage, ToolCallBlock } from '@deepseek-ai/dsh-llm'
import type { Account } from '../accounts/account.js'
import {
  describeCleanupFailure,
  describeError,
  describeFailureDetail,
  type FailureEvidence,
  type ProcessExit,
} from '../failure-evidence.js'
import { canonicalToolJson } from '../json.js'
import { UsageHistory, type UsageRecord } from '../metrics/history.js'
import { messageFingerprint } from '../replay.js'
import { ProviderCircuit } from '../routing/control.js'
import { shadowForecast } from '../routing/forecast.js'
import { StickyRouter, type RouteRequest } from '../routing/router.js'
import { RouteBlocked, type Binding } from '../routing/types.js'
import type { StateStore } from '../storage/store.js'
import { ToolLedger } from './ledger.js'
import type { AttemptObservation } from './observe.js'
import type { RequestDeadline } from './request.js'

/** Visible through pendingRequests() and stored in failure evidence. */
export type RequestPhase =
  'waiting-for-session' | 'waiting-for-capacity' | 'checking-official-login' | 'generating'

/** One routed attempt; its usage row is written at most once. */
export interface Attempt {
  readonly number: number
  readonly binding: Binding
  usage: TokenUsage
  sdkRetries: number
  /** Set once the attempt starts generating; its trail goes into the attempt's evidence. */
  observed?: AttemptObservation
  evidence?: FailureEvidence
  recorded: boolean
}

/** One generation request, from the session lock to its terminal chunk. */
export interface Turn {
  readonly options: GenerateOptions
  readonly model: string
  readonly key: string
  readonly requestId: string
  readonly startedAt: number
  readonly req: RouteRequest
  readonly store: StateStore
  readonly router: StickyRouter
  readonly ledger: ToolLedger
  readonly history: UsageHistory
  readonly circuit: ProviderCircuit
  readonly deadline: RequestDeadline
  readonly signal: AbortSignal
  readonly visited: Set<string>
  attempt?: Attempt
  /** Across attempts: any SDK retry rules out a quota migration. */
  sdkRetries: number
  firstOutputAt?: number
  outcome: UsageRecord['outcome']
}

const hash = (x: unknown) => createHash('sha256').update(canonicalToolJson(x)).digest('hex')

export function openTurn(
  store: StateStore,
  options: GenerateOptions,
  model: string,
  key: string,
  startedAt: number,
  deadline: RequestDeadline,
  signal: AbortSignal,
): Turn {
  const requestId = randomUUID()
  return {
    options,
    model,
    key,
    requestId,
    startedAt,
    req: {
      session: key,
      requestId,
      model,
      ...(options.reasoningEffort ? { effort: String(options.reasoningEffort) } : {}),
      now: startedAt,
    },
    store,
    router: new StickyRouter(store),
    ledger: new ToolLedger(store),
    history: new UsageHistory(store),
    circuit: new ProviderCircuit(store),
    deadline,
    signal,
    visited: new Set(),
    sdkRetries: 0,
    outcome: 'error',
  }
}

export function nextAttempt(turn: Turn, binding: Binding): Attempt {
  turn.attempt = {
    number: (turn.attempt?.number ?? 0) + 1,
    binding,
    usage: { inputTokens: 0, outputTokens: 0 },
    sdkRetries: 0,
    recorded: false,
  }
  return turn.attempt
}

/** Settles returned tool results, refuses unknown tool outcomes and stores the shadow forecast. */
export function admit(turn: Turn, accounts: () => Account[], now: number): void {
  const { store, ledger, history, circuit, key, requestId, req, options } = turn
  circuit.enter(requestId, now)
  for (const m of options.messages)
    if (m.role === 'tool' && ledger.unresolved(key).some((e) => e.callId === String(m.toolCallId)))
      ledger.settle(key, String(m.toolCallId), m.isError ?? false)
  const previous = store.get('bindings', key)
  if (previous) {
    previous.pendingTools = ledger.unresolved(key).map((e) => e.callId)
    store.set('bindings', key, previous)
  }
  if (ledger.unresolved(key).length) throw new RouteBlocked('OUTCOME_UNKNOWN')
  if (previous || !accounts().length) return
  try {
    const prediction = shadowForecast(
      accounts(),
      req,
      store.list('reservations'),
      history.recent().map((x) => ({
        at: x.startedAt,
        work: 1,
        durationMs: Math.max(1, x.finishedAt - x.startedAt),
      })),
    )
    store.set('shadow', key, prediction)
  } catch (error) {
    if (!(error instanceof RouteBlocked)) throw error
  }
}

export function usageOutcome(
  kind: Extract<StreamChunk, { type: 'finish' }>['reason']['kind'],
): UsageRecord['outcome'] {
  return kind === 'stop'
    ? 'response'
    : kind === 'tool-calls'
      ? 'tool-boundary'
      : kind === 'aborted'
        ? 'aborted'
        : 'error'
}

/** Writes the attempt's row; a row written at hand-over takes how the request ended. */
export function recordAttempt(turn: Turn, finishedAt: number): void {
  const { attempt, store, req } = turn
  if (!attempt) return
  const id = turn.requestId + ':' + attempt.number
  if (attempt.recorded) {
    turn.history.amend(id, {
      outcome: turn.outcome,
      ...(attempt.evidence === undefined ? {} : { failure: attempt.evidence }),
    })
    return
  }
  turn.history.record({
    id,
    session: turn.key,
    identity: attempt.binding.identity,
    model: turn.model,
    ...(req.effort === undefined ? {} : { effort: req.effort }),
    startedAt: turn.startedAt,
    finishedAt,
    ...(turn.firstOutputAt === undefined ? {} : { firstOutputAt: turn.firstOutputAt }),
    outcome: turn.outcome,
    attempts: 1,
    usage: attempt.usage,
    quotaEpochs: Object.fromEntries(
      (store.get('accounts', attempt.binding.identity)?.windows ?? []).map((w) => [w.key, w.epoch]),
    ),
    sdkRetries: attempt.sdkRetries,
    ...(attempt.evidence === undefined ? {} : { failure: attempt.evidence }),
  })
  attempt.recorded = true
}

export function failureEvidence(
  turn: Turn,
  where: { phase: string; process: ProcessExit | undefined; now: () => number },
  code: string,
  error?: unknown,
): FailureEvidence {
  const trail = turn.attempt?.observed?.trail ?? { events: 0 },
    exit = where.process,
    cleanup = describeCleanupFailure(error),
    detail = error === undefined ? undefined : describeFailureDetail(error)
  return {
    code,
    phase: where.phase,
    chain: error === undefined ? [] : describeError(error),
    ...(cleanup === undefined ? {} : { cleanup }),
    ...(detail === undefined ? {} : { detail }),
    sdk: {
      ...trail,
      ...(trail.lastAt === undefined ? {} : { silentMs: Math.max(0, where.now() - trail.lastAt) }),
    },
    ...(exit === undefined ? {} : { process: exit }),
  }
}

/** A streamed tool call is pending until DSH returns its result. */
export function proposeToolCall(turn: Turn, binding: Binding, block: ToolCallBlock): void {
  const { ledger, store, key, options } = turn
  ledger.propose(
    key,
    hash(options.messages.map((m) => m.id ?? null)),
    String(block.id),
    JSON.parse(block.arguments),
  )
  binding.pendingTools = ledger.unresolved(key).map((e) => e.callId)
  store.set('bindings', key, binding)
}

/** The binding now covers this request's history, prompt and tools. */
export function commitBinding(turn: Turn, binding: Binding): void {
  const { options } = turn
  binding.historyRevision = messageFingerprint(options.messages)
  binding.systemDigest = hash(options.system ?? '')
  binding.toolDigest = hash(options.tools ?? [])
  binding.committedCursor = options.messages.length
  binding.runtimeVersion = 'sdk:0.3.286'
  turn.store.set('bindings', turn.key, binding)
}
