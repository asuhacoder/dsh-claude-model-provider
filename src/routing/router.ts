import { createHash } from 'node:crypto'
import {
  loginRequired,
  preferredAccountLabel,
  routable,
  stateAllows,
  subscriptionLoginRequired,
  type Account,
  type QuotaWindow,
} from '../accounts/account.js'
import { profileLoginHeld } from '../accounts/login-hold.js'
import {
  activeBlocks,
  availableWork,
  blockedUntil,
  withObservedWindow,
  withServedModel,
} from '../accounts/quota.js'
import { StateStore, updateAccount } from '../storage/store.js'
import { RouteBlocked, type Binding, type Reservation } from './types.js'
export interface RouteRequest {
  session: string
  requestId: string
  model: string
  effort?: string
  now: number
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
  return !excluded.has(a.identity) && routable(a, profileHeld) && serves(a, req.model, req.effort)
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
    const old = this.store.get('accounts', account.identity)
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
      const reservations = this.store.list('reservations')
      const previous = this.store.get('bindings', req.session)
      let binding: Binding
      if (previous) {
        const account = this.store.get('accounts', previous.identity)
        if (account?.state === 'LOGIN_REQUIRED')
          throw subscriptionLoginRequired(
            preferredAccountLabel(account.aliases, account.profileRef),
          )
        if (!account || !stateAllows(account.state, 'routable'))
          throw new RouteBlocked('BOUND_ACCOUNT_UNAVAILABLE')
        if (!serves(account, req.model, req.effort))
          throw new RouteBlocked('MODEL_CAPABILITY_UNAVAILABLE')
        const until = blockedUntil(
          account,
          req.model,
          req.now,
          probeAllowed(this.store.list('accounts'), req, new Set([account.identity]), (p) =>
            profileLoginHeld(this.store, p),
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
          this.store.list('accounts'),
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
      const account = this.store.get('accounts', binding.identity)!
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
    updateAccount(this.store, identity, (a) => withObservedWindow(a, window))
  }
  served(identity: string, model: string, since: number, now: number): void {
    updateAccount(this.store, identity, (a) => withServedModel(a, model, since, now))
  }
  /** A failed official login check is account state: routing stops until a login verifies. */
  loginRequired(identity: string): void {
    updateAccount(this.store, identity, loginRequired)
  }
  migrate(
    req: RouteRequest,
    reason: 'quota' | 'unavailable' | 'capability',
    safeBoundary: boolean,
  ): Binding {
    if (!safeBoundary) throw new RouteBlocked('UNSAFE_MIGRATION')
    return this.store.transaction(() => {
      const old = this.store.get('bindings', req.session)
      if (!old || old.pendingTools.length) throw new RouteBlocked('OUTCOME_UNKNOWN')
      const previousAccount = this.store.get('accounts', old.identity)
      let bindingReason: string
      switch (reason) {
        case 'quota':
          if (!previousAccount || !stateAllows(previousAccount.state, 'routable'))
            throw new RouteBlocked('BOUND_ACCOUNT_UNAVAILABLE')
          if (blockedUntil(previousAccount, req.model, req.now, false) === undefined)
            throw new RouteBlocked('QUOTA_MIGRATION_UNCONFIRMED')
          bindingReason = 'confirmed-quota-migration'
          break
        case 'unavailable':
          if (previousAccount !== undefined && !stateAllows(previousAccount.state, 'replaceable'))
            throw new RouteBlocked('BOUND_ACCOUNT_UNAVAILABLE')
          bindingReason = 'bound-account-replaced'
          break
        case 'capability':
          if (!previousAccount || !stateAllows(previousAccount.state, 'routable'))
            throw new RouteBlocked('BOUND_ACCOUNT_UNAVAILABLE')
          if (serves(previousAccount, req.model, req.effort))
            throw new RouteBlocked('CAPABILITY_MIGRATION_UNCONFIRMED')
          if (
            !this.store
              .list('accounts')
              .some(
                (a) =>
                  a.identity !== old.identity &&
                  stateAllows(a.state, 'routable') &&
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
      if (this.store.list('reservations').some((r) => r.session === req.session))
        throw new RouteBlocked('SESSION_BUSY')
      const account = choose(
        this.store.list('accounts'),
        req,
        this.store.list('reservations'),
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
    if (this.store.get('bindings', session)?.generation !== generation)
      throw new RouteBlocked('STALE_GENERATION')
  }
}
