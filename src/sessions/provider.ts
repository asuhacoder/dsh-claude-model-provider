import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import type SubprocessRuntime from '@deepseek-ai/dsh-subprocess'
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { ClaudeDiagnostics, type DiagnosticLogger } from '../diagnostics.js'
import type { ResolvedConfig } from '../config.js'
import type { AttachmentReader } from '../content.js'
import { defaultStateDirectory } from '../storage/paths.js'
import { StateStore, updateAccount } from '../storage/store.js'
import { authRequired, stateAllows, suspended, type Account } from '../accounts/account.js'
import { profileLoginHeld } from '../accounts/login-hold.js'
import { ModelListRefresher } from '../accounts/model-lists.js'
import { RouteBlocked, type Binding } from '../routing/types.js'
import { CapacitySignal, KeyedQueue } from '../routing/control.js'
import { assertAccount, readOfficialCatalog } from '../auth/official.js'
import { addUsage } from '../metrics/history.js'
import type { FailureEvidence } from '../failure-evidence.js'
import { SessionBridges, startBridge, type BridgeStart, type ManagedBridge } from './bridges.js'
import { failedRequest, failureCode, type FinishChunk } from './failure.js'
import { LoginChecks } from './login-check.js'
import { observeSdk, type AttemptObservation } from './observe.js'
import { routeWithRecovery, type RecoveryContext } from './recovery.js'
import { RequestDeadline, prepareDshRequest, sessionKey } from './request.js'
import {
  admit,
  commitBinding,
  failureEvidence,
  nextAttempt,
  openTurn,
  proposeToolCall,
  recordAttempt,
  type RequestPhase,
  usageOutcome,
  type Turn,
} from './turn.js'

export interface ProviderDependencies {
  authenticate?: typeof assertAccount
  createManager?: (
    account: Account,
    config: ResolvedConfig,
    observe: (event: SDKMessage) => void,
  ) => ManagedBridge
  now?: () => number
  readModelCatalog?: typeof readOfficialCatalog
  requestTimeoutMs?: number
  queueTimeoutMs?: number
  maxAttempts?: number
  logger?: DiagnosticLogger
}
type AttemptOutcome =
  | { readonly kind: 'finished'; readonly terminal: FinishChunk }
  | { readonly kind: 'migrate' }
  | { readonly kind: 'fail'; readonly error: unknown }
