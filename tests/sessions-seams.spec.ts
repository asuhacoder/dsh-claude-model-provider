import { describe, expect, it, vi } from 'vitest'
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { ClaudeOutputTranslator } from '../src/output.js'
import { UsageTracker } from '../src/usage.js'
import { classifySdkEvent, observeSdk, type AttemptObservation } from '../src/sessions/observe.js'
import { routeWithRecovery, type RecoveryContext } from '../src/sessions/recovery.js'
import { RequestDeadline } from '../src/sessions/request.js'
import { failureCode, finishFailure } from '../src/sessions/failure.js'
import { assistantFailure } from '../src/claude/sdk-failure.js'
import { StickyRouter } from '../src/routing/router.js'
import { RouteBlocked } from '../src/routing/types.js'
import { StateStore } from '../src/storage/store.js'
import { bindLoginGate, ProfileLoginGate } from '../src/accounts/login-hold.js'
import type { Account } from '../src/accounts/account.js'

const session = '11111111-1111-4111-8111-111111111111'
const ACCOUNT_ACCESS =
  'Claude Code authentication or account access failed; run `claude auth login` and retry'

// [assistant error, DSH finish code (null: not an error finish), account failure kind]
const TAXONOMY: readonly (readonly [string, string | null, string | null])[] = [
  ['authentication_failed', 'CLAUDE_AUTHENTICATION_FAILED', 'auth'],
  ['cloud_credential_error', 'CLAUDE_AUTHENTICATION_FAILED', 'auth'],
  ['oauth_org_not_allowed', 'CLAUDE_AUTHENTICATION_FAILED', 'suspended'],
  ['account_on_hold', 'CLAUDE_AUTHENTICATION_FAILED', 'suspended'],
  ['verification_required', 'CLAUDE_AUTHENTICATION_FAILED', 'suspended'],
  ['billing_error', 'CLAUDE_AUTHENTICATION_FAILED', 'billing'],
  ['invalid_request', 'CLAUDE_INVALID_REQUEST', 'request'],
  ['model_not_found', 'CLAUDE_MODEL_NOT_FOUND', 'request'],
  ['max_output_tokens', null, 'request'],
  ['server_error', 'CLAUDE_TRANSPORT_ERROR', 'server'],
  ['overloaded', 'CLAUDE_TRANSPORT_ERROR', 'server'],
  ['rate_limit', 'CLAUDE_RATE_LIMITED', 'temporary'],
  ['unknown', 'CLAUDE_TRANSPORT_ERROR', null],
  ['not_a_real_error', 'CLAUDE_TRANSPORT_ERROR', null],
  ['constructor', 'CLAUDE_TRANSPORT_ERROR', null],
  ['toString', 'CLAUDE_TRANSPORT_ERROR', null],
]

const MESSAGES: Readonly<Record<string, string>> = {
  CLAUDE_AUTHENTICATION_FAILED: ACCOUNT_ACCESS,
  CLAUDE_INVALID_REQUEST:
    'Claude Code rejected the request; check model capacity and request controls',
  CLAUDE_MODEL_NOT_FOUND: 'Claude Code rejected the selected model',
  CLAUDE_RATE_LIMITED: 'Claude Code rate limit was reached',
}

function finishFor(error: string) {
  const translator = new ClaudeOutputTranslator(new UsageTracker())
  translator.accept({
    type: 'assistant',
    message: { id: 'msg', role: 'assistant', model: 'sonnet', content: [] },
    parent_tool_use_id: null,
    error,
    uuid: crypto.randomUUID(),
    session_id: session,
  } as unknown as SDKMessage)
  return translator
    .accept({
      type: 'result',
      subtype: 'success',
      is_error: true,
      stop_reason: 'end_turn',
      modelUsage: {},
      uuid: crypto.randomUUID(),
      session_id: session,
    } as unknown as SDKMessage)
    .at(-1)
}

function account(identity: string, overrides: Partial<Account> = {}): Account {
  return {
    identity,
    aliases: [identity],
    profileRef: 'default',
    state: 'READY',
    verifiedAt: 0,
    extraUsageOffConfirmedAt: 0,
    models: { opus: [] },
    windows: [],
    parallelLimit: 1,
    ...overrides,
  }
}

