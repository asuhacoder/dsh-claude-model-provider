import { describe, expect, it, vi } from 'vitest'
import { unrefDelay, unrefTimeout } from '../src/concurrency.js'

describe('background timers', () => {
  it('fires once without holding the event loop and stays cancellable', () => {
    vi.useFakeTimers()
    try {
      const fired = vi.fn()
      const timer = unrefTimeout(fired, 50)
      expect(timer.hasRef()).toBe(false)
      vi.advanceTimersByTime(49)
      expect(fired).not.toHaveBeenCalled()
      vi.advanceTimersByTime(1)
      expect(fired).toHaveBeenCalledOnce()
      const cancelled = vi.fn()
      clearTimeout(unrefTimeout(cancelled, 10))
      vi.advanceTimersByTime(20)
      expect(cancelled).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('resolves a delay after its interval', async () => {
    vi.useFakeTimers()
    try {
      let done = false
      const delay = unrefDelay(1_000).then(() => {
        done = true
      })
      await vi.advanceTimersByTimeAsync(999)
      expect(done).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      await delay
      expect(done).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })
})
