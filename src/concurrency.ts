import { RouteBlocked } from './routing/types.js'

/** A timeout that never keeps the process alive by itself. */
export function unrefTimeout(callback: () => void, ms: number): ReturnType<typeof setTimeout> {
  const timer = setTimeout(callback, ms)
  timer.unref?.()
  return timer
}

/** Resolves after `ms` without keeping the process alive. */
export function unrefDelay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    unrefTimeout(resolve, ms)
  })
}

/** Abortable FIFO lock; a cancelled waiter never owns a lease. */
export class KeyedQueue {
  #tails = new Map<string, Promise<void>>()
  async acquire(key: string, signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) throw new RouteBlocked('ABORTED')
    const prior = this.#tails.get(key) ?? Promise.resolve()
    let unlock!: () => void
    const own = new Promise<void>((resolve) => {
      unlock = resolve
    })
    const tail = prior.then(() => own)
    this.#tails.set(key, tail)
    const cleanup = () => {
      unlock()
      if (this.#tails.get(key) === tail) this.#tails.delete(key)
    }
    try {
      await abortable(prior, signal)
      return cleanup
    } catch (error) {
      void prior.then(cleanup)
      throw error
    }
  }
}
export async function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) throw new RouteBlocked('ABORTED')
  let abort!: () => void
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(new RouteBlocked('ABORTED'))
    signal.addEventListener('abort', abort, { once: true })
  })
  try {
    return await Promise.race([promise, cancelled])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}
/** Wakes on local capacity changes; the timer only handles deadlines/reset, never inference. */
export class CapacitySignal {
  #waiters = new Set<() => void>()
  async wait(milliseconds: number, signal?: AbortSignal): Promise<void> {
    let wake!: () => void
    const promise = new Promise<void>((resolve) => {
      wake = resolve
      this.#waiters.add(wake)
    })
    const timer = setTimeout(wake, Math.max(1, milliseconds))
    try {
      await abortable(promise, signal)
    } finally {
      clearTimeout(timer)
      this.#waiters.delete(wake)
    }
  }
  notify(): void {
    for (const wake of this.#waiters) wake()
    this.#waiters.clear()
  }
}