function observing(run: (observe: (o: AttemptObservation, event: unknown) => void) => void) {
  const store = new StateStore(':memory:'),
    router = new StickyRouter(store)
  router.register(account('A'))
  const binding = router.route({ session: 's', requestId: 'r', model: 'opus', now: 1 })
  try {
    run((o, event) => observeSdk(store, router, binding, o, event as SDKMessage, 2))
  } finally {
    store.close()
  }
}

describe('the assistant error taxonomy', () => {
  it.each(TAXONOMY)('maps %s to the DSH finish %s and the account failure %s', (error, code) => {
    const finish = finishFor(error)
    if (code === null) {
      expect(finish).toEqual({ type: 'finish', reason: { kind: 'max-tokens' } })
      return
    }
    expect(finish).toEqual({
      type: 'finish',
      reason: {
        kind: 'error',
        failure: {
          code,
          message: `dsh-claude-plugin: ${MESSAGES[code] ?? `Claude Code ended the turn with ${error}`}`,
        },
      },
    })
  })

  it.each(TAXONOMY)('classifies assistant error %s for the account', (error, _code, kind) => {
    observing((observe) => {
      const fresh: AttemptObservation = { sdkRetries: 0 }
      observe(fresh, { type: 'assistant', error })
      expect(fresh.failure ?? null).toBe(kind)
      // A temporary limit never hides a confirmed quota rejection; every other kind replaces it.
      const afterQuota: AttemptObservation = { sdkRetries: 0, failure: 'quota' }
      observe(afterQuota, { type: 'assistant', error })
      expect(afterQuota.failure).toBe(kind === null || kind === 'temporary' ? 'quota' : kind)
    })
  })

  it.each(TAXONOMY)(
    'reads only server and temporary failures from api_retry %s',
    (error, _c, kind) => {
      observing((observe) => {
        const fresh: AttemptObservation = { sdkRetries: 0 }
        observe(fresh, {
          type: 'system',
          subtype: 'api_retry',
          attempt: 1,
          error,
          retry_delay_ms: 40,
        })
        expect(fresh.sdkRetries).toBe(1)
        if (kind === 'server') expect(fresh).toMatchObject({ failure: 'server' })
        else if (kind === 'temporary')
          expect(fresh).toMatchObject({ failure: 'temporary', retryAt: 42 })
        else expect(fresh.failure).toBeUndefined()
        const afterQuota: AttemptObservation = { sdkRetries: 0, failure: 'quota' }
        observe(afterQuota, {
          type: 'system',
          subtype: 'api_retry',
          attempt: 1,
          error,
          retry_delay_ms: 40,
        })
        expect(afterQuota.failure).toBe(kind === 'server' ? 'server' : 'quota')
        expect(afterQuota.retryAt).toBeUndefined()
      })
    },
  )
})

describe('the assistant failure table', () => {
  it.each(TAXONOMY)('gives %s the finish output.ts emits', (error, code) => {
    const finish = assistantFailure(error).finish
    if (code === null || code === 'CLAUDE_TRANSPORT_ERROR') expect(finish).toBeUndefined()
    else expect(finish).toEqual({ code, message: MESSAGES[code] })
  })
})

