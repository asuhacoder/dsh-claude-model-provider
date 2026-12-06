import type { OfficialCatalog } from '../auth/official.js'
import { updateAccount, type StateStore } from '../storage/store.js'
import { restored, stateAllows, type Account } from './account.js'
import { profileLoginHeld } from './login-hold.js'
import { mergeModelMetadata } from './model-metadata.js'

export const MODEL_LIST_TTL_MS = 6 * 60 * 60 * 1_000
export const MODEL_LIST_RETRY_MS = 15 * 60 * 1_000

/** Keeps saved model lists current in the background; a failed read keeps the last good list.
 * A good read also returns a suspended account to READY, as Verify would. */
export class ModelListRefresher {
  #running: Promise<void> | undefined
  readonly #failedAt = new Map<string, number>()

  constructor(
    readonly state: () => StateStore,
    readonly read: (profileRef: string) => Promise<OfficialCatalog>,
    readonly now: () => number = Date.now,
    readonly ttlMs = MODEL_LIST_TTL_MS,
    readonly retryMs = MODEL_LIST_RETRY_MS,
  ) {}

  refreshIfStale(): Promise<void> {
    this.#running ??= this.#refresh().finally(() => {
      this.#running = undefined
    })
    return this.#running
  }

  isStale(store: StateStore, a: Account, now = this.now()): boolean {
    return (
      stateAllows(a.state, 'refreshable') &&
      (a.modelsRefreshedAt ?? a.verifiedAt) + this.ttlMs <= now &&
      (this.#failedAt.get(a.identity) ?? -Infinity) + this.retryMs <= now &&
      !profileLoginHeld(store, a.profileRef)
    )
  }

  async #refresh(): Promise<void> {
    let store: StateStore
    try {
      store = this.state()
    } catch {
      return
    }
    const now = this.now()
    const stale = store.list('accounts').filter((a) => this.isStale(store, a, now))
    for (const account of stale) {
      try {
        const catalog = await this.read(account.profileRef)
        if (catalog.identity !== account.identity || !Object.keys(catalog.models).length)
          throw new Error('official model list unusable for this account')
        updateAccount(store, account.identity, (current) => ({
          ...restored(current, 'SUSPENDED'),
          models: catalog.models,
          modelMetadata: mergeModelMetadata(catalog.modelMetadata, current.modelMetadata),
          modelsRefreshedAt: this.now(),
        }))
        this.#failedAt.delete(account.identity)
      } catch {
        this.#failedAt.set(account.identity, this.now())
      }
    }
  }
}
