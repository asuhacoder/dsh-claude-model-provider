# Provider rewrite: design

This document describes the structure the provider is rebuilt into. `contract.md` in this directory is the behavior the rewrite must keep. The test suite, including `tests/public-api.spec.ts`, enforces both.

## Why the code is strained

PRs #57 to #79 each fixed one symptom where it surfaced. Each fix was correct, but none of them changed the model underneath, so the same concepts now live in many places.

- **Account state has no owner.** Whether an account can take a request is decided by an inline `['READY', 'DRAINING', 'COOLDOWN'].includes(state)` check in eight places (`routing/router.ts:85,171,292,311,322`, `sessions/provider.ts:363,556`, `routing/forecast.ts:187`). Three neighbouring predicates (refreshable, visible in the catalog, migratable away) are written as other literal sets. State changes are raw field writes followed by `store.set` from six sites in four modules.
- **The login hold lives in the login UI.** Routing, the provider and the model-list refresher import `profileLoginHeld` from `login-exchange.ts`, where it is a module-global `WeakMap` keyed by store. Routing therefore depends on the login screen.
- **One SDK error taxonomy is written twice.** `output.ts:25` maps assistant error strings to `CLAUDE_*` codes. `sessions/provider.ts:155` maps the same strings to failure kinds that drive account state.
- **The request lifecycle is a hand-rolled state machine.** `SubscriptionProvider.stream` keeps about ten locals (`finished`, `attemptRecorded`, `executionStarted`, `timeoutCode`, `deadline`, `observed`, `evidence`, `outcome`, ...) across one 330-line `try/catch/finally`. The routing recovery loop (`#route`) adds a further chain of branches for auth recheck, migration, model-list reread and capacity wait.
- **Error codes are extracted ad hoc.** `error instanceof Error && 'code' in error && typeof error.code === 'string'` is repeated in three places, and the terminal `finish` chunk is built in three.
- **Type-only cycles go through the public entry.** `bridge.ts`, `process.ts`, `session-generations.ts` and `sessions/provider.ts` import `ResolvedConfig` from `index.ts`, which re-exports them.
- **Storage is untyped.** Every read is `store.get<Account>('accounts', id)` with a cast, so the collection name and its value type are paired by convention in about forty places.

## What does not change

- The public API. All 107 runtime exports and 147 typed exports keep their names, kinds and shapes (`tests/__snapshots__/public-api.*.json`). Public classes such as `BridgeManager`, `ClaudeOutputTranslator`, `PendingTools`, `DshToolServer`, `LiveInputCursor` and `UsageTracker` keep their public members.
- Every behavior in `contract.md`: error codes and messages, CLI output and exit codes, RPC routes, MCP naming, timeouts, and the regression rules from PRs #57 to #79.
- `state.sqlite`. The schema stays at version 2 and the same inputs write the same rows, including the `shadow` forecast rows and the binding digest fields that nothing reads today. No migration is needed. Any future schema change needs a migration plus a test.
- Built module paths that packaging pins: `lib/index.js`, `lib/client.js`, `lib/provider-cli.js` (bin), `lib/cli.js`, `lib/doctor.js`, `lib/doctor-runtime.js`, `lib/profile-verifier.js`.

## Domain model

### Account

An account is one Claude subscription login in the pool, identified by `identity` (an HMAC of the organisation id with `meta/salt`). Its lifecycle is the `AccountState` union, and each state carries a fixed set of capabilities. That table is the single source of truth:

| state | routable | in catalog | model list refreshable | may be replaced by migration |
|---|---|---|---|---|
| `READY` | yes | yes | yes | no |
| `DRAINING` | yes | yes | yes | no |
| `COOLDOWN` | yes | yes | yes | no |
| `AUTH_REQUIRED` | no | yes | no | no |
| `LOGIN_REQUIRED` | no | yes | no | yes |
| `SUSPENDED` | no | no | yes | no |
| `DISABLED` | no | no | no | yes |

Transitions are named functions instead of field writes:

- `authRequired(account, { revokeExtraUsage })` for an auth failure, a billing failure or detected overage.
- `suspended(account)` for an account-on-hold class of error.
- `loginRequired(account)` when the official login check finds no login.
- `restored(account)`, `AUTH_REQUIRED` to `READY` after a successful recheck, and `SUSPENDED` to `READY` after a good model-list read.
- `disabled(account)` when the user removes the account.

`routable(account, holds)` combines the capability table with the login hold. It replaces every inline literal check.

### Login hold

A login exchange in progress holds its profile, and routing must not send work to a held profile. The hold is pool state, so it moves to `accounts/login-hold.ts`. The login controller sets it and routing reads it. The keying by store stays the same.

### Quota windows

`QuotaWindow`, `matchesScope`, `blockedUntil`, `availableWork` and the five-minute hard-block probe interval are pure functions of an account and a clock. They move together into `accounts/quota.ts`.

### Model metadata and context window

The official model list owns ids, efforts, display names and `resolvedModel`. SDK usage owns observed capacity (`contextWindow`, `maxOutputTokens`). One module states both rules:

