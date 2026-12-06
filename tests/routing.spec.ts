import { describe, it, expect } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StateStore } from '../src/storage/store.js'
import { StickyRouter, choose } from '../src/routing/router.js'
import { availableWork } from '../src/accounts/quota.js'
import { RouteBlocked, type Binding } from '../src/routing/types.js'
import { type Account } from '../src/accounts/account.js'
import { ToolLedger } from '../src/sessions/ledger.js'
import { billingConflicts, profileEnvironment } from '../src/auth/official.js'
import { prepareDshRequest } from '../src/sessions/provider.js'
const account = (id: string): Account => ({
  identity: id,
  aliases: [id],
  profileRef: 'default',
  state: 'READY',
  verifiedAt: 1,
  extraUsageOffConfirmedAt: 1,
  models: { opus: ['low', 'high'], sonnet: ['low'] },
  windows: [],
  parallelLimit: 10,
})
const req = (session: string, now = 1) => ({ session, requestId: session, model: 'opus', now })
describe('subscription routing acceptance', () => {
  it('A-008 A-009 A-010 A-012 preserves bindings, deduplicates profiles and spreads simultaneous reservations', () => {
    const s = new StateStore(':memory:')
    const r = new StickyRouter(s)
    for (const id of ['A', 'B', 'C']) r.register(account(id))
    r.register({ ...account('A'), aliases: ['alias'] })
    expect(s.list('accounts')).toHaveLength(3)
    const bindings = Array.from({ length: 30 }, (_, i) => r.route(req('s' + i)))
    expect(new Set(bindings.map((b) => b.identity)).size).toBe(3)
    for (const b of bindings) {
      r.release(b.key)
      expect(r.route(req(b.key)).identity).toBe(b.identity)
      r.release(b.key)
    }
    s.close()
  })
  it('A-013 A-014 A-015 intersects hard scoped windows; a weekly reset cannot erase a short block', () => {
    const a = account('A'),
      b = account('B')
    a.windows = [
      {
        key: 'five',
        scope: '*',
        epoch: '1',
        observedAt: 0,
        hardBlockedUntil: 50,
        source: 'fixture',
      },
      {
        key: 'week',
        scope: '*',
        epoch: '2',
        observedAt: 0,
        resetsAt: 2,
        remainingWork: 999,
        source: 'fixture',
      },
    ]
    expect(choose([a, b], req('s'), []).identity).toBe('B')
    expect(() => choose([a], req('s'), [])).toThrow('POOL_UNAVAILABLE')
    a.windows[0]!.scope = 'sonnet'
    expect(choose([a], req('s'), []).identity).toBe('A')
  })
  it('A-016 A-017 A-018 unknown is not zero; utilization alone never compares capacity', () => {
    const a = account('A')
    a.windows = [
      { key: 'week', scope: '*', epoch: '1', observedAt: 1, utilization: 0.99, source: 'sdk' },
    ]
    expect(availableWork(a, 'opus', 1, [])).toBeUndefined()
    expect(choose([a], req('s'), []).identity).toBe('A')
  })
  it('A-019 excludes old epochs from reservations and rejects stale observations', () => {
    const s = new StateStore(':memory:')
    const r = new StickyRouter(s)
    r.register(account('A'))
    r.observe('A', {
      key: 'five',
      scope: '*',
      epoch: '2',
      observedAt: 20,
      remainingWork: 3,
      source: 'fixture',
    })
    r.observe('A', {
      key: 'five',
      scope: '*',
      epoch: '1',
      observedAt: 10,
      remainingWork: 0,
      source: 'fixture',
    })
    const a = s.get<Account>('accounts', 'A')!
    expect(a.windows[0]!.epoch).toBe('2')
    expect(
      availableWork(a, 'opus', 20, [
        {
          requestId: 'r',
          session: 's',
          identity: 'A',
          epochs: { five: '1' },
          predictedWork: 100,
          createdAt: 0,
        },
      ]),
    ).toBe(3)
    s.close()
  })
  it('A-011 A-012 A-032 A-034 migration fences stale generations and never bypasses suspension', () => {
    const s = new StateStore(':memory:')
    const r = new StickyRouter(s)
    r.register(account('A'))
    r.register(account('B'))
    const first = r.route(req('s'))
    r.release('s')
    expect(() => r.migrate(req('s'), 'quota', true)).toThrow('QUOTA_MIGRATION_UNCONFIRMED')
    r.observe(first.identity, {
      key: 'five',
      scope: '*',
      epoch: '1',
      observedAt: 1,
      hardBlockedUntil: 50,
      source: 'fixture',
    })
    const next = r.migrate(req('s'), 'quota', true)
    expect(next.identity).not.toBe(first.identity)
    expect(next.generation).toBe(2)
    expect(() => r.fence('s', 1)).toThrow('STALE_GENERATION')
    expect(r.route(req('s')).identity).toBe(next.identity)
    expect(() => r.migrate(req('s'), 'suspension' as 'quota', true)).toThrow('UNSAFE_MIGRATION')
    s.close()
  })
  it('replaces a missing or disabled pin and refuses a suspended pin or an unfinished tool', () => {
    const open = () => {
      const s = new StateStore(':memory:')
      const r = new StickyRouter(s)
      r.register(account('A'))
      r.register(account('B'))
      const first = r.route(req('s'))
      r.release('s')
      return { s, r, first }
    }
    const missing = open()
    missing.s.delete('accounts', missing.first.identity)
    const replaced = missing.r.migrate(req('s'), 'unavailable', true)
    expect(replaced.identity).not.toBe(missing.first.identity)
    expect(replaced.generation).toBe(missing.first.generation + 1)
    expect(replaced.sdkSessionId).toBeUndefined()
    expect(replaced.reason).toBe('bound-account-replaced')
    expect(missing.r.route(req('s')).identity).toBe(replaced.identity)
    missing.s.close()
    const disabled = open()
    const bound = disabled.s.get<Account>('accounts', disabled.first.identity)!
    bound.state = 'DISABLED'
    disabled.s.set('accounts', bound.identity, bound)
    expect(disabled.r.migrate(req('s'), 'unavailable', true).identity).not.toBe(
      disabled.first.identity,
    )
    disabled.s.close()
    const alone = open()
    alone.s.delete('accounts', alone.first.identity === 'A' ? 'B' : 'A')
    const remaining = alone.s.get<Account>('accounts', alone.first.identity)!
    remaining.state = 'DISABLED'
    alone.s.set('accounts', remaining.identity, remaining)
    expect(() => alone.r.migrate(req('s'), 'unavailable', true)).toThrow('POOL_UNAVAILABLE')
    alone.s.close()
    for (const state of ['SUSPENDED', 'AUTH_REQUIRED'] as const) {
      const held = open()
      const account = held.s.get<Account>('accounts', held.first.identity)!
      account.state = state
      held.s.set('accounts', account.identity, account)
      expect(() => held.r.migrate(req('s'), 'unavailable', true)).toThrow(
        'BOUND_ACCOUNT_UNAVAILABLE',
      )
      expect(held.s.get<Binding>('bindings', 's')!.identity).toBe(held.first.identity)
      held.s.close()
    }
    const unfinished = open()
    const binding = unfinished.s.get<Binding>('bindings', 's')!
    binding.pendingTools = ['call-1']
    unfinished.s.set('bindings', 's', binding)
    unfinished.s.delete('accounts', unfinished.first.identity)
    expect(() => unfinished.r.migrate(req('s'), 'unavailable', true)).toThrow('OUTCOME_UNKNOWN')
    expect(unfinished.s.get<Binding>('bindings', 's')!.identity).toBe(unfinished.first.identity)
    expect(() => unfinished.r.migrate(req('s'), 'unavailable', false)).toThrow('UNSAFE_MIGRATION')
    unfinished.s.close()
  })
  it('names a logged-out pin and replaces it with another usable account', () => {
    const open = (others: string[]) => {
      const s = new StateStore(':memory:')
      const r = new StickyRouter(s)
      r.register({ ...account('A'), aliases: ['work-a'] })
      for (const id of others) r.register(account(id))
      s.set('bindings', 's', {
        key: 's',
        identity: 'A',
        model: 'opus',
        generation: 1,
        sdkSessionId: 'sdk-a',
        committedCursor: 0,
        pendingTools: [],
        reason: 'work-conserving-sticky',
      } satisfies Binding)
      const pinned = s.get<Account>('accounts', 'A')!
      pinned.state = 'LOGIN_REQUIRED'
      s.set('accounts', 'A', pinned)
      return { s, r }
    }
    const pooled = open(['B'])
    let blocked: unknown
    try {
      pooled.r.route(req('s'))
    } catch (error) {
      blocked = error
    }
    expect(blocked).toBeInstanceOf(RouteBlocked)
    expect(blocked).toMatchObject({ code: 'SUBSCRIPTION_LOGIN_REQUIRED', accountLabel: 'work-a' })
    const replaced = pooled.r.migrate(req('s'), 'unavailable', true)
    expect(replaced.identity).toBe('B')
    expect(replaced.generation).toBe(2)
    expect(replaced.sdkSessionId).toBeUndefined()
    expect(replaced.reason).toBe('bound-account-replaced')
    expect(pooled.r.route(req('s')).identity).toBe('B')
    pooled.s.close()
    const alone = open([])
    expect(() => alone.r.migrate(req('s'), 'unavailable', true)).toThrow('POOL_UNAVAILABLE')
    expect(alone.s.get<Binding>('bindings', 's')!.identity).toBe('A')
    alone.s.close()
  })
  it('moves a pin that lost its model or effort only to an account that serves it', () => {
    const open = () => {
      const s = new StateStore(':memory:')
      const r = new StickyRouter(s)
      r.register(account('A'))
      r.register(account('B'))
      const high = { ...req('s'), effort: 'high' }
      const first = r.route(high)
      r.release('s')
      const other = first.identity === 'A' ? 'B' : 'A'
      return { s, r, first, other, high }
    }
    const kept = open()
    expect(() => kept.r.migrate(kept.high, 'capability', true)).toThrow(
      'CAPABILITY_MIGRATION_UNCONFIRMED',
    )
    expect(kept.r.route(kept.high).identity).toBe(kept.first.identity)
    kept.s.close()
    const lost = open()
    const bound = lost.s.get<Account>('accounts', lost.first.identity)!
    bound.models = { opus: ['low'] }
    lost.s.set('accounts', bound.identity, bound)
    expect(() => lost.r.route(lost.high)).toThrow('MODEL_CAPABILITY_UNAVAILABLE')
    const moved = lost.r.migrate(lost.high, 'capability', true)
    expect(moved.identity).toBe(lost.other)
    expect(moved.generation).toBe(lost.first.generation + 1)
    expect(lost.r.route(lost.high).identity).toBe(lost.other)
    lost.s.close()
    const nowhere = open()
    for (const id of ['A', 'B']) {
      const a = nowhere.s.get<Account>('accounts', id)!
      a.models = { opus: ['low'] }
      nowhere.s.set('accounts', id, a)
    }
    expect(() => nowhere.r.migrate(nowhere.high, 'capability', true)).toThrow(
      'MODEL_CAPABILITY_UNAVAILABLE',
    )
    expect(nowhere.s.get<Binding>('bindings', 's')!.identity).toBe(nowhere.first.identity)
    nowhere.s.close()
    const unfinished = open()
    const pinned = unfinished.s.get<Account>('accounts', unfinished.first.identity)!
    pinned.models = { sonnet: ['low'] }
    unfinished.s.set('accounts', pinned.identity, pinned)
    const binding = unfinished.s.get<Binding>('bindings', 's')!
    binding.pendingTools = ['call-1']
    unfinished.s.set('bindings', 's', binding)
    expect(() => unfinished.r.migrate(unfinished.high, 'capability', true)).toThrow(
      'OUTCOME_UNKNOWN',
    )
    expect(unfinished.s.get<Binding>('bindings', 's')!.identity).toBe(unfinished.first.identity)
    unfinished.s.close()
  })
  it('A-031 records distinct IDs separately, refuses duplicate effects and reconciles authoritative receipts', () => {
    const s = new StateStore(':memory:')
    const l = new ToolLedger(s)
    l.propose('s', 't', 'call1', { x: 1 })
    l.propose('s', 't', 'call2', { x: 1 })
    expect(() => l.propose('s', 't', 'call1', { x: 1 })).toThrow('TOOL_ALREADY_PROPOSED')
    expect(() => l.propose('s', 't', 'call1', { x: 2 })).toThrow('TOOL_ARGUMENT_MISMATCH')
    expect(l.unresolved('s')).toHaveLength(2)
    l.settle('s', 'call1', false)
    expect(l.unresolved('s')).toHaveLength(1)
    s.close()
  })
  it('A-006 separates profiles and refuses every known alternate billing route', () => {
    expect(
      billingConflicts({ ANTHROPIC_API_KEY: 'fixture', CLAUDE_CODE_USE_VERTEX: '1' }),
    ).toHaveLength(2)
    const env = profileEnvironment('/tmp/profile', {
      HOME: '/tmp/home',
      ANTHROPIC_API_KEY: 'fixture',
    })
    expect(env.ANTHROPIC_API_KEY).toBeUndefined()
    expect(env.CLAUDE_CONFIG_DIR).toBe('/tmp/profile')
  })
  it('A-025 A-027 projects the real DSH 0.2 system-role slot without promoting tool text', () => {
    const result = prepareDshRequest({
      provider: 'claude-sdk-local',
      model: 'opus',
      messages: [
        {
          id: 's' as never,
          role: 'system',
          source: { kind: 'system-prompt' },
          content: [{ type: 'text', text: 'real system' }],
        },
        { role: 'user', content: [{ type: 'text', text: 'data' }] },
      ],
    })
    expect(result.system).toBe('real system')
    expect(result.messages).toHaveLength(1)
  })
  it('A-010 A-040 persists sticky identity and rejects two writers', () => {
    const dir = mkdtempSync(join(tmpdir(), 'provider-state-test-'))
    try {
      const s = new StateStore(dir)
      const r = new StickyRouter(s)
      r.register(account('A'))
      r.route(req('session'))
      expect(() => new StateStore(dir)).toThrow('STATE_IN_USE')
      expect(() => new StateStore(dir)).toThrow(
        expect.objectContaining({ cause: expect.objectContaining({ code: 'EEXIST' }) }),
      )
      s.close()
      const reopened = new StateStore(dir)
      expect(reopened.get<Binding>('bindings', 'session')?.identity).toBe('A')
      expect(reopened.list('reservations')).toHaveLength(0)
      reopened.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
  it('100 seeds x 1000 events agrees with an independent sticky-state model', () => {
    // A vitest expect that catches an exception maps its stack through source maps, which made
    // this loop exceed the timeout on Windows. Collect mismatches and assert them once.
    const mismatches: string[] = []
    for (let seed = 1; seed <= 100; seed++) {
      let rng = seed
      const rand = () => {
        rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0
        return rng
      }
      const s = new StateStore(':memory:')
      const r = new StickyRouter(s)
      const model = new Map<string, string>()
      const enabled = new Map<string, boolean>()
      for (let i = 0; i < 3; i++) {
        r.register(account(String(i)))
        enabled.set(String(i), true)
      }
      for (let event = 0; event < 1000; event++) {
        const key = 's' + (rand() % 20),
          identity = String(rand() % 3)
        if (event % 7 === 0) {
          const a = s.get<Account>('accounts', identity)!
          a.state = a.state === 'DISABLED' ? 'READY' : 'DISABLED'
          enabled.set(identity, a.state === 'READY')
          s.set('accounts', identity, a)
        }
        const previous = model.get(key),
          shouldBlock =
            previous !== undefined ? !enabled.get(previous) : ![...enabled.values()].some(Boolean)
        const at = `seed ${seed} event ${event}`
        let b: Binding | undefined
        try {
          b = r.route(req(key, event))
        } catch (error) {
          if (!(error instanceof RouteBlocked)) throw error
        }
        if (shouldBlock) {
          if (b !== undefined) mismatches.push(`${at}: routed a blocked session`)
        } else if (b === undefined) mismatches.push(`${at}: blocked a routable session`)
        else {
          if (previous !== undefined && b.identity !== previous)
            mismatches.push(`${at}: moved from ${previous} to ${b.identity}`)
          if (previous === undefined) model.set(key, b.identity)
          if (enabled.get(b.identity) !== true)
            mismatches.push(`${at}: routed to disabled ${b.identity}`)
          r.release(key)
        }
        if (s.list('reservations').length !== 0) mismatches.push(`${at}: reservation left`)
      }
      s.close()
    }
    expect(mismatches).toEqual([])
  }, 30000)
})
