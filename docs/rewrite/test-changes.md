# Test changes during the rewrite

Import-path-only edits (assertions unchanged):

- Unit 2 (accounts domain): `Account`, `AccountState`, `QuotaWindow`, `subscriptionLoginRequired` and the label helpers moved from `src/routing/types.ts` to `src/accounts/account.ts`; `availableWork`, `blockedUntil`, `matchesScope` and `HARD_BLOCK_PROBE_INTERVAL_MS` from `src/routing/router.ts` to `src/accounts/quota.ts`; `ModelListRefresher` and its constants from `src/model-refresh.ts` to `src/accounts/model-lists.ts`; `ProfileLoginGate`, `bindLoginGate` and `profileLoginHeld` from `src/login-exchange.ts` to `src/accounts/login-hold.ts`. 21 spec files updated their imports (including the dynamic import in `tests/forecast.spec.ts`).

Added:

- tests/accounts.spec.ts: pins the account capability table, the named transitions, `updateAccount`, the quota-window rules and observed capacity — the new seams of unit 2.
