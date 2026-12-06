import { restored, routable, type Account } from '../accounts/account.js'
import { profileLoginHeld } from '../accounts/login-hold.js'
import type { ModelListRefresher } from '../accounts/model-lists.js'
import { blockedUntil } from '../accounts/quota.js'
import { abortable, type CapacitySignal } from '../routing/control.js'
import { serves, type RouteRequest, type StickyRouter } from '../routing/router.js'
import { RouteBlocked, type Binding } from '../routing/types.js'
import { updateAccount } from '../storage/store.js'

const MIGRATION_REASONS: Partial<Record<string, Parameters<StickyRouter['migrate']>[1]>> = {
  BOUND_ACCOUNT_COOLDOWN: 'quota',
  BOUND_ACCOUNT_UNAVAILABLE: 'unavailable',
  MODEL_CAPABILITY_UNAVAILABLE: 'capability',
  SUBSCRIPTION_LOGIN_REQUIRED: 'unavailable',
}

/** What recovery needs from the provider that owns the request. */
export interface RecoveryContext {
  now(): number
  accounts(): Account[]
  held(profileRef: string): boolean
  readonly modelLists: Pick<ModelListRefresher, 'isStale' | 'refreshIfStale'>
  readonly capacity: Pick<CapacitySignal, 'wait'>
  /** True when the account's login check ran now and passed. */
  recheckLogin(identity: string, signal: AbortSignal): Promise<boolean>
  waiting(requestId: string, identity: string | undefined): void
}

interface Blocked {
  readonly context: RecoveryContext
  readonly router: StickyRouter
  readonly req: RouteRequest
  readonly deadline: number
  readonly signal: AbortSignal
  readonly pin: Account | undefined
  /** Lives for one routeWithRecovery call. */
  readonly once: { listsReread: boolean }
}

type StepResult = 'retry' | RouteBlocked
/** Returns 'retry' to route again, or the error the next step sees. Synchronous steps stay
 * synchronous so a blocked route and its retry share one tick, as concurrent requests expect. */
type Step = (error: RouteBlocked, blocked: Blocked) => StepResult | Promise<StepResult>

function recheckAuthRequired(
  error: RouteBlocked,
  blocked: Blocked,
): StepResult | Promise<StepResult> {
  const { context, router, req, pin, signal } = blocked
  const candidates = (
    error.code === 'BOUND_ACCOUNT_UNAVAILABLE' && pin
      ? [pin]
      : error.code === 'POOL_UNAVAILABLE'
        ? context.accounts().filter((a) => serves(a, req.model, req.effort))
        : []
  ).filter((a) => a.state === 'AUTH_REQUIRED')
  if (!candidates.length) return error
  return (async () => {
    let recovered = false
    for (const account of candidates) {
      if (!(await context.recheckLogin(account.identity, signal))) continue
      recovered = true
      updateAccount(router.store, account.identity, (latest) => restored(latest, 'AUTH_REQUIRED'))
    }
    return recovered ? 'retry' : error
  })()
}

function migratePinnedSession(error: RouteBlocked, { router, req, pin }: Blocked): StepResult {
  // A login exchange in progress holds the session on its account.
  const reason =
    error.code === 'SUBSCRIPTION_LOGIN_REQUIRED' &&
    (!pin || profileLoginHeld(router.store, pin.profileRef))
      ? undefined
      : MIGRATION_REASONS[error.code]
  if (reason === undefined) return error
  try {
    router.migrate(req, reason, true)
    return 'retry'
  } catch (migration) {
    if (!(migration instanceof RouteBlocked) || migration.code !== 'POOL_UNAVAILABLE')
      throw migration
    // The pinned account will never regain the model, and a quota-blocked one is no longer
    // probed while a free account exists, so only the pool's wait applies.
    return reason === 'capability' || reason === 'quota' ? migration : error
  }
}

function rereadStaleModelLists(
  error: RouteBlocked,
  { context, router, req, signal, once }: Blocked,
): StepResult | Promise<StepResult> {
  if (
    error.code !== 'POOL_UNAVAILABLE' ||
    once.listsReread ||
    !context
      .accounts()
      .some(
        (a) =>
          !serves(a, req.model, req.effort) && context.modelLists.isStale(router.store, a, req.now),
      )
  )
    return error
  // The model picker is the only other refresh trigger, and headless runs never open it.
  once.listsReread = true
  return abortable(context.modelLists.refreshIfStale(), signal).then(() => 'retry' as const)
}

function waitForCapacity(
  error: RouteBlocked,
  { context, req, deadline, signal }: Blocked,
): StepResult | Promise<StepResult> {
  const canWait =
    error.code === 'ACCOUNT_QUEUE' ||
    (error.code === 'POOL_UNAVAILABLE' &&
      context
        .accounts()
        .some(
          (a) =>
            routable(a, (profileRef) => context.held(profileRef)) &&
            serves(a, req.model, req.effort) &&
            blockedUntil(a, req.model, req.now) === undefined,
        ))
  const resetWait =
    error.retryAt !== undefined && error.retryAt > req.now && error.retryAt < deadline
      ? error.retryAt - req.now
      : undefined
  if (!canWait && resetWait === undefined) return error
  if (req.now >= deadline) throw new RouteBlocked('REQUEST_DEADLINE')
  return context.capacity
    .wait(Math.min(deadline - req.now, resetWait ?? 1000), signal)
    .then(() => 'retry' as const)
}

/** In order; the first step that makes progress routes again, and the last error is thrown. */
const RECOVERY_STEPS: readonly Step[] = [
  recheckAuthRequired,
  migratePinnedSession,
  rereadStaleModelLists,
  waitForCapacity,
]

export async function routeWithRecovery(
  context: RecoveryContext,
  router: StickyRouter,
  req: RouteRequest,
  deadline: number,
  signal: AbortSignal,
): Promise<Binding> {
  const once = { listsReread: false }
  route: while (true) {
    req.now = context.now()
    const bound = router.store.get('bindings', req.session)
    context.waiting(req.requestId, bound?.identity)
    try {
      return router.route(req)
    } catch (routed) {
      if (!(routed instanceof RouteBlocked)) throw routed
      const blocked: Blocked = {
        context,
        router,
        req,
        deadline,
        signal,
        once,
        pin: bound ? router.store.get('accounts', bound.identity) : undefined,
      }
      let error = routed
      for (const step of RECOVERY_STEPS) {
        const pending = step(error, blocked)
        const result = pending instanceof Promise ? await pending : pending
        if (result === 'retry') continue route
        error = result
      }
      throw error
    }
  }
}
