import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import type SubprocessRuntime from '@deepseek-ai/dsh-subprocess'
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import type { Account } from '../accounts/account.js'
import { BridgeManager, defaultQueryFactory, type ClaudeQueryFactory } from '../bridge.js'
import type { ResolvedConfig } from '../config.js'
import type { AttachmentReader } from '../content.js'
import type { ClaudeDiagnostics } from '../diagnostics.js'
import type { ProcessExit } from '../failure-evidence.js'
import type { StateStore } from '../storage/store.js'
import type { AttemptObservation } from './observe.js'

export interface ManagedBridge {
  stream(options: GenerateOptions, model: string): AsyncIterable<StreamChunk>
  dispose(): Promise<void>
  readonly processExit?: ProcessExit | undefined
}

/** A session's live SDK bridge; `state` is the observation of the attempt using it now. */
export interface BridgeHolder {
  readonly generation: number
  manager: ManagedBridge
  state: AttemptObservation
}

export interface BridgeStart {
  readonly subprocess: SubprocessRuntime
  readonly config: ResolvedConfig
  readonly attachments: AttachmentReader | undefined
  readonly diagnostics: ClaudeDiagnostics
  readonly createManager:
    | ((
        account: Account,
        config: ResolvedConfig,
        observe: (event: SDKMessage) => void,
      ) => ManagedBridge)
    | undefined
}

/** A bridge on the account's profile; every official event is observed before the bridge sees it. */
export function startBridge(
  start: BridgeStart,
  account: Account,
  observe: (event: SDKMessage) => void,
): ManagedBridge {
  const configuration = { ...start.config, profileRef: account.profileRef, portableColdStart: true }
  if (start.createManager) return start.createManager(account, configuration, observe)
  return new BridgeManager(
    start.subprocess,
    configuration,
    observedQueryFactory(observe),
    start.attachments,
    start.diagnostics,
  )
}

function observedQueryFactory(observe: (event: SDKMessage) => void): ClaudeQueryFactory {
  return (request) => {
    const q = defaultQueryFactory(request)
    return {
      setModel: (m) => q.setModel(m),
      applyFlagSettings: (s) => q.applyFlagSettings(s),
      interrupt: () => q.interrupt(),
      close: () => q.close(),
      async *[Symbol.asyncIterator]() {
        for await (const event of q) {
          observe(event)
          yield event
        }
      },
    }
  }
}

/** One bridge per session key, kept across turns while the binding generation holds. */
export class SessionBridges {
  readonly #holders = new Map<string, BridgeHolder>()

  get(key: string): BridgeHolder | undefined {
    return this.#holders.get(key)
  }

  /** After a relogin of the profile, idle sessions on it start a fresh SDK session next turn. */
  retire(store: StateStore, profileRef: string): void {
    const reservations = store.list('reservations')
    for (const session of [...this.#holders.keys()]) {
      const binding = store.get('bindings', session)
      const account = binding ? store.get('accounts', binding.identity) : undefined
      if (!binding || !account || account.profileRef !== profileRef) continue
      if (reservations.some((reservation) => reservation.session === session)) continue
      binding.generation += 1
      binding.reason = 'profile-relogin'
      delete binding.sdkSessionId
      store.set('bindings', session, binding)
      void this.release(session)
    }
  }

  /** `start` receives the holder so its observer follows whichever attempt uses the bridge. */
  open(
    key: string,
    generation: number,
    state: AttemptObservation,
    start: (holder: BridgeHolder) => ManagedBridge,
  ): BridgeHolder {
    const holder: BridgeHolder = {
      generation,
      state,
      manager: undefined as unknown as ManagedBridge,
    }
    holder.manager = start(holder)
    this.#holders.set(key, holder)
    return holder
  }

  async release(key: string): Promise<{ ok: true } | { ok: false; error: unknown }> {
    const holder = this.#holders.get(key)
    this.#holders.delete(key)
    try {
      await holder?.manager.dispose()
      return { ok: true }
    } catch (error) {
      return { ok: false, error }
    }
  }

  async drop(key: string): Promise<void> {
    const released = await this.release(key)
    if (!released.ok) throw released.error
  }

  async disposeAll(): Promise<void> {
    await Promise.all([...this.#holders.values()].map((x) => x.manager.dispose()))
    this.#holders.clear()
  }
}
