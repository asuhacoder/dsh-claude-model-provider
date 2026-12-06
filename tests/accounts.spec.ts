import { homedir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  authRequired,
  disabled,
  firstAlias,
  isAbsoluteProfile,
  loginRequired,
  preferredAccountLabel,
  restored,
  routable,
  stateAllows,
  suspended,
  type Account,
  type AccountState,
} from '../src/accounts/account.js'
import { observeCapacity, observedContextWindow } from '../src/accounts/model-metadata.js'
import { withObservedWindow, withServedModel } from '../src/accounts/quota.js'
import { StateStore, updateAccount } from '../src/storage/store.js'
import { defaultStateDirectory, dshHome } from '../src/storage/paths.js'

const account = (patch: Partial<Account> = {}): Account => ({
  identity: 'id-a',
  aliases: ['a'],
  profileRef: 'default',
  state: 'READY',
  verifiedAt: 1,
  extraUsageOffConfirmedAt: 1,
  models: { opus: ['high'] },
  windows: [],
  isDefault: true,
  parallelLimit: 4,
  ...patch,
})

describe('account state capabilities', () => {
  const table: [AccountState, boolean, boolean, boolean, boolean, boolean][] = [
    ['READY', true, true, true, false, true],
    ['DRAINING', true, true, true, false, false],
    ['COOLDOWN', true, true, true, false, false],
    ['AUTH_REQUIRED', false, true, false, false, true],
    ['LOGIN_REQUIRED', false, true, false, true, true],
    ['SUSPENDED', false, false, true, false, true],
    ['DISABLED', false, false, false, true, true],
  ]
  it.each(table)('%s', (state, route, catalog, refresh, replace, relogin) => {
    expect(stateAllows(state, 'routable')).toBe(route)
    expect(stateAllows(state, 'inCatalog')).toBe(catalog)
    expect(stateAllows(state, 'refreshable')).toBe(refresh)
    expect(stateAllows(state, 'replaceable')).toBe(replace)
    expect(stateAllows(state, 'relogin')).toBe(relogin)
  })

  it('never routes to a profile a login exchange holds', () => {
    expect(routable(account(), () => false)).toBe(true)
    expect(routable(account(), (profile) => profile === 'default')).toBe(false)
    expect(routable(account({ state: 'AUTH_REQUIRED' }), () => false)).toBe(false)
  })
})

describe('account transitions', () => {
  it('pins AUTH_REQUIRED and revokes the extra-usage confirmation only when asked', () => {
    expect(authRequired(account(), { revokeExtraUsage: false })).toEqual(
      account({ state: 'AUTH_REQUIRED' }),
    )
    const revoked = authRequired(account(), { revokeExtraUsage: true })
    expect(revoked.state).toBe('AUTH_REQUIRED')
    expect('extraUsageOffConfirmedAt' in revoked).toBe(false)
  })

  it('suspends, marks logged out once, and restores only from the named state', () => {
    expect(suspended(account()).state).toBe('SUSPENDED')
    const out = account({ state: 'LOGIN_REQUIRED' })
    expect(loginRequired(out)).toBe(out)
    expect(loginRequired(account()).state).toBe('LOGIN_REQUIRED')
    expect(restored(account({ state: 'AUTH_REQUIRED' }), 'AUTH_REQUIRED').state).toBe('READY')
    const held = account({ state: 'SUSPENDED' })
    expect(restored(held, 'AUTH_REQUIRED')).toBe(held)
    expect(restored(held, 'SUSPENDED').state).toBe('READY')
  })

  it('disables a removed account without deleting its row data', () => {
    const { isDefault: _isDefault, ...expected } = account({ aliases: [], state: 'DISABLED' })
    const removed = disabled(account({ aliases: [] }))
    expect(removed).toStrictEqual(expected)
  })
})

