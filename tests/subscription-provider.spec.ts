import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createToolResultMessage,
  LlmError,
  type GenerateOptions,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type SubprocessRuntime from '@deepseek-ai/dsh-subprocess'
import { SubscriptionProvider } from '../src/sessions/provider.js'
import { AccountController } from '../src/ui/controller.js'
import { resolveConfig } from '../src/index.js'
import { StickyRouter } from '../src/routing/router.js'
import type { Account } from '../src/accounts/account.js'
import type { Binding } from '../src/routing/types.js'
import { RouteBlocked } from '../src/routing/types.js'
import { subscriptionLoginRequired } from '../src/accounts/account.js'
import { bindLoginGate, ProfileLoginGate } from '../src/accounts/login-hold.js'
import { imageOffloadRequired, transportError } from '../src/errors.js'
import { noteFailureDetail } from '../src/failure-evidence.js'
import type { UsageRecord } from '../src/metrics/history.js'
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'

const fake = vi.hoisted(() => ({
  chunks: [] as StreamChunk[],
  error: undefined as unknown,
  authenticate: vi.fn(),
  streams: vi.fn(),
  dispose: vi.fn(),
}))
vi.mock('../src/auth/official.js', () => ({
  assertAccount: (...args: unknown[]) => fake.authenticate(...args),
  verifyAccount: vi.fn(),
  profileEnvironment: (profileRef: string) =>
    profileRef === 'default' ? {} : { CLAUDE_CONFIG_DIR: profileRef },
}))
vi.mock('../src/bridge.js', () => ({
  defaultQueryFactory: vi.fn(),
  BridgeManager: class {
    async *stream(options: GenerateOptions) {
      fake.streams(options)
      if (fake.error !== undefined) throw fake.error
      yield* fake.chunks
    }
    async dispose() {
      fake.dispose()
    }
  },
}))
const account = (id: string): Account => ({
  identity: id,
  aliases: [id],
  profileRef: 'default',
  state: 'READY',
  verifiedAt: 1,
  extraUsageOffConfirmedAt: 1,
  models: { opus: ['low'] },
  windows: [],
  parallelLimit: 2,
})
const blockForAnHour = (router: StickyRouter, identity: string) =>
  router.observe(identity, {
    key: 'five',
    scope: '*',
    epoch: '1',
    observedAt: Date.now(),
    hardBlockedUntil: Date.now() + 3_600_000,
    source: 'fixture',
  })
const request = (): GenerateOptions => ({
  provider: 'claude-sdk-local',
  model: 'opus',
  sessionId: 'test-session' as never,
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
})
async function collect(provider: SubscriptionProvider, options = request()) {
  const chunks: StreamChunk[] = []
  for await (const c of provider.stream(options, 'opus')) chunks.push(c)
  return chunks
}
const provider = () =>
  new SubscriptionProvider({} as SubprocessRuntime, resolveConfig({ stateDirectory: ':memory:' }))
