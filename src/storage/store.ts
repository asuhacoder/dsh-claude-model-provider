import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import {
  mkdirSync,
  openSync,
  closeSync,
  readFileSync,
  writeFileSync,
  unlinkSync,
  rmSync,
  chmodSync,
} from 'node:fs'
import { join } from 'node:path'
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import type { Account } from '../accounts/account.js'
import type { UsageRecord, UsageTotals } from '../metrics/history.js'
import type { shadowForecast } from '../routing/forecast.js'
import type { Binding, Reservation } from '../routing/types.js'
import type { ToolEntry } from '../sessions/ledger.js'

export const STATE_SCHEMA_VERSION = 2
export const SETTLED_LEDGER_LIMIT = 1024

export const OPEN_LEDGER = `collection = 'ledger' AND IFNULL(k3, '') NOT IN ('COMMITTED', 'FAILED')`

function text(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}
function finishedOrder(value: unknown): string | null {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return null
  return String(value).padStart(16, '0')
}
function indexKeys(
  collection: string,
  value: unknown,
): [string | null, string | null, string | null] {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return [null, null, null]
  const record = value as Record<string, unknown>
  switch (collection) {
    case 'ledger':
      return [text(record.session), text(record.callId), text(record.state)]
    case 'bindings':
      return [text(record.identity), null, null]
    case 'usage':
      return [finishedOrder(record.finishedAt), null, null]
    default:
      return [null, null, null]
  }
}

/** The value type each collection holds. `meta` is keyed per row, so it stays untyped. */
export interface StateCollections {
  accounts: Account
  bindings: Binding
  reservations: Reservation
  ledger: ToolEntry
  usage: UsageRecord
  metrics: UsageTotals
  preferences: string
  shadow: ReturnType<typeof shadowForecast>
}
export type Collection = keyof StateCollections

const openWriters = new Set<StateStore>()
process.on('exit', () => {
  for (const store of openWriters) store.close()
})

