import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { profileEnvironment, verifyAccount } from '../auth/official.js'
import { ACCOUNT_ALIAS, disabled, type Account } from '../accounts/account.js'
import { bindLoginGate, ProfileLoginGate } from '../accounts/login-hold.js'
import {
  admitLogin,
  extractAuthorizeUrl,
  LOGIN_CHILD_TIMEOUT_MS,
  LOGIN_CODE_TIMEOUT_MS,
  resolveLoginTarget,
  stepLogin,
  toLoginView,
} from '../login-exchange.js'
import type { ExchangeState, LoginEffect, LoginEvent, LoginStep } from '../login-exchange.js'
import {
  commitVerifiedLogin,
  discardStagingKeychain,
  mirrorProfileReady,
} from '../login-install.js'
import { failureCode, parseLoginPayload, parseProfileRef } from '../login-view.js'
import type { Alias, FailureCode, LoginIntent, LoginView, ProfileRef } from '../login-view.js'
import { UsageHistory } from '../metrics/history.js'
import { listedModelId } from '../models.js'
import { KeyedQueue } from '../routing/control.js'
import { StickyRouter } from '../routing/router.js'
import { RouteBlocked, type Binding } from '../routing/types.js'
import { StateStore, updateAccount } from '../storage/store.js'
import { spawnLoginPty, type LoginPty } from './login-pty.js'

const SCRAPE_LIMIT = 65_536

type RunningState = Extract<
  ExchangeState,
  { phase: 'idle' | 'spawning' | 'awaiting_code' | 'writing_code' }
>
type VerifyingState = Extract<ExchangeState, { phase: 'verifying' }>
type SettledState = Extract<ExchangeState, { phase: 'ready' | 'failed' }>

/** The temporary profile the login CLI writes to. `dir` is '' once it has been discarded. */
interface Staging {
  dir: string
}

/** The login CLI while it runs: its pty, output not yet scraped for the URL, and its timeout. */
interface LoginProcess {
  child: LoginPty | undefined
  buffer: string
  timer: ReturnType<typeof setTimeout> | undefined
}

/**
 * Each stage holds only the resources its phases own. `child` outlives the running stage
 * because stopping a verifying or settled exchange still kills it.
 */
type Stage =
  | {
      readonly kind: 'running'
      state: RunningState
      readonly staging: Staging
      readonly cli: LoginProcess
    }
  | {
      readonly kind: 'verifying'
      readonly state: VerifyingState
      readonly staging: Staging
      readonly child: LoginPty | undefined
      verifyTask: Promise<void> | undefined
    }
  | { readonly kind: 'settled'; readonly state: SettledState; readonly child: LoginPty | undefined }

interface Exchange {
  readonly profileRef: ProfileRef
  readonly alias: Alias
  readonly extraUsageOff: boolean
  readonly previousIdentity: string | undefined
  stage: Stage
}

function childOf(stage: Stage): LoginPty | undefined {
  return stage.kind === 'running' ? stage.cli.child : stage.child
}

/** The stage for `state`, moving the resources `from` owns. A running stage changes in place. */
function enter(from: Stage, state: ExchangeState): Stage {
  switch (state.phase) {
    case 'idle':
    case 'spawning':
    case 'awaiting_code':
    case 'writing_code':
      if (from.kind !== 'running') break
      from.state = state
      return from
    case 'verifying':
      if (from.kind !== 'running') break
      return {
        kind: 'verifying',
        state,
        staging: from.staging,
        child: from.cli.child,
        verifyTask: undefined,
      }
    case 'ready':
    case 'failed':
      return { kind: 'settled', state, child: childOf(from) }
    default: {
      const _exhaustive: never = state
      return _exhaustive
    }
  }
  throw new Error(`login exchange cannot enter ${state.phase} from a ${from.kind} stage`)
}

function stopTimer(cli: LoginProcess): void {
  if (cli.timer !== undefined) clearTimeout(cli.timer)
  cli.timer = undefined
}

function discardStaging(staging: Staging): void {
  if (staging.dir === '') return
  const dir = staging.dir
  rmSync(dir, { recursive: true, force: true })
  staging.dir = ''
  discardStagingKeychain(dir)
}

