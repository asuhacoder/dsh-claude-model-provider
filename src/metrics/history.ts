import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import { StateStore } from '../storage/store.js'
import type { FailureEvidence } from '../failure-evidence.js'
export interface UsageRecord {
  id: string
  session: string
  identity: string
  model: string
  effort?: string
  startedAt: number
  finishedAt: number
  firstOutputAt?: number
  outcome: 'response' | 'tool-boundary' | 'error' | 'aborted'
  attempts: number
  usage: TokenUsage
  quotaEpochs: Record<string, string>
  sdkRetries: number
  failure?: FailureEvidence
}
export interface UsageTotals {
  responses: number
  toolBoundaries: number
  failed: number
  usage: TokenUsage
}
const fields = [
  'inputTokens',
  'outputTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
  'reasoningTokens',
] as const
export function addUsage(left: TokenUsage, right: TokenUsage): TokenUsage {
  const result = { ...left }
  for (const key of fields) {
    const value = right[key]
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0))
      throw new Error('INVALID_USAGE_COUNTER')
    if (value !== undefined) result[key] = (left[key] ?? 0) + value
  }
  return result
}
export class UsageHistory {
  constructor(
    readonly store: StateStore,
    readonly limit = 512,
  ) {}
  record(entry: UsageRecord): void {
    this.store.transaction(() => {
      if (this.store.get('usage', entry.id)) return
      this.store.set('usage', entry.id, entry)
      const totals = this.store.get('metrics', entry.identity) ?? {
        responses: 0,
        toolBoundaries: 0,
        failed: 0,
        usage: { inputTokens: 0, outputTokens: 0 },
      }
      if (entry.outcome === 'response') totals.responses++
      else if (entry.outcome === 'tool-boundary') totals.toolBoundaries++
      else totals.failed++
      totals.usage = addUsage(totals.usage, entry.usage)
      this.store.set('metrics', entry.identity, totals)
      const overflow = this.store.count('usage') - this.limit
      if (overflow > 0) {
        const stale = this.store.db
          .prepare(
            `SELECT key FROM state WHERE collection = 'usage' ORDER BY k1, key LIMIT ?`,
          )
          .all(overflow)
        for (const row of stale) this.store.delete('usage', String(row.key))
      }
    })
  }
  /** How the request ended, for a row written before it ended; the totals already count the row. */
  amend(id: string, end: Pick<UsageRecord, 'outcome' | 'failure'>): void {
    const entry = this.store.get('usage', id)
    if (entry) this.store.set('usage', id, { ...entry, ...end })
  }
  recent(): UsageRecord[] {
    return this.store.list('usage').sort((a, b) => a.startedAt - b.startedAt)
  }
  summary(): {
    responses: number
    toolBoundaries: number
    failed: number
    usage: TokenUsage
    acceptedTasks: null
  } {
    const values = this.store.list('metrics')
    return values.reduce<{
      responses: number
      toolBoundaries: number
      failed: number
      usage: TokenUsage
      acceptedTasks: null
    }>(
      (a, b) => ({
        responses: a.responses + b.responses,
        toolBoundaries: a.toolBoundaries + b.toolBoundaries,
        failed: a.failed + b.failed,
        usage: addUsage(a.usage, b.usage),
        acceptedTasks: null,
      }),
      {
        responses: 0,
        toolBoundaries: 0,
        failed: 0,
        usage: { inputTokens: 0, outputTokens: 0 },
        acceptedTasks: null,
      },
    )
  }
}
