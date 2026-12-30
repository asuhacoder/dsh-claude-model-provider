import { randomUUID } from 'node:crypto'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { RouteBlocked } from '../routing/types.js'
import type { StateStore } from '../storage/store.js'

/**
 * DSH stores each system-prompt section as its own unseparated text block and
 * appends section updates as later system messages. Claude takes no
 * in-history system updates, so every block folds, in history order, into the
 * top-level prompt with the separators left to the adapter.
 */
export function prepareDshRequest(options: GenerateOptions): GenerateOptions {
  const prompts: string[] = options.system ? [options.system] : []
  const messages: GenerateOptions['messages'] = []
  for (const m of options.messages) {
    if (m.role !== 'system') {
      messages.push(m)
      continue
    }
    for (const b of m.content) {
      if (b.type !== 'text') throw new RouteBlocked('UNSUPPORTED_SYSTEM_CONTENT')
      const text = b.text.trim()
      if (text) prompts.push(text)
    }
  }
  return { ...options, system: prompts.join('\n\n'), messages }
}

/** A request without a DSH session id gets a session of its own. */
export function sessionKey(store: StateStore, options: GenerateOptions): string {
  return store.hash(
    JSON.stringify([
      process.cwd(),
      options.sessionId ?? randomUUID(),
      options.purpose ?? 'conversation',
    ]),
  )
}

export type TimeoutCode = 'QUEUE_DEADLINE' | 'REQUEST_DEADLINE'

/** The queue timeout runs until execution starts; the request timeout replaces it once. */
export class RequestDeadline {
  readonly #fired = new AbortController()
  #timer: ReturnType<typeof setTimeout>
  #code: TimeoutCode = 'QUEUE_DEADLINE'
  #at: number

  constructor(startedAt: number, queueTimeoutMs: number) {
    this.#timer = this.#arm(queueTimeoutMs)
    this.#at = startedAt + queueTimeoutMs
  }

  get signal(): AbortSignal {
    return this.#fired.signal
  }

  get fired(): boolean {
    return this.#fired.signal.aborted
  }

  /** The code a timeout reports in the current phase. */
  get code(): TimeoutCode {
    return this.#code
  }

  get at(): number {
    return this.#at
  }

  startExecution(now: () => number, requestTimeoutMs: number): void {
    if (this.#code === 'REQUEST_DEADLINE') return
    clearTimeout(this.#timer)
    this.#code = 'REQUEST_DEADLINE'
    this.#at = now() + requestTimeoutMs
    this.#timer = this.#arm(requestTimeoutMs)
  }

  clear(): void {
    clearTimeout(this.#timer)
  }

  #arm(milliseconds: number): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => this.#fired.abort(), milliseconds)
    timer.unref?.()
    return timer
  }
}
