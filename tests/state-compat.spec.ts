import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { MODEL_LIST_RETRY_MS, MODEL_LIST_TTL_MS } from '../src/accounts/model-lists.js'
import { HARD_BLOCK_PROBE_INTERVAL_MS } from '../src/accounts/quota.js'
import { AUTH_RECHECK_INTERVAL_MS } from '../src/sessions/login-check.js'
import { StateStore } from '../src/storage/store.js'

const directories: string[] = []

function stateDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-state-compat-'))
  directories.push(directory)
  return join(directory, 'state')
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe('state.sqlite compatibility', () => {
  it('keeps meta/salt across reopen so saved identities and session keys stay reachable', () => {
    const directory = stateDirectory()
    const first = new StateStore(directory)
    const identity = first.hash('subscription-org:org-1')
    first.close()
    const second = new StateStore(directory)
    expect(second.hash('subscription-org:org-1')).toBe(identity)
    second.close()
  })

  it.skipIf(process.platform === 'win32')(
    'creates the state directory 0700 and the database 0600',
    () => {
      const directory = stateDirectory()
      new StateStore(directory).close()
      expect(statSync(directory).mode & 0o777).toBe(0o700)
      expect(statSync(join(directory, 'state.sqlite')).mode & 0o777).toBe(0o600)
    },
  )

  it('clears stale runtime rows on writer open and keeps everything else', () => {
    const directory = stateDirectory()
    const store = new StateStore(directory)
    store.set('meta', 'auth-mutation', { pending: true })
    store.set('meta', 'provider-circuit', {
      failures: 3,
      lastFailure: 10,
      until: 20,
      probe: 'request-1',
    })
    store.set('reservations', 'request-1', { requestId: 'request-1' })
    store.set('preferences', 'default-model', 'sonnet')
    store.close()

    const reopened = new StateStore(directory)
    expect(reopened.get('meta', 'auth-mutation')).toBeUndefined()
    expect(reopened.get('meta', 'provider-circuit')).toEqual({
      failures: 3,
      lastFailure: 10,
      until: 20,
    })
    expect(reopened.list('reservations')).toEqual([])
    expect(reopened.get('preferences', 'default-model')).toBe('sonnet')
    expect(reopened.get('meta', 'schema')).toBe(2)
    reopened.close()
  })

  it('opens a schema-1 database read-only without changing it', () => {
    const directory = stateDirectory()
    new StateStore(directory).close()
    const raw = new DatabaseSync(join(directory, 'state.sqlite'))
    raw.prepare("UPDATE state SET value = '1' WHERE collection = 'meta' AND key = 'schema'").run()
    raw.close()
    const reader = new StateStore(directory, { readOnly: true })
    expect(reader.get('meta', 'schema')).toBe(1)
    reader.close()
  })
})

describe('timing rules', () => {
  it('refreshes model lists every 6 hours and retries a failed read after 15 minutes', () => {
    expect(MODEL_LIST_TTL_MS).toBe(6 * 60 * 60 * 1_000)
    expect(MODEL_LIST_RETRY_MS).toBe(15 * 60 * 1_000)
  })

  it('probes a hard-blocked account every 5 minutes and rechecks a login at most once a minute', () => {
    expect(HARD_BLOCK_PROBE_INTERVAL_MS).toBe(5 * 60 * 1_000)
    expect(AUTH_RECHECK_INTERVAL_MS).toBe(60 * 1_000)
  })
})