describe('updateAccount', () => {
  it('writes the changed account and skips an unchanged or missing one', () => {
    const store = new StateStore(':memory:')
    store.set('accounts', 'id-a', account())
    expect(updateAccount(store, 'missing', suspended)).toBeUndefined()
    expect(store.get('accounts', 'missing')).toBeUndefined()
    let writes = 0
    const set = store.set.bind(store)
    store.set = (collection, key, value) => {
      writes++
      set(collection, key, value)
    }
    updateAccount(store, 'id-a', (a) => a)
    expect(writes).toBe(0)
    updateAccount(store, 'id-a', suspended)
    expect(writes).toBe(1)
    expect(store.get('accounts', 'id-a')?.state).toBe('SUSPENDED')
    store.close()
  })
})

describe('quota windows and observed capacity', () => {
  const window = {
    key: 'five_hour',
    scope: '*',
    epoch: '9',
    observedAt: 10,
    source: 'sdk' as const,
  }

  it('keeps a newer stored window and replaces an older one', () => {
    const stored = account({ windows: [{ ...window, observedAt: 20 }] })
    expect(withObservedWindow(stored, window)).toBe(stored)
    expect(withObservedWindow(stored, { ...window, observedAt: 30 }).windows).toEqual([
      { ...window, observedAt: 30 },
    ])
  })

  it('clears blocks stored before a served turn began', () => {
    const blocked = account({
      windows: [{ ...window, hardBlockedUntil: 1_000, probedAt: 5 }],
    })
    expect(withServedModel(blocked, 'opus', 5, 50)).toBe(blocked)
    expect(withServedModel(blocked, 'opus', 11, 50).windows).toEqual([
      { ...window, observedAt: 50 },
    ])
  })

  it('records only a usable observed context window and advertises the smallest', () => {
    const plain = account()
    expect(observeCapacity(plain, 'opus', undefined)).toBe(plain)
    expect(observeCapacity(plain, 'opus', { contextWindow: 0, maxOutputTokens: 1 })).toBe(plain)
    const seen = observeCapacity(plain, 'opus', { contextWindow: 1_000_000, maxOutputTokens: -1 })
    expect(seen.modelMetadata).toEqual({ opus: { contextWindow: 1_000_000 } })
    const small = observeCapacity(plain, 'opus', { contextWindow: 200_000, maxOutputTokens: 64 })
    expect(observedContextWindow([plain, seen], 'opus')).toBe(1_000_000)
    expect(observedContextWindow([seen, small], 'opus')).toBe(200_000)
    expect(observedContextWindow([plain], 'opus')).toBeUndefined()
  })
})

describe('account labels', () => {
  it('names an account by its first valid alias, else by its visible profile', () => {
    expect(firstAlias(['bad alias', 'work', 'home'])).toBe('work')
    expect(firstAlias(['bad alias'])).toBeUndefined()
    expect(preferredAccountLabel(['bad alias', 'work'], '/p')).toBe('work')
    expect(preferredAccountLabel(['bad alias'], '/p')).toBe('/p')
    expect(preferredAccountLabel([], 'relative')).toBe('relative')
  })

  it('accepts POSIX and Windows absolute profiles only', () => {
    expect(isAbsoluteProfile('/Users/a/.claude')).toBe(true)
    expect(isAbsoluteProfile('C:\\Users\\a')).toBe(true)
    expect(isAbsoluteProfile('d:/a')).toBe(true)
    expect(isAbsoluteProfile('default')).toBe(false)
    expect(isAbsoluteProfile('a/b')).toBe(false)
  })
})

describe('DSH home', () => {
  it('uses $DSH_HOME, else ~/.dsh, for the state directory', () => {
    const saved = process.env.DSH_HOME
    try {
      process.env.DSH_HOME = '/tmp/dsh-home'
      expect(dshHome()).toBe('/tmp/dsh-home')
      expect(defaultStateDirectory()).toBe(join('/tmp/dsh-home', 'claude-sdk-local'))
      delete process.env.DSH_HOME
      expect(dshHome()).toBe(join(homedir(), '.dsh'))
    } finally {
      if (saved === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = saved
    }
  })
})