const fail = (error: unknown): AttemptOutcome => ({ kind: 'fail', error })
export class SubscriptionProvider {
  #store: StateStore | undefined
  #bridges = new SessionBridges()
  #sessions = new KeyedQueue()
  #capacity = new CapacitySignal()
  #controllers = new Set<AbortController>()
  #closed = false
  #pending = new Map<string, { phase: RequestPhase; identity?: string }>()
  pendingRequests() {
    return [...this.#pending.values()]
  }
  readonly now: () => number
  readonly #diagnostics: ClaudeDiagnostics
  readonly #modelLists: ModelListRefresher
  readonly #logins: LoginChecks
  readonly #recovery: RecoveryContext
  readonly #bridgeStart: BridgeStart
  constructor(
    readonly subprocess: SubprocessRuntime,
    readonly config: ResolvedConfig,
    readonly attachments?: AttachmentReader,
    readonly dependencies: ProviderDependencies = {},
  ) {
    this.now = dependencies.now ?? Date.now
    this.#diagnostics = new ClaudeDiagnostics(config.debug, dependencies.logger)
    this.#modelLists = new ModelListRefresher(
      () => this.store,
      (profileRef) =>
        (dependencies.readModelCatalog ?? readOfficialCatalog)(
          this.store,
          config.claudeCommand,
          profileRef,
        ),
      this.now,
    )
    this.#logins = new LoginChecks(
      () => this.store,
      (store, account) =>
        (this.dependencies.authenticate ?? assertAccount)(
          store,
          this.config.claudeCommand,
          account,
        ),
      () => this.now(),
      () => this.#closeIfIdle(),
    )
    this.#bridgeStart = {
      subprocess,
      config,
      attachments,
      diagnostics: this.#diagnostics,
      get createManager() {
        return dependencies.createManager
      },
    }
    this.#recovery = {
      now: () => this.now(),
      accounts: () => this.accounts(),
      held: (profileRef) => profileLoginHeld(this.store, profileRef),
      modelLists: this.#modelLists,
      capacity: this.#capacity,
      recheckLogin: (identity, signal) => this.#logins.recheck(identity, signal),
      waiting: (requestId, identity) => this.#phase(requestId, 'waiting-for-capacity', identity),
    }
  }
  refreshStaleModels(): Promise<void> {
    return this.#modelLists.refreshIfStale()
  }
  get store(): StateStore {
    if (this.#closed) throw new RouteBlocked('PROVIDER_CLOSED')
    return (this.#store ??= new StateStore(this.config.stateDirectory || defaultStateDirectory()))
  }
  defaultModel(): string {
    return this.store.get('preferences', 'default-model') ?? this.config.defaultModel
  }
  accounts(): Account[] {
    return this.store.list('accounts')
  }
  #closeIfIdle(): void {
    if (this.#closed && this.#controllers.size === 0 && this.#logins.running === 0) {
      this.#store?.close()
      this.#store = undefined
    }
  }
  retireIdle(profileRef: string): void {
    this.#bridges.retire(this.store, profileRef)
  }
  #phase(requestId: string, phase: RequestPhase, identity?: string): void {
    this.#pending.set(requestId, { phase, ...(identity === undefined ? {} : { identity }) })
  }
  get #maxAttempts(): number {
    return this.dependencies.maxAttempts ?? 3
  }
  async *stream(raw: GenerateOptions, model: string): AsyncIterable<StreamChunk> {
    const options = prepareDshRequest(raw),
      store = this.store,
      controller = new AbortController()
    this.#controllers.add(controller)
    const startedAt = this.now(),
      deadline = new RequestDeadline(
        startedAt,
        this.dependencies.queueTimeoutMs ?? this.config.queueTimeoutMs,
      ),
      turn = openTurn(
        store,
        options,
        model,
        sessionKey(store, options),
        startedAt,
        deadline,
        AbortSignal.any([
          controller.signal,
          deadline.signal,
          ...(options.signal ? [options.signal] : []),
        ]),
      ),
      { key, requestId } = turn
    let unlock: (() => void) | undefined,
      settled = false
    try {
      this.#phase(requestId, 'waiting-for-session')
      unlock = await this.#sessions.acquire(key, turn.signal)
      admit(turn, () => this.accounts(), this.now())
      while ((turn.attempt?.number ?? 0) < this.#maxAttempts) {
        if (turn.signal.aborted) throw new RouteBlocked(deadline.fired ? deadline.code : 'ABORTED')
        const binding = await routeWithRecovery(
          this.#recovery,
          turn.router,
          turn.req,
          deadline.at,
          turn.signal,
        )
        deadline.startExecution(
          () => this.now(),
          this.dependencies.requestTimeoutMs ?? this.config.requestTimeoutMs,
        )
        const outcome = yield* this.#attempt(turn, binding)
        if (outcome.kind === 'migrate') continue
        if (outcome.kind === 'fail') throw outcome.error
        settled = true
        yield outcome.terminal
        return
      }
      throw new RouteBlocked('ATTEMPT_BUDGET_EXHAUSTED')
    } catch (error) {
      const terminal = await failedRequest(turn, error, unlock !== undefined, {
        evidence: (code, cause) => this.#evidence(turn, code, cause),
        release: (session) => this.#bridges.release(session),
        now: () => this.now(),
      })
      settled = true
      yield terminal
    } finally {
      deadline.clear()
      if (!settled) {
        controller.abort()
        if (unlock) await this.#bridges.drop(key)
        turn.outcome = 'aborted'
      }
      recordAttempt(turn, this.now())
      turn.router.release(requestId)
      turn.circuit.release(requestId)
      this.#capacity.notify()
      unlock?.()
      this.#controllers.delete(controller)
      this.#pending.delete(requestId)
      this.#closeIfIdle()
    }
  }
  async *#attempt(turn: Turn, binding: Binding): AsyncGenerator<StreamChunk, AttemptOutcome> {
    const { store, router, ledger, circuit, key, requestId, req, options, model, signal } = turn
    const attempt = nextAttempt(turn, binding)
    if (turn.visited.has(binding.identity))
      return fail(new RouteBlocked('ATTEMPT_BUDGET_EXHAUSTED'))
    turn.visited.add(binding.identity)
    circuit.enter(requestId, this.now())
    const account = store.get('accounts', binding.identity)!
    this.#phase(requestId, 'checking-official-login', account.identity)
    try {
      await this.#logins.check(account, signal)
    } catch (error) {
      if (
        !(error instanceof RouteBlocked) ||
        error.code !== 'SUBSCRIPTION_LOGIN_REQUIRED' ||
        profileLoginHeld(store, account.profileRef)
      )
        return fail(error)
      router.loginRequired(account.identity)
      attempt.evidence = this.#evidence(turn, 'SUBSCRIPTION_LOGIN_REQUIRED', error)
      this.#handOver(turn)
      try {
        router.migrate({ ...req, now: this.now() }, 'unavailable', true)
      } catch {
        return fail(error)
      }
      return { kind: 'migrate' }
    }
    const current = store.get('accounts', account.identity)
    if (!current?.extraUsageOffConfirmedAt)
      return fail(new RouteBlocked('EXTRA_USAGE_OFF_UNCONFIRMED'))
    if (!stateAllows(current.state, 'routable') || current.profileRef !== account.profileRef)
      return fail(new RouteBlocked('ACCOUNT_STATE_CHANGED'))
    this.#phase(requestId, 'generating', account.identity)
    let holder = this.#bridges.get(key)
    if (holder && holder.generation !== binding.generation) {
      await this.#bridges.drop(key)
      holder = undefined
    }
    const observation: AttemptObservation = { sdkRetries: 0 }
    const attemptStartedAt = this.now()
    turn.observed = observation
    if (holder) {
      if (holder.state.actualModel !== undefined) observation.actualModel = holder.state.actualModel
      holder.state = observation
    } else {
      const bound = { ...binding }
      holder = this.#bridges.open(key, binding.generation, observation, (created) =>
        startBridge(this.#bridgeStart, account, (event) =>
          observeSdk(store, router, bound, created.state, event, this.now()),
        ),
      )
    }
    let terminal: FinishChunk | undefined,
      thrown: unknown,
      visible = false
    try {
      for await (const chunk of holder.manager.stream({ ...options, signal }, model)) {
        router.fence(key, binding.generation)
        if (signal.aborted) throw new RouteBlocked('ABORTED')
        if (chunk.type === 'usage') attempt.usage = addUsage(attempt.usage, chunk.usage)
        if (chunk.type === 'finish') {
          terminal = chunk
          continue
        }
        if (chunk.type !== 'usage') {
          visible = true
          turn.firstOutputAt ??= this.now()
          if (chunk.type === 'block-end' && chunk.block.type === 'tool-call')
            proposeToolCall(turn, binding, chunk.block)
        }
        yield chunk
      }
    } catch (error) {
      thrown = error
    }
    attempt.sdkRetries = observation.sdkRetries
    turn.sdkRetries += observation.sdkRetries
    if (thrown !== undefined || terminal?.reason.kind === 'error') {
      if (
        (observation.failure === 'auth' &&
          !(await this.#logins.recheck(account.identity, signal))) ||
        observation.failure === 'suspended' ||
        observation.failure === 'billing'
      ) {
        const failure = observation.failure
        updateAccount(store, account.identity, (latest) =>
          failure === 'suspended'
            ? suspended(latest)
            : authRequired(latest, { revokeExtraUsage: failure === 'billing' }),
        )
      }
      const thrownCode = failureCode(thrown, '')
      if (
        observation.failure === 'server' ||
        (thrown instanceof RouteBlocked && thrownCode === 'SDK_RETRY_BUDGET_EXHAUSTED') ||
        thrownCode === 'CLAUDE_TRANSPORT_ERROR'
      )
        circuit.fail(this.now())
      if (
        observation.failure === 'quota' &&
        !visible &&
        ledger.unresolved(key).length === 0 &&
        turn.sdkRetries === 0 &&
        attempt.number < this.#maxAttempts &&
        !signal.aborted
      ) {
        attempt.evidence = this.#evidence(
          turn,
          failureCode(
            thrown,
            terminal?.reason.kind === 'error'
              ? terminal.reason.failure.code
              : 'SUBSCRIPTION_PROVIDER_FAILED',
          ),
          thrown,
        )
        this.#handOver(turn)
        await this.#bridges.drop(key)
        router.migrate({ ...req, now: this.now() }, 'quota', true)
        return { kind: 'migrate' }
      }
      if (thrown !== undefined) return fail(thrown)
    }
    if (!terminal) return fail(new RouteBlocked('MISSING_TERMINAL'))
    if (terminal.reason.kind === 'stop' || terminal.reason.kind === 'tool-calls') {
      circuit.success()
      router.served(binding.identity, model, attemptStartedAt, this.now())
    }
    commitBinding(turn, binding)
    turn.outcome = usageOutcome(terminal.reason.kind)
    if (terminal.reason.kind === 'error')
      attempt.evidence = this.#evidence(turn, terminal.reason.failure.code)
    if (turn.outcome === 'error' || turn.outcome === 'aborted') await this.#bridges.drop(key)
    return { kind: 'finished', terminal }
  }
  /** The attempt gives up its account: its usage is recorded and its reservation freed. */
  #handOver(turn: Turn): void {
    recordAttempt(turn, this.now())
    turn.router.release(turn.requestId)
    this.#capacity.notify()
  }
  #evidence(turn: Turn, code: string, error?: unknown): FailureEvidence {
    return failureEvidence(
      turn,
      {
        phase: this.#pending.get(turn.requestId)?.phase ?? 'unknown',
        process: this.#bridges.get(turn.key)?.manager.processExit,
        now: () => this.now(),
      },
      code,
      error,
    )
  }
  async dispose(): Promise<void> {
    this.#closed = true
    for (const c of this.#controllers) c.abort()
    this.#capacity.notify()
    await this.#bridges.disposeAll()
    this.#closeIfIdle()
  }
}
