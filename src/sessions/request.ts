import { randomUUID } from 'node:crypto'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { RouteBlocked } from '../routing/types.js'
import type { StateStore } from '../storage/store.js'

export function prepareDshRequest(options: GenerateOptions): GenerateOptions {
  const prompts: string[] = [],
    messages = [...options.messages]
  if (options.system) prompts.push(options.system)
  while (messages[0]?.role === 'system') {
    const m = messages.shift()!
    if (m.content.some((b) => b.type !== 'text'))
      throw new RouteBlocked('UNSUPPORTED_SYSTEM_CONTENT')
    prompts.push(m.content.map((b) => (b.type === 'text' ? b.text : '')).join(''))
  }
  if (messages.some((m) => m.role === 'system')) throw new RouteBlocked('NONLEADING_SYSTEM_MESSAGE')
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