export class StateStore {
  readonly db: DatabaseSync
  readonly owner = randomUUID()
  readonly lock: string | undefined
  readonly indexed: boolean = false
  #closed = false
  constructor(
    readonly directory: string,
    readonly options: { readOnly?: boolean } = {},
  ) {
    if (options.readOnly) {
      this.db = new DatabaseSync(join(directory, 'state.sqlite'), { readOnly: true })
      this.indexed = this.#hasIndexColumns()
      const version = this.get<number>('meta', 'schema')
      if (
        (version !== 1 && version !== STATE_SCHEMA_VERSION) ||
        (version === STATE_SCHEMA_VERSION && !this.indexed)
      ) {
        this.db.close()
        throw new Error('UNSUPPORTED_STATE_SCHEMA')
      }
      return
    }
    if (directory !== ':memory:') {
      mkdirSync(directory, { recursive: true, mode: 0o700 })
      chmodSync(directory, 0o700)
      const lock = (this.lock = join(directory, 'writer.lock'))
      const acquire = () => {
        const fd = openSync(lock, 'wx', 0o600)
        writeFileSync(fd, JSON.stringify({ pid: process.pid, owner: this.owner }))
        closeSync(fd)
      }
      const inUse = (cause: unknown) =>
        new Error(
          'STATE_IN_USE: close the other writer; doctor recovery requires a confirmed dead PID',
          { cause },
        )
      try {
        acquire()
      } catch (error) {
        if (!hasCode(error, 'EEXIST')) throw inUse(error)
        try {
          recoverStateLock(directory)
        } catch {
          throw inUse(error)
        }
        try {
          acquire()
        } catch (retry) {
          throw inUse(retry)
        }
      }
    }
    let opened: DatabaseSync | undefined
    try {
      opened = new DatabaseSync(directory === ':memory:' ? directory : join(directory, 'state.sqlite'))
      this.db = opened
      this.db.exec(
        'PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS state (collection TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, k1 TEXT, k2 TEXT, k3 TEXT, PRIMARY KEY(collection,key));',
      )
      const version = this.get<number>('meta', 'schema')
      if (version !== undefined && version !== 1 && version !== STATE_SCHEMA_VERSION) {
        throw new Error('UNSUPPORTED_STATE_SCHEMA')
      }
      this.transaction(() => {
        this.#ensureIndexColumns()
        this.set('meta', 'schema', STATE_SCHEMA_VERSION)
        if (!this.get('meta', 'salt')) this.set('meta', 'salt', randomBytes(32).toString('hex'))
        this.delete('meta', 'auth-mutation')
        const circuit = this.get<Record<string, unknown>>('meta', 'provider-circuit')
        if (circuit) {
          delete circuit.probe
          this.set('meta', 'provider-circuit', circuit)
        }
        this.db.exec("DELETE FROM state WHERE collection='reservations'")
        this.#indexRows()
      })
      this.indexed = true
      if (directory !== ':memory:') chmodSync(join(directory, 'state.sqlite'), 0o600)
      if (this.lock) openWriters.add(this)
    } catch (error) {
      opened?.close()
      if (this.lock) unlinkSync(this.lock)
      throw error
    }
  }
  get<C extends Collection>(collection: C, key: string): StateCollections[C] | undefined
  get<T>(collection: string, key: string): T | undefined
  get<T>(collection: string, key: string): T | undefined {
    const row = this.db
      .prepare('SELECT value FROM state WHERE collection=? AND key=?')
      .get(collection, key)
    return row ? (JSON.parse(String(row.value)) as T) : undefined
  }
  list<C extends Collection>(collection: C): StateCollections[C][]
  list<T>(collection: string): T[]
  list<T>(collection: string): T[] {
    return this.db
      .prepare('SELECT value FROM state WHERE collection=? ORDER BY key')
      .all(collection)
      .map((r) => JSON.parse(String(r.value)) as T)
  }
  set(collection: string, key: string, value: unknown): void {
    const [k1, k2, k3] = indexKeys(collection, value)
    this.db
      .prepare(
        `INSERT INTO state(collection, key, value, k1, k2, k3) VALUES(?, ?, ?, ?, ?, ?)
         ON CONFLICT(collection, key) DO UPDATE SET
           value = excluded.value, k1 = excluded.k1, k2 = excluded.k2, k3 = excluded.k3`,
      )
      .run(collection, key, JSON.stringify(value), k1, k2, k3)
  }
  count(collection: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS n FROM state WHERE collection = ?')
      .get(collection) as { n: number }
    return Number(row.n)
  }
  queryValues<T>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.db
      .prepare(sql)
      .all(...params)
      .map((row) => JSON.parse(String(row.value)) as T)
  }
  missingIndexKey(collection: string): boolean {
    return (
      this.db
        .prepare('SELECT 1 AS hit FROM state WHERE collection = ? AND k1 IS NULL LIMIT 1')
        .get(collection) !== undefined
    )
  }
  pruneSettledLedger(limit = SETTLED_LEDGER_LIMIT): void {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM state INDEXED BY state_ledger_settled
         WHERE collection = 'ledger' AND k3 IN ('COMMITTED', 'FAILED')`,
      )
      .get() as { n: number }
    const overflow = Number(row.n) - limit
    if (overflow <= 0) return
    this.db
      .prepare(
        `DELETE FROM state WHERE rowid IN (
           SELECT rowid FROM state INDEXED BY state_ledger_settled
           WHERE collection = 'ledger' AND k3 IN ('COMMITTED', 'FAILED')
           ORDER BY rowid
           LIMIT ?
         )`,
      )
      .run(overflow)
  }
  #hasIndexColumns(): boolean {
    return this.db
      .prepare('PRAGMA table_info(state)')
      .all()
      .some((column) => column.name === 'k1')
  }
  #ensureIndexColumns(): void {
    if (this.#hasIndexColumns()) return
    this.db.exec('ALTER TABLE state ADD COLUMN k1 TEXT')
    this.db.exec('ALTER TABLE state ADD COLUMN k2 TEXT')
    this.db.exec('ALTER TABLE state ADD COLUMN k3 TEXT')
  }
  #indexRows(): void {
    this.db.exec(
      `UPDATE state SET
         k1 = json_extract(value, '$.session'),
         k2 = json_extract(value, '$.callId'),
         k3 = json_extract(value, '$.state')
       WHERE collection = 'ledger' AND (
         k1 IS NOT json_extract(value, '$.session') OR
         k2 IS NOT json_extract(value, '$.callId') OR
         k3 IS NOT json_extract(value, '$.state')
       )`,
    )
    this.db.exec(
      `UPDATE state SET k1 = json_extract(value, '$.identity'), k2 = NULL, k3 = NULL
       WHERE collection = 'bindings' AND k1 IS NOT json_extract(value, '$.identity')`,
    )
    this.db.exec(
      `UPDATE state SET
         k1 = printf('%016d', json_extract(value, '$.finishedAt')),
         k2 = NULL,
         k3 = NULL
       WHERE collection = 'usage' AND (
         k1 IS NOT printf('%016d', json_extract(value, '$.finishedAt')) OR
         k2 IS NOT NULL
       )`,
    )
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS state_ledger_call ON state(k1, k2) WHERE collection = 'ledger'`,
    )
    this.db.exec(`CREATE INDEX IF NOT EXISTS state_ledger_open ON state(k1) WHERE ${OPEN_LEDGER}`)
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS state_ledger_settled ON state(k3)
       WHERE collection = 'ledger' AND k3 IN ('COMMITTED', 'FAILED')`,
    )
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS state_binding_identity ON state(k1, key) WHERE collection = 'bindings'`,
    )
    this.pruneSettledLedger()
  }
  delete(collection: string, key: string): void {
    this.db.prepare('DELETE FROM state WHERE collection=? AND key=?').run(collection, key)
  }
  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }
  hash(value: string): string {
    return createHmac('sha256', this.get<string>('meta', 'salt')!).update(value).digest('hex')
  }
  close(): void {
    if (this.#closed) return
    this.#closed = true
    openWriters.delete(this)
    this.db.close()
    if (this.lock && readLock(this.lock)?.owner === this.owner) rmSync(this.lock, { force: true })
  }
}

