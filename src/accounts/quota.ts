import type { Reservation } from '../routing/types.js'
import type { Account, QuotaWindow } from './account.js'

export function matchesScope(scope: string, model: string): boolean {
  return (
    scope === '*' ||
    scope === model ||
    (['opus', 'sonnet', 'haiku'].includes(scope) && model.startsWith('claude-' + scope + '-'))
  )
}
// Claude can lift a limit before its stored reset, and only a real request can show that.
export const HARD_BLOCK_PROBE_INTERVAL_MS = 5 * 60_000
export function activeBlocks(account: Account, model: string, now: number): QuotaWindow[] {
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

/** Replaces the window with the same key and scope, unless the stored one is newer. */
export function withObservedWindow(account: Account, window: QuotaWindow): Account {
  const same = (w: QuotaWindow) => w.key === window.key && w.scope === window.scope
  const old = account.windows.find(same)
  if (old && old.observedAt > window.observedAt) return account
  return { ...account, windows: [...account.windows.filter((w) => !same(w)), window] }
}

/** A turn the account completed for this model outranks every block stored before it began. */
export function withServedModel(
  account: Account,
  model: string,
  since: number,
  now: number,
): Account {
  const stale = activeBlocks(account, model, now).filter((w) => w.observedAt < since)
  if (!stale.length) return account
  return {
    ...account,
    windows: account.windows.map((w) => {
      if (!stale.includes(w)) return w
      const { hardBlockedUntil: _until, probedAt: _probedAt, ...rest } = w
      return { ...rest, observedAt: now }
    }),
  }
}
