import { isAbsolute } from 'node:path'
import z from '@deepseek-ai/schemastery'
import { SENSITIVE_ENV_PATTERN } from '@deepseek-ai/dsh-subprocess'
import { MAX_DEGRADED_REPLAY_BYTES } from './replay.js'
import { invalidConfig } from './errors.js'
import { resolveClaudeModel, validateModelId } from './models.js'

export const DEFAULT_CLAUDE_COMMAND = 'claude'
export const DEFAULT_EXECUTABLE_POLICY = 'host-only'
export const DEFAULT_MODEL = 'opus'
export const DEFAULT_SESSION_IDLE_MS = 15 * 60 * 1_000
export const DEFAULT_TOOL_ROUND_TRIP_TIMEOUT_MS = 30 * 60 * 1_000
export const DEFAULT_SHUTDOWN_GRACE_MS = 5_000
export const MAX_TIMER_DELAY_MS = 2_147_483_647

export const EXECUTABLE_POLICIES = ['host-only', 'host-then-bundled', 'bundled-only'] as const

export type ExecutablePolicy = (typeof EXECUTABLE_POLICIES)[number]

export interface Config {
  claudeCommand?: string
  executablePolicy?: ExecutablePolicy
  defaultModel?: string
  sessionIdleMs?: number
  toolRoundTripTimeoutMs?: number
  shutdownGraceMs?: number
  passEnv?: string[]
  debug?: boolean
  profileRef?: string
  portableColdStart?: boolean
  maxGenerations?: number
  sessionMaxGenerationsFile?: string
  maxSessionGenerations?: number
  stateDirectory?: string
  requestTimeoutMs?: number
  queueTimeoutMs?: number
  maxReplayBytes?: number
}

export const Config: z<Config> = z.object({
  claudeCommand: z.string().min(1).default(DEFAULT_CLAUDE_COMMAND),
  executablePolicy: z.union([...EXECUTABLE_POLICIES]).default(DEFAULT_EXECUTABLE_POLICY),
  defaultModel: z.string().min(1).default(DEFAULT_MODEL),
  sessionIdleMs: z
    .number()
    .min(Number.MIN_VALUE)
    .max(MAX_TIMER_DELAY_MS)
    .default(DEFAULT_SESSION_IDLE_MS),
  toolRoundTripTimeoutMs: z
    .number()
    .min(Number.MIN_VALUE)
    .max(MAX_TIMER_DELAY_MS)
    .default(DEFAULT_TOOL_ROUND_TRIP_TIMEOUT_MS),
  shutdownGraceMs: z
    .number()
    .min(Number.MIN_VALUE)
    .max(MAX_TIMER_DELAY_MS)
    .default(DEFAULT_SHUTDOWN_GRACE_MS),
  passEnv: z.array(z.string()).default([]),
  debug: z.boolean().default(false),
  profileRef: z.string().default('default'),
  portableColdStart: z.boolean().default(false),
  maxGenerations: z.number().min(1).max(1000).default(50),
  sessionMaxGenerationsFile: z.string().default(''),
  maxSessionGenerations: z.number().min(1).max(1000),
  stateDirectory: z.string().default(''),
  requestTimeoutMs: z.number().min(1).max(MAX_TIMER_DELAY_MS).default(600000),
  queueTimeoutMs: z.number().min(1).max(MAX_TIMER_DELAY_MS).default(120000),
  maxReplayBytes: z
    .number()
    .min(1024)
    .max(64 * 1024 * 1024)
    .default(MAX_DEGRADED_REPLAY_BYTES),
})

export interface ResolvedConfig {
  readonly claudeCommand: string
  readonly executablePolicy: ExecutablePolicy
  readonly defaultModel: string
  readonly sessionIdleMs: number
  readonly toolRoundTripTimeoutMs: number
  readonly shutdownGraceMs: number
  readonly passEnv: readonly string[]
  readonly debug: boolean
  readonly profileRef: string
  readonly portableColdStart: boolean
  readonly maxGenerations: number
  readonly sessionMaxGenerationsFile: string
  readonly maxSessionGenerations: number
  readonly stateDirectory: string
  readonly requestTimeoutMs: number
  readonly queueTimeoutMs: number
  readonly maxReplayBytes: number
}

const ENVIRONMENT_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message.length > 0
    ? error.message
    : 'unknown validation error'
}

function validateCommand(command: string): string {
  if (command !== command.trim() || command.includes('\u0000')) {
    throw invalidConfig('claudeCommand must contain no surrounding whitespace or NUL bytes')
  }
  if ((command.includes('/') || command.includes('\\')) && !isAbsolute(command)) {
    throw invalidConfig('claudeCommand must be an absolute path or a bare executable name')
  }
  return command
}

function validatePassEnv(entries: readonly string[]): readonly string[] {
  if (entries.length > 64) throw invalidConfig('passEnv may contain at most 64 names')
  const seen = new Set<string>()
  const checked = entries.map((entry, index) => {
    if (!ENVIRONMENT_NAME.test(entry)) {
      throw invalidConfig(`passEnv[${index}] must be a portable environment-variable name`)
    }
    const folded = entry.toUpperCase()
    if (folded.startsWith('DSH_') || SENSITIVE_ENV_PATTERN.test(entry)) {
      throw invalidConfig(`passEnv[${index}] is security-sensitive and cannot be forwarded`)
    }
    if (seen.has(folded)) {
      throw invalidConfig(`passEnv contains duplicate name ${JSON.stringify(entry)}`)
    }
    seen.add(folded)
    return entry
  })
  return Object.freeze(checked)
}

function validateSessionMaxGenerationsFile(path: string): string {
  if (path !== '' && !isAbsolute(path)) {
    throw invalidConfig('sessionMaxGenerationsFile must be empty or an absolute path')
  }
  return path
}

export function resolveConfig(input: Config = {}): ResolvedConfig {
  let parsed: Required<Config>
  try {
    parsed = Config(input) as Required<Config>
  } catch (error: unknown) {
    throw invalidConfig(`configuration schema validation failed: ${errorMessage(error)}`, error)
  }

  let defaultModel: string
  try {
    defaultModel = validateModelId(parsed.defaultModel, 'defaultModel')
    resolveClaudeModel('default', defaultModel)
  } catch (error: unknown) {
    throw invalidConfig(`defaultModel is invalid: ${errorMessage(error)}`, error)
  }
  const resolved: ResolvedConfig = {
    claudeCommand: validateCommand(parsed.claudeCommand),
    executablePolicy: parsed.executablePolicy,
    defaultModel,
    sessionIdleMs: parsed.sessionIdleMs,
    toolRoundTripTimeoutMs: parsed.toolRoundTripTimeoutMs,
    shutdownGraceMs: parsed.shutdownGraceMs,
    passEnv: validatePassEnv(parsed.passEnv),
    debug: parsed.debug,
    profileRef: parsed.profileRef,
    portableColdStart: parsed.portableColdStart,
    maxGenerations: parsed.maxGenerations,
    sessionMaxGenerationsFile: validateSessionMaxGenerationsFile(parsed.sessionMaxGenerationsFile),
    maxSessionGenerations: parsed.maxSessionGenerations ?? parsed.maxGenerations,
    stateDirectory: parsed.stateDirectory,
    requestTimeoutMs: parsed.requestTimeoutMs,
    queueTimeoutMs: parsed.queueTimeoutMs,
    maxReplayBytes: parsed.maxReplayBytes,
  }
  return Object.freeze(resolved)
}
