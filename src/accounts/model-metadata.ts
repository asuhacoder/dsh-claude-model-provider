import type { Account, ModelPresentation } from './account.js'

// The official model list owns ids, efforts, names and resolvedModel; SDK usage owns capacity.

function isCapacity(value: number | undefined): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0
}

/** Observed capacity outlives a list refresh; the official list owns everything else. */
export function mergeModelMetadata(
  fresh: Record<string, ModelPresentation>,
  old: Record<string, ModelPresentation> | undefined,
): Record<string, ModelPresentation> {
  return Object.fromEntries(
    Object.entries(fresh).map(([id, entry]) => {
      const seen = old?.[id]
      return [
        id,
        {
          ...entry,
          ...(seen?.contextWindow === undefined ? {} : { contextWindow: seen.contextWindow }),
          ...(seen?.maxOutputTokens === undefined ? {} : { maxOutputTokens: seen.maxOutputTokens }),
        },
      ]
    }),
  )
}

/** Records the capacity a `result` event reported for the model, if it reported a usable one. */
export function observeCapacity(
  account: Account,
  model: string,
  usage: { contextWindow: number; maxOutputTokens: number } | undefined,
): Account {
  if (!usage || !isCapacity(usage.contextWindow)) return account
  return {
    ...account,
    modelMetadata: {
      ...account.modelMetadata,
      [model]: {
        ...account.modelMetadata?.[model],
        contextWindow: usage.contextWindow,
        ...(isCapacity(usage.maxOutputTokens) ? { maxOutputTokens: usage.maxOutputTokens } : {}),
      },
    },
  }
}

/** The smallest context window any of the accounts observed; undefined when none did (#79). */
export function observedContextWindow(
  accounts: readonly Account[],
  model: string,
): number | undefined {
  const observed = accounts.map((a) => a.modelMetadata?.[model]?.contextWindow).filter(isCapacity)
  return observed.length ? Math.min(...observed) : undefined
}
