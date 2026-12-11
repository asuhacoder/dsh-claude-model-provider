import { homedir } from 'node:os'
import { join } from 'node:path'
import { SENSITIVE_ENV_PATTERN } from '@deepseek-ai/dsh-subprocess'

type Environment = Readonly<Record<string, string | undefined>>

const CLAUDE_CLIENT_APP = 'dsh-claude-plugin/0.1.0'

/** Protocol facts the SDK sets for its child; they pass through as is. */
const SDK_PROTOCOL_ENV = new Set([
  'CLAUDE_AGENT_SDK_CLIENT_APP',
  'CLAUDE_AGENT_SDK_VERSION',
  'CLAUDE_CODE_ENTRYPOINT',
])

/** Non-secret OS identity/home facts Claude needs to locate its authenticated profile. */
export const CLAUDE_RUNTIME_ENV = new Set([
  'APPDATA',
  'HOME',
  'HOMEDRIVE',
  'HOMEPATH',
  'LOCALAPPDATA',
  'LOGNAME',
  'USER',
  'USERNAME',
  'USERPROFILE',
])

/** OS facts a managed SDK child keeps from the host so it can find executables and temp space. */
const SPAWN_OS_ENV = ['PATH', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR']

/** The whole ambient environment `claude auth status` runs with. */
const AUTH_STATUS_ENV = [
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'HOMEDRIVE',
  'HOMEPATH',
  'PATH',
  'SystemRoot',
  'USER',
  'LOGNAME',
  'TMPDIR',
  'TEMP',
  'TMP',
]

/** The profile reaches Claude only from config; the default profile sets nothing. */
export function profileConfigDir(profileRef: string): { CLAUDE_CONFIG_DIR?: string } {
  return profileRef === 'default' ? {} : { CLAUDE_CONFIG_DIR: profileRef }
}

/** The directory Claude keeps a profile's config in. */
export function profileDirectory(profileRef: string): string {
  return profileRef === 'default' ? join(homedir(), '.claude') : profileRef
}

function pick(names: readonly string[], source: Environment): NodeJS.ProcessEnv {
  const picked: NodeJS.ProcessEnv = {}
  for (const name of names) if (source[name] !== undefined) picked[name] = source[name]
  return picked
}

/** Keep only SDK protocol facts and explicitly opted-in non-secret environment values. */
export function filterClaudeEnvironment(
  source: Readonly<Record<string, string | undefined>>,
  passEnv: readonly string[],
): NodeJS.ProcessEnv {
  const optedIn = new Set(passEnv.map((name) => name.toUpperCase()))
  const filtered: NodeJS.ProcessEnv = {}
  for (const [name, value] of Object.entries(source)) {
    const folded = name.toUpperCase()
    // The generic TOKEN secret filter also matches this numeric SDK control.
    // Admit only a validated count; never forward ambient secret-like values.
    if (
      folded === 'CLAUDE_CODE_MAX_OUTPUT_TOKENS' &&
      value !== undefined &&
      /^[1-9]\d*$/.test(value) &&
      Number(value) <= 128_000
    ) {
      filtered.CLAUDE_CODE_MAX_OUTPUT_TOKENS = value
      continue
    }
    // The profile comes only from config.profileRef, matching the auth check's environment.
    if (folded === 'CLAUDE_CONFIG_DIR') continue
    if (folded.startsWith('DSH_') || SENSITIVE_ENV_PATTERN.test(name)) continue
    if (!SDK_PROTOCOL_ENV.has(folded) && !CLAUDE_RUNTIME_ENV.has(folded) && !optedIn.has(folded)) {
      continue
    }
    filtered[name] = value
  }
  return filtered
}

/** The environment DSH hands the SDK for a query; the spawn filters it again. */
export function sdkEnvironment(passEnv: readonly string[]): NodeJS.ProcessEnv {
  const source: NodeJS.ProcessEnv = { CLAUDE_AGENT_SDK_CLIENT_APP: CLAUDE_CLIENT_APP }
  for (const [name, value] of Object.entries(process.env)) {
    if (CLAUDE_RUNTIME_ENV.has(name.toUpperCase())) source[name] = value
  }
  for (const name of passEnv) source[name] = process.env[name]
  return source
}

/** A managed SDK child's environment: every ambient key is cleared, then only allowed facts are set. */
export function spawnEnvironment(
  requested: Environment,
  passEnv: readonly string[],
  profileRef: string,
): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(Object.keys(process.env).map((key) => [key, undefined])),
    ...pick(SPAWN_OS_ENV, process.env),
    ...filterClaudeEnvironment(requested, passEnv),
    ...profileConfigDir(profileRef),
  }
}

export function authStatusEnvironment(profileRef: string, ambient: Environment): NodeJS.ProcessEnv {
  return { ...pick(AUTH_STATUS_ENV, ambient), ...profileConfigDir(profileRef) }
}
