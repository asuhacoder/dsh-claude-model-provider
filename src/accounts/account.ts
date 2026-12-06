import { RouteBlocked } from '../routing/types.js'

/** LOGIN_REQUIRED: the official subscription login is gone; only a verified login clears it. */
export type AccountState =
  'READY' | 'DRAINING' | 'COOLDOWN' | 'AUTH_REQUIRED' | 'LOGIN_REQUIRED' | 'SUSPENDED' | 'DISABLED'
export interface QuotaWindow {
  key: string
  scope: string // '*' or an exact model; observations never manufacture a quota.
  epoch: string
  observedAt: number
  resetsAt?: number
  utilization?: number
  remainingWork?: number
  hardBlockedUntil?: number
  probedAt?: number
  source: 'sdk' | 'fixture' | 'estimate'
}
export interface ModelPresentation {
  displayName?: string
  description?: string
  resolvedModel?: string
  contextWindow?: number
  maxOutputTokens?: number
}
export interface Account {
  identity: string
  aliases: string[]
  profileRef: string // 'default' or a path; never credential contents.
  state: AccountState
  verifiedAt: number
  extraUsageOffConfirmedAt?: number
  authRecheckedAt?: number
  modelsRefreshedAt?: number
  models: Record<string, string[]>
  modelMetadata?: Record<string, ModelPresentation>
  windows: QuotaWindow[]
  isDefault?: boolean
  parallelLimit: number
}

interface Capabilities {
  /** May take a request. */
  readonly routable: boolean
  /** Its models appear in the DSH catalog. */
  readonly inCatalog: boolean
  /** Its official model list is reread in the background. */
  readonly refreshable: boolean
  /** A session pinned to it may move to another account without confirmation. */
  readonly replaceable: boolean
}
export type Capability = keyof Capabilities

const CAPABILITIES: Readonly<Record<AccountState, Capabilities>> = {
  READY: { routable: true, inCatalog: true, refreshable: true, replaceable: false },
  DRAINING: { routable: true, inCatalog: true, refreshable: true, replaceable: false },
  COOLDOWN: { routable: true, inCatalog: true, refreshable: true, replaceable: false },
  AUTH_REQUIRED: { routable: false, inCatalog: true, refreshable: false, replaceable: false },
  LOGIN_REQUIRED: { routable: false, inCatalog: true, refreshable: false, replaceable: true },
  SUSPENDED: { routable: false, inCatalog: false, refreshable: true, replaceable: false },
  DISABLED: { routable: false, inCatalog: false, refreshable: false, replaceable: true },
}

export function stateAllows(state: AccountState, capability: Capability): boolean {
  return CAPABILITIES[state][capability]
}

/** Routable by state, and not held by a login exchange in progress. */
export function routable(
  account: Pick<Account, 'state' | 'profileRef'>,
  held: (profileRef: string) => boolean,
): boolean {
  return stateAllows(account.state, 'routable') && !held(account.profileRef)
}

/** An auth failure, a billing failure or detected overage. */
export function authRequired(account: Account, options: { revokeExtraUsage: boolean }): Account {
  if (!options.revokeExtraUsage) return { ...account, state: 'AUTH_REQUIRED' }
  const { extraUsageOffConfirmedAt: _revoked, ...rest } = account
  return { ...rest, state: 'AUTH_REQUIRED' }
}

export function suspended(account: Account): Account {
  return { ...account, state: 'SUSPENDED' }
}

export function loginRequired(account: Account): Account {
  return account.state === 'LOGIN_REQUIRED' ? account : { ...account, state: 'LOGIN_REQUIRED' }
}

/** Back to READY when the account is still in `from`; otherwise unchanged. */
export function restored(account: Account, from: 'AUTH_REQUIRED' | 'SUSPENDED'): Account {
  return account.state === from ? { ...account, state: 'READY' } : account
}

/** The user removed the account's last alias. The row is kept. */
export function disabled(account: Account): Account {
  const { isDefault: _isDefault, ...rest } = account
  return { ...rest, state: 'DISABLED' }
}

export const ACCOUNT_ALIAS = /^[A-Za-z0-9_-]{1,48}$/

export function visibleAccountLabel(value: string): string | undefined {
  if (value === 'default' || ACCOUNT_ALIAS.test(value)) return value
  const absolute = value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value)
  if (!absolute || value.length > 256 || /[\u0000-\u001f\u007f]/.test(value)) return undefined
  return value
}

export function preferredAccountLabel(aliases: readonly string[], profileRef: string): string {
  const alias = aliases.find((item) => ACCOUNT_ALIAS.test(item))
  if (alias !== undefined) return alias
  return visibleAccountLabel(profileRef) ?? profileRef
}

export function subscriptionLoginRequired(label: string): RouteBlocked {
  const blocked = new RouteBlocked('SUBSCRIPTION_LOGIN_REQUIRED')
  const visible = visibleAccountLabel(label)
  if (visible !== undefined) blocked.accountLabel = visible
  return blocked
}