- `mergeModelMetadata(fresh, old)`: a list refresh keeps the observed capacity.
- `observeCapacity(account, model, usage)`: a `result` event records the capacity.
- The advertised context window is the minimum over accounts that have observed it, or the 200k baseline when none has (#79).

Today `router.register` on verify replaces the metadata and drops observed capacity. That is current behavior, recorded in `contract.md`, and it is kept.

### Request lifecycle

A generation request moves through explicit phases: `waiting-for-session`, then `waiting-for-capacity`, then `checking-official-login`, then `generating`, then a terminal outcome. The phase strings are already observable through `pendingRequests()` and failure evidence, so they become a typed union. The deadline changes from the queue timeout to the request timeout exactly once, when execution starts.

Each attempt ends in an `AttemptOutcome`:

- **finished** with a terminal chunk;
- **migrate** to another account (quota or login lost, with a safe boundary);
- **fail** with an error.

The orchestrator loop handles those three cases and nothing else. Recording usage, releasing the reservation, notifying capacity and closing the store happen in one `finally`, keyed off a single `settled` flag.

### Routing recovery

When the router refuses a request (`RouteBlocked`), recovery runs an ordered chain of steps. The first step that makes progress restarts routing:

1. Recheck the login of `AUTH_REQUIRED` accounts the request could use, at most once per 60 s per account (#62).
2. Migrate a pinned session to another account when the code allows it (quota, capability, unavailable, login lost).
3. Reread stale model lists once per request before failing `POOL_UNAVAILABLE` (#67).
4. Wait for capacity or a quota reset within the deadline.
5. Otherwise fail with the router's code.

Each step is a function from the blocked result and request context to "retry" or "pass". The behavior and its order are today's, now under names.

### SDK observation

`observeSdk` splits in two:

- `classifySdkEvent(event)` is pure. It returns a signal: the actual model, observed capacity, a quota window, overage, an api-retry count, or a failure kind.
- Applying a signal writes account state through the named transitions and the router.

The failure taxonomy is one table that maps each assistant error string to both the failure kind (which drives account state) and the `CLAUDE_*` code (which DSH sees). `output.ts` and the provider both read it.

### Errors

`ClaudePluginError` stays the public, DSH-visible error. `RouteBlocked` stays the internal routing outcome with a string code and an optional `retryAt`. `failureCode(error)` is the single place a code is read from an unknown error, and `finishFailure(...)` is the single builder of a terminal error chunk.

### Storage

`StateStore` keeps its schema, lock and open-time maintenance exactly. A typed collection map (`accounts` holds `Account`, `bindings` holds `Binding`, `reservations` holds `Reservation`, and so on) gives typed `get`, `list` and `set` without casts at call sites. `updateAccount(store, identity, fn)` is the one read-modify-write path for accounts.

## Module layout

```
src/
  index.ts                 plugin wiring (apply, ClaudeCodeAdapter) and public re-exports
  config.ts                Config schema, ResolvedConfig, resolveConfig, config constants (leaf)
  concurrency.ts           KeyedQueue, abortable, CapacitySignal, unref timers (leaf)
  errors.ts                ClaudePluginError, CLAUDE_* codes, publicFailureMessage
  accounts/
    account.ts             Account types, state capability table, transitions, labels, aliases
    quota.ts               quota windows, blocking and probe rules
    model-metadata.ts      metadata merge, observed capacity, advertised context window
    login-hold.ts          profile login hold
    model-lists.ts         background model-list refresh (was model-refresh.ts)
  routing/
    types.ts               Binding, Reservation, RouteRequest, RouteBlocked
    router.ts              choose, StickyRouter
    control.ts             ProviderCircuit
    forecast.ts            shadow forecast (unchanged)
  sessions/
    provider.ts            SubscriptionProvider: request lifecycle
    turn.ts                turn and attempt records, usage recording, evidence, binding commit
    recovery.ts            routing recovery chain
    observe.ts             SDK event classification and application
    login-check.ts         per-account login check and 60 s recheck
    bridges.ts             per-session SDK bridge holders
    failure.ts             failureCode, terminal error finish
    request.ts             prepareDshRequest, session key, deadline
    ledger.ts              persisted tool-call ledger
  claude/
    sdk-failure.ts         the single assistant-error taxonomy
    sdk-options.ts         the shared locked-down SDK base options
    env.ts                 environment allowlists and the profile rule
  auth/official.ts         official login status, model catalog, account verify
  storage/                 StateStore with typed collections, paths
  (transport, unchanged paths) bridge.ts process.ts input.ts output.ts content.ts replay.ts
                           usage.ts tool-server.ts pending-tools.ts session-generations.ts json.ts
                           models.ts model-presentation.ts diagnostics.ts failure-evidence.ts
  login-*.ts ui/ client/   login state machine, install, account UI, web client
  provider-cli.ts cli.ts cli-state.ts entrypoint.ts doctor*.ts profile-verifier.ts
  benchmark.ts web-e2e.ts metrics/
```

### Dependency rules

`tests/architecture.spec.ts` enforces these rules on every run.

1. Nothing imports `index.ts` except tests. Shared types live in `config.ts`.
2. `accounts/` depends only on `storage/`, `routing/types.ts` and leaf modules. It never imports login, UI, sessions or transport.
3. `routing/` depends on `accounts/` and `storage/`, never on login or sessions.
4. `sessions/` composes `accounts/`, `routing/`, `auth/` and transport. Transport never imports `accounts/`, the router, `routing/control.ts` or `sessions/`.
5. Surfaces (`ui/`, `client/`, CLIs, `index.ts`) depend downward only.

## Delivery

Each unit is one commit that leaves `pnpm check` green, public-API snapshot included:

1. **Subtract.** Add the `config.ts` leaf to break the type cycles, delete unreachable code, and remove duplicate re-exports.
2. **Accounts domain.** Add the capability table, transitions, login hold, quota, metadata and typed store, then migrate every caller and delete the inline checks.
3. **Sessions.** Add the failure taxonomy, SDK observation split, recovery chain and request lifecycle, and use one code extractor and one finish builder.
4. **Login, UI and CLI.** Move them onto the accounts API and delete their local copies of alias and state rules.
5. **Transport.** Share one SDK base-options builder and one env allowlist where the copies are identical, keeping public shapes.

Tests that only pinned removed internals are rewritten against the new seams or deleted. Each such change is listed in `test-changes.md` with its reason.