/** The one read-modify-write path for an account row; `change` returns the account itself to skip the write. */
export function updateAccount(
  store: StateStore,
  identity: string,
  change: (account: Account) => Account,
): Account | undefined {
  return store.transaction(() => {
    const account = store.get('accounts', identity)
    if (account === undefined) return undefined
    const next = change(account)
    if (next !== account) store.set('accounts', identity, next)
    return next
  })
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code
}

function readLock(lock: string): { pid: number; owner: string } | undefined {
  let row: unknown
  try {
    row = JSON.parse(readFileSync(lock, 'utf8'))
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return undefined
    throw new Error('RECOVERY_LOCK_UNREADABLE', { cause: error })
  }
  if (typeof row !== 'object' || row === null) throw new Error('RECOVERY_LOCK_INVALID')
  const { pid, owner } = row as Record<string, unknown>
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0 || typeof owner !== 'string')
    throw new Error('RECOVERY_LOCK_INVALID')
  return { pid, owner }
}

function isDead(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return hasCode(error, 'ESRCH')
  }
}

/** A live or inaccessible PID is never considered dead. */
export function recoverStateLock(directory: string): {
  status: 'STALE_LOCK_RECOVERED' | 'NO_STALE_LOCK'
} {
  const lock = join(directory, 'writer.lock')
  const old = readLock(lock)
  if (old === undefined) return { status: 'NO_STALE_LOCK' }
  if (!isDead(old.pid)) throw new Error('STATE_IN_USE')
  const current = readLock(lock)
  if (current === undefined) return { status: 'NO_STALE_LOCK' }
  if (current.owner !== old.owner) throw new Error('RECOVERY_OWNER_CHANGED')
  rmSync(lock, { force: true })
  return { status: 'STALE_LOCK_RECOVERED' }
}