function routeBindings(store: StateStore): (identity: string) => string | null {
  if (!store.indexed || store.missingIndexKey('bindings')) {
    const bindings = store.list('bindings')
    return (identity) =>
      bindings.filter((binding) => binding.identity === identity).at(-1)?.reason ?? null
  }
  return (identity) =>
    store.queryValues<Binding>(
      `SELECT value FROM state INDEXED BY state_binding_identity
       WHERE collection = 'bindings' AND k1 = ? ORDER BY key DESC LIMIT 1`,
      identity,
    )[0]?.reason ?? null
}

export class AccountController {
  readonly locks = new KeyedQueue()
  readonly gate = new ProfileLoginGate()
  readonly exchanges = new Map<string, Exchange>()
  #depth = 0

  constructor(
    readonly state: () => StateStore,
    readonly command: string,
    readonly defaults = { model: 'opus' },
    readonly deps: {
      verify?: typeof verifyAccount
      spawnLogin?: (command: string, profileRef: ProfileRef) => LoginPty
      pending?: () => readonly { phase: string; identity?: string }[]
      retireIdle?: (profileRef: string) => void
      commit?: (stagingDir: string, profileRef: string) => Promise<void>
    } = {},
  ) {}

  status() {
    const s = this.state(),
      reservations = s.list('reservations'),
      bindings = routeBindings(s)
    return {
      pending: this.deps.pending?.() ?? [],
      defaultModel: s.get('preferences', 'default-model') ?? this.defaults.model,
      accounts: s.list('accounts').map((a) => ({
        id: a.identity,
        aliases: a.aliases,
        state: a.state,
        verifiedAt: a.verifiedAt,
        billingSafety: a.extraUsageOffConfirmedAt ? 'user-confirmed-off' : 'unverified',
        isDefault: a.isDefault ?? false,
        inFlight: reservations.filter((r) => r.identity === a.identity).length,
        models: a.models,
        ...(a.modelMetadata ? { modelMetadata: a.modelMetadata } : {}),
        windows: a.windows.map((w) => ({
          ...w,
          remaining:
            w.utilization === undefined || (w.resetsAt !== undefined && w.resetsAt <= Date.now())
              ? null
              : Math.max(0, 1 - w.utilization),
        })),
        lastRouteReason: bindings(a.identity),
      })),
      usage: new UsageHistory(s).summary(),
    }
  }

  async execute(action: string, payload: unknown): Promise<unknown> {
    if (action === 'status') return this.status()
    if (action === 'login') return this.login(parseLoginPayload(payload))
    if (!payload || typeof payload !== 'object' || Array.isArray(payload))
      throw new RouteBlocked('INVALID_PAYLOAD')
    const p = payload as Record<string, unknown>,
      s = this.state()
    if (action === 'setModel') {
      const accounts = s.list('accounts')
      const model = typeof p.model === 'string' ? listedModelId(accounts, p.model) : undefined
      if (model === undefined || !accounts.some((a) => a.state !== 'DISABLED' && a.models[model]))
        throw new RouteBlocked('MODEL_CAPABILITY_UNAVAILABLE')
      s.set('preferences', 'default-model', model)
      return this.status()
    }
    if (typeof p.alias !== 'string' || !ACCOUNT_ALIAS.test(p.alias))
      throw new RouteBlocked('INVALID_ALIAS')
    const alias = p.alias,
      release = await this.locks.acquire('account-management')
    try {
      const old = s.list('accounts').find((a) => a.aliases.includes(alias))
      if (action === 'add' || action === 'verify') {
        if (action === 'verify' && !old) throw new RouteBlocked('ACCOUNT_NOT_FOUND')
        if (p.profile !== undefined && typeof p.profile !== 'string')
          throw new RouteBlocked('INVALID_PROFILE')
        const profile = typeof p.profile === 'string' ? p.profile : (old?.profileRef ?? 'default')
        profileEnvironment(profile)
        let account: Account
        try {
          account = await (this.deps.verify ?? verifyAccount)(
            s,
            this.command,
            alias,
            profile,
            p.extraUsageOff === true || Boolean(old?.extraUsageOffConfirmedAt),
          )
        } catch (error) {
          // Only the profile this row already points at can prove its login is gone.
          if (
            old &&
            profile === old.profileRef &&
            error instanceof RouteBlocked &&
            error.code === 'SUBSCRIPTION_LOGIN_REQUIRED'
          )
            new StickyRouter(s).loginRequired(old.identity)
          throw error
        }
        if (old && old.identity !== account.identity)
          throw new RouteBlocked('ALIAS_IDENTITY_CHANGED')
        if (old?.isDefault) account.isDefault = true
        new StickyRouter(s).register(account)
      } else {
        if (!old) throw new RouteBlocked('ACCOUNT_NOT_FOUND')
        if (action === 'remove') {
          if (s.list('reservations').some((r) => r.identity === old.identity))
            throw new RouteBlocked('ACCOUNT_BUSY')
          updateAccount(s, old.identity, (account) => {
            const kept = { ...account, aliases: account.aliases.filter((a) => a !== alias) }
            return kept.aliases.length ? kept : disabled(kept)
          })
        } else if (action === 'setDefault') {
          if (old.state === 'DISABLED') throw new RouteBlocked('ACCOUNT_NOT_READY')
          s.transaction(() => {
            for (const a of s.list('accounts'))
              s.set('accounts', a.identity, { ...a, isDefault: a.identity === old.identity })
          })
        } else throw new RouteBlocked('UNKNOWN_ACTION')
      }
      return this.status()
    } finally {
      release()
    }
  }

