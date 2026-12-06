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
