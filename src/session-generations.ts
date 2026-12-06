import { readFile } from 'node:fs/promises'
import type { ResolvedConfig } from './config.js'

export type SessionMaxTurns =
  | { readonly maxTurns: number; readonly source: 'session' }
  | { readonly maxTurns: number; readonly source: 'default'; readonly reason: string }

type LimitConfig = Pick<
  ResolvedConfig,
  'maxGenerations' | 'maxSessionGenerations' | 'sessionMaxGenerationsFile'
>

/**
 * Resolve the SDK maxTurns for one new query. A per-session entry in
 * sessionMaxGenerationsFile raises (or lowers) the limit, clamped to
 * maxSessionGenerations. Any problem with the file falls back to maxGenerations.
 */
export async function resolveSessionMaxTurns(
  config: LimitConfig,
  sessionId: string | undefined,
): Promise<SessionMaxTurns> {
  const fallback = (reason: string): SessionMaxTurns => ({
    maxTurns: config.maxGenerations,
    source: 'default',
    reason,
  })
  if (config.sessionMaxGenerationsFile === '') return fallback('disabled')
  if (sessionId === undefined) return fallback('no-session-id')
  let raw: string
  try {
    raw = await readFile(config.sessionMaxGenerationsFile, 'utf8')
  } catch {
    return fallback('unreadable')
  }
  let table: unknown
  try {
    table = JSON.parse(raw)
  } catch {
    return fallback('invalid-json')
  }
  if (typeof table !== 'object' || table === null || Array.isArray(table)) {
    return fallback('invalid-json')
  }
  if (!Object.hasOwn(table, sessionId)) return fallback('not-listed')
  const entry: unknown = (table as Record<string, unknown>)[sessionId]
  const value =
    typeof entry === 'object' && entry !== null
      ? (entry as Record<string, unknown>).maxGenerations
      : undefined
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    return fallback('invalid-entry')
  }
  return { maxTurns: Math.min(value, config.maxSessionGenerations), source: 'session' }
}
