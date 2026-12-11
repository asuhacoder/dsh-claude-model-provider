import { Buffer } from 'node:buffer'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { isAbsolute } from 'node:path'
import { query, type ModelInfo } from '@anthropic-ai/claude-agent-sdk'
import { AsyncQueue } from '../async-queue.js'
import { noteFailureDetail } from '../failure-evidence.js'
import {
  ACCOUNT_ALIAS,
  firstAlias,
  subscriptionLoginRequired,
  type Account,
} from '../accounts/account.js'
import { RouteBlocked } from '../routing/types.js'
import { StateStore } from '../storage/store.js'
import { authStatusEnvironment } from '../claude/env.js'
import { dropModelCatalogCache } from '../claude/model-catalog-cache.js'
import { isolatedQueryOptions, quietSettings } from '../claude/sdk-options.js'
const execute = promisify(execFile)
const BILLING =
  /^(ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|ANTHROPIC_BASE_URL|CLAUDE_CODE_OAUTH_TOKEN|CLAUDE_CODE_USE_(BEDROCK|VERTEX|FOUNDRY)|ANTHROPIC_FOUNDRY_BASE_URL|CLAUDE_CODE_API_KEY_HELPER)$/i
export function billingConflicts(env: NodeJS.ProcessEnv): string[] {
  return Object.keys(env).filter(
    (k) => BILLING.test(k) && env[k] !== undefined && !['', '0', 'false'].includes(env[k]!),
  )
}
export function profileEnvironment(
  profileRef: string,
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  if (profileRef !== 'default' && !isAbsolute(profileRef))
    throw new RouteBlocked('PROFILE_MUST_BE_ABSOLUTE')
  return authStatusEnvironment(profileRef, env)
}
export interface OfficialStatus {
  loggedIn: boolean
  authMethod?: string
  apiProvider?: string
  orgId?: string
  subscriptionType?: string
}
type SubscriptionStatus = OfficialStatus & { orgId: string }
const AUTH_STATUS_TIMEOUT_MS = 45_000
const AUTH_STATUS_ATTEMPTS = 2
const AUTH_STATUS_RETRY_DELAY_MS = 200

interface AuthStatusLimits {
  readonly timeoutMs?: number
  readonly attempts?: number
  readonly retryDelayMs?: number
}

function statusCommandFailure(error: unknown, startedAt: number): RouteBlocked {
  const failure: { killed?: unknown; code?: unknown; signal?: unknown; stderr?: unknown } =
    typeof error === 'object' && error !== null ? error : {}
  const blocked = new RouteBlocked(
    failure.killed === true ? 'AUTH_STATUS_TIMEOUT' : 'AUTH_STATUS_COMMAND_FAILED',
    undefined,
    { cause: error },
  )
  noteFailureDetail(blocked, {
    startedAt,
    elapsedMs: Date.now() - startedAt,
    ...(typeof failure.code === 'number' ? { exitCode: failure.code } : {}),
    ...(typeof failure.signal === 'string' ? { signal: failure.signal } : {}),
    ...(typeof failure.stderr === 'string'
      ? { stderrBytes: Buffer.byteLength(failure.stderr) }
      : {}),
  })
  return blocked
}
function childStdout(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('stdout' in error)) return undefined
  return typeof error.stdout === 'string' ? error.stdout : undefined
}
function statusObject(stdout: string): OfficialStatus {
  const value: unknown = JSON.parse(stdout)
  if (typeof value !== 'object' || value === null) throw new TypeError('not a JSON object')
  return value as OfficialStatus
}
function officialSubscription(parsed: OfficialStatus, profileRef: string): SubscriptionStatus {
  if (!parsed.loggedIn) throw subscriptionLoginRequired(profileRef)
  if (parsed.authMethod !== 'claude.ai' || parsed.apiProvider !== 'firstParty')
    throw new RouteBlocked('SUBSCRIPTION_AUTH_REQUIRED')
  if (!parsed.orgId) throw new RouteBlocked('STABLE_SUBSCRIPTION_IDENTITY_UNAVAILABLE')
  return { ...parsed, orgId: parsed.orgId }
}
async function readOfficialStatus(
  command: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  profileRef: string,
): Promise<SubscriptionStatus> {
  const startedAt = Date.now()
  let stdout: string
  let stderr: string | undefined
  try {
    // execFile treats a trapped SIGTERM that exits 0 as success and drops the killed flag.
    ;({ stdout, stderr } = await execute(command, ['auth', 'status'], {
      env,
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
      maxBuffer: 65536,
    }))
  } catch (error) {
    const failure: { killed?: unknown } = typeof error === 'object' && error !== null ? error : {}
    if (failure.killed === true) throw statusCommandFailure(error, startedAt)
    const captured = childStdout(error)
    if (captured === undefined) throw statusCommandFailure(error, startedAt)
    let parsed: OfficialStatus
    try {
      parsed = statusObject(captured)
    } catch {
      throw statusCommandFailure(error, startedAt)
    }
    if (parsed.loggedIn === false) throw subscriptionLoginRequired(profileRef)
    if (parsed.loggedIn !== true) throw statusCommandFailure(error, startedAt)
    return officialSubscription(parsed, profileRef)
  }
  let parsed: OfficialStatus
  try {
    parsed = statusObject(stdout)
  } catch (error) {
    const blocked = new RouteBlocked('AUTH_STATUS_INVALID_OUTPUT', undefined, { cause: error })
    noteFailureDetail(blocked, {
      startedAt,
      elapsedMs: Date.now() - startedAt,
      stdoutBytes: Buffer.byteLength(stdout),
      ...(typeof stderr === 'string' ? { stderrBytes: Buffer.byteLength(stderr) } : {}),
    })
    throw blocked
  }
  return officialSubscription(parsed, profileRef)
}
export async function officialStatus(
  command: string,
  profileRef: string,
  limits?: AuthStatusLimits,
): Promise<SubscriptionStatus> {
  if (billingConflicts(process.env).length) throw new RouteBlocked('BILLING_ENV_CONFLICT')
  const env = profileEnvironment(profileRef)
  const timeoutMs = limits?.timeoutMs ?? AUTH_STATUS_TIMEOUT_MS
  const attempts = limits?.attempts ?? AUTH_STATUS_ATTEMPTS
  const retryDelayMs = limits?.retryDelayMs ?? AUTH_STATUS_RETRY_DELAY_MS
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await readOfficialStatus(command, env, timeoutMs, profileRef)
    } catch (error) {
      if (
        !(error instanceof RouteBlocked) ||
        error.code !== 'AUTH_STATUS_TIMEOUT' ||
        attempt >= attempts
      )
        throw error
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs))
    }
  }
}
export async function officialModels(command: string, profileRef: string): Promise<ModelInfo[]> {
  const input = new AsyncQueue<import('@anthropic-ai/claude-agent-sdk').SDKUserMessage>()
  const q = query({
    prompt: input,
    options: {
      pathToClaudeCodeExecutable: command,
      env: profileEnvironment(profileRef),
      ...isolatedQueryOptions(),
      mcpServers: {},
      settings: quietSettings(),
      systemPrompt: 'DSH control-only capability check.',
      persistSession: false,
    },
  })
  const closeProbe = (): void => {
    try {
      q.close()
    } catch {
      // Deliberately ignored; the capability result is the outcome that matters.
    }
  }
  const timer = setTimeout(closeProbe, 20000)
  try {
    return await q.supportedModels()
  } finally {
    clearTimeout(timer)
    closeProbe()
    input.close()
  }
}
/** An account's identity: the subscription organisation, keyed with this store's salt. */
function subscriptionIdentity(store: StateStore, orgId: string): string {
  return store.hash('subscription-org:' + orgId)
}
export type OfficialCatalog = Pick<Account, 'identity' | 'models'> &
  Required<Pick<Account, 'modelMetadata'>>