beforeEach(() => {
  vi.clearAllMocks()
  fake.authenticate.mockResolvedValue(undefined)
  fake.chunks = [{ type: 'finish', reason: { kind: 'stop' } }]
  fake.error = undefined
})
describe('subscription provider request boundary', () => {
  it('preserves a quota error after its retry time elapses without emitting an invalid zero delay', async () => {
    const p = provider()
    new StickyRouter(p.store).register(account('A'))
    fake.authenticate.mockRejectedValue(new RouteBlocked('BOUND_ACCOUNT_COOLDOWN', Date.now() - 1))
    try {
      const terminal = (await collect(p)).at(-1)!
      if (terminal.type !== 'finish' || terminal.reason.kind !== 'error')
        throw new Error('expected quota error')
      const failure = terminal.reason.failure
      expect(failure.code).toBe('BOUND_ACCOUNT_COOLDOWN')
      expect(() => LlmError.fromFailure(failure)).not.toThrow()
      expect(failure).not.toHaveProperty('providerRetryAfterMs')
    } finally {
      await p.dispose()
    }
  })
  it('keeps a future quota retry delay positive and valid for DSH', async () => {
    const p = provider()
    new StickyRouter(p.store).register(account('A'))
    fake.authenticate.mockRejectedValue(
      new RouteBlocked('BOUND_ACCOUNT_COOLDOWN', Date.now() + 60000),
    )
    try {
      const terminal = (await collect(p)).at(-1)!
      if (terminal.type !== 'finish' || terminal.reason.kind !== 'error')
        throw new Error('expected quota error')
      const failure = terminal.reason.failure
      expect(failure.providerRetryAfterMs).toBeGreaterThan(0)
      expect(() => LlmError.fromFailure(failure)).not.toThrow()
    } finally {
      await p.dispose()
    }
  })
  it('blocks an empty pool before any SDK stream', async () => {
    const p = provider()
    try {
      expect(await collect(p)).toMatchObject([
        { type: 'finish', reason: { kind: 'error', failure: { code: 'POOL_UNAVAILABLE' } } },
      ])
      expect(fake.streams).not.toHaveBeenCalled()
      expect(p.store.list('reservations')).toEqual([])
    } finally {
      await p.dispose()
    }
  })
  it('reports the image count DSH must offload so the harness can recover the turn', async () => {
    const p = provider()
    new StickyRouter(p.store).register(account('A'))
    fake.error = imageOffloadRequired('replay retains 29 images', 9)
    try {
      expect(await collect(p)).toEqual([
        {
          type: 'finish',
          reason: {
            kind: 'error',
            failure: {
              code: 'IMAGE_OFFLOAD_REQUIRED',
              message: 'dsh-claude-plugin: replay retains 29 images',
              offloadImages: 9,
            },
          },
        },
      ])
    } finally {
      await p.dispose()
    }
  })
  it('does not start generation when the account is revoked while its auth check is pending', async () => {
    const p = provider()
    new StickyRouter(p.store).register(account('A'))
    fake.authenticate.mockImplementation(() => {
      const revoked = p.store.get<Account>('accounts', 'A')!
      delete revoked.extraUsageOffConfirmedAt
      revoked.state = 'AUTH_REQUIRED'
      p.store.set('accounts', 'A', revoked)
      return Promise.resolve()
    })
    try {
      expect(await collect(p)).toMatchObject([
        {
          type: 'finish',
          reason: { kind: 'error', failure: { code: 'EXTRA_USAGE_OFF_UNCONFIRMED' } },
        },
      ])
      expect(fake.streams).not.toHaveBeenCalled()
      expect(p.store.list('reservations')).toEqual([])
    } finally {
      await p.dispose()
    }
  })
  it('keeps an in-flight generation running when this profile already has a reservation', async () => {
    const p = provider()
    new StickyRouter(p.store).register(account('A'))
    const spawnLogin = vi.fn(() => {
      throw new Error('must not spawn')
    })
    const retireIdle = vi.fn()
    const accounts = new AccountController(() => p.store, 'claude', undefined, {
      spawnLogin,
      retireIdle,
    })
    fake.authenticate.mockImplementation(async () => {
      const binding = p.store.list<Binding>('bindings')[0]
      expect(binding?.generation).toBe(1)
      await expect(
        accounts.execute('login', {
          op: 'open',
          attempt: '00000000-0000-4000-8000-000000000001',
          alias: 'A',
        }),
      ).rejects.toThrow('PROFILE_LOGIN_BUSY')
      expect(p.store.list<Binding>('bindings')[0]?.generation).toBe(1)
      expect(p.store.list<Binding>('bindings')[0]?.reason).not.toBe('profile-relogin')
      expect(spawnLogin).not.toHaveBeenCalled()
      expect(retireIdle).not.toHaveBeenCalled()
    })
    try {
      expect(await collect(p)).toMatchObject([{ type: 'finish', reason: { kind: 'stop' } }])
      expect(fake.streams).toHaveBeenCalled()
    } finally {
      accounts.dispose()
      await p.dispose()
    }
  })
  it('releases a reservation when official identity verification rejects', async () => {
    const p = provider()
    new StickyRouter(p.store).register(account('A'))
    fake.authenticate.mockRejectedValue(new RouteBlocked('PROFILE_IDENTITY_CHANGED'))
    try {
      expect(await collect(p)).toMatchObject([
        { reason: { failure: { code: 'PROFILE_IDENTITY_CHANGED' } } },
      ])
      expect(fake.streams).not.toHaveBeenCalled()
      expect(p.store.list('reservations')).toEqual([])
    } finally {
      await p.dispose()
    }
  })
  it('keeps a healthy account, then migrates only after confirmed quota at a safe boundary', async () => {
    const p = provider(),
      r = new StickyRouter(p.store)
    r.register(account('A'))
    r.register(account('B'))
    try {
      await collect(p)
      const first = p.store.list<Binding>('bindings')[0]!
      await collect(p)
      expect(p.store.list<Binding>('bindings')[0]!.identity).toBe(first.identity)
      r.observe(first.identity, {
        key: 'five',
        scope: '*',
        epoch: 'one',
        observedAt: Date.now(),
        hardBlockedUntil: Date.now() + 60000,
        source: 'fixture',
      })
      expect(await collect(p)).toMatchObject([{ reason: { kind: 'stop' } }])
      const second = p.store.list<Binding>('bindings')[0]!
      expect(second.identity).not.toBe(first.identity)
      expect(second.generation).toBe(2)
      expect(fake.dispose).toHaveBeenCalledOnce()
      expect(p.store.list('reservations')).toEqual([])
    } finally {
      await p.dispose()
    }
  })
  it('requires a committed DSH tool receipt before continuation and never repeats a tool', async () => {
    const p = provider()
    new StickyRouter(p.store).register(account('A'))
    try {
      fake.chunks = [
        {
          type: 'block-end',
          index: 0,
          block: { type: 'tool-call', id: 'call-1' as never, name: 'ping', arguments: '{}' },
        },
        { type: 'finish', reason: { kind: 'tool-calls' } },
      ]
      await collect(p)
      expect(await collect(p)).toMatchObject([{ reason: { failure: { code: 'OUTCOME_UNKNOWN' } } }])
      expect(fake.streams).toHaveBeenCalledOnce()
      const next = request()
      next.messages = [
        ...next.messages,
        createToolResultMessage({
          callId: 'call-1' as never,
          content: [{ type: 'text', text: 'done' }],
          isError: false,
        }),
      ]
      fake.chunks = [{ type: 'finish', reason: { kind: 'stop' } }]
      expect(await collect(p, next)).toMatchObject([{ reason: { kind: 'stop' } }])
      expect(p.store.list<{ state: string }>('ledger')[0]!.state).toBe('COMMITTED')
      expect(p.store.list('reservations')).toEqual([])
    } finally {
      await p.dispose()
    }
  })
  it.each(['disabled', 'missing'] as const)(
    'continues a resumed session when its pinned account is %s',
    async (kind) => {
      const p = provider(),
        r = new StickyRouter(p.store)
      r.register(account('A'))
      r.register(account('B'))
      try {
        await collect(p)
        const first = p.store.list<Binding>('bindings')[0]!
        if (kind === 'disabled') {
          const bound = p.store.get<Account>('accounts', first.identity)!
          bound.state = 'DISABLED'
          p.store.set('accounts', bound.identity, bound)
        } else p.store.delete('accounts', first.identity)
        expect(await collect(p)).toMatchObject([{ reason: { kind: 'stop' } }])
        const second = p.store.list<Binding>('bindings')[0]!
        expect(second.identity).not.toBe(first.identity)
        expect(second.generation).toBe(first.generation + 1)
        expect(second.sdkSessionId).toBeUndefined()
        expect(second.reason).toBe('bound-account-replaced')
        expect(fake.streams).toHaveBeenCalledTimes(2)
        expect(p.store.list('reservations')).toEqual([])
      } finally {
        await p.dispose()
      }
    },
  )
  it('reports the pinned account unavailable when no other account can continue', async () => {
    const p = provider()
    new StickyRouter(p.store).register(account('A'))
    try {
      await collect(p)
      const bound = p.store.list<Account>('accounts')[0]!
      bound.state = 'DISABLED'
      p.store.set('accounts', bound.identity, bound)
      expect(await collect(p)).toMatchObject([
        { reason: { failure: { code: 'BOUND_ACCOUNT_UNAVAILABLE' } } },
      ])
      expect(fake.streams).toHaveBeenCalledOnce()
    } finally {
      await p.dispose()
    }
  })
  describe('a pinned account whose official login is gone', () => {
    const profiled = (id: string): Account => ({
      ...account(id),
      aliases: ['work-' + id.toLowerCase()],
      profileRef: '/profiles/' + id,
    })
    const loggedOut = (identity: string) =>
      fake.authenticate.mockImplementation(async (_store, _command, checked: Account) => {
        if (checked.identity === identity) throw subscriptionLoginRequired(checked.aliases[0]!)
      })
    const failureOf = (chunks: StreamChunk[]) => {
      const terminal = chunks.at(-1)
      if (terminal?.type !== 'finish' || terminal.reason.kind !== 'error')
        throw new Error('expected an error finish')
      return terminal.reason.failure
    }
    it('completes the turn on another ready account and stops routing to it', async () => {
      const p = provider(),
        r = new StickyRouter(p.store)
      r.register(profiled('A'))
      r.register(profiled('B'))
      try {
        await collect(p)
        const first = p.store.list<Binding>('bindings')[0]!
        const other = first.identity === 'A' ? 'B' : 'A'
        loggedOut(first.identity)
        expect(await collect(p)).toMatchObject([{ reason: { kind: 'stop' } }])
        const second = p.store.list<Binding>('bindings')[0]!
        expect(second.identity).toBe(other)
        expect(second.generation).toBe(first.generation + 1)
        expect(second.reason).toBe('bound-account-replaced')
        expect(fake.authenticate.mock.calls.at(-1)![2]).toMatchObject({ identity: other })
        expect(fake.streams).toHaveBeenCalledTimes(2)
        expect(p.store.get<Account>('accounts', first.identity)!.state).toBe('LOGIN_REQUIRED')
        expect(p.store.list('reservations')).toEqual([])
      } finally {
        await p.dispose()
      }
    })
    it('fails with the account alias when no other account can continue', async () => {
      const p = provider()
      new StickyRouter(p.store).register(profiled('A'))
      try {
        await collect(p)
        loggedOut('A')
        const failure = failureOf(await collect(p))
        expect(failure.code).toBe('SUBSCRIPTION_LOGIN_REQUIRED')
        expect(failure.message).toContain('work-a')
        expect(p.store.get<Account>('accounts', 'A')!.state).toBe('LOGIN_REQUIRED')
        expect(fake.streams).toHaveBeenCalledOnce()
        fake.authenticate.mockClear()
        const next = failureOf(await collect(p))
        expect(next.code).toBe('SUBSCRIPTION_LOGIN_REQUIRED')
        expect(next.message).toContain('work-a')
        expect(fake.authenticate).not.toHaveBeenCalled()
        expect(p.store.list('reservations')).toEqual([])
      } finally {
        await p.dispose()
      }
    })
    it.each(['before routing', 'during the login check'] as const)(
      'keeps the session on its account while that profile login is held %s',
      async (when) => {
        const p = provider(),
          r = new StickyRouter(p.store),
          gate = new ProfileLoginGate()
        bindLoginGate(p.store, gate)
        r.register(profiled('A'))
        r.register(profiled('B'))
        try {
          await collect(p)
          const first = p.store.list<Binding>('bindings')[0]!
          const pinned = p.store.get<Account>('accounts', first.identity)!
          if (when === 'before routing') gate.hold(pinned.profileRef)
          fake.authenticate.mockImplementation(async (_store, _command, checked: Account) => {
            if (checked.identity !== first.identity) return
            gate.hold(checked.profileRef)
            throw subscriptionLoginRequired(checked.aliases[0]!)
          })
          expect(failureOf(await collect(p)).code).toBe('SUBSCRIPTION_LOGIN_REQUIRED')
          expect(p.store.list<Binding>('bindings')[0]!.identity).toBe(first.identity)
          expect(p.store.get<Account>('accounts', first.identity)!.state).toBe('READY')
          expect(fake.streams).toHaveBeenCalledOnce()
        } finally {
          await p.dispose()
        }
      },
    )
  })
  it('continues a resumed session on another account when its pinned account loses the model', async () => {
    const p = provider(),
      r = new StickyRouter(p.store)
    r.register(account('A'))
    r.register(account('B'))
    try {
      await collect(p)
      const first = p.store.list<Binding>('bindings')[0]!
      const bound = p.store.get<Account>('accounts', first.identity)!
      bound.models = { sonnet: ['low'] }
      p.store.set('accounts', bound.identity, bound)
      expect(await collect(p)).toMatchObject([{ reason: { kind: 'stop' } }])
      const second = p.store.list<Binding>('bindings')[0]!
      expect(second.identity).not.toBe(first.identity)
      expect(second.generation).toBe(first.generation + 1)
      expect(second.sdkSessionId).toBeUndefined()
      expect(fake.authenticate.mock.calls.at(-1)![2]).toMatchObject({ identity: second.identity })
      expect(fake.streams).toHaveBeenCalledTimes(2)
      expect(p.store.list('reservations')).toEqual([])
    } finally {
      await p.dispose()
    }
  })
  it.each([false, true])(
    'waits for a busy account that serves the model instead of failing the pinned session (pinned also quota-blocked: %s)',
    async (blocked) => {
      const p = provider(),
        r = new StickyRouter(p.store)
      r.register(account('A'))
      r.register(account('B'))
      try {
        await collect(p)
        const first = p.store.list<Binding>('bindings')[0]!
        const other = first.identity === 'A' ? 'B' : 'A'
        const bound = p.store.get<Account>('accounts', first.identity)!
        bound.models = { sonnet: ['low'] }
        p.store.set('accounts', bound.identity, bound)
        if (blocked) blockForAnHour(r, bound.identity)
        for (const requestId of ['busy-1', 'busy-2'])
          p.store.set('reservations', requestId, {
            requestId,
            session: 'other-session',
            identity: other,
            createdAt: 0,
            predictedWork: 1,
            epochs: {},
          })
        setTimeout(() => {
          p.store.delete('reservations', 'busy-1')
          p.store.delete('reservations', 'busy-2')
        }, 50)
        expect(await collect(p)).toMatchObject([{ reason: { kind: 'stop' } }])
        expect(p.store.list<Binding>('bindings')[0]!.identity).toBe(other)
      } finally {
        await p.dispose()
      }
    },
  )
  it.each([false, true])(
    'reports the missing model when no account can continue the pinned session (pinned also quota-blocked: %s)',
    async (blocked) => {
      const p = provider(),
        r = new StickyRouter(p.store)
      r.register(account('A'))
      r.register({ ...account('B'), models: { sonnet: ['low'] } })
      try {
        await collect(p)
        const first = p.store.list<Binding>('bindings')[0]!
        expect(first.identity).toBe('A')
        const bound = p.store.get<Account>('accounts', 'A')!
        bound.models = { sonnet: ['low'] }
        p.store.set('accounts', 'A', bound)
        if (blocked) blockForAnHour(r, 'A')
        const started = Date.now()
        expect(await collect(p)).toMatchObject([
          { reason: { failure: { code: 'MODEL_CAPABILITY_UNAVAILABLE' } } },
        ])
        expect(Date.now() - started).toBeLessThan(500)
        expect(p.store.list<Binding>('bindings')[0]).toEqual(first)
        expect(fake.streams).toHaveBeenCalledOnce()
        expect(p.store.list('reservations')).toEqual([])
      } finally {
        await p.dispose()
      }
    },
  )
  it('does not move a disabled pin while a tool call is unfinished', async () => {
    const p = provider(),
      r = new StickyRouter(p.store)
    r.register(account('A'))
    r.register(account('B'))
    try {
      fake.chunks = [
        {
          type: 'block-end',
          index: 0,
          block: { type: 'tool-call', id: 'call-1' as never, name: 'ping', arguments: '{}' },
        },
        { type: 'finish', reason: { kind: 'tool-calls' } },
      ]
      await collect(p)
      const first = p.store.list<Binding>('bindings')[0]!
      const bound = p.store.get<Account>('accounts', first.identity)!
      bound.state = 'DISABLED'
      p.store.set('accounts', bound.identity, bound)
      expect(await collect(p)).toMatchObject([{ reason: { failure: { code: 'OUTCOME_UNKNOWN' } } }])
      expect(p.store.list<Binding>('bindings')[0]!.identity).toBe(first.identity)
      expect(fake.streams).toHaveBeenCalledOnce()
    } finally {
      await p.dispose()
    }
  })
  it('does not migrate after authentication suspension or cancellation', async () => {
    const p = provider(),
      r = new StickyRouter(p.store)
    r.register(account('A'))
    r.register(account('B'))
    try {
      await collect(p)
      const binding = p.store.list<Binding>('bindings')[0]!,
        a = p.store.get<Account>('accounts', binding.identity)!
      a.state = 'SUSPENDED'
      p.store.set('accounts', a.identity, a)
      expect(await collect(p)).toMatchObject([
        { reason: { failure: { code: 'BOUND_ACCOUNT_UNAVAILABLE' } } },
      ])
      const aborted = { ...request(), signal: AbortSignal.abort() }
      expect(await collect(p, aborted)).toMatchObject([{ reason: { kind: 'aborted' } }])
      expect(fake.streams).toHaveBeenCalledOnce()
      expect(p.store.list('reservations')).toEqual([])
    } finally {
      await p.dispose()
    }
  })
})