describe('SDK event classification', () => {
  const context = { model: 'opus', resolvedModel: 'claude-opus-5-5', now: 1_000 }
  const event = (value: unknown) => value as SDKMessage

  it('names the actual model at init and picks the bound model usage from a result', () => {
    expect(
      classifySdkEvent(
        event({ type: 'system', subtype: 'init', model: 'claude-opus-5-5' }),
        context,
      ),
    ).toEqual({ type: 'actual-model', model: 'claude-opus-5-5' })
    const usage = { contextWindow: 1_000_000, maxOutputTokens: 128_000 }
    expect(
      classifySdkEvent(
        event({
          type: 'result',
          modelUsage: { helper: { contextWindow: 1 }, 'claude-opus-5-5': usage },
        }),
        context,
      ),
    ).toEqual({ type: 'capacity', usage })
    expect(
      classifySdkEvent(event({ type: 'result', modelUsage: { helper: usage } }), {
        ...context,
        actualModel: 'helper',
      }),
    ).toEqual({ type: 'capacity', usage })
    expect(classifySdkEvent(event({ type: 'result' }), context)).toEqual({
      type: 'capacity',
      usage: undefined,
    })
  })

  it('turns a rate-limit event into a scoped quota window or overage', () => {
    expect(
      classifySdkEvent(
        event({
          type: 'rate_limit_event',
          rate_limit_info: { status: 'rejected', rateLimitType: 'seven_day_sonnet', resetsAt: 5 },
        }),
        context,
      ),
    ).toEqual({
      type: 'quota-window',
      window: {
        key: 'seven_day_sonnet',
        scope: 'sonnet',
        epoch: '5000',
        observedAt: 1_000,
        source: 'sdk',
        resetsAt: 5_000,
        hardBlockedUntil: 5_000,
      },
      rejected: true,
      retryAt: 5_000,
    })
    expect(
      classifySdkEvent(
        event({
          type: 'rate_limit_event',
          rate_limit_info: { status: 'allowed', utilization: 0.5 },
        }),
        context,
      ),
    ).toEqual({
      type: 'quota-window',
      window: {
        key: 'unknown',
        scope: '*',
        epoch: 'unknown',
        observedAt: 1_000,
        source: 'sdk',
        utilization: 0.5,
      },
      rejected: false,
    })
    for (const info of [
      { isUsingOverage: true },
      { overageInUse: true },
      { errorCode: 'credits_required' },
      { rateLimitType: 'overage' },
    ])
      expect(
        classifySdkEvent(
          event({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', ...info } }),
          context,
        ),
      ).toEqual({ type: 'overage' })
  })

  it('counts api retries and marks the third attempt as the budget', () => {
    const retry = (attempt: number, error: string) =>
      classifySdkEvent(
        event({ type: 'system', subtype: 'api_retry', attempt, error, retry_delay_ms: -5 }),
        context,
      )
    expect(retry(1, 'rate_limit')).toEqual({
      type: 'api-retry',
      exhausted: false,
      failure: 'temporary',
      retryAt: 1_000,
    })
    expect(retry(3, 'overloaded')).toEqual({
      type: 'api-retry',
      exhausted: true,
      failure: 'server',
    })
    expect(retry(2, 'authentication_failed')).toEqual({ type: 'api-retry', exhausted: false })
  })

  it('classifies assistant errors through the table and ignores other events', () => {
    expect(classifySdkEvent(event({ type: 'assistant', error: 'billing_error' }), context)).toEqual(
      {
        type: 'assistant-failure',
        failure: 'billing',
      },
    )
    expect(classifySdkEvent(event({ type: 'assistant', error: 'unknown' }), context)).toEqual({
      type: 'assistant-failure',
    })
    expect(classifySdkEvent(event({ type: 'assistant' }), context)).toEqual({ type: 'none' })
    expect(classifySdkEvent(event({ type: 'stream_event' }), context)).toEqual({ type: 'none' })
  })
})

describe('routing recovery', () => {
  function pool(accounts: Account[]) {
    const store = new StateStore(':memory:'),
      router = new StickyRouter(store)
    for (const a of accounts) store.set('accounts', a.identity, a)
    const calls: string[] = []
    const context: RecoveryContext = {
      now: () => 10,
      accounts: () => store.list('accounts'),
      held: () => false,
      modelLists: {
        isStale: () => true,
        refreshIfStale: async () => {
          calls.push('reread')
        },
      },
      capacity: {
        wait: async (ms) => {
          calls.push(`wait:${ms}`)
        },
      },
      recheckLogin: async (identity) => {
        calls.push(`recheck:${identity}`)
        return identity === 'A'
      },
      waiting: () => calls.push('waiting'),
    }
    return { store, router, context, calls }
  }
  const req = (session: string) => ({ session, requestId: session, model: 'opus', now: 0 })

  it('rechecks an AUTH_REQUIRED account before rereading stale lists, and routes to it', async () => {
    const { store, router, context, calls } = pool([
      account('A', { state: 'AUTH_REQUIRED' }),
      account('B', { profileRef: '/b', models: {} }),
    ])
    try {
      const binding = await routeWithRecovery(
        context,
        router,
        req('s'),
        1_000,
        AbortSignal.timeout(5_000),
      )
      expect(binding.identity).toBe('A')
      expect(store.get('accounts', 'A')?.state).toBe('READY')
      expect(calls).toEqual(['waiting', 'recheck:A', 'waiting'])
    } finally {
      store.close()
    }
  })

  it('rereads stale model lists once per routing, then fails with the pool code', async () => {
    const { store, router, context, calls } = pool([
      account('C', { state: 'AUTH_REQUIRED' }),
      account('B', { profileRef: '/b', models: {} }),
    ])
    try {
      await expect(
        routeWithRecovery(context, router, req('s'), 1_000, AbortSignal.timeout(5_000)),
      ).rejects.toMatchObject({ code: 'POOL_UNAVAILABLE' })
      expect(calls).toEqual(['waiting', 'recheck:C', 'reread', 'waiting', 'recheck:C'])
    } finally {
      store.close()
    }
  })

  it('moves a session off a logged-out account unless its profile login is held', async () => {
    const { store, router, context } = pool([account('A'), account('B', { profileRef: '/b' })])
    try {
      store.set('bindings', 's', {
        key: 's',
        identity: 'A',
        model: 'opus',
        generation: 1,
        committedCursor: 0,
        pendingTools: [],
        reason: 'work-conserving-sticky',
      })
      store.set('accounts', 'A', account('A', { state: 'LOGIN_REQUIRED' }))
      const gate = new ProfileLoginGate()
      bindLoginGate(store, gate)
      gate.hold('default')
      await expect(
        routeWithRecovery(context, router, req('s'), 1_000, AbortSignal.timeout(5_000)),
      ).rejects.toMatchObject({ code: 'SUBSCRIPTION_LOGIN_REQUIRED' })
      gate.release('default')
      const moved = await routeWithRecovery(
        context,
        router,
        req('s'),
        1_000,
        AbortSignal.timeout(5_000),
      )
      expect(moved).toMatchObject({
        identity: 'B',
        reason: 'bound-account-replaced',
        generation: 2,
      })
    } finally {
      store.close()
    }
  })

  it('waits for a busy account within the deadline and fails at it', async () => {
    const { store, router, context, calls } = pool([account('A')])
    try {
      router.route(req('s'))
      router.release('s')
      router.route(req('t'))
      context.capacity.wait = vi.fn(async (ms: number) => {
        calls.push(`wait:${ms}`)
        router.release('t')
      })
      expect(
        await routeWithRecovery(context, router, req('s'), 2_000, AbortSignal.timeout(5_000)),
      ).toMatchObject({ identity: 'A' })
      expect(calls).toEqual(['waiting', 'wait:1000', 'waiting'])
      router.release('s')
      router.route(req('t'))
      await expect(
        routeWithRecovery(context, router, req('s'), 10, AbortSignal.timeout(5_000)),
      ).rejects.toMatchObject({ code: 'REQUEST_DEADLINE' })
    } finally {
      store.close()
    }
  })
})

describe('request deadline and failure helpers', () => {
  it('switches from the queue timeout to the request timeout once', () => {
    const deadline = new RequestDeadline(100, 50)
    try {
      expect([deadline.code, deadline.at, deadline.fired]).toEqual(['QUEUE_DEADLINE', 150, false])
      deadline.startExecution(() => 200, 1_000)
      deadline.startExecution(() => 900, 1)
      expect([deadline.code, deadline.at]).toEqual(['REQUEST_DEADLINE', 1_200])
    } finally {
      deadline.clear()
    }
  })

  it('reads only a string code and builds the terminal error chunk', () => {
    expect(failureCode(new RouteBlocked('POOL_UNAVAILABLE'), 'X')).toBe('POOL_UNAVAILABLE')
    expect(failureCode(Object.assign(new Error('e'), { code: 7 }), 'X')).toBe('X')
    expect(failureCode({ code: 'NOT_AN_ERROR' }, 'X')).toBe('X')
    expect(failureCode(undefined, 'X')).toBe('X')
    const failure = { code: 'C', message: 'm' }
    expect(finishFailure('aborted', failure)).toEqual({
      type: 'finish',
      reason: { kind: 'aborted', failure },
    })
  })
})