/** The official model list for the subscription a profile is logged into, bracketed by identity checks. */
export async function readOfficialCatalog(
  store: StateStore,
  command: string,
  profileRef: string,
): Promise<OfficialCatalog> {
  const status = await officialStatus(command, profileRef)
  await dropModelCatalogCache(profileRef, status.orgId)
  const models = (await officialModels(command, profileRef)).filter((m) => m.value !== 'default')
  const after = await officialStatus(command, profileRef)
  if (status.orgId !== after.orgId) throw new RouteBlocked('IDENTITY_CHANGED')
  return {
    identity: subscriptionIdentity(store, status.orgId),
    models: Object.fromEntries(models.map((m) => [m.value, m.supportedEffortLevels ?? []])),
    modelMetadata: Object.fromEntries(
      models.map((m) => [
        m.value,
        {
          displayName: m.displayName,
          description: m.description,
          ...(m.resolvedModel === undefined ? {} : { resolvedModel: m.resolvedModel }),
        },
      ]),
    ),
  }
}
export async function verifyAccount(
  store: StateStore,
  command: string,
  alias: string,
  profileRef: string,
  extraUsageOff: boolean,
): Promise<Account> {
  if (!ACCOUNT_ALIAS.test(alias)) throw new RouteBlocked('INVALID_ALIAS')
  const catalog = await readOfficialCatalog(store, command, profileRef)
  return {
    ...catalog,
    aliases: [alias],
    profileRef,
    state: 'READY',
    verifiedAt: Date.now(),
    ...(extraUsageOff ? { extraUsageOffConfirmedAt: Date.now() } : {}),
    windows: [],
    parallelLimit: 4,
  }
}
export async function assertAccount(
  store: StateStore,
  command: string,
  account: Account,
): Promise<void> {
  if (!account.extraUsageOffConfirmedAt) throw new RouteBlocked('EXTRA_USAGE_OFF_UNCONFIRMED')
  let status: SubscriptionStatus
  try {
    status = await officialStatus(command, account.profileRef)
  } catch (error) {
    if (error instanceof RouteBlocked && error.code === 'SUBSCRIPTION_LOGIN_REQUIRED') {
      const alias = firstAlias(account.aliases)
      if (alias !== undefined) error.accountLabel = alias
    }
    throw error
  }
  if (subscriptionIdentity(store, status.orgId) !== account.identity)
    throw new RouteBlocked('PROFILE_IDENTITY_CHANGED')
}