describe('subscription provider failure evidence', () => {
  const secret = 'PAYLOAD-SECRET-7f3a'
  const partialToolCall = {
    type: 'stream_event',
    parent_tool_use_id: null,
    event: {
      type: 'content_block_delta',
      index: 1,
      delta: { type: 'input_json_delta', partial_json: `{"command":"${secret}` },
    },
  } as unknown as SDKMessage
  const failing = (thrown: unknown, dispose: () => Promise<void> = () => Promise.resolve()) =>
    new SubscriptionProvider(
      {} as SubprocessRuntime,
      resolveConfig({ stateDirectory: ':memory:' }),
      undefined,
      {
        createManager: (_account, _config, observe) => ({
          // eslint-disable-next-line require-yield
          async *stream() {
            observe(partialToolCall)
            throw thrown
          },
          dispose,
        }),
      },
    )

  it('names an unclassified exception and stores payload-free evidence under the request id', async () => {
    const p = failing(new TypeError(`cannot read ${secret}`))
    new StickyRouter(p.store).register(account('A'))
    try {
      const [finish] = await collect(p)
      expect(finish).toMatchObject({
        type: 'finish',
        reason: { kind: 'error', failure: { code: 'SUBSCRIPTION_PROVIDER_FAILED' } },
      })
      const message =
        finish?.type === 'finish' && finish.reason.kind === 'error'
          ? finish.reason.failure.message
          : ''
      const [record] = p.store.list<UsageRecord>('usage')
      expect(message).toContain('TypeError')
      expect(message).toContain(record!.id)
      expect(record!.failure).toMatchObject({
        code: 'SUBSCRIPTION_PROVIDER_FAILED',
        phase: 'generating',
        chain: [{ name: 'TypeError' }],
        sdk: { events: 1, last: 'stream_event:content_block_delta:input_json_delta' },
      })
      expect(record!.failure!.chain[0]!.frames[0]).toMatch(/subscription-provider\.spec\.ts:\d+/)
      expect(message + JSON.stringify(record)).not.toContain(secret)
    } finally {
      await p.dispose()
    }
  })

  it('stores bounded failure detail beside the failure code', async () => {
    const thrown = transportError('fixture transport broke')
    noteFailureDetail(thrown, { partialBlocks: 2, firstDifference: 'index:0:name' })
    const p = failing(thrown)
    new StickyRouter(p.store).register(account('A'))
    try {
      await collect(p)
      const [record] = p.store.list<UsageRecord>('usage')
      expect(record!.failure).toMatchObject({
        code: 'CLAUDE_TRANSPORT_ERROR',
        detail: { partialBlocks: 2, firstDifference: 'index:0:name' },
      })
    } finally {
      await p.dispose()
    }
  })

  it('keeps the first failure when bridge cleanup also fails', async () => {
    const p = failing(transportError('fixture transport broke'), () =>
      Promise.reject(new Error(`cleanup ${secret}`)),
    )
    new StickyRouter(p.store).register(account('A'))
    try {
      expect(await collect(p)).toMatchObject([
        {
          type: 'finish',
          reason: {
            kind: 'error',
            failure: {
              code: 'CLAUDE_TRANSPORT_ERROR',
              message: 'dsh-claude-plugin: fixture transport broke',
            },
          },
        },
      ])
      const [record] = p.store.list<UsageRecord>('usage')
      expect(record!.failure).toMatchObject({
        code: 'CLAUDE_TRANSPORT_ERROR',
        chain: [{ name: 'ClaudePluginError', code: 'CLAUDE_TRANSPORT_ERROR' }],
        cleanup: [{ name: 'Error' }],
      })
      expect(JSON.stringify(record)).not.toContain(secret)
    } finally {
      await p.dispose()
    }
  })
})
