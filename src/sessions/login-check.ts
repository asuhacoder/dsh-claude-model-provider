import type { Account } from '../accounts/account.js'
import { profileLoginHeld } from '../accounts/login-hold.js'
import { KeyedQueue, abortable } from '../routing/control.js'
import type { StateStore } from '../storage/store.js'

// Stored on the account so separate headless processes share one recheck per interval.
export const AUTH_RECHECK_INTERVAL_MS = 60_000

/** Official login checks, one at a time per account. */
export class LoginChecks {
  readonly #queue = new KeyedQueue()
  #running = 0

  constructor(
    readonly store: () => StateStore,
    readonly authenticate: (store: StateStore, account: Account) => Promise<unknown>,
    readonly now: () => number,
    /** Called whenever a check settles, even after its request stopped waiting for it. */
    readonly settled: () => void,
  ) {}

  get running(): number {
    return this.#running
  }

  async check(account: Account, signal: AbortSignal): Promise<void> {
    const store = this.store()
    const release = await this.#queue.acquire(account.identity, signal)
    this.#running++
    const checked = Promise.resolve()
      .then(() => this.authenticate(store, account))
      .finally(() => {
        release()
        this.#running--
        this.settled()
      })
    await abortable(checked, signal)
  }

  /** At most once per interval per account; true only when the check ran and passed. */
  async recheck(identity: string, signal: AbortSignal): Promise<boolean> {
    try {
      const store = this.store(),
        account = store.get('accounts', identity),
        now = this.now()
      if (!account?.extraUsageOffConfirmedAt || profileLoginHeld(store, account.profileRef))
        return false
      if (
        account.authRecheckedAt !== undefined &&
        now - account.authRecheckedAt < AUTH_RECHECK_INTERVAL_MS
      )
        return false
      account.authRecheckedAt = now
      store.set('accounts', identity, account)
      await this.check(account, signal)
      return true
    } catch {
      return false
    }
  }
}