  async login(
    intent: LoginIntent,
  ): Promise<ReturnType<AccountController['status']> & { exchange: LoginView }> {
    switch (intent.op) {
      case 'open': {
        const exchange = await this.#begin(intent)
        await this.#verified(exchange)
        return this.#respond(exchange)
      }
      case 'paste':
        return this.#paste(intent)
      case 'close':
        return this.#close(intent)
      case 'read':
        return this.#read(intent.target)
      default: {
        const _exhaustive: never = intent
        return _exhaustive
      }
    }
  }

  dispose(): void {
    for (const exchange of this.exchanges.values()) this.#teardown(exchange)
    this.exchanges.clear()
  }

  async #begin(intent: Extract<LoginIntent, { op: 'open' }>): Promise<Exchange> {
    const release = await this.locks.acquire('account-management')
    let inserted: Exchange | undefined
    let staging: Staging | undefined
    try {
      const store = this.state()
      bindLoginGate(store, this.gate)
      const accounts = store.list('accounts')
      const resolved = resolveLoginTarget(intent.target, accounts, intent.extraUsageOff)
      const existing = this.exchanges.get(resolved.profileRef)
      if (
        existing &&
        existing.stage.state.phase !== 'idle' &&
        (existing.stage.kind !== 'settled' || existing.stage.state.attempt === intent.attempt)
      )
        return existing
      const admitted = admitLogin({
        rowStates: resolved.rowStates,
        reservationsForProfile: this.#reservations(store, resolved.profileRef),
      })
      if (!admitted.ok) throw new RouteBlocked(admitted.code)
      const previous = this.#previous(intent.target, accounts, resolved.profileRef, resolved.alias)
      staging = { dir: mkdtempSync(join(tmpdir(), 'dsh-claude-login-')) }
      const created: Exchange = {
        profileRef: resolved.profileRef,
        alias: resolved.alias,
        extraUsageOff: resolved.extraUsageOff,
        previousIdentity: previous,
        stage: {
          kind: 'running',
          state: { phase: 'idle' },
          staging,
          cli: { child: undefined, buffer: '', timer: undefined },
        },
      }
      if (!resolved.rowStates.includes('READY')) this.gate.hold(resolved.profileRef)
      this.exchanges.set(resolved.profileRef, created)
      inserted = created
      this.#apply(created, {
        type: 'begin',
        attempt: intent.attempt,
        accountLabel: resolved.accountLabel,
        profileRef: resolved.profileRef,
      })
      return created
    } catch (error) {
      if (inserted !== undefined) {
        this.#teardown(inserted)
        this.exchanges.delete(inserted.profileRef)
      } else if (staging !== undefined) rmSync(staging.dir, { recursive: true, force: true })
      throw error
    } finally {
      release()
    }
  }

  async #paste(intent: Extract<LoginIntent, { op: 'paste' }>) {
    const exchange = this.#require(intent.target)
    const reaction = this.#apply(exchange, {
      type: 'paste',
      attempt: intent.attempt,
      code: intent.code,
    })
    if (reaction === 'reject_not_ready') throw new RouteBlocked('LOGIN_NOT_READY')
    await this.#verified(exchange)
    return this.#respond(exchange)
  }

  async #close(intent: Extract<LoginIntent, { op: 'close' }>) {
    const exchange = this.#require(intent.target)
    this.#apply(exchange, { type: 'cancel', attempt: intent.attempt })
    return this.#respond(exchange)
  }

  async #read(target: LoginIntent['target']) {
    const exchange = this.#require(target)
    await this.#verified(exchange)
    return this.#respond(exchange)
  }

  async #verified(exchange: Exchange): Promise<void> {
    const stage = exchange.stage
    if (stage.kind === 'verifying' && stage.verifyTask) await stage.verifyTask
  }

  #require(target: LoginIntent['target']): Exchange {
    const resolved = resolveLoginTarget(target, this.state().list('accounts'), false)
    const exchange = this.exchanges.get(resolved.profileRef)
    if (!exchange || exchange.stage.state.phase === 'idle')
      throw new RouteBlocked('LOGIN_NOT_READY')
    return exchange
  }

  #respond(exchange: Exchange): ReturnType<AccountController['status']> & { exchange: LoginView } {
    if (exchange.stage.state.phase === 'idle') throw new RouteBlocked('LOGIN_NOT_READY')
    return { ...this.status(), exchange: toLoginView(exchange.stage.state) }
  }

  #reservations(store: StateStore, profileRef: string): number {
    const identities = new Set(
      store
        .list('accounts')
        .filter((account) => account.profileRef === profileRef)
        .map((account) => account.identity),
    )
    return store.list('reservations').filter((reservation) => identities.has(reservation.identity))
      .length
  }

  #previous(
    target: LoginIntent['target'],
    accounts: readonly Account[],
    profileRef: string,
    alias: string,
  ): string | undefined {
    switch (target.kind) {
      case 'identity':
        return target.identity
      case 'alias':
      case 'profile':
        return (
          accounts.find(
            (account) => account.profileRef === profileRef && account.aliases.includes(alias),
          )?.identity ?? accounts.find((account) => account.profileRef === profileRef)?.identity
        )
      default: {
        const _exhaustive: never = target
        return _exhaustive
      }
    }
  }

  /** Steps the machine, then runs its effects against the resources of the stage it left. */
  #apply(exchange: Exchange, event: LoginEvent): LoginStep['reaction'] {
    this.#depth += 1
    try {
      const from = exchange.stage
      const step = stepLogin(from.state, event)
      if (step.reaction !== 'applied') return step.reaction
      const next = enter(from, step.state)
      exchange.stage = next
      for (const effect of step.effects) this.#run(exchange, from, effect)
      if (next.kind === 'settled' && from.kind !== 'settled') discardStaging(from.staging)
      return 'applied'
    } finally {
      this.#depth -= 1
      if (this.#depth === 0) this.#drain(exchange)
    }
  }

  #run(exchange: Exchange, from: Stage, effect: LoginEffect): void {
    const cli = from.kind === 'running' ? from.cli : undefined
    switch (effect.type) {
      case 'spawn':
        if (from.kind === 'running') this.#spawn(exchange, from.staging, from.cli)
        return
      case 'arm_timer':
        this.#arm(exchange, effect.limit)
        return
      case 'clear_timer':
        if (cli) stopTimer(cli)
        return
      case 'write_code':
        cli?.child?.write(effect.code + '\r')
        return
      case 'kill':
        childOf(from)?.kill()
        return
      case 'verify': {
        const now = exchange.stage
        if (now.kind === 'verifying') now.verifyTask ??= this.#verify(exchange, now)
        return
      }
      case 'release_gate':
        this.gate.release(exchange.profileRef)
        return
      case 'discard_buffer':
        if (cli) cli.buffer = ''
        return
      default: {
        const _exhaustive: never = effect
        return _exhaustive
      }
    }
  }

  #spawn(exchange: Exchange, staging: Staging, cli: LoginProcess): void {
    const child = (this.deps.spawnLogin ?? spawnLoginPty)(
      this.command,
      parseProfileRef(staging.dir),
    )
    cli.child = child
    child.onData((chunk) => {
      const now = exchange.stage
      if (now.kind !== 'running' || now.state.phase !== 'spawning') return
      now.cli.buffer = (now.cli.buffer + chunk).slice(-SCRAPE_LIMIT)
      if (this.#depth === 0) this.#drain(exchange)
    })
    child.onExit((event) => {
      const ok = event.exitCode === 0 && (event.signal === undefined || event.signal === 0)
      this.#apply(exchange, { type: 'child_exit', ok })
    })
  }

  // Effects run in order, so an earlier one may already have moved the exchange on.
  #arm(exchange: Exchange, limit: 'spawn' | 'code'): void {
    const now = exchange.stage
    if (now.kind !== 'running' || now.state.phase === 'idle') return
    const cli = now.cli
    if (cli.timer !== undefined) clearTimeout(cli.timer)
    cli.timer = setTimeout(
      () => {
        cli.timer = undefined
        this.#apply(exchange, { type: 'timeout' })
      },
      limit === 'code' ? LOGIN_CODE_TIMEOUT_MS : LOGIN_CHILD_TIMEOUT_MS,
    )
    cli.timer.unref()
  }

  #drain(exchange: Exchange): void {
    const now = exchange.stage
    if (now.kind !== 'running' || now.state.phase !== 'spawning' || now.cli.buffer.length === 0)
      return
    const url = extractAuthorizeUrl(now.cli.buffer)
    if (url === undefined) return
    this.#apply(exchange, { type: 'authorize_url', url })
  }

  #teardown(exchange: Exchange): void {
    const stage = exchange.stage
    if (stage.kind === 'running') {
      stopTimer(stage.cli)
      stage.cli.child?.kill()
      stage.cli.buffer = ''
      discardStaging(stage.staging)
    } else {
      stage.child?.kill()
      if (stage.kind === 'verifying') discardStaging(stage.staging)
    }
    this.gate.release(exchange.profileRef)
  }

  async #verify(exchange: Exchange, stage: Extract<Stage, { kind: 'verifying' }>): Promise<void> {
    let outcome: { account: Account } | { failureCode: FailureCode }
    try {
      const account = await (this.deps.verify ?? verifyAccount)(
        this.state(),
        this.command,
        exchange.alias,
        stage.staging.dir,
        exchange.extraUsageOff,
      )
      outcome =
        account.state === 'READY'
          ? { account }
          : { failureCode: failureCode(new RouteBlocked('LOGIN_INCOMPLETE')) }
    } catch (error) {
      outcome = { failureCode: failureCode(error) }
    }
    await this.#settle(exchange, outcome)
  }

  async #settle(
    exchange: Exchange,
    outcome: { account: Account } | { failureCode: FailureCode },
  ): Promise<void> {
    const release = await this.locks.acquire('account-management')
    try {
      const stage = exchange.stage
      if (this.exchanges.get(exchange.profileRef) !== exchange || stage.kind !== 'verifying') return
      if ('failureCode' in outcome) {
        this.#apply(exchange, { type: 'verify_failed', failureCode: outcome.failureCode })
        return
      }
      const store = this.state()
      const previous = exchange.previousIdentity
        ? store.get('accounts', exchange.previousIdentity)
        : undefined
      if (previous && previous.identity !== outcome.account.identity) {
        this.#apply(exchange, {
          type: 'verify_failed',
          failureCode: failureCode(new RouteBlocked('ALIAS_IDENTITY_CHANGED')),
        })
        return
      }
      const committed = { ...outcome.account, profileRef: exchange.profileRef }
      if (previous?.isDefault) committed.isDefault = true
      try {
        await (this.deps.commit ?? commitVerifiedLogin)(stage.staging.dir, exchange.profileRef)
      } catch (error) {
        this.#apply(exchange, { type: 'verify_failed', failureCode: failureCode(error) })
        return
      }
      new StickyRouter(store).register(committed)
      this.deps.retireIdle?.(exchange.profileRef)
      mirrorProfileReady(store.directory, committed)
      this.#apply(exchange, { type: 'verify_ok' })
    } finally {
      release()
    }
  }
}
