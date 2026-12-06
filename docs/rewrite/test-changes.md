# Test changes during the rewrite

No test was deleted and no assertion was weakened. Existing tests changed only their import paths, plus one strengthened rule (`tests/login-session.spec.ts`). New tests pin the new seams, and characterization tests were written against the old code before each move.

Import-path-only edits (assertions unchanged):

- Unit 2 (accounts domain): `Account`, `AccountState`, `QuotaWindow`, `subscriptionLoginRequired` and the label helpers moved from `src/routing/types.ts` to `src/accounts/account.ts`; `availableWork`, `blockedUntil`, `matchesScope` and `HARD_BLOCK_PROBE_INTERVAL_MS` from `src/routing/router.ts` to `src/accounts/quota.ts`; `ModelListRefresher` and its constants from `src/model-refresh.ts` to `src/accounts/model-lists.ts`; `ProfileLoginGate`, `bindLoginGate` and `profileLoginHeld` from `src/login-exchange.ts` to `src/accounts/login-hold.ts`. 21 spec files updated their imports (including the dynamic import in `tests/forecast.spec.ts`).
- Unit 3 (sessions): `observeSdk` and `AttemptObservation` moved from `src/sessions/provider.ts` to `src/sessions/observe.ts`; `prepareDshRequest` to `src/sessions/request.ts`; `AUTH_RECHECK_INTERVAL_MS` to `src/sessions/login-check.ts`. `provider.ts` no longer re-exports them.
  - tests/provider-control.spec.ts: imports `observeSdk` and `AttemptObservation` from `src/sessions/observe.ts` — the observation moved out of the orchestrator.
  - tests/routing.spec.ts: imports `prepareDshRequest` from `src/sessions/request.ts` — request preparation moved out of the orchestrator.
  - tests/state-compat.spec.ts: imports `AUTH_RECHECK_INTERVAL_MS` from `src/sessions/login-check.ts` — the login checks moved out of the orchestrator.

Strengthened:

- tests/login-session.spec.ts: `keeps gate writes out of the router and the provider` also checks `src/sessions/recovery.ts`, `src/sessions/failure.ts` and `src/sessions/login-check.ts` — the login-hold reads moved there with the code that makes them, so the rule now covers them too.

Added:

- tests/accounts.spec.ts: pins the account capability table, the named transitions, `updateAccount`, the quota-window rules and observed capacity — the new seams of unit 2.
- tests/sessions-seams.spec.ts: characterizes every SDK assistant error string (the 13 typed ones plus unknown and prototype-named strings) through both consumers, `output.ts` finishes and the provider's account failure kind, including api_retry and the "temporary never replaces quota" rule; written against the code before unit 3 and kept passing through it. Also pins the new seams of unit 3: the `assistantFailure` table, `classifySdkEvent`, the recovery step order of `routeWithRecovery` (AUTH_REQUIRED recheck before the stale-list reread, one reread per routing, login-lost migration and the held-login exception, the capacity wait and its deadline), `RequestDeadline`, `failureCode` and `finishFailure`.

## Unit 3 (sessions)

Covered above: import paths for three files, the strengthened login-hold rule and `tests/sessions-seams.spec.ts`.

## Unit 5 (transport)

No existing test was edited or deleted.

Added:

- tests/sdk-options.spec.ts: pins, as literals under a fixed ambient environment, the full SDK options object that each caller passes (`BridgeManager` session query, `officialModels`, doctor `probeClaudeSdk`), including the key order of `settings` and of the auth-status environment, plus the exact environment a managed SDK child and `claude auth status` receive. Written against the pre-refactor code first, then kept green through the move to `src/claude/sdk-options.ts` and `src/claude/env.ts`.
- tests/timers.spec.ts: pins `unrefTimeout` (fires once, unref'd, cancellable) and `unrefDelay`, the new timer seam (now in `src/concurrency.ts`).

Kept apart on purpose:

- `addUsage` (`src/metrics/history.ts:33`) and `sumModelUsage` (`src/usage.ts:110`) are not merged. `addUsage` validates only the right-hand counters (safe non-negative integer, else `INVALID_USAGE_COUNTER`) and keeps absent fields absent. `sumModelUsage` normalizes every model entry, sums all five fields and validates the totals with the `CLAUDE_*` usage errors. Same arithmetic, different validation and errors.
- The doctor probe keeps `settings: { disableAllHooks: true }` only, while the session query and the model-list probe use the full quiet settings. That difference is today's behavior and stays visible at the doctor call site.

## Unit 4 (login, account UI and CLI)

No existing assertion changed and no test was deleted.

- tests/accounts.spec.ts: the capability table test gains the `relogin` column (login admission by state, moved from `accountAllowsLogin`'s switch into the table); added tests for `firstAlias`, `preferredAccountLabel`, `isAbsoluteProfile` and `dshHome`/`defaultStateDirectory` — the new shared helpers had no direct coverage.
- tests/login-session.spec.ts: added `removes the staging profile and drops a pending verify when torn down mid-verify` — covers the controller's per-stage exchange record on teardown. It also passes against the controller at 17f4cd1, so it pins existing behavior.

## Integration

- tests/architecture.spec.ts (new): enforces the dependency rules in design.md. It caught `bridge.ts` importing `routing/control.ts`, which pulled the state store into transport; `KeyedQueue`, `abortable`, `CapacitySignal` and the unref timers moved to the leaf `src/concurrency.ts`.
- tests/timers.spec.ts, tests/provider-control.spec.ts: import paths only, for the move above.

## Bugs found after the rewrite

The rewrite kept behavior identical, so it fixed none of these. The first three were fixed afterwards in #81, #82 and #83. The last one stays unfixed by decision.

- `src/sessions/turn.ts` `recordAttempt` (was `src/sessions/provider.ts:445`): an attempt that migrates (quota, or official login lost) writes its usage row at once. When routing for the next attempt then fails (`POOL_UNAVAILABLE`, `QUEUE_DEADLINE`, ...), the request's terminal evidence is attached to the already-recorded attempt and never stored, so `usage` has no row with the code the user saw. Fixed after the rewrite: when no later attempt runs, the row written at hand-over takes the request's terminal outcome and evidence (`UsageHistory.amend`); no row is added and the per-account totals are unchanged. Pinned by `tests/provider-control.spec.ts` `stores the code the user saw when no account is left after a quota migration`.
- `src/sessions/turn.ts` `failureEvidence` (was `src/sessions/provider.ts:425,564`): `observed` is not reset per attempt, so an attempt that fails before generating (login check, `EXTRA_USAGE_OFF_UNCONFIRMED`, `ACCOUNT_STATE_CHANGED`) stores the previous attempt's SDK trail in its evidence. Fixed after the rewrite: the observation now lives on the `Attempt`, so an attempt that never generated stores `sdk: { events: 0 }`. Pinned by `tests/provider-control.spec.ts` `keeps the previous attempt SDK trail out of an attempt that fails before generating`.
- src/ui/controller.ts:458 and :529 (17f4cd1 :414-415 and :208): stopping or tearing down a login exchange kills its login CLI again after the CLI has already exited (verifying → ready/failed, and `dispose` of a verifying or settled exchange). node-pty swallows the error, but on POSIX the second `SIGKILL` goes to a pid that may have been reused. A failed `child_exit` and `dispose` after a cancel or timeout did the same. Fixed after the rewrite: the controller drops the pty handle when the CLI exits, and only the running stage holds it, so the verifying and settled stages no longer carry `child`. Pinned by the `tests/login-session.spec.ts` tests `never signals a login CLI again ...` and `kills a cancelled login CLI once and leaves it alone after it exits`.
- src/ui/controller.ts `#settle` (17f4cd1 :519): it checks that the exchange is still current only before `commit`, so a `dispose` during the commit does not stop the rest of `#settle`. Reproduced with a commit gated while `dispose` runs. With the store still open, the account is registered `READY` afterwards; that is correct, because the commit has already moved the credentials into the profile. With the store closed, as plugin teardown does next, the registration fails with `database is not open`; in the paste flow nothing awaits that task, so it is an unhandled rejection. Not fixed: the window is a few milliseconds around a login commit and the user recovers by checking the account again. The proper fix makes teardown wait for an in-flight commit (an async `dispose` and a new shutdown order in `src/index.ts`), which risks a slower shutdown and outweighs the benefit. Skipping the registration once disposed would only hide the symptom, leaving new credentials in the profile with a stale `AUTH_REQUIRED` row.
