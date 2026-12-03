import { createHash } from 'node:crypto'
import { profileLoginHeld } from '../login-exchange.js'
import { StateStore } from '../storage/store.js'
import {
  preferredAccountLabel,
  RouteBlocked,
  subscriptionLoginRequired,
  type Account,
  type Binding,
  type QuotaWindow,
  type Reservation,
} from './types.js'
export interface RouteRequest {
  session: string
  requestId: string
  model: string
  effort?: string
  now: number
}
export function matchesScope(scope: string, model: string): boolean {
  return (
    scope === '*' ||
    scope === model ||
    (['opus', 'sonnet', 'haiku'].includes(scope) && model.startsWith('claude-' + scope + '-'))
  )
}
// Claude can lift a limit before its stored reset, and only a real request can show that.
export const HARD_BLOCK_PROBE_INTERVAL_MS = 5 * 60_000
function activeBlocks(account: Account, model: string, now: number): QuotaWindow[] {
  return account.windows.filter(
    (w) => matchesScope(w.scope, model) && (w.hardBlockedUntil ?? 0) > now,
  )
}
export function blockedUntil(
  account: Account,
  model: string,
  now: number,
  probe = true,
): number | undefined {
  const blocks = activeBlocks(account, model, now)
  if (!blocks.length) return undefined
  const until = Math.max(...blocks.map((w) => w.hardBlockedUntil!))
  if (!probe) return until
  const probeAt =
    Math.max(...blocks.map((w) => w.probedAt ?? w.observedAt)) + HARD_BLOCK_PROBE_INTERVAL_MS
  if (probeAt <= now) return undefined
  return Math.min(probeAt, until)
}
export function availableWork(
  account: Account,
  model: string,
  now: number,
  reservations: readonly Reservation[],
): number | undefined {
  const windows = account.windows.filter(
    (w) => matchesScope(w.scope, model) && (w.resetsAt === undefined || w.resetsAt > now),
  )
  if (!windows.length || windows.some((w) => w.remainingWork === undefined)) return undefined
  return Math.max(
    0,
    Math.min(
      ...windows.map(
        (w) =>
          w.remainingWork! -
          reservations
            .filter((r) => r.identity === account.identity && r.epochs[w.key] === w.epoch)
            .reduce((n, r) => n + r.predictedWork, 0),
      ),
    ),
  )
}
export function serves(account: Account, model: string, effort: string | undefined): boolean {
  const efforts = account.models[model]
  return efforts !== undefined && (effort === undefined || efforts.includes(effort))
}
function eligible(
  a: Account,
  req: RouteRequest,
  excluded: ReadonlySet<string>,
  profileHeld: (profileRef: string) => boolean,
): boolean {
  return (
    !excluded.has(a.identity) &&
    !profileHeld(a.profileRef) &&
    ['READY', 'DRAINING', 'COOLDOWN'].includes(a.state) &&
    serves(a, req.model, req.effort)
  )
}
// A probe spends a user's turn, so it is only worth it when no unblocked account can serve.
function probeAllowed(
  accounts: readonly Account[],
  req: RouteRequest,
  excluded: ReadonlySet<string>,
  profileHeld: (profileRef: string) => boolean,
): boolean {
  return !accounts.some(
    (a) => eligible(a, req, excluded, profileHeld) && !activeBlocks(a, req.model, req.now).length,
  )
}
function tie(session: string, id: string): string {
  return createHash('sha256')
    .update(session + '\0' + id)
    .digest('hex')
}
export function choose(
  accounts: readonly Account[],
  req: RouteRequest,
  reservations: readonly Reservation[],
  excluded = new Set<string>(),
  profileHeld: (profileRef: string) => boolean = () => false,
): Account {
  const unique = [...new Map(accounts.map((a) => [a.identity, a])).values()]
  const probe = probeAllowed(unique, req, excluded, profileHeld)
  const candidates = unique.filter(
    (a) =>
      eligible(a, req, excluded, profileHeld) &&
      blockedUntil(a, req.model, req.now, probe) === undefined &&
      reservations.filter((r) => r.identity === a.identity).length < a.parallelLimit,
  )
  if (!candidates.length) {
    const times = unique
      .map((a) => blockedUntil(a, req.model, req.now, probe))
      .filter((v): v is number => v !== undefined)
    throw new RouteBlocked('POOL_UNAVAILABLE', times.length ? Math.min(...times) : undefined)
  }
  const load = (a: Account) => reservations.filter((r) => r.identity === a.identity).length
  // Work estimates are comparable; percentages across plans are deliberately not.
  candidates.sort(
    (a, b) =>
      load(a) - load(b) ||
      Number(a.state === 'DRAINING') - Number(b.state === 'DRAINING') ||
      (availableWork(b, req.model, req.now, reservations) ?? 0) -
        (availableWork(a, req.model, req.now, reservations) ?? 0) ||
      Number(b.isDefault ?? false) - Number(a.isDefault ?? false) ||
      tie(req.session, a.identity).localeCompare(tie(req.session, b.identity)),
  )
  // If all estimates say exhausted, admit at most one real job per identity.
  const first = candidates.find(
    (a) => (availableWork(a, req.model, req.now, reservations) ?? 1) > 0 || load(a) === 0,
  )
  if (!first) throw new RouteBlocked('ESTIMATE_PROBE_IN_FLIGHT')
  return first
}
export class StickyRouter {
  constructor(readonly store: StateStore) {}
  register(account: Account): void {
    const old = this.store.get<Account>('accounts', account.identity)
    this.store.set(
      'accounts',
      account.identity,
      old
        ? {
            ...account,
            aliases: [...new Set([...old.aliases, ...account.aliases])],
            windows: old.windows,
          }
        : account,
    )
  }
  route(req: RouteRequest): Binding {
    return this.store.transaction(() => {
      const reservations = this.store.list<Reservation>('reservations')
      const previous = this.store.get<Binding>('bindings', req.session)
      let binding: Binding
      if (previous) {
        const account = this.store.get<Account>('accounts', previous.identity)
        if (account?.state === 'LOGIN_REQUIRED')
          throw subscriptionLoginRequired(
            preferredAccountLabel(account.aliases, account.profileRef),
          )
        if (!account || !['READY', 'DRAINING', 'COOLDOWN'].includes(account.state))
          throw new RouteBlocked('BOUND_ACCOUNT_UNAVAILABLE')
        if (!serves(account, req.model, req.effort))
          throw new RouteBlocked('MODEL_CAPABILITY_UNAVAILABLE')
        const until = blockedUntil(
          account,
          req.model,
          req.now,
          probeAllowed(
            this.store.list<Account>('accounts'),
            req,
            new Set([account.identity]),
            (p) => profileLoginHeld(this.store, p),
          ),
        )
        if (until !== undefined) throw new RouteBlocked('BOUND_ACCOUNT_COOLDOWN', until)
        if (profileLoginHeld(this.store, account.profileRef))
          throw subscriptionLoginRequired(
            preferredAccountLabel(account.aliases, account.profileRef),
          )
        if (reservations.some((r) => r.session === req.session))
          throw new RouteBlocked('SESSION_BUSY')
        if (
          reservations.filter((r) => r.identity === account.identity).length >=
          account.parallelLimit
        )
          throw new RouteBlocked('ACCOUNT_QUEUE')
        binding =
          previous.model === req.model && previous.effort === req.effort
            ? previous
            : {
                ...previous,
                model: req.model,
                ...(req.effort ? { effort: req.effort } : {}),
                generation: previous.generation + 1,
                reason: 'explicit-model-or-effort-change',
              }
        if (req.effort === undefined) delete binding.effort
      } else {
        const account = choose(
          this.store.list<Account>('accounts'),
          req,
          reservations,
          new Set<string>(),
          (profileRef) => profileLoginHeld(this.store, profileRef),
        )
        binding = {
          key: req.session,
          identity: account.identity,
          model: req.model,
          ...(req.effort ? { effort: req.effort } : {}),
          generation: 1,
          committedCursor: 0,
          pendingTools: [],
          reason: 'work-conserving-sticky',
        }
      }
      const account = this.store.get<Account>('accounts', binding.identity)!
      if (profileLoginHeld(this.store, account.profileRef))
        throw subscriptionLoginRequired(preferredAccountLabel(account.aliases, account.profileRef))
      const probes = activeBlocks(account, req.model, req.now)
      for (const w of probes) w.probedAt = req.now
      if (probes.length) this.store.set('accounts', account.identity, account)
      this.store.set('bindings', req.session, binding)
      this.store.set('reservations', req.requestId, {
        requestId: req.requestId,
        session: req.session,
        identity: binding.identity,
        createdAt: req.now,
        predictedWork: 1,
        epochs: Object.fromEntries(account.windows.map((w) => [w.key, w.epoch])),
      } satisfies Reservation)
      return binding
    })
  }
  release(requestId: string): void {
    this.store.delete('reservations', requestId)
  }
  observe(identity: string, window: QuotaWindow): void {
    const a = this.store.get<Account>('accounts', identity)
    if (!a) return
    const old = a.windows.find((w) => w.key === window.key && w.scope === window.scope)
    if (old && old.observedAt > window.observedAt) return
    a.windows = a.windows.filter((w) => !(w.key === window.key && w.scope === window.scope))
    a.windows.push(window)
    this.store.set('accounts', identity, a)
  }
  /** A turn the account completed for this model outranks every block stored before it began. */
  served(identity: string, model: string, since: number, now: number): void {
    const a = this.store.get<Account>('accounts', identity)
    if (!a) return
    const stale = activeBlocks(a, model, now).filter((w) => w.observedAt < since)
    for (const w of stale) {
      delete w.hardBlockedUntil
      delete w.probedAt
      w.observedAt = now
    }
    if (stale.length) this.store.set('accounts', identity, a)
  }
  /** A failed official login check is account state: routing stops until a login verifies. */
  loginRequired(identity: string): void {
    const a = this.store.get<Account>('accounts', identity)
    if (!a || a.state === 'LOGIN_REQUIRED') return
    a.state = 'LOGIN_REQUIRED'
    this.store.set('accounts', identity, a)
  }
  migrate(
    req: RouteRequest,
    reason: 'quota' | 'unavailable' | 'capability',
    safeBoundary: boolean,
  ): Binding {
    if (!safeBoundary) throw new RouteBlocked('UNSAFE_MIGRATION')
    return this.store.transaction(() => {
      const old = this.store.get<Binding>('bindings', req.session)
      if (!old || old.pendingTools.length) throw new RouteBlocked('OUTCOME_UNKNOWN')
      const previousAccount = this.store.get<Account>('accounts', old.identity)
      let bindingReason: string
      switch (reason) {
        case 'quota':
          if (
            !previousAccount ||
            !['READY', 'DRAINING', 'COOLDOWN'].includes(previousAccount.state)
          )
            throw new RouteBlocked('BOUND_ACCOUNT_UNAVAILABLE')
          if (blockedUntil(previousAccount, req.model, req.now, false) === undefined)
            throw new RouteBlocked('QUOTA_MIGRATION_UNCONFIRMED')
          bindingReason = 'confirmed-quota-migration'
          break
        case 'unavailable':
          if (
            previousAccount !== undefined &&
            previousAccount.state !== 'DISABLED' &&
            previousAccount.state !== 'LOGIN_REQUIRED'
          )
            throw new RouteBlocked('BOUND_ACCOUNT_UNAVAILABLE')
          bindingReason = 'bound-account-replaced'
          break
        case 'capability':
          if (
            !previousAccount ||
            !['READY', 'DRAINING', 'COOLDOWN'].includes(previousAccount.state)
          )
            throw new RouteBlocked('BOUND_ACCOUNT_UNAVAILABLE')
          if (serves(previousAccount, req.model, req.effort))
            throw new RouteBlocked('CAPABILITY_MIGRATION_UNCONFIRMED')
          if (
            !this.store
              .list<Account>('accounts')
              .some(
                (a) =>
                  a.identity !== old.identity &&
                  ['READY', 'DRAINING', 'COOLDOWN'].includes(a.state) &&
                  serves(a, req.model, req.effort),
              )
          )
            throw new RouteBlocked('MODEL_CAPABILITY_UNAVAILABLE')
          bindingReason = 'bound-account-lost-capability'
          break
        default: {
          const unexpected: never = reason
          throw new RouteBlocked('UNSAFE_MIGRATION', undefined, { cause: unexpected })
        }
      }
      if (this.store.list<Reservation>('reservations').some((r) => r.session === req.session))
        throw new RouteBlocked('SESSION_BUSY')
      const account = choose(
        this.store.list<Account>('accounts'),
        req,
        this.store.list<Reservation>('reservations'),
        new Set([old.identity]),
        (profileRef) => profileLoginHeld(this.store, profileRef),
      )
      const next: Binding = {
        ...old,
        identity: account.identity,
        generation: old.generation + 1,
        reason: bindingReason,
      }
      delete next.sdkSessionId
      this.store.set('bindings', req.session, next)
      return next
    })
  }
  fence(session: string, generation: number): void {
    if (this.store.get<Binding>('bindings', session)?.generation !== generation)
      throw new RouteBlocked('STALE_GENERATION')
  }
}
